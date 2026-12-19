// Orca Whirlpool deploy builder (roadmap Phase 8 "Atlas"): turns a Morph shape's legs into unsigned transactions that
// open one Orca Whirlpool position per leg, from the owner's own SOL and coin. Library only: the venue-build endpoint
// (/api/venue-build) calls buildOrcaDeploy and hands the transactions to the wallet. Nothing here sends anything.
//
// NOT YET TESTED ON CHAIN. The instruction bytes, account order, addresses and liquidity maths are proven equal to
// Orca's own SDK (@orca-so/whirlpools-sdk 0.22.0, program IDL 0.9.0) by reference vectors in test/venue-orca.test.mjs,
// but a small real-money deploy by the owner comes before any of this is shown to users.
//
// No Orca SDK is bundled: the three Whirlpool instructions are encoded here from Orca's IDL (anchor discriminator
// sha256("global:<name>")[0..8] + borsh arguments), the same way guardian-src/selftest.mjs builds DLMM Pro ones.
//
// One legacy transaction per leg, in this order (fee payer and every paying signer = the owner):
//   compute limit + priority fee (on the listed values, dlmm.mjs CU_LIMITS / CU_PRICES)
//   create (idempotent) the owner's coin and wrapped-SOL token accounts
//   wrap the most SOL this position may take: SOL transfer owner -> owner's WSOL account, SyncNative
//   initialize_dynamic_tick_array (idempotent) for a tick array that doesn't exist yet (what Orca's current SDK does;
//     small rent, not refundable: the tick arrays belong to the pool)
//   open_position_with_token_extensions: the position NFT is a Token-2022 mint (made in the browser via nftMints, or a
//     fresh key partially signed here), minted to the owner's own associated account; no token metadata (so no outside
//     metadata authority is set)
//   increase_liquidity_v2: liquidity from the leg's amounts, token_max = never more than the leg gave of either token
//   close the owner's WSOL account back to the owner (unused SOL comes straight back; this also unwraps any WSOL the
//     owner already held in that account: it returns to them as SOL)
// Before it's handed out, every transaction must pass checkOrcaTx (below, exported so a client can re-check): only
// allowlisted programs, capped compute budget, and every SOL / token movement goes from the owner's own accounts into
// the owner's own position (or back to the owner).
//
// Same arguments and answer as buildRaydiumDeploy (netlify/lib/venue-raydium.mjs), so /api/venue-build and the page
// work unchanged for both venues. Legs: [{ fromOffset, toOffset, sol, coin }] (whole tokens) or [{ fromOffset,
// toOffset, solLamports, coinRaw }] (base units: safe integers, bigints or digit strings), with /api/build's limits
// (1-8 legs, under 70 bins wide, within ±200). Offsets are Meteora bins of `binStep` from today's price, read in the
// coin's price: above 0 holds only the coin, below 0 only SOL, a leg across 0 both. A one-sided leg's range is kept
// wholly on its side of today's tick. When the pool has WSOL as token A (Whirlpool price = coin per SOL) the legs are
// mirrored first. A leg's amounts are the most it may take; never more of either token is moved.
import { createHash } from "node:crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createSyncNativeInstruction } from "@solana/spl-token";
import { decodeWhirlpool, SOL } from "./venues.mjs";
import { shapeToTicks, MIN_TICK, MAX_TICK, MAX_POSITIONS, floorTo } from "./clmm-shape.mjs";
import { HttpError, snapCompute, snapPriceDown } from "./dlmm.mjs";

export const P = Object.freeze({
  WHIRLPOOL: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
  TOKEN: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  TOKEN22: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ATA: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  SYSTEM: "11111111111111111111111111111111",
  CB: "ComputeBudget111111111111111111111111111111",
  MEMO: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
});
/** Orca's fixed NFT metadata update authority: a required (read-only) account of open_position_with_token_extensions. */
export const METADATA_UPDATE_AUTH = "3axbTs2z5GBy6usVbNVoqEgZMng3vZvMnAoX29BFfwhr";
/** The only programs an Orca deploy transaction may call. */
export const ALLOWED_PROGRAMS = Object.freeze([P.CB, P.SYSTEM, P.TOKEN, P.TOKEN22, P.ATA, P.WHIRLPOOL]);
export const TICK_ARRAY_SIZE = 88;
export const FULL_RANGE_ONLY_SPACING = 32768;  // Orca's splash pools (full range only): a shape can't run there
export const CU_LIMIT = 400_000;            // one of dlmm.mjs CU_LIMITS
export const COMPUTE_CAP = 600_000;         // the most a fitted limit may be (/api/venue-build fits to at most this)
export const MAX_PRIORITY_MICRO = 1_000_000; // top of dlmm.mjs CU_PRICES
export const DEFAULT_SLIPPAGE_PCT = 2.5;
export const TX_MAX_BYTES = 1232;
/** Rent for one new (dynamic) tick array, as Orca's program charges it: paid once by whoever opens there first, kept by the pool. */
export const TICK_ARRAY_RENT_LAMPORTS = 1_920_960;
const U64_MAX = (1n << 64n) - 1n, U128_MAX = (1n << 128n) - 1n;

const disc = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
export const DISC = Object.freeze({
  openPositionWithTokenExtensions: disc("open_position_with_token_extensions"),
  initializeDynamicTickArray: disc("initialize_dynamic_tick_array"),
  increaseLiquidityV2: disc("increase_liquidity_v2"),
});
const pk = (k) => (k instanceof PublicKey ? k : new PublicKey(k));
const b58 = (k) => (typeof k === "string" ? k : k?.toBase58?.() ?? null);
/** A refusal the person can act on (the API answers with its status, 400 unless said): as venue-raydium.mjs's VenueRefusal. */
export class VenueRefusal extends HttpError {
  constructor(message, status = 400) { super(status, message); this.refusal = true; }
}
const refuse = (msg, status) => { throw new VenueRefusal(msg, status); };

// ---- Q64.64 maths (ports of Orca's tick_math.rs / token_math.rs and the SDK's liquidity estimate) ------------------
const POS = ["79232123823359799118286999567", "79236085330515764027303304731", "79244008939048815603706035061", "79259858533276714757314932305",
  "79291567232598584799939703904", "79355022692464371645785046466", "79482085999252804386437311141", "79736823300114093921829183326",
  "80248749790819932309965073892", "81282483887344747381513967011", "83390072131320151908154831281", "87770609709833776024991924138",
  "97234110755111693312479820773", "119332217159966728226237229890", "179736315981702064433883588727", "407748233172238350107850275304",
  "2098478828474011932436660412517", "55581415166113811149459800483533", "38992368544603139932233054999993551"].map(BigInt);
const NEG = ["18445821805675392311", "18444899583751176498", "18443055278223354162", "18439367220385604838", "18431993317065449817",
  "18417254355718160513", "18387811781193591352", "18329067761203520168", "18212142134806087854", "17980523815641551639",
  "17526086738831147013", "16651378430235024244", "15030750278693429944", "12247334978882834399", "8131365268884726200",
  "3584323654723342297", "696457651847595233", "26294789957452057", "37481735321082"].map(BigInt);
/** sqrt(1.0001^tick) as Q64.64, bit-exact with Orca's sqrt_price_from_tick_index. */
export function tickToSqrtPriceX64(tick) {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error("tick out of range");
  if (tick > 0) {
    let r = tick & 1 ? POS[0] : 79228162514264337593543950336n;
    for (let i = 1; i < POS.length; i++) if (tick & (1 << i)) r = (r * POS[i]) >> 96n;
    return r >> 32n;
  }
  const t = Math.abs(tick);
  let r = t & 1 ? NEG[0] : 18446744073709551616n;
  for (let i = 1; i < NEG.length; i++) if (t & (1 << i)) r = (r * NEG[i]) >> 64n;
  return r;
}
const order = (a, b) => (a < b ? [a, b] : [b, a]);
/** Token A between two sqrt prices for a liquidity (Orca's get_amount_delta_a). */
export function amountDeltaA(s0, s1, liquidity, roundUp) {
  const [lo, hi] = order(s0, s1), num = (liquidity * (hi - lo)) << 64n, den = lo * hi;
  const q = num / den, v = roundUp && num % den !== 0n ? q + 1n : q;
  if (v > U64_MAX) throw new Error("token amount above u64");
  return v;
}
/** Token B between two sqrt prices for a liquidity (Orca's get_amount_delta_b). */
export function amountDeltaB(s0, s1, liquidity, roundUp) {
  const [lo, hi] = order(s0, s1);
  if (liquidity === 0n || hi === lo) return 0n;
  const p = liquidity * (hi - lo);
  if (p > U128_MAX) throw new Error("token amount overflow");
  const v = (p >> 64n) + (roundUp && (p & U64_MAX) > 0n ? 1n : 0n);
  if (v > U64_MAX) throw new Error("token amount above u64");
  return v;
}
const liqForA = (s0, s1, amount) => { const [lo, hi] = order(s0, s1); return hi === lo ? null : ((amount * hi * lo) >> 64n) / (hi - lo); };
const liqForB = (s0, s1, amount) => { const [lo, hi] = order(s0, s1); return hi === lo ? null : (amount << 64n) / (hi - lo); };
/** Most liquidity the amounts pay for at sqrtPrice (as the SDK's PoolUtil.estimateMaxLiquidityFromTokenAmounts). */
export function maxLiquidity(sqrtPrice, tickLower, tickUpper, amountA, amountB) {
  const lo = tickToSqrtPriceX64(tickLower), hi = tickToSqrtPriceX64(tickUpper);
  if (sqrtPrice >= hi) return liqForB(hi, lo, amountB);
  if (sqrtPrice < lo) return liqForA(lo, hi, amountA);
  const a = liqForA(sqrtPrice, hi, amountA), b = liqForB(sqrtPrice, lo, amountB);
  return a == null ? b : b == null ? a : a < b ? a : b;
}
/** What increase_liquidity takes for `liquidity` (rounded up, as on chain: it compares the pool's current tick). */
export function depositFor(liquidity, { tickCurrent, sqrtPrice, tickLower, tickUpper }) {
  const lo = tickToSqrtPriceX64(tickLower), hi = tickToSqrtPriceX64(tickUpper);
  if (tickCurrent < tickLower) return { a: amountDeltaA(lo, hi, liquidity, true), b: 0n };
  if (tickCurrent < tickUpper) return { a: amountDeltaA(sqrtPrice, hi, liquidity, true), b: amountDeltaB(lo, sqrtPrice, liquidity, true) };
  return { a: 0n, b: amountDeltaB(lo, hi, liquidity, true) };
}
/** First tick of the tick array holding `tick` (88 ticks of `tickSpacing` per array; floor, also for negative ticks). */
export const tickArrayStart = (tick, tickSpacing) => Math.floor(tick / tickSpacing / TICK_ARRAY_SIZE) * tickSpacing * TICK_ARRAY_SIZE || 0;

// ---- addresses ------------------------------------------------------------------------------------------------------
const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, pk(program))[0];
export const positionPda = (positionMint) => pda([Buffer.from("position"), pk(positionMint).toBuffer()], P.WHIRLPOOL);
export const tickArrayPda = (pool, start) => pda([Buffer.from("tick_array"), pk(pool).toBuffer(), Buffer.from(String(start))], P.WHIRLPOOL);
export const ataOf = (owner, mint, tokenProgram) => pda([pk(owner).toBuffer(), pk(tokenProgram).toBuffer(), pk(mint).toBuffer()], P.ATA);

// ---- the three Whirlpool instructions (account order and arguments from Orca's IDL) ------------------------------------
const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: pk(pubkey), isSigner, isWritable });
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const u128 = (v) => Buffer.concat([u64(BigInt(v) & U64_MAX), u64(BigInt(v) >> 64n)]);
/** open_position_with_token_extensions(tick_lower_index, tick_upper_index, with_token_metadata_extension = false). */
export function openPositionIx({ owner, pool, positionMint, tickLower, tickUpper }) {
  return new TransactionInstruction({
    programId: pk(P.WHIRLPOOL),
    keys: [meta(owner, true, true), meta(owner), meta(positionPda(positionMint), true), meta(positionMint, true, true),
      meta(ataOf(owner, positionMint, P.TOKEN22), true), meta(pool), meta(P.TOKEN22), meta(P.SYSTEM), meta(P.ATA), meta(METADATA_UPDATE_AUTH)],
    data: Buffer.concat([DISC.openPositionWithTokenExtensions, i32(tickLower), i32(tickUpper), Buffer.from([0])]),
  });
}
/** initialize_dynamic_tick_array(start_tick_index, idempotent = true). */
export function initTickArrayIx({ owner, pool, start }) {
  return new TransactionInstruction({
    programId: pk(P.WHIRLPOOL),
    keys: [meta(pool), meta(owner, true, true), meta(tickArrayPda(pool, start), true), meta(P.SYSTEM)],
    data: Buffer.concat([DISC.initializeDynamicTickArray, i32(start), Buffer.from([1])]),
  });
}
/** increase_liquidity_v2(liquidity_amount, token_max_a, token_max_b, remaining_accounts_info = None). */
export function increaseLiquidityIx({ owner, pool, positionMint, w, programA, programB, liquidity, maxA, maxB, tickLower, tickUpper }) {
  return new TransactionInstruction({
    programId: pk(P.WHIRLPOOL),
    keys: [meta(pool, true), meta(programA), meta(programB), meta(P.MEMO), meta(owner, false, true), meta(positionPda(positionMint), true),
      meta(ataOf(owner, positionMint, P.TOKEN22)), meta(w.mintA), meta(w.mintB), meta(ataOf(owner, w.mintA, programA), true),
      meta(ataOf(owner, w.mintB, programB), true), meta(w.vaultA, true), meta(w.vaultB, true),
      meta(tickArrayPda(pool, tickArrayStart(tickLower, w.tickSpacing)), true), meta(tickArrayPda(pool, tickArrayStart(tickUpper, w.tickSpacing)), true)],
    data: Buffer.concat([DISC.increaseLiquidityV2, u128(liquidity), u64(maxA), u64(maxB), Buffer.from([0])]),
  });
}

// ---- the safety invariant ---------------------------------------------------------------------------------------------
/**
 * null if `tx` (a legacy web3.js Transaction) only moves the owner's own SOL and tokens into the owner's own position or
 * back to the owner, else the reason it doesn't. ctx: { owner, pool, mintA, mintB, vaultA, vaultB, programA, programB,
 * tickSpacing, maxA?, maxB? } (maxA / maxB: the most this position may take of each token; the builder passes them).
 * Exactly one position is opened and funded once; tick arrays are made only for that position's two ends; one compute
 * limit (at most COMPUTE_CAP) and one priority fee (at most MAX_PRIORITY_MICRO). Runs on every transaction
 * buildOrcaDeploy returns, and in the tests.
 */
export function checkOrcaTx(tx, { owner, pool, mintA, mintB, vaultA, vaultB, programA, programB, tickSpacing, maxA = null, maxB = null }) {
  owner = b58(owner); pool = b58(pool); mintA = b58(mintA); mintB = b58(mintB); vaultA = b58(vaultA); vaultB = b58(vaultB); programA = b58(programA); programB = b58(programB);
  if (b58(tx.feePayer) !== owner) return "not paid by the owner";
  const wsolProg = mintA === SOL ? programA : programB;
  const myWsol = ataOf(owner, SOL, wsolProg).toBase58();
  const myAta = { [mintA]: ataOf(owner, mintA, programA).toBase58(), [mintB]: ataOf(owner, mintB, programB).toBase58() };
  const opens = [], increases = [], inits = [], cb = { 2: 0, 3: 0 };
  for (const [i, ix] of tx.instructions.entries()) {
    const pid = ix.programId.toBase58(), d = Buffer.from(ix.data), k = ix.keys.map((x) => x.pubkey.toBase58()), where = `instruction ${i + 1}`;
    if (!ALLOWED_PROGRAMS.includes(pid)) return `${where}: program ${pid} is not allowed`;
    for (const [j, m] of ix.keys.entries()) {
      if (!m.isSigner) continue;
      const isMint = pid === P.WHIRLPOOL && d.subarray(0, 8).equals(DISC.openPositionWithTokenExtensions) && j === 3;
      if (k[j] !== owner && !isMint) return `${where}: signed by someone other than the owner`;
    }
    if (pid === P.CB) {
      if (d[0] === 2 && d.length === 5) { if (d.readUInt32LE(1) > COMPUTE_CAP) return `${where}: compute limit too high`; }
      else if (d[0] === 3 && d.length === 9) { if (d.readBigUInt64LE(1) > BigInt(MAX_PRIORITY_MICRO)) return `${where}: priority fee too high`; }
      else return `${where}: unexpected compute-budget instruction`;
      if (++cb[d[0]] > 1) return `${where}: a second compute-budget ${d[0] === 2 ? "limit" : "price"}`;
      continue;
    }
    if (pid === P.SYSTEM) {
      if (d.length !== 12 || d.readUInt32LE(0) !== 2 || k[0] !== owner || k[1] !== myWsol) return `${where}: SOL would go somewhere other than the owner's own wrapped-SOL account`;
      continue;
    }
    if (pid === P.TOKEN || pid === P.TOKEN22) {
      if (d[0] === 17 && d.length === 1 && k[0] === myWsol) continue; // SyncNative on the owner's WSOL account
      if (d[0] === 9 && d.length === 1 && k[0] === myWsol && k[1] === owner && k[2] === owner) continue; // close it back to the owner
      return `${where}: token instruction ${d[0]} is not allowed (transfers, approvals and authority changes are refused)`;
    }
    if (pid === P.ATA) {
      const ok = (d.length === 0 || (d.length === 1 && (d[0] === 0 || d[0] === 1))) && k[0] === owner && k[2] === owner && [mintA, mintB].includes(k[3]) &&
        [P.TOKEN, P.TOKEN22].includes(k[5]) && k[1] === ataOf(owner, k[3], k[5]).toBase58();
      if (!ok) return `${where}: token account for someone else`;
      continue;
    }
    // Whirlpool
    const tag = d.subarray(0, 8);
    if (tag.equals(DISC.openPositionWithTokenExtensions)) {
      const mint = k[3];
      const ok = d.length === 17 && k.length === 10 && k[0] === owner && k[1] === owner && k[2] === positionPda(mint).toBase58() && ix.keys[3].isSigner &&
        k[4] === ataOf(owner, mint, P.TOKEN22).toBase58() && k[5] === pool && k[6] === P.TOKEN22 && k[7] === P.SYSTEM && k[8] === P.ATA &&
        k[9] === METADATA_UPDATE_AUTH && d[16] === 0;
      if (!ok) return `${where}: the position (or its NFT) would not be the owner's`;
      opens.push({ mint, tickLower: d.readInt32LE(8), tickUpper: d.readInt32LE(12) });
      continue;
    }
    if (tag.equals(DISC.initializeDynamicTickArray)) {
      if (d.length !== 13 || k.length !== 4 || k[0] !== pool || k[1] !== owner || k[2] !== tickArrayPda(pool, d.readInt32LE(8)).toBase58() || k[3] !== P.SYSTEM) return `${where}: unexpected tick array`;
      inits.push(d.readInt32LE(8));
      continue;
    }
    if (tag.equals(DISC.increaseLiquidityV2)) {
      if (!(d.length === 41 && d[40] === 0 && k.length === 15)) return `${where}: unexpected liquidity instruction`;
      const ok = k[0] === pool && k[1] === programA && k[2] === programB && k[3] === P.MEMO && k[4] === owner && k[7] === mintA && k[8] === mintB &&
        k[9] === myAta[mintA] && k[10] === myAta[mintB] && k[11] === vaultA && k[12] === vaultB;
      if (!ok) return `${where}: liquidity would come from, or go to, an account that isn't the owner's own position`;
      const maxTa = d.readBigUInt64LE(24), maxTb = d.readBigUInt64LE(32);
      if ((maxA != null && maxTa > BigInt(maxA)) || (maxB != null && maxTb > BigInt(maxB))) return `${where}: would take more than this position may`;
      increases.push({ position: k[5], nftAccount: k[6], lower: k[13], upper: k[14] });
      continue;
    }
    return `${where}: Whirlpool instruction not allowed`;
  }
  // exactly one position, funded once, into itself; tick arrays only for its two ends, each at most once
  if (opens.length !== 1 || increases.length !== 1) return "must open exactly one position and fund it once";
  const [o] = opens, [inc] = increases;
  const ends = [tickArrayStart(o.tickLower, tickSpacing), tickArrayStart(o.tickUpper, tickSpacing)];
  if (inc.position !== positionPda(o.mint).toBase58() || inc.nftAccount !== ataOf(owner, o.mint, P.TOKEN22).toBase58() ||
    inc.lower !== tickArrayPda(pool, ends[0]).toBase58() || inc.upper !== tickArrayPda(pool, ends[1]).toBase58()) return "liquidity would go to a position other than the one opened";
  if (inits.length > 2 || new Set(inits).size !== inits.length || inits.some((s) => !ends.includes(s))) return "tick arrays other than the position's own two ends";
  return null;
}

// ---- reading ------------------------------------------------------------------------------------------------------------
const normAcc = (a) => (a ? { owner: b58(a.owner), data: Buffer.isBuffer(a.data) ? a.data : Array.isArray(a.data) ? Buffer.from(a.data[0], a.data[1] || "base64") : Buffer.from(a.data || []) } : null);
/** Token-2022 extension types in a mint account (TLV after the 165-byte base + account type). */
export function mintExtensions(data) {
  const out = [];
  if (!data || data.length <= 166 || data[165] !== 1) return out;
  for (let o = 166; o + 4 <= data.length;) {
    const type = data.readUInt16LE(o), len = data.readUInt16LE(o + 2);
    if (type === 0 && len === 0) break;
    out.push(type); o += 4 + len;
  }
  return out;
}
const EXT_REFUSED = { 1: "a transfer fee", 14: "a transfer hook" };
const isUInt = (v) => typeof v === "bigint" ? v >= 0n : (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) || (typeof v === "string" && /^\d{1,20}$/.test(v));
/** Whole tokens -> base units, rounded down (never more than asked). As venue-raydium.mjs's toRaw. */
function uiToRaw(v, decimals) {
  if (!(typeof v === "number" && Number.isFinite(v) && v >= 0)) refuse("invalid leg amount");
  const x = v * 10 ** decimals;
  if (x > Number.MAX_SAFE_INTEGER) refuse("amount too large; send it in base units (solLamports / coinRaw)");
  return BigInt(Math.floor(x));
}
/** Legs checked as /api/build (and venue-raydium.mjs's readLegs) does; amounts read later, once decimals are known. */
function checkLegs(legs) {
  if (!Array.isArray(legs) || !legs.length || legs.length > MAX_POSITIONS) refuse(`1–${MAX_POSITIONS} legs required`);
  return legs.map((l) => {
    const okOffsets = l && Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset &&
      l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200;
    if (!okOffsets) refuse("invalid leg");
    const raw = l.solLamports != null || l.coinRaw != null, ui = l.sol != null || l.coin != null;
    if (raw && ui) refuse("invalid leg: send sol / coin or solLamports / coinRaw, not both");
    if (raw && ((l.solLamports != null && !isUInt(l.solLamports)) || (l.coinRaw != null && !isUInt(l.coinRaw)))) refuse("invalid leg amount");
    if (!raw && ((l.sol != null && !(typeof l.sol === "number" && Number.isFinite(l.sol) && l.sol >= 0)) || (l.coin != null && !(typeof l.coin === "number" && Number.isFinite(l.coin) && l.coin >= 0)))) refuse("invalid leg amount");
    return l;
  });
}
function legAmounts(l, coinDecimals) {
  const raw = l.solLamports != null || l.coinRaw != null;
  const sol = raw ? BigInt(l.solLamports ?? 0) : uiToRaw(l.sol ?? 0, 9), coin = raw ? BigInt(l.coinRaw ?? 0) : uiToRaw(l.coin ?? 0, coinDecimals);
  if (sol > U64_MAX || coin > U64_MAX) refuse("invalid leg amount");
  return { sol, coin };
}
/** Which side a leg holds, read in the coin's price: "coin" above today's price, "sol" below, "both" across it. */
export const legSide = (l) => (l.fromOffset > 0 ? "coin" : l.toOffset < 0 ? "sol" : "both");
/** How far a range reaches from today's price, as moves in the coin's price in % (as venue-raydium.mjs's coinRangePct). */
export function coinRangePct({ tickLower, tickUpper }, tickCurrent, solIsA) {
  const pct = (t) => Math.round((1.0001 ** (t - tickCurrent) - 1) * 10_000) / 100;
  const inv = (t) => Math.round((1.0001 ** (tickCurrent - t) - 1) * 10_000) / 100;
  return solIsA ? { lowPct: inv(tickUpper), highPct: inv(tickLower) } : { lowPct: pct(tickLower), highPct: pct(tickUpper) };
}
const LN_TICK = Math.log(1.0001);

/**
 * Unsigned-by-the-owner transactions that open a Morph shape as Orca Whirlpool positions. Same arguments and answer as
 * buildRaydiumDeploy. conn: anything with getMultipleAccountsInfo(PublicKey[]) and getLatestBlockhash() (a web3.js
 * Connection, or the tests' fake chain). pool, owner, coin (optional: the pool must then be this coin against SOL):
 * base58 or PublicKey. legs: see the top of this file. binStep: the shape's Meteora bin step. priorityMicroLamports:
 * snapped down onto the listed fees (default 50,000). slippagePct: how far (in %) the price may move before an in-range
 * position's deposit would need more than given (it then fails instead); default 2.5, at most 10. nftMints (optional,
 * by leg index): position NFT mints made in the browser, then nothing is signed here. fit(conn, tx) (optional): fits
 * the compute limit to a test-run (/api/venue-build passes fitCompute capped at COMPUTE_CAP). newMint: tests only.
 * → { venue, pool, mintA, mintB, coin, tickSpacing, tickCurrent, solIsA, decimals, tickArrayRentLamports, positions,
 *   txs (base64), legIndex, notes }. positions[i]: { tickLower, tickUpper, side, liquidity, solLamports, coinRaw (the
 *   most it may take), expected: { solLamports, coinRaw } (what it takes at today's price), nftMint, signedHere,
 *   newTickArrays, lowPct, highPct, position }. Throws a VenueRefusal (status 400 unless said) with a plain reason.
 */
export async function buildOrcaDeploy({ conn, pool, owner, legs, binStep, coin = null, coinMint = null, priorityMicroLamports = 50_000,
  slippagePct = DEFAULT_SLIPPAGE_PCT, nftMints = null, fit = null, newMint = () => Keypair.generate() }) {
  let poolKey, ownerKey, wantCoin = null;
  try { poolKey = pk(pool); ownerKey = pk(owner); const c = coin ?? coinMint; wantCoin = c ? b58(pk(c)) : null; } catch { refuse("invalid pool, wallet or coin address"); }
  pool = poolKey.toBase58(); owner = ownerKey.toBase58();
  if (!(Number.isInteger(binStep) && binStep >= 1 && binStep <= 1000)) refuse("bad bin step");
  checkLegs(legs);
  const read = async (keys) => ((await conn.getMultipleAccountsInfo(keys.map(pk), "confirmed")) || []).map(normAcc);

  // the pool: owned by the Whirlpool program, a readable Whirlpool, coin/SOL
  const [poolAcc] = await read([pool]);
  if (!poolAcc) refuse("pool not found on Solana", 404);
  if (poolAcc.owner !== P.WHIRLPOOL) refuse("not an Orca Whirlpool (its account isn't owned by Orca's Whirlpool program)");
  const w = decodeWhirlpool(poolAcc.data);
  if (!w) refuse("not an Orca Whirlpool account");
  const { mintA, mintB, tickSpacing, tickCurrent, sqrtPriceX64: sqrtPrice } = w;
  if (mintA !== SOL && mintB !== SOL) refuse("Morph only deploys on coin/SOL Orca pools for now (this pool's other token isn't SOL).");
  if (mintA === SOL && mintB === SOL) refuse("not a coin/SOL pool");
  const solIsA = mintA === SOL, coinM = solIsA ? mintB : mintA;
  if (wantCoin && wantCoin !== coinM) refuse("this pool isn't for that coin");
  if (owner === pool || owner === w.vaultA || owner === w.vaultB) refuse("invalid wallet");
  if (tickSpacing >= FULL_RANGE_ONLY_SPACING) refuse("this is a full-range-only Orca pool (splash pool): a shape can't run there");
  if (!(sqrtPrice > 0n) || tickCurrent <= MIN_TICK || tickCurrent >= MAX_TICK) refuse("the Whirlpool's price is out of range");

  // shape -> tick ranges (mirrored when SOL is token A); a one-sided leg stays wholly on its side of today's tick
  // (Orca: a range above the price holds only token A, below only token B)
  const poolLegs = legs.map((l) => (solIsA ? { fromOffset: -l.toOffset, toOffset: -l.fromOffset } : { fromOffset: l.fromOffset, toOffset: l.toOffset }));
  let snapped;
  try { snapped = shapeToTicks(poolLegs, { binStep, tickSpacing, tickCurrent }); } catch (e) { refuse(String(e?.message || e)); }
  const lo = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing, hi = floorTo(MAX_TICK, tickSpacing), base = floorTo(tickCurrent, tickSpacing);
  const ranges = snapped.map((r, i) => {
    const side = legSide(legs[i]), token = side === "both" ? "both" : (side === "coin") !== solIsA ? "A" : "B";
    let { tickLower, tickUpper } = r;
    if (token === "A") { const min = base + tickSpacing; if (tickLower < min) tickLower = min; if (tickUpper <= tickLower) tickUpper = tickLower + tickSpacing; }
    if (token === "B") { const max = base; if (tickUpper > max) tickUpper = max; if (tickLower >= tickUpper) tickLower = tickUpper - tickSpacing; }
    if (tickLower < lo || tickUpper > hi || tickLower >= tickUpper) refuse(`leg ${i + 1} reaches past this pool's price limits`);
    return { side, tickLower, tickUpper };
  });

  // mints (decimals, token programs, unsupported extensions) and which tick arrays exist, in one read
  const starts = [...new Set(ranges.flatMap((r) => [tickArrayStart(r.tickLower, tickSpacing), tickArrayStart(r.tickUpper, tickSpacing)]))];
  const accs = await read([mintA, mintB, ...starts.map((s) => tickArrayPda(pool, s).toBase58())]);
  const readMint = (acc, what) => {
    if (!acc) refuse(`the pool's ${what} mint wasn't found`);
    if (![P.TOKEN, P.TOKEN22].includes(acc.owner)) refuse(`the pool's ${what} isn't an SPL token`);
    if (acc.data.length < 82) refuse(`couldn't read the pool's ${what} mint`);
    if (acc.owner === P.TOKEN22) for (const t of mintExtensions(acc.data)) if (EXT_REFUSED[t]) refuse(`This Token-2022 coin has ${EXT_REFUSED[t]}; Morph doesn't deploy such coins on Orca.`);
    return { program: acc.owner, decimals: acc.data[44] };
  };
  const mA = readMint(accs[0], solIsA ? "SOL" : "coin"), mB = readMint(accs[1], solIsA ? "coin" : "SOL");
  const programA = mA.program, programB = mB.program, coinDecimals = solIsA ? mB.decimals : mA.decimals;
  if ((solIsA ? programA : programB) !== P.TOKEN) refuse("unexpected SOL mint program");
  const exists = new Set(starts.filter((s, j) => accs[2 + j]?.owner === P.WHIRLPOOL));

  const amounts = legs.map((l) => legAmounts(l, coinDecimals));
  if (!amounts.some((a) => a.sol > 0n || a.coin > 0n)) refuse("nothing to deposit: every leg is zero");
  const notes = [];
  if (legs.some((l, i) => (legSide(l) === "coin" && amounts[i].sol > 0n) || (legSide(l) === "sol" && amounts[i].coin > 0n))) notes.push("Legs above today's price use only their coin and legs below only their SOL; the other side of those legs stays in your wallet.");
  // the in-range band, in whole ticks around today's tick (sqrtPrice lies in [tick, tick + 1)), so a move of slippagePct
  // either way still fits: token A is dearest at the lowest price, token B at the highest
  const slip = Math.min(10, Math.max(0, Number.isFinite(Number(slippagePct)) ? Number(slippagePct) : DEFAULT_SLIPPAGE_PCT)) / 100;
  const up = slip > 0 ? Math.ceil(Math.log(1 + slip) / LN_TICK) : 0, down = slip > 0 ? Math.ceil(-Math.log(1 - slip) / LN_TICK) : 0;
  const plan = [];
  for (const [i, r] of ranges.entries()) {
    const solMax = r.side === "coin" ? 0n : amounts[i].sol, coinMax = r.side === "sol" ? 0n : amounts[i].coin;
    if (solMax === 0n && coinMax === 0n) continue;
    const a = solIsA ? solMax : coinMax, b = solIsA ? coinMax : solMax;
    const { tickLower, tickUpper } = r;
    let liquidity, dep;
    try {
      const sLo = tickToSqrtPriceX64(tickLower), sHi = tickToSqrtPriceX64(tickUpper);
      if (tickCurrent < tickLower) liquidity = liqForA(sLo, sHi, a);
      else if (tickCurrent >= tickUpper) liquidity = liqForB(sLo, sHi, b);
      else {
        const sMin0 = slip > 0 ? tickToSqrtPriceX64(Math.max(MIN_TICK, tickCurrent - down)) : sqrtPrice;
        const sMax0 = slip > 0 ? tickToSqrtPriceX64(Math.min(MAX_TICK, tickCurrent + 1 + up)) : sqrtPrice;
        const sMin = sMin0 < sLo ? sLo : sMin0, sMax = sMax0 > sHi ? sHi : sMax0;
        const la = liqForA(sMin, sHi, a), lb = liqForB(sLo, sMax, b);
        liquidity = la == null ? lb : lb == null ? la : la < lb ? la : lb;
      }
      if (liquidity > U128_MAX) refuse(`leg ${i + 1}: amounts too large for its range`);
      dep = liquidity > 0n ? depositFor(liquidity, { tickCurrent, sqrtPrice, tickLower, tickUpper }) : null;
    } catch (e) {
      if (e?.refusal) throw e;
      refuse(`leg ${i + 1}: amounts too large for its range`);
    }
    if (!liquidity || liquidity <= 0n) { notes.push(`Leg ${i + 1} is too small (or one-sided where both tokens are needed), so it's left out.`); continue; }
    const maxA = solIsA ? solMax : coinMax, maxB = solIsA ? coinMax : solMax;
    if (dep.a > maxA || dep.b > maxB) throw new Error("internal: a deposit would take more than the leg gave"); // never expected
    plan.push({ leg: i, side: r.side, tickLower, tickUpper, liquidity, maxA, maxB, dep, solMax, coinMax });
  }
  if (!plan.length) refuse("nothing to deposit: every leg is too small for a position");

  const micro = snapPriceDown(Math.min(MAX_PRIORITY_MICRO, Math.max(0, Math.floor(Number(priorityMicroLamports) || 0))));
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const wsolProg = solIsA ? programA : programB, myWsol = ataOf(owner, SOL, wsolProg);
  const given = Array.isArray(nftMints) ? nftMints : null;
  const seenArrays = new Set();
  const positions = [], txs = [], legIndex = [];
  for (const p of plan) {
    // the position NFT's mint: from the browser (the wallet then signs first) or a fresh key that signs here
    let mintKp = null, positionMint;
    if (given?.[p.leg]) { try { positionMint = pk(given[p.leg]); } catch { refuse("invalid position NFT key"); } }
    else { mintKp = newMint(); positionMint = mintKp.publicKey; }
    if (positionMint.equals(ownerKey) || positionMint.equals(poolKey)) refuse("invalid position NFT key");
    const sLower = tickArrayStart(p.tickLower, tickSpacing), sUpper = tickArrayStart(p.tickUpper, tickSpacing);
    const tx = new Transaction();
    tx.feePayer = ownerKey; tx.recentBlockhash = blockhash;
    tx.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: CU_LIMIT }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: micro }),
      createAssociatedTokenAccountIdempotentInstruction(ownerKey, ataOf(owner, mintA, programA), ownerKey, pk(mintA), pk(programA)),
      createAssociatedTokenAccountIdempotentInstruction(ownerKey, ataOf(owner, mintB, programB), ownerKey, pk(mintB), pk(programB)),
    );
    if (p.solMax > 0n) tx.add(SystemProgram.transfer({ fromPubkey: ownerKey, toPubkey: myWsol, lamports: p.solMax }), createSyncNativeInstruction(myWsol, pk(wsolProg)));
    // idempotent, so two of this deploy's transactions that both start a new tick array can land in any order
    if (!exists.has(sLower)) tx.add(initTickArrayIx({ owner, pool, start: sLower }));
    if (sUpper !== sLower && !exists.has(sUpper)) tx.add(initTickArrayIx({ owner, pool, start: sUpper }));
    tx.add(
      openPositionIx({ owner, pool, positionMint, tickLower: p.tickLower, tickUpper: p.tickUpper }),
      increaseLiquidityIx({ owner, pool, positionMint, w, programA, programB, liquidity: p.liquidity, maxA: p.maxA, maxB: p.maxB, tickLower: p.tickLower, tickUpper: p.tickUpper }),
      // unused SOL comes back; any WSOL the owner already held in this account is unwrapped too (it returns to them as SOL)
      createCloseAccountInstruction(myWsol, ownerKey, ownerKey, [], pk(wsolProg)),
    );
    if (fit) await fit(conn, tx); // compute limit from a test-run (as /api/build), else the fixed limit
    snapCompute(tx);              // onto the listed limits and fees
    const ctx = { owner, pool, mintA, mintB, vaultA: w.vaultA, vaultB: w.vaultB, programA, programB, tickSpacing, maxA: p.maxA, maxB: p.maxB };
    const bad = checkOrcaTx(tx, ctx);
    if (bad) throw new Error(`refusing to hand out an Orca transaction that fails its own safety check: ${bad}`);
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    if (bytes.length > TX_MAX_BYTES) throw new Error(`transaction too large (${bytes.length} bytes)`);
    if (mintKp) tx.partialSign(mintKp); // then the owner's signature is the only one missing
    const newArrays = [sLower, sUpper].filter((s, k, arr) => arr.indexOf(s) === k && !exists.has(s) && !seenArrays.has(s));
    newArrays.forEach((s) => seenArrays.add(s));
    txs.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    legIndex.push(p.leg);
    positions.push({
      tickLower: p.tickLower, tickUpper: p.tickUpper, side: p.side, liquidity: p.liquidity.toString(),
      solLamports: p.solMax.toString(), coinRaw: p.coinMax.toString(), // the most this position may take
      expected: { solLamports: (solIsA ? p.dep.a : p.dep.b).toString(), coinRaw: (solIsA ? p.dep.b : p.dep.a).toString() }, // at today's price
      nftMint: positionMint.toBase58(), signedHere: !!mintKp, newTickArrays: newArrays.length, ...coinRangePct(p, tickCurrent, solIsA),
      position: positionPda(positionMint).toBase58(),
    });
  }
  if (seenArrays.size) notes.push(`${seenArrays.size} of the price ranges ${seenArrays.size === 1 ? "is" : "are"} new on this pool, so ${seenArrays.size === 1 ? "a tick array is" : `${seenArrays.size} tick arrays are`} created for ${seenArrays.size === 1 ? "it" : "them"} (about ${(seenArrays.size * TICK_ARRAY_RENT_LAMPORTS / 1e9).toFixed(4)} SOL in rent, paid by you and kept by the pool, not returned when you close).`);
  notes.push("Each position also pays a little rent for its own accounts (its NFT and record); most of it comes back when the position is closed.");
  notes.push("Not yet tested on chain: try it with a small amount first.");
  return {
    venue: "orca", pool, mintA, mintB, coin: coinM, tickSpacing, tickCurrent, solIsA,
    decimals: { sol: 9, coin: coinDecimals }, tickArrayRentLamports: String(seenArrays.size * TICK_ARRAY_RENT_LAMPORTS),
    positions, txs, legIndex, notes,
  };
}
