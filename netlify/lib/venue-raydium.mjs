// A Morph shape as Raydium CLMM positions: the step after clmm-shape.mjs (roadmap Phase 8 "Atlas", Raydium CLMM, then
// Orca). It reads the pool, turns the shape's legs into tick ranges (shapeToTicks), works out each range's liquidity
// from the amounts the caller chose, and builds one unsigned transaction per position for the owner to sign in their own
// wallet. Used by POST /api/venue-build (netlify/functions/venue-build.mjs). Unit-tested offline in
// test/venue-raydium.test.mjs (a mock connection, a pool encoded with the SDK's own layout).
//
// Tested on chain by the owner's small real-money deploy (Dec 19, 2026) before /live offered it without a flag.
//
// What a transaction does, in order, and nothing else:
//   compute limit and priority fee; create the owner's wrapped-SOL account if needed (idempotent); move this position's
//   SOL from the owner's wallet into that account and sync it; create the owner's coin account if it was missing; open
//   the position with Raydium's own instruction builder (ClmmInstrument.openPositionFromLiquidityInstructions, Token-2022
//   position NFT minted to the owner); close the wrapped-SOL account back to the owner (what wasn't used comes back as SOL).
// Before it's handed out, every transaction passes checkDeployTx (netlify/lib/venue-raydium-guard.mjs, also run by the
// page before the wallet signs): only these instructions, at most this position's SOL, its own ticks and caps.
// A leg across today's price gets liquidity that still fits under its caps if the price moves by the slippage either way.
// The position NFT's mint is a fresh key: made here and partially signed here, or made in the browser (nftMints) so the
// wallet signs first and the page adds the key's signature after (what Phantom prefers), as /api/build does.
// Raydium's program creates a tick array the range needs when it doesn't exist yet (inside open_position, paid by the
// owner); there is no separate instruction for it. That rent stays with the pool, so it's listed in the notes.
//
// Legs (what the caller sends): [{ fromOffset, toOffset, sol, coin }] or [{ fromOffset, toOffset, solLamports, coinRaw }].
// Offsets are Meteora bins from today's price, inclusive, with /api/build's limits (1-8 legs, under 70 bins wide, within
// ±200). Unlike /api/build (amountX / amountY by the Meteora pool's own X / Y), amounts here are named by side, because a
// Raydium pool's A / B order differs from pool to pool: `sol` and `coin` in whole tokens (decimals as /api/build's
// amounts), or `solLamports` and `coinRaw` as integers (digit strings, safe integers or bigints) in base units. Offsets are read in the
// coin's price: above 0 is the coin worth more SOL than today (those legs hold only the coin), below 0 is less (only SOL),
// a leg across 0 holds both. A leg's amounts are the most it may take; never more of either token is moved.
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, NATIVE_MINT, ExtensionType, getExtensionTypes, unpackMint,
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, createCloseAccountInstruction,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  ClmmInstrument, PoolInfoLayout, TickArrayLayout, TickUtil, LiquidityMathUtil, TickArrayUtil, PoolUtil, getPdaTickArrayAddress, getPdaExBitmapAccount,
  PersonalPositionLayout, PositionUtils, getPdaPersonalPositionAddress,
} from "@raydium-io/raydium-sdk-v2";
import { shapeToTicks, floorTo, MAX_POSITIONS, MIN_TICK, MAX_TICK } from "./clmm-shape.mjs";
import { SOL, USDC, USD1, PROGRAM_OF, decodeClmmPool, ownerNftMints, sqrtX64ToPrice } from "./venues.mjs";
import { makeRaydiumGuard, COMPUTE_CAP, MAX_PRIORITY_MICRO } from "./venue-raydium-guard.mjs";

export const RAYDIUM_CLMM = PROGRAM_OF["raydium-clmm"]; // CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK
const CLMM_KEY = new PublicKey(RAYDIUM_CLMM);
export const PROGRAMS = Object.freeze({
  SYSTEM: SystemProgram.programId.toBase58(),
  TOKEN: TOKEN_PROGRAM_ID.toBase58(),
  TOKEN22: TOKEN_2022_PROGRAM_ID.toBase58(),
  ATA: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
  CB: ComputeBudgetProgram.programId.toBase58(),
  CLMM: RAYDIUM_CLMM,
});
/** The only programs a Raydium deploy transaction may call. */
export const ALLOWED_PROGRAMS = Object.freeze(new Set(Object.values(PROGRAMS)));
export { OPEN_TOKEN22_NFT, COMPUTE_CAP } from "./venue-raydium-guard.mjs";
export const CU_LIMIT = 400_000;           // one of dlmm.mjs CU_LIMITS (an open with a new tick array fits well inside it)
const CU_PRICES = [5_000, 10_000, 25_000, 50_000, 100_000, 200_000, 500_000, 1_000_000]; // as dlmm.mjs CU_PRICES
export const DEFAULT_SLIPPAGE_PCT = 2.5;
export const TX_MAX_BYTES = 1232;
/** Rent for one Raydium tick array (10,240 bytes): paid once per array by whoever opens the first position in it. */
export const TICK_ARRAY_RENT_LAMPORTS = (TickArrayLayout.span + 128) * 6960;
/** About what one position's own accounts cost in rent (its record, 281 bytes; its Token-2022 NFT mint with metadata,
 *  about 480 bytes; the owner's NFT account, 170 bytes). An estimate; most of it comes back when the position is closed. */
export const POSITION_RENT_LAMPORTS = (281 + 128) * 6960 + (480 + 128) * 6960 + (170 + 128) * 6960;
const LN_TICK = Math.log(1.0001);
const POOL_DISC = [247, 237, 227, 245, 215, 195, 222, 70];
const SAFE_EXTENSIONS = [ExtensionType.MetadataPointer, ExtensionType.TokenMetadata];

/** A refusal: the request can't be built, for a reason the person can act on (the API answers 400 with it). */
export class VenueRefusal extends Error {
  constructor(message, status = 400) { super(message); this.status = status; this.refusal = true; }
}
const refuse = (m, s) => { throw new VenueRefusal(m, s); };

const isUInt = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) || (typeof v === "bigint" && v >= 0n) || (typeof v === "string" && /^\d{1,20}$/.test(v));
const snapPriceDown = (p) => [...CU_PRICES].reverse().find((v) => v <= p) ?? CU_PRICES[0];
/** Whole tokens → base units, rounded down (never more than asked). */
export function toRaw(v, decimals) {
  if (!(typeof v === "number" && Number.isFinite(v) && v >= 0)) refuse("invalid amount");
  const x = v * 10 ** decimals;
  if (x > Number.MAX_SAFE_INTEGER) refuse("amount too large; send it in base units (solLamports / coinRaw)");
  return BigInt(Math.floor(x));
}

/**
 * Checks legs as /api/build does and reads their amounts into base units. Returns [{ fromOffset, toOffset, solRaw,
 * coinRaw }] (BigInt amounts) or throws a VenueRefusal.
 */
export function readLegs(legs, { coinDecimals }) {
  if (!Array.isArray(legs) || !legs.length || legs.length > MAX_POSITIONS) refuse(`1–${MAX_POSITIONS} legs required`);
  return legs.map((l) => {
    const okOffsets = l && Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset &&
      l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200;
    if (!okOffsets) refuse("invalid leg");
    const raw = l.solLamports != null || l.coinRaw != null, ui = l.sol != null || l.coin != null;
    if (raw && ui) refuse("invalid leg: send sol / coin or solLamports / coinRaw, not both");
    let solRaw = 0n, coinRaw = 0n;
    if (raw) {
      if ((l.solLamports != null && !isUInt(l.solLamports)) || (l.coinRaw != null && !isUInt(l.coinRaw))) refuse("invalid leg amount");
      solRaw = BigInt(l.solLamports ?? 0); coinRaw = BigInt(l.coinRaw ?? 0);
    } else {
      solRaw = toRaw(l.sol ?? 0, 9); coinRaw = toRaw(l.coin ?? 0, coinDecimals);
    }
    if (solRaw > 18_446_744_073_709_551_615n || coinRaw > 18_446_744_073_709_551_615n) refuse("invalid leg amount");
    return { fromOffset: l.fromOffset, toOffset: l.toOffset, solRaw, coinRaw };
  });
}

/** Which side a leg holds, read in the coin's price: "coin" above today's price, "sol" below, "both" across it. */
export const legSide = (l) => (l.fromOffset > 0 ? "coin" : l.toOffset < 0 ? "sol" : "both");

/**
 * The legs' tick ranges on this pool. Offsets are in the coin's price; when SOL is the pool's token A, the pool's price
 * is the coin per SOL, so the legs are mirrored first. A one-sided leg's range is kept wholly on its side of today's
 * tick (snapping outward to the tick grid could otherwise reach across price and ask for the other token).
 */
export function legsToRanges(legs, { binStep, tickSpacing, tickCurrent, solIsA }) {
  const poolLegs = legs.map((l, i) => (solIsA ? { i, fromOffset: -l.toOffset, toOffset: -l.fromOffset } : { i, fromOffset: l.fromOffset, toOffset: l.toOffset }));
  let ranges;
  try { ranges = shapeToTicks(poolLegs, { binStep, tickSpacing, tickCurrent }); } catch (e) { refuse(String(e?.message || e)); }
  const lo = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing, hi = floorTo(MAX_TICK, tickSpacing);
  return ranges.map((r, i) => {
    const side = legSide(legs[i]);
    // token A sits above the price, token B below; the coin is A unless SOL is
    const token = side === "both" ? "both" : (side === "coin") !== solIsA ? "A" : "B";
    let { tickLower, tickUpper } = r;
    if (token === "A") { const min = floorTo(tickCurrent, tickSpacing) + tickSpacing; if (tickLower < min) tickLower = min; if (tickUpper <= tickLower) tickUpper = tickLower + tickSpacing; }
    if (token === "B") { const max = floorTo(tickCurrent, tickSpacing); if (tickUpper > max) tickUpper = max; if (tickLower >= tickUpper) tickLower = tickUpper - tickSpacing; }
    if (tickLower < lo || tickUpper > hi || tickLower >= tickUpper) refuse(`leg ${i + 1} reaches past this pool's price limits`);
    return { side, token, tickLower, tickUpper };
  });
}

/**
 * Liquidity for a range from the most it may take of each token (BN), at the pool's price. For a range across the
 * price, the liquidity is the least of what fits at today's price and at the edges of a band of slippageBps either
 * way (in whole ticks around today's tick, clamped inside the range): token A is needed most at the lowest price, token
 * B at the highest, so the deposit still fits under the caps wherever the price lands inside that band.
 * Then checked with Raydium's own rounding (up) at today's price and at both band edges.
 * → { liquidity, amountA, amountB (at today's price), band: [sqrtLow, sqrtHigh] (BN) }
 */
export function liquidityFor({ sqrtPriceX64, tickCurrent, tickLower, tickUpper, maxA, maxB, slippageBps = 0 }) {
  const sa = TickUtil.getSqrtPriceAtTick(tickLower), sb = TickUtil.getSqrtPriceAtTick(tickUpper);
  const zero = { liquidity: new BN(0), amountA: new BN(0), amountB: new BN(0), band: [sqrtPriceX64, sqrtPriceX64] };
  const inRange = sqrtPriceX64.gt(sa) && sqrtPriceX64.lt(sb);
  let L = LiquidityMathUtil.getLiquidityFromAmounts(sqrtPriceX64, sa, sb, maxA, maxB), band = [sqrtPriceX64, sqrtPriceX64];
  if (inRange && slippageBps > 0) {
    const s = slippageBps / 10_000;
    const down = Math.ceil(-Math.log(1 - s) / LN_TICK), up = Math.ceil(Math.log(1 + s) / LN_TICK);
    let lo = TickUtil.getSqrtPriceAtTick(Math.max(MIN_TICK, tickCurrent - down)), hi = TickUtil.getSqrtPriceAtTick(Math.min(MAX_TICK, tickCurrent + 1 + up));
    if (lo.lt(sa)) lo = sa;
    if (hi.gt(sb)) hi = sb;
    band = [lo, hi];
    const lA = LiquidityMathUtil.getLiquidityFromAmountA(lo, sb, maxA), lB = LiquidityMathUtil.getLiquidityFromAmountB(sa, hi, maxB);
    for (const x of [lA, lB]) if (x.lt(L)) L = x;
  }
  const points = inRange ? [sqrtPriceX64, ...band] : [sqrtPriceX64];
  for (let k = 0; k < 12 && !L.isZero(); k++) {
    const fits = points.every((p) => { const a = LiquidityMathUtil.getAmountsForLiquidity(p, sa, sb, L, true); return a.amountA.lte(maxA) && a.amountB.lte(maxB); });
    if (fits) {
      const { amountA, amountB } = LiquidityMathUtil.getAmountsForLiquidity(sqrtPriceX64, sa, sb, L, true);
      return { liquidity: L, amountA, amountB, band };
    }
    L = L.sub(L.divn(1_000_000)).subn(1);
    if (L.isNeg()) L = new BN(0);
  }
  return zero;
}

/** How far a range reaches from today's price, as moves in the coin's price in % (for the page: "-12% to +30%"). */
export function coinRangePct({ tickLower, tickUpper }, tickCurrent, solIsA) {
  const pct = (t) => Math.round((1.0001 ** (t - tickCurrent) - 1) * 10_000) / 100;
  const inv = (t) => Math.round((1.0001 ** (tickCurrent - t) - 1) * 10_000) / 100;
  return solIsA ? { lowPct: inv(tickUpper), highPct: inv(tickLower) } : { lowPct: pct(tickLower), highPct: pct(tickUpper) };
}

/** A Raydium CLMM pool account → its fields, after checking the owner program and the account type. Throws a VenueRefusal. */
export function readPoolAccount(acc, pool) {
  if (!acc) refuse("pool not found on Solana", 404);
  const owner = acc.owner?.toBase58 ? acc.owner.toBase58() : String(acc.owner || "");
  if (owner !== RAYDIUM_CLMM) refuse("not a Raydium CLMM pool (its account isn't owned by Raydium's CLMM program)");
  const data = Buffer.from(acc.data || []);
  if (data.length < PoolInfoLayout.span || !POOL_DISC.every((b, i) => data[i] === b) || !decodeClmmPool(data)) refuse("not a Raydium CLMM pool account");
  const p = PoolInfoLayout.decode(data);
  return {
    pool, mintA: p.mintA.toBase58(), mintB: p.mintB.toBase58(), vaultA: p.vaultA.toBase58(), vaultB: p.vaultB.toBase58(),
    decimalsA: p.mintDecimalsA, decimalsB: p.mintDecimalsB, tickSpacing: p.tickSpacing, tickCurrent: p.tickCurrent,
    sqrtPriceX64: new BN(p.sqrtPriceX64.toString()), status: p.status,
    // the close side (fees earned, and the farm rewards that are set, by index, with their vaults)
    feeGrowthGlobalX64A: new BN(p.feeGrowthGlobalX64A.toString()), feeGrowthGlobalX64B: new BN(p.feeGrowthGlobalX64B.toString()),
    rewardMints: p.rewardInfos.map((r) => r.mint.toBase58()).filter((m) => m !== PublicKey.default.toBase58()),
    rewards: p.rewardInfos.map((r, index) => ({ index, mint: r.mint.toBase58(), vault: r.vault.toBase58() })).filter((r) => r.mint !== PublicKey.default.toBase58()),
  };
}

/** A mint account → { program, decimals } after checking Morph can use it here. Throws a VenueRefusal. */
function readMint(acc, mint, what, badExt = (names) => `This Token-2022 coin has extensions Morph doesn't deploy with on Raydium (${names}).`) {
  if (!acc) refuse(`the pool's ${what} mint wasn't found`);
  const program = acc.owner?.toBase58 ? acc.owner.toBase58() : String(acc.owner || "");
  if (program !== PROGRAMS.TOKEN && program !== PROGRAMS.TOKEN22) refuse(`the pool's ${what} isn't an SPL token`);
  let m;
  try { m = unpackMint(new PublicKey(mint), { ...acc, owner: new PublicKey(program), data: Buffer.from(acc.data) }, new PublicKey(program)); } catch { refuse(`couldn't read the pool's ${what} mint`); }
  if (program === PROGRAMS.TOKEN22) {
    let types = [];
    try { types = getExtensionTypes(m.tlvData); } catch { refuse(`couldn't read the ${what}'s Token-2022 extensions`); }
    const bad = types.filter((t) => !SAFE_EXTENSIONS.includes(t));
    // a transfer fee or hook changes what reaches the pool; Morph doesn't deploy such coins here
    if (bad.length) refuse(badExt(bad.map((t) => ExtensionType[t] ?? t).join(", ")));
  }
  return { program, decimals: m.decimals };
}

const ata = (owner, mint, program) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, new PublicKey(program));

/**
 * The pool's farm rewards (readPoolAccount's `rewards`) with what a close needs, in one read: each reward mint's token
 * program (Token-2022 only with the metadata extensions, as the coin: a transfer fee or hook would change what's paid
 * out) and the owner's own account for it (`ata`, and whether it exists yet). Raydium matches the reward accounts to its
 * rewards by position, so the set rewards must be the first ones. Throws a VenueRefusal. → [{ index, mint, vault,
 * program, ata (PublicKey), ataExists }]
 */
export async function readRewards(conn, owner, rewards) {
  if (!rewards?.length) return [];
  if (rewards.some((r, i) => r.index !== i)) refuse("This Raydium pool's farm rewards are set in an unusual order; Morph doesn't close positions there.");
  const accs = await conn.getMultipleAccountsInfo(rewards.flatMap((r) => [new PublicKey(r.mint), ata(owner, r.mint, PROGRAMS.TOKEN), ata(owner, r.mint, PROGRAMS.TOKEN22)]));
  return rewards.map((r, i) => {
    const { program } = readMint(accs[3 * i], r.mint, "farm reward", (names) => `This pool's farm reward token has Token-2022 extensions Morph doesn't handle (${names}), so Morph can't close positions in this pool.`);
    return { ...r, program, ata: ata(owner, r.mint, program), ataExists: !!accs[3 * i + (program === PROGRAMS.TOKEN ? 1 : 2)] };
  });
}

/** The deploy guard (netlify/lib/venue-raydium-guard.mjs), with the server's PublicKey: checkDeployTx(tx, ctx) → problems. */
export const { checkDeployTx, checkCommonTx, checkCloseTx } = makeRaydiumGuard(PublicKey);

/**
 * Unsigned-by-the-owner transactions that open a Morph shape as Raydium CLMM positions.
 * conn: anything with getMultipleAccountsInfo(PublicKey[]) and getLatestBlockhash() (a web3.js Connection, or a mock);
 * with simulateTransaction too, each transaction's compute limit is fitted to a test-run (as /api/build does).
 * pool, owner: base58. coin (optional): the coin's mint; the pool's other mint must then be SOL and this coin.
 * legs: see the top of this file. binStep: the shape's Meteora bin step. nftMints (optional): position NFT mint
 * addresses made in the browser, by leg index; then nothing is signed here.
 * → { venue, pool, mintA, mintB, tickSpacing, tickCurrent, solIsA, decimals, positions, txs (base64), legIndex, notes }
 */
export async function buildRaydiumDeploy({ conn, pool, owner, legs, binStep, coin = null, priorityMicroLamports = 50_000, slippagePct = DEFAULT_SLIPPAGE_PCT, nftMints = null, fit = null }) {
  const poolKey = new PublicKey(pool), ownerKey = new PublicKey(owner);
  if (!(Number.isInteger(binStep) && binStep >= 1 && binStep <= 1000)) refuse("bad bin step");
  if (!Array.isArray(legs) || !legs.length || legs.length > MAX_POSITIONS) refuse(`1–${MAX_POSITIONS} legs required`);
  const [poolAcc] = await conn.getMultipleAccountsInfo([poolKey]);
  const p = readPoolAccount(poolAcc, pool);
  if ((p.status & 1) !== 0) refuse("This Raydium pool has opening positions turned off right now.");
  const solIsA = p.mintA === SOL, solIsB = p.mintB === SOL;
  if (!solIsA && !solIsB) {
    const q = [p.mintA, p.mintB].some((m) => m === USDC || m === USD1);
    refuse(q ? "Morph only deploys on coin/SOL Raydium pools for now (this one is quoted in a stablecoin)." : "Morph only deploys on coin/SOL Raydium pools for now.");
  }
  if (solIsA && solIsB) refuse("not a coin/SOL pool");
  const coinMint = solIsA ? p.mintB : p.mintA;
  if (coin && coin !== coinMint) refuse("this pool isn't for that coin");
  if (owner === pool || owner === p.vaultA || owner === p.vaultB) refuse("invalid wallet");
  // a pool whose farm rewards Morph couldn't collect is refused here, so it never opens a position it can't close
  await readRewards(conn, owner, p.rewards);

  // everything else in one read: both mints, the owner's token accounts (the coin's under either token program),
  // the pool's tick-array bitmap extension, and every tick array the ranges touch
  const slippageBps = Math.round(Math.min(10, Math.max(0.5, Number(slippagePct) || DEFAULT_SLIPPAGE_PCT)) * 100);
  const coinDecimals = solIsA ? p.decimalsB : p.decimalsA;
  const lg = readLegs(legs, { coinDecimals });
  if (!lg.some((l) => l.solRaw > 0n || l.coinRaw > 0n)) refuse("nothing to deposit: every leg is zero");
  const ranges = legsToRanges(lg, { binStep, tickSpacing: p.tickSpacing, tickCurrent: p.tickCurrent, solIsA });
  const arrayOf = (t) => TickArrayUtil.getTickArrayStartIndex(t, p.tickSpacing);
  const arrays = [...new Set(ranges.flatMap((r) => [arrayOf(r.tickLower), arrayOf(r.tickUpper)]))];
  const arrayKeys = arrays.map((s) => getPdaTickArrayAddress(CLMM_KEY, poolKey, s).publicKey);
  const exBitmap = getPdaExBitmapAccount(CLMM_KEY, poolKey).publicKey;
  const wsolAta = ata(owner, SOL, PROGRAMS.TOKEN);
  const coinAtaTok = ata(owner, coinMint, PROGRAMS.TOKEN), coinAta22 = ata(owner, coinMint, PROGRAMS.TOKEN22);
  const keys = [new PublicKey(p.mintA), new PublicKey(p.mintB), exBitmap, coinAtaTok, coinAta22, ...arrayKeys];
  const accs = await conn.getMultipleAccountsInfo(keys);
  const mA = readMint(accs[0], p.mintA, solIsA ? "SOL" : "coin"), mB = readMint(accs[1], p.mintB, solIsB ? "SOL" : "coin");
  if (mA.decimals !== p.decimalsA || mB.decimals !== p.decimalsB) refuse("the pool's decimals don't match its mints");
  const coinProgram = solIsA ? mB.program : mA.program;
  if ((solIsA ? mA : mB).program !== PROGRAMS.TOKEN) refuse("unexpected SOL mint program");
  const coinAta = coinProgram === PROGRAMS.TOKEN ? coinAtaTok : coinAta22;
  const coinAtaExists = !!(coinProgram === PROGRAMS.TOKEN ? accs[3] : accs[4]);
  const exBitmapExists = !!accs[2];
  const arrayExists = new Map(arrays.map((s, i) => [s, !!accs[5 + i]]));
  const programA = mA.program, programB = mB.program;
  const ownerA = solIsA ? wsolAta : coinAta, ownerB = solIsA ? coinAta : wsolAta;

  const notes = [];
  if (lg.some((l) => (legSide(l) === "coin" && l.solRaw > 0n) || (legSide(l) === "sol" && l.coinRaw > 0n))) notes.push("Legs above today's price use only their coin and legs below only their SOL; the other side of those legs stays in your wallet.");
  const micro = snapPriceDown(Math.min(MAX_PRIORITY_MICRO, Math.max(0, Math.floor(Number(priorityMicroLamports) || 0))));
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const given = Array.isArray(nftMints) ? nftMints : null;
  const seenArrays = new Set();
  const positions = [], txs = [], legIndex = [];
  const poolInfo = { programId: RAYDIUM_CLMM, id: pool, config: { tickSpacing: p.tickSpacing } };
  const poolKeys = { vault: { A: p.vaultA, B: p.vaultB }, mintA: { address: p.mintA }, mintB: { address: p.mintB } };
  for (const [i, r] of ranges.entries()) {
    const l = lg[i];
    const solMax = r.side === "coin" ? 0n : l.solRaw, coinMax = r.side === "sol" ? 0n : l.coinRaw;
    if (solMax === 0n && coinMax === 0n) continue;
    const maxA = new BN((solIsA ? solMax : coinMax).toString()), maxB = new BN((solIsA ? coinMax : solMax).toString());
    const liq = liquidityFor({ sqrtPriceX64: p.sqrtPriceX64, tickCurrent: p.tickCurrent, tickLower: r.tickLower, tickUpper: r.tickUpper, maxA, maxB, slippageBps });
    if (liq.liquidity.isZero()) { notes.push(`Leg ${i + 1} is too small (or one-sided where both tokens are needed), so it's left out.`); continue; }
    const if22 = PoolUtil.isOverflowDefaultTickarrayBitmap({ tickSpacing: p.tickSpacing, tickIndexs: [arrayOf(r.tickLower), arrayOf(r.tickUpper)] });
    if (if22 && !exBitmapExists) refuse(`leg ${i + 1} reaches prices this pool can't hold positions at yet`);
    // the position NFT's mint: from the browser (the wallet then signs first) or a fresh key that signs here
    let nftKey = null, nftMint;
    if (given?.[i]) nftMint = new PublicKey(given[i]);
    else { nftKey = Keypair.generate(); nftMint = nftKey.publicKey; }
    if (nftMint.equals(ownerKey)) refuse("invalid position NFT key");
    const open = await ClmmInstrument.openPositionFromLiquidityInstructions({
      poolInfo, poolKeys, ownerInfo: { wallet: ownerKey, tokenAccountA: ownerA, tokenAccountB: ownerB },
      tickLower: r.tickLower, tickUpper: r.tickUpper, liquidity: liq.liquidity, amountMaxA: maxA, amountMaxB: maxB,
      base: null, withMetadata: "create", nft2022: true, getEphemeralSigners: async () => [nftMint],
    });
    const tx = new Transaction();
    tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }));
    // the wrapped-SOL account is closed at the end of every transaction, so each one makes it again (a no-op when it's there)
    tx.add(createAssociatedTokenAccountIdempotentInstruction(ownerKey, wsolAta, ownerKey, NATIVE_MINT, TOKEN_PROGRAM_ID));
    if (solMax > 0n) tx.add(SystemProgram.transfer({ fromPubkey: ownerKey, toPubkey: wsolAta, lamports: solMax }), createSyncNativeInstruction(wsolAta));
    if (!coinAtaExists) tx.add(createAssociatedTokenAccountIdempotentInstruction(ownerKey, coinAta, ownerKey, new PublicKey(coinMint), new PublicKey(coinProgram)));
    tx.add(...open.instructions);
    tx.add(createCloseAccountInstruction(wsolAta, ownerKey, ownerKey));
    tx.feePayer = ownerKey;
    tx.recentBlockhash = blockhash;
    if (fit) await fit(conn, tx);
    const ctx = { owner, pool, mintA: p.mintA, mintB: p.mintB, vaultA: p.vaultA, vaultB: p.vaultB, programA, programB, tickSpacing: p.tickSpacing,
      tickLower: r.tickLower, tickUpper: r.tickUpper, maxA: BigInt(maxA.toString()), maxB: BigInt(maxB.toString()), solMax, liquidity: BigInt(liq.liquidity.toString()) };
    const problems = checkDeployTx(tx, ctx);
    if (problems.length) throw new Error(`refusing to hand out a transaction that fails the deploy guard: ${problems.join("; ")}`);
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    if (bytes.length > TX_MAX_BYTES) throw new Error(`transaction too large (${bytes.length} bytes)`);
    if (nftKey) tx.partialSign(nftKey);
    const newArrays = [arrayOf(r.tickLower), arrayOf(r.tickUpper)].filter((s, k, a) => a.indexOf(s) === k && !arrayExists.get(s) && !seenArrays.has(s));
    newArrays.forEach((s) => seenArrays.add(s));
    const solUsed = solIsA ? liq.amountA : liq.amountB, coinUsed = solIsA ? liq.amountB : liq.amountA;
    positions.push({
      tickLower: r.tickLower, tickUpper: r.tickUpper, side: r.side, liquidity: liq.liquidity.toString(),
      solLamports: solMax.toString(), coinRaw: coinMax.toString(), // the most this position may take
      expected: { solLamports: solUsed.toString(), coinRaw: coinUsed.toString() }, // what it takes at today's price
      nftMint: nftMint.toBase58(), signedHere: !!nftKey, newTickArrays: newArrays.length, ...coinRangePct(r, p.tickCurrent, solIsA),
    });
    txs.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    legIndex.push(i);
  }
  if (!positions.length) refuse("nothing to deposit: every leg is too small for a position");
  if (seenArrays.size) notes.push(`${seenArrays.size} of the price ranges ${seenArrays.size === 1 ? "is" : "are"} new on this pool, so Raydium creates ${seenArrays.size === 1 ? "a tick array" : `${seenArrays.size} tick arrays`} for ${seenArrays.size === 1 ? "it" : "them"} (about ${(seenArrays.size * TICK_ARRAY_RENT_LAMPORTS / 1e9).toFixed(3)} SOL in rent, paid by you and kept by the pool, not returned when you close).`);
  notes.push(`Each position also pays about ${(POSITION_RENT_LAMPORTS / 1e9).toFixed(4)} SOL in rent for its own accounts (its NFT and record); most of it comes back when the position is closed.`);
  notes.push("Beta: start with a small amount.");
  return {
    venue: "raydium", pool, mintA: p.mintA, mintB: p.mintB, vaultA: p.vaultA, vaultB: p.vaultB, programA, programB, coin: coinMint, tickSpacing: p.tickSpacing, tickCurrent: p.tickCurrent, solIsA,
    decimals: { sol: 9, coin: coinDecimals }, tickArrayRentLamports: String(seenArrays.size * TICK_ARRAY_RENT_LAMPORTS),
    // rent this deploy pays: tick arrays (kept by the pool) and, as an estimate, the positions' own accounts (mostly returned on close)
    rentLamports: { tickArrays: String(seenArrays.size * TICK_ARRAY_RENT_LAMPORTS), positions: String(positions.length * POSITION_RENT_LAMPORTS) },
    positions, txs, legIndex, notes,
  };
}

// ---- the close side (roadmap Phase 10 "Everywhere": the self-run keeper re-morphs Raydium positions) -------------------
// The keeper (keeper-src/venuekeep.mjs) reads the owner's positions in one pool, and when a re-morph is due closes each
// with ONE transaction (this builder), then opens the shape again with buildRaydiumDeploy. A close transaction does, in
// order, and nothing else: compute limit and priority fee; create the owner's wrapped-SOL and coin accounts if needed
// (idempotent), and the owner's own account for each farm reward mint that doesn't have one yet (idempotent);
// decrease_liquidity_v2 of the position's whole liquidity, its fees and farm rewards with it, into the owner's own token
// accounts (rewards: for each reward the pool has set, its vault, the owner's own account for its mint, the mint), with
// minimum amounts that still hold if the price moves by the slippage either way; close_position (the Token-2022
// position NFT is burned and its accounts closed, rent back to the owner); close the wrapped-SOL account back to the
// owner. A close with rewards that doesn't fit in one transaction is split in two: the withdraw (everything above but
// close_position), then close_position alone. Every transaction passes checkCloseTx (netlify/lib/venue-raydium-guard.mjs)
// before it's returned.
const PERSONAL_DISC = [70, 111, 150, 126, 230, 15, 25, 117]; // sha256("account:PersonalPositionState")[0..8]
export const CLOSE_CU_LIMIT = 300_000;  // a withdraw + close is well under this (the deploy's 400k is for a new tick array)

/** What a position holds at a sqrt price (rounded down, as a withdraw pays out). */
const heldAt = (sqrt, sa, sb, L) => LiquidityMathUtil.getAmountsForLiquidity(sqrt, sa, sb, L, false);

/**
 * The owner's positions in one Raydium CLMM coin/SOL pool: every Token-2022 position NFT in the owner's own token
 * accounts whose position record is in this pool (Morph opens positions this way; positions with a classic NFT are left
 * alone). Each with what it holds at today's price and the fees it has earned so far (Raydium's own fee maths).
 * → { venue, pool, p (the pool), solIsA, coin, programA, programB, coinDecimals, coinPriceSol, positions: [{ nftMint,
 *   tickLower, tickUpper, liquidity (BN), held: { a, b } (BN), fees: { a, b } (BN), state (the decoded record) }] }
 */
export async function readRaydiumPositions({ conn, pool, owner }) {
  const poolKey = new PublicKey(pool), ownerKey = new PublicKey(owner);
  const [poolAcc] = await conn.getMultipleAccountsInfo([poolKey]);
  const p = readPoolAccount(poolAcc, pool);
  const solIsA = p.mintA === SOL, solIsB = p.mintB === SOL;
  if (solIsA === solIsB) refuse("Morph only runs on coin/SOL Raydium pools.");
  if (owner === pool || owner === p.vaultA || owner === p.vaultB) refuse("invalid wallet");
  const mints = await ownerNftMints(conn, ownerKey.toBase58());
  const recs = mints.length ? await conn.getMultipleAccountsInfo(mints.map((m) => getPdaPersonalPositionAddress(CLMM_KEY, new PublicKey(m)).publicKey)) : [];
  const found = [];
  recs.forEach((a, i) => {
    const data = a ? Buffer.from(a.data || []) : null;
    const prog = a?.owner?.toBase58 ? a.owner.toBase58() : String(a?.owner || "");
    if (!data || prog !== RAYDIUM_CLMM || data.length < PersonalPositionLayout.span || !PERSONAL_DISC.every((b, j) => data[j] === b)) return;
    const st = PersonalPositionLayout.decode(data);
    if (st.poolId.toBase58() === pool && st.nftMint.toBase58() === mints[i]) found.push(st);
  });
  const arrayOf = (t) => TickArrayUtil.getTickArrayStartIndex(t, p.tickSpacing);
  const starts = [...new Set(found.flatMap((st) => [arrayOf(st.tickLower), arrayOf(st.tickUpper)]))];
  const accs = await conn.getMultipleAccountsInfo([new PublicKey(p.mintA), new PublicKey(p.mintB), ...starts.map((s) => getPdaTickArrayAddress(CLMM_KEY, poolKey, s).publicKey)]);
  const mA = readMint(accs[0], p.mintA, solIsA ? "SOL" : "coin"), mB = readMint(accs[1], p.mintB, solIsB ? "SOL" : "coin");
  if ((solIsA ? mA : mB).program !== PROGRAMS.TOKEN) refuse("unexpected SOL mint program");
  const arrays = new Map(starts.map((s, i) => [s, accs[2 + i]]));
  const tickState = (t) => {
    const a = arrays.get(arrayOf(t));
    const prog = a?.owner?.toBase58 ? a.owner.toBase58() : String(a?.owner || "");
    if (!a || prog !== RAYDIUM_CLMM || Buffer.from(a.data).length < TickArrayLayout.span) throw new VenueRefusal("a position's tick array wasn't found on Solana; try again in a minute");
    // the tick's own index, as the program reads it (the SDK compares against the state's `tick` field)
    return { ...TickArrayLayout.decode(Buffer.from(a.data)).ticks[(t - arrayOf(t)) / p.tickSpacing], tick: t };
  };
  const positions = found.map((st) => {
    const L = new BN(st.liquidity.toString()), sa = TickUtil.getSqrtPriceAtTick(st.tickLower), sb = TickUtil.getSqrtPriceAtTick(st.tickUpper);
    const f = PositionUtils.GetPositionFees(p, st, tickState(st.tickLower), tickState(st.tickUpper));
    const h = heldAt(p.sqrtPriceX64, sa, sb, L);
    return { nftMint: st.nftMint.toBase58(), tickLower: st.tickLower, tickUpper: st.tickUpper, liquidity: L, held: { a: h.amountA, b: h.amountB }, fees: { a: f.tokenFeeAmountA, b: f.tokenFeeAmountB }, state: st };
  });
  const coinDecimals = solIsA ? p.decimalsB : p.decimalsA, priceAB = sqrtX64ToPrice(BigInt(p.sqrtPriceX64.toString()), p.decimalsA, p.decimalsB);
  return { venue: "raydium", pool, p, solIsA, coin: solIsA ? p.mintB : p.mintA, programA: mA.program, programB: mB.program, coinDecimals,
    coinPriceSol: priceAB ? (solIsA ? 1 / priceAB : priceAB) : null, positions };
}

/**
 * Transactions that close the owner's positions in one Raydium pool (all of them, or the NFT mints in `only`), one per
 * position (two when a close with farm rewards doesn't fit in one: `step` "withdraw", then "close"), unsigned. read:
 * readRaydiumPositions's answer (read again when not given). Farm rewards go to the owner's own account for each reward
 * mint (they're not in `expected`).
 * → { venue, pool, mintA, mintB, solIsA, rewardMints, positions: [{ nftMint, tickLower, tickUpper, liquidity, step?,
 *   expected: { solLamports, coinRaw } (today's price, fees included), fees: { solLamports, coinRaw }, min: { solLamports,
 *   coinRaw }, ctx }], txs (base64) }
 */
export async function buildRaydiumClose({ conn, pool, owner, only = null, read = null, priorityMicroLamports = 50_000, slippagePct = DEFAULT_SLIPPAGE_PCT }) {
  const r = read || await readRaydiumPositions({ conn, pool, owner });
  const { p, solIsA } = r;
  // status bits 1 (decrease liquidity) and 2 (collect fees): set, a withdraw would fail on chain
  if ((p.status & 0b110) !== 0) refuse("This Raydium pool has withdrawals turned off right now.");
  // status bit 3 (collect rewards): the withdraw collects them too
  if (p.rewards.length && (p.status & 0b1000) !== 0) refuse("This Raydium pool has reward collection turned off right now.");
  const list = only ? r.positions.filter((x) => only.includes(x.nftMint)) : r.positions;
  if (!list.length) refuse("this wallet has no Morph positions in this pool");
  const ownerKey = new PublicKey(owner);
  const coinProgram = solIsA ? r.programB : r.programA, wsolAta = ata(owner, SOL, PROGRAMS.TOKEN), coinAta = ata(owner, r.coin, coinProgram);
  const ownerA = solIsA ? wsolAta : coinAta, ownerB = solIsA ? coinAta : wsolAta;
  const rw = await readRewards(conn, owner, p.rewards);
  const rewardsCtx = rw.map((x) => ({ mint: x.mint, vault: x.vault, program: x.program }));
  // the owner's reward accounts that don't exist yet (the wrapped-SOL and coin ones are made anyway)
  const made = new Set([wsolAta.toBase58(), coinAta.toBase58()]);
  const rewardAtas = rw.filter((x) => !x.ataExists && !made.has(x.ata.toBase58()) && made.add(x.ata.toBase58()))
    .map((x) => createAssociatedTokenAccountIdempotentInstruction(ownerKey, x.ata, ownerKey, new PublicKey(x.mint), new PublicKey(x.program)));
  const slippageBps = Math.round(Math.min(10, Math.max(0.5, Number(slippagePct) || DEFAULT_SLIPPAGE_PCT)) * 100), s = slippageBps / 10_000;
  const down = Math.ceil(-Math.log(1 - s) / LN_TICK), up = Math.ceil(Math.log(1 + s) / LN_TICK);
  const band = [TickUtil.getSqrtPriceAtTick(Math.max(MIN_TICK, p.tickCurrent - down)), p.sqrtPriceX64, TickUtil.getSqrtPriceAtTick(Math.min(MAX_TICK, p.tickCurrent + 1 + up))];
  const micro = snapPriceDown(Math.min(MAX_PRIORITY_MICRO, Math.max(0, Math.floor(Number(priorityMicroLamports) || 0))));
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const poolInfo = { programId: RAYDIUM_CLMM, id: pool, config: { tickSpacing: p.tickSpacing }, mintA: { address: p.mintA }, mintB: { address: p.mintB } };
  const poolKeys = { vault: { A: p.vaultA, B: p.vaultB }, rewardInfos: rw.map((x) => ({ mint: { address: x.mint }, vault: x.vault })) };
  const positions = [], txs = [];
  const side = (a, b) => ({ solLamports: (solIsA ? a : b).toString(), coinRaw: (solIsA ? b : a).toString() });
  for (const x of list) {
    const sa = TickUtil.getSqrtPriceAtTick(x.tickLower), sb = TickUtil.getSqrtPriceAtTick(x.tickUpper);
    // the least of each token the withdraw pays anywhere in the band (token A is least at the top, B at the bottom)
    const at = band.map((q) => heldAt(q, sa, sb, x.liquidity));
    const minA = at.reduce((m, v) => BN.min(m, v.amountA), at[0].amountA), minB = at.reduce((m, v) => BN.min(m, v.amountB), at[0].amountB);
    const dec = ClmmInstrument.decreaseLiquidityInstructions({ poolInfo, poolKeys, ownerPosition: x.state, ownerInfo: { wallet: ownerKey, tokenAccountA: ownerA, tokenAccountB: ownerB, rewardAccounts: rw.map((y) => y.ata) },
      liquidity: x.liquidity, amountMinA: minA, amountMinB: minB, nft2022: true });
    const cls = ClmmInstrument.closePositionInstructions({ poolInfo, poolKeys, ownerInfo: { wallet: ownerKey }, ownerPosition: x.state, nft2022: true });
    const make = (ixs) => {
      const tx = new Transaction();
      tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: CLOSE_CU_LIMIT }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }), ...ixs);
      tx.feePayer = ownerKey;
      tx.recentBlockhash = blockhash;
      return tx;
    };
    const withdraw = [createAssociatedTokenAccountIdempotentInstruction(ownerKey, wsolAta, ownerKey, NATIVE_MINT, TOKEN_PROGRAM_ID),
      createAssociatedTokenAccountIdempotentInstruction(ownerKey, coinAta, ownerKey, new PublicKey(r.coin), new PublicKey(coinProgram)), ...rewardAtas, ...dec.instructions];
    const closeWsol = createCloseAccountInstruction(wsolAta, ownerKey, ownerKey);
    const one = make([...withdraw, ...cls.instructions, closeWsol]);
    const parts = rw.length && !fits(one) ? [["withdraw", make([...withdraw, closeWsol])], ["close", make(cls.instructions)]] : [[null, one]];
    const ctx = { owner, pool, mintA: p.mintA, mintB: p.mintB, vaultA: p.vaultA, vaultB: p.vaultB, programA: r.programA, programB: r.programB, tickSpacing: p.tickSpacing,
      nftMint: x.nftMint, tickLower: x.tickLower, tickUpper: x.tickUpper, liquidity: BigInt(x.liquidity.toString()), minA: BigInt(minA.toString()), minB: BigInt(minB.toString()),
      ...(rw.length ? { rewards: rewardsCtx } : {}) };
    for (const [step, tx] of parts) {
      const c = step ? { ...ctx, step } : ctx;
      const problems = checkCloseTx(tx, c);
      if (problems.length) throw new Error(`refusing to hand out a transaction that fails the close guard: ${problems.join("; ")}`);
      if (!fits(tx)) throw new Error("transaction too large");
      const zero = side(0, 0), closing = step === "close";
      positions.push({ nftMint: x.nftMint, tickLower: x.tickLower, tickUpper: x.tickUpper, liquidity: x.liquidity.toString(), ...(step ? { step } : {}),
        expected: closing ? zero : side(x.held.a.add(x.fees.a), x.held.b.add(x.fees.b)), fees: closing ? zero : side(x.fees.a, x.fees.b), min: closing ? zero : side(minA, minB), ctx: c });
      txs.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    }
  }
  return { venue: "raydium", pool, mintA: p.mintA, mintB: p.mintB, solIsA, ...(rw.length ? { rewardMints: rw.map((y) => y.mint) } : {}), positions, txs };
}

/** Whether a transaction fits Solana's packet (TX_MAX_BYTES) as it would be signed. */
export function fits(tx) {
  try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= TX_MAX_BYTES; } catch { return false; }
}
