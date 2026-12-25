// Morph Liquidity, our own launchpad: coins launch and trade on Morph's bonding curve, on Meteora's Dynamic Bonding Curve
// program. This file builds each launch from its creator's terms (morphterms.mjs), reads coins, and builds unsigned
// transactions. Nothing here signs with a wallet or sends.
import "./shim.mjs";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import {
  DynamicBondingCurveClient, buildCurveWithMarketCap, deriveDbcPoolAddress, deriveDammV2PoolAddress,
  ActivationType, BaseFeeMode, CollectFeeMode, DammV2DynamicFeeMode, MigratedCollectFeeMode, MigrationFeeOption, MigrationOption,
  SwapMode, TokenAuthorityOption, TokenDecimal, TokenType,
} from "@meteora-ag/dynamic-bonding-curve-sdk";
import { createProgram, deriveLbPairWithPresetParamWithIndexKey, DLMM, HttpError, LBCLMM_PROGRAM_IDS } from "./dlmm.mjs";
import { TEST_KEY, TEST_MIN_RAISE, TEST_WALLETS } from "./morphtest.mjs";
import { BOUNDS, checkConfig, FIXED, GRAD_PDA, GRAD_PROGRAM, LOCK_POOL, PAD_READY, paysLock, readTerms, SUPPLY, TERMS, TEST_COINS } from "./morphterms.mjs";

export const DBC = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
export const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const ENDING = "morph", DECIMALS = 6, MAX_BUY = 50;
/** The config a coin with these terms launches on: the creator's choices, and what is the same for every coin. */
export function curveConfig(t = TERMS) {
  return buildCurveWithMarketCap({
    token: { tokenType: TokenType.SPLToken, tokenBaseDecimal: TokenDecimal.SIX, tokenQuoteDecimal: TokenDecimal.NINE, tokenAuthorityOption: TokenAuthorityOption.Immutable, totalTokenSupply: SUPPLY, leftover: 0 },
    fee: {
      baseFeeParams: { baseFeeMode: BaseFeeMode.FeeSchedulerLinear, feeSchedulerParam: { startingFeeBps: t.openFeeBps, endingFeeBps: t.feeBps, numberOfPeriod: t.openSec, totalDuration: t.openSec } },
      dynamicFeeEnabled: false, collectFeeMode: CollectFeeMode.QuoteToken, creatorTradingFeePercentage: FIXED.creatorPct, poolCreationFee: 0, enableFirstSwapWithMinFee: true,
    },
    migration: {
      migrationOption: MigrationOption.MET_DAMM_V2, migrationFeeOption: MigrationFeeOption.Customizable, migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
      migratedPoolFee: { collectFeeMode: MigratedCollectFeeMode.QuoteToken, dynamicFee: DammV2DynamicFeeMode.Disabled, poolFeeBps: FIXED.poolFeeBps },
    },
    liquidityDistribution: { partnerLiquidityPercentage: FIXED.evoPct, partnerPermanentLockedLiquidityPercentage: 100 - FIXED.evoPct, creatorLiquidityPercentage: 0, creatorPermanentLockedLiquidityPercentage: 0 },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: ActivationType.Timestamp, initialMarketCap: t.startCapSol, migrationMarketCap: t.gradCapSol,
  });
}
export const client = (conn) => new DynamicBondingCurveClient(conn, "confirmed");
export { BN, Keypair, SwapMode, deriveDbcPoolAddress, deriveDammV2PoolAddress };
/** The chain's own clock (the SDK's getCurrentPoint asks for the time of a block that often isn't there yet, and fails). */
const chainNow = async (conn, activationType) => {
  const d = (await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY)).data;
  return new BN(String(activationType === ActivationType.Slot ? d.readBigUInt64LE(0) : d.readBigInt64LE(32)));
};

/** The graduation program and the pool preset are set, and belong together. Nothing works without them, in any mode. */
const READY = PAD_READY && PublicKey.findProgramAddressSync([Buffer.from("authority")], new PublicKey(GRAD_PROGRAM))[0].toBase58() === GRAD_PDA;
/** Whether Morph Liquidity is open to everyone. */
export const PAD_OPEN = process.env.MORPH_PAD_OPEN === "1" && READY;
/** How a request may use the launchpad: null = it's closed for it. key: what the private test page sends (morphtest.mjs). In
 *  test mode only listed wallets may launch (mayLaunch), and Morph pays for the lock whatever the coin earns. */
export const padMode = (key) => PAD_OPEN ? { test: false, minRaise: BOUNDS.raisedSol[0] } : READY && TEST_KEY && key === TEST_KEY ? { test: true, minRaise: TEST_MIN_RAISE } : null;
export const mayLaunch = (mode, wallet) => !mode.test || TEST_WALLETS.includes(String(wallet));
/** Keeps an answer that hardly ever changes for 10 minutes; a failed read isn't kept. */
const keep = (fn) => { let v, at = 0; return async (conn) => { if (Date.now() - at > 600_000) { v = await fn(conn); at = Date.now(); } return v; }; };
/** Who can change the graduation program, read from chain: an address, "" for nobody, or null when it can't be read. */
const readUpgradeKey = keep(async (conn) => {
  const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111", p = await conn.getAccountInfo(new PublicKey(GRAD_PROGRAM));
  if (String(p?.owner) !== LOADER || p.data.readUInt32LE(0) !== 2) throw new Error("not an upgradeable program");
  const d = await conn.getAccountInfo(new PublicKey(p.data.subarray(4, 36)));
  if (String(d?.owner) !== LOADER || d.data.readUInt32LE(0) !== 3) throw new Error("no program data");
  return d.data[12] ? new PublicKey(d.data.subarray(13, 45)).toBase58() : "";
});
export const upgradeKey = (conn) => readUpgradeKey(conn).catch(() => null);
export const poolOf = (mint, config) => deriveDbcPoolAddress(SOL_MINT, new PublicKey(mint), new PublicKey(config));
/** The program's sqrt price (Q64.64) → SOL per whole coin. */
export const priceOf = (sqrt) => { const x = Number(sqrt.toString()) / 2 ** 64; return x * x * 10 ** (DECIMALS - 9); };
const lamports = (sol) => new BN(Math.round(sol * 1e9));
/** An account's contents, only when Meteora's curve program owns it and it's the right kind; null otherwise. */
export function readAcc(info, kind, conn) {
  if (!info || String(info.owner) !== DBC) return null;
  try { return client(conn).state.program.coder.accounts.decode(kind, info.data); } catch { return null; }
}

/** Unsigned: puts one coin's terms on chain as a config. The graduated liquidity and Morph's fees belong to `claimer`, the
 *  morph-grad program's address, so there is no config without it, and never one for a wallet. */
export async function buildConfig(conn, { owner, config, terms = TERMS, claimer = GRAD_PDA }) {
  if (!claimer) throw new Error("The graduation program isn't on chain yet, so nothing can launch.");
  const to = new PublicKey(claimer);
  if (PublicKey.isOnCurve(to.toBytes())) throw new Error("The graduation address must belong to the program, not to a wallet.");
  return client(conn).partner.createConfig({ ...curveConfig(terms), payer: owner, config, feeClaimer: to, leftoverReceiver: to, quoteMint: SOL_MINT });
}
/** Whether a creator's own first buy, in the launch transaction, skips the opening fee. morph-grad doesn't look at this. */
export const cheapFirstBuy = (c) => Number(c.enableFirstSwapWithMinFee) === 1;
/** Whether a config on chain is exactly the one we would make for these terms. checkConfig covers what is the same for every
 *  coin; this covers the rest that changes what a creator or buyer pays or gets, so nobody's lookalike is reused. */
export function sameTerms(c, terms) {
  if (!cheapFirstBuy(c) || Number(c.transferFeeBasisPoints) !== 0 || c.curve.slice(1).some((p) => String(p.sqrtPrice) !== "0" || String(p.liquidity) !== "0")) return false;
  const w = curveConfig(terms), f = c.poolFees.baseFee, g = w.poolFees.baseFee, key = (x) => x.map(String).join();
  return key([c.sqrtStartPrice, c.migrationSqrtPrice, c.migrationQuoteThreshold, c.curve[0].sqrtPrice, c.curve[0].liquidity, f.cliffFeeNumerator, f.firstFactor, f.secondFactor, f.thirdFactor])
    === key([w.sqrtStartPrice, w.curve[0].sqrtPrice, w.migrationQuoteThreshold, w.curve[0].sqrtPrice, w.curve[0].liquidity, g.cliffFeeNumerator, g.firstFactor, g.secondFactor, g.thirdFactor]);
}
/** A config already on chain with these terms, or null. Configs never change, so any coin can share one; one left over from a
 *  launch that stopped halfway is found again here. */
export async function findConfig(conn, terms, minRaise) {
  const claimer = GRAD_PDA;
  const all = await client(conn).state.program.account.poolConfig.all([{ memcmp: { offset: 40, bytes: claimer } }]);
  return all.find((x) => !checkConfig(x.account, claimer, minRaise) && sameTerms(x.account, terms))?.publicKey ?? null;
}

const DLMM_ID = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
/** The address of a coin's lock pool. It's the same whichever way round the pool was made. */
export const lockPoolOf = (mint, preset = LOCK_POOL.preset) => deriveLbPairWithPresetParamWithIndexKey(new PublicKey(preset), new PublicKey(mint), SOL_MINT, DLMM_ID)[0];
/** "ready", "missing" or "wrong" (made as SOL/coin, which morph-grad can't use), from the pool's account. */
export const lockStateOf = (info, mint) => !info || !info.owner.equals(DLMM_ID) ? "missing" : new PublicKey(info.data.subarray(88, 120)).toBase58() === String(mint) ? "ready" : "wrong";
/** Whether the preset on chain is what the Evolving Lock needs: 4% step, 1% fee taken in both tokens, a filter period of a minute or more. */
export async function presetOk(conn, preset = LOCK_POOL.preset) {
  const p = await createProgram(conn).account.presetParameter2.fetch(new PublicKey(preset));
  return p.binStep === LOCK_POOL.binStep && (p.baseFactor * p.binStep * 10 ** p.baseFeePowerFactor) / 1e4 === LOCK_POOL.feeBps && p.collectFeeMode === 0 && p.filterPeriod >= LOCK_POOL.filterSecs;
}
/** The same for /launch, which asks on every visit. Not readable counts as no. */
const askPreset = keep(async (conn) => { if (!(await presetOk(conn))) throw new Error("preset"); return true; });
export const presetReady = (conn) => askPreset(conn).catch(() => false);
/** Unsigned: opens a coin's empty lock pool at priceSol. Anyone can pay for it. The coin may be made in the same transaction. */
export async function buildLockPool(conn, { payer, mint, priceSol, preset = LOCK_POOL.preset }) {
  const key = new PublicKey(preset);
  if (!(await presetOk(conn, preset))) throw new Error("The lock pool's preset isn't the one Morph Liquidity needs. Nothing was launched.");
  const soon = Object.create(conn); // a coin that isn't on chain yet is one of ours: an ordinary SPL token
  soon.getMultipleAccountsInfo = async (keys, ...a) => (await conn.getMultipleAccountsInfo(keys, ...a)).map((x, i) => x ?? (keys[i].equals(mint) ? { owner: TOKEN_PROGRAM_ID } : null));
  return DLMM.createLbPair2(soon, payer, mint, SOL_MINT, key, new BN(DLMM.getBinIdFromPrice(DLMM.getPricePerLamport(DECIMALS, 9, priceSol), LOCK_POOL.binStep, true)));
}

/** The first buy has to leave something for others to buy: it can't fill the whole curve. */
export function checkFirstBuy(buySol, raisedSol) {
  if (!(buySol >= 0) || buySol > MAX_BUY) return `Your first buy can be up to ${MAX_BUY} SOL.`;
  return buySol >= raisedSol ? `Your first buy has to be less than the ${+raisedSol.toFixed(1)} SOL the coin graduates at.` : "";
}
const LIMIT = 1232;
/** Unsigned launch on a config that's already on chain: { tx, buyLater }. The coin and its empty lock pool are always made in
 *  the same transaction, or someone could open that pool the wrong way round in between (a coin that gets no Evolving Lock
 *  has none, see paysLock). The creator's first buy is in it too when it fits; otherwise buyLater, and it's a trade like any
 *  other after the launch. The coin's own key signs. config: { key, c } with c its account. */
export async function buildLaunch(conn, { owner, mint, name, symbol, uri, buySol = 0, config, preset = LOCK_POOL.preset, table = null, extra = [], test = false }) {
  const cl = client(conn), createPoolParam = { name, symbol, uri, payer: owner, poolCreator: owner, config: config.key, baseMint: mint };
  const t = readTerms(config.c), lock = test || paysLock(t) ? (await buildLockPool(conn, { payer: owner, mint, preset, priceSol: LOCK_POOL.startPrice(t) })).instructions : [];
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const fit = (coin) => { try { const x = new VersionedTransaction(new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: [...extra, ...coin.instructions, ...lock] }).compileToV0Message(table ? [table] : [])); return x.serialize().length <= LIMIT ? x : null; } catch { return null; } }; // (one that's far too big can't even be written)
  if (buySol > 0) {
    const q = cl.pool.getQuoteFromInputAmount({ config: config.c, swapBaseForQuote: false, amountIn: lamports(buySol), eligibleForFirstSwapWithMinFee: true, currentPoint: new BN(Math.floor(Date.now() / 1000)) });
    const tx = fit(await cl.creator.createPoolWithFirstBuy({ createPoolParam, firstBuyParam: { buyer: owner, buyAmount: lamports(buySol), minimumAmountOut: q.outputAmount.muln(99).divn(100), referralTokenAccount: null } }));
    if (tx) return { tx, buyLater: false };
  }
  const tx = fit(await cl.creator.createPool(createPoolParam));
  if (!tx) throw new HttpError(400, "This launch is too big for one Solana transaction. Try a shorter name.");
  return { tx, buyLater: buySol > 0 };
}

/** One coin from its own accounts. */
export function describe(account, cfg, pool) {
  const v = account.poolState;
  const price = priceOf(v.sqrtPrice), raised = Number(v.quoteReserve.toString()) / 1e9, terms = readTerms(cfg), need = terms.raisedSol;
  const graduated = !!v.isMigrated, full = raised >= need;
  return { mint: v.baseMint.toBase58(), pool: String(pool), creator: v.creator.toBase58(), priceSol: price, capSol: price * SUPPLY, raisedSol: raised, needSol: need, terms,
    progress: graduated ? 1 : Math.min(1, raised / need), stage: graduated ? "graduated" : full ? "graduating" : "curve", openedAt: Number(v.activationPoint.toString()) * 1000 };
}
/** The coins behind launch records ([{ mint, config }]), read from chain. A coin is left out unless its pool exists on that
 *  config and the config passes checkConfig. */
async function coinsOf(conn, recs, { test = false, minRaise } = {}) {
  const keys = [...new Set(recs.flatMap((r) => [String(poolOf(r.mint, r.config)), r.config, String(lockPoolOf(r.mint))]))], got = new Map();
  for (let i = 0; i < keys.length; i += 100) (await conn.getMultipleAccountsInfo(keys.slice(i, i + 100).map((k) => new PublicKey(k)))).forEach((x, j) => got.set(keys[i + j], x));
  const cfgs = new Map([...new Set(recs.map((r) => r.config))].map((k) => { const c = readAcc(got.get(k), "poolConfig", conn); return [k, c && !checkConfig(c, GRAD_PDA, minRaise) ? c : null]; }));
  return recs.flatMap((r) => { const pool = String(poolOf(r.mint, r.config)), cfg = cfgs.get(r.config), v = cfg && readAcc(got.get(pool), "virtualPool", conn); return v ? [{ coin: { ...describe(v, cfg, pool), lock: test || paysLock(readTerms(cfg)) ? lockStateOf(got.get(String(lockPoolOf(r.mint))), r.mint) : "low" }, v, cfg }] : []; });
}
export async function readCoin(conn, recs, mode) {
  const testLaunch = TEST_COINS.includes(recs[0]?.mint); // (raised less than anyone's coin may, so the open launchpad's rules would leave it out)
  const [x] = recs.length ? await coinsOf(conn, recs, testLaunch ? { test: true, minRaise: 0 } : mode) : []; if (!x) return null;
  return { ...x.coin, ...(testLaunch ? { testLaunch } : {}), creatorFeesSol: Number(x.v.poolState.creatorQuoteFee.toString()) / 1e9, v: x.v, cfg: x.cfg, cl: client(conn) };
}
/** How much of the supply the creator's wallet holds now, in %, or null when it can't be read. */
export async function creatorHolds(conn, coin) {
  const r = await conn.getTokenAccountsByOwner(new PublicKey(coin.creator), { mint: new PublicKey(coin.mint) }).catch(() => null);
  return r && r.value.reduce((s, x) => s + Number(x.account.data.readBigUInt64LE(64)), 0) / (SUPPLY * 10 ** DECIMALS) * 100;
}
/** Every coin launched here, newest first. */
export const listCoins = async (conn, recs, mode) => (await coinsOf(conn, recs, mode)).map((x) => x.coin).sort((a, b) => b.openedAt - a.openedAt);

/** What a buy (SOL in) or sell (coins in) gives right now, and the least it may give. amount: whole units. */
export async function quoteTrade(conn, coin, { side, amount, slippageBps = 300 }) {
  const sell = side === "sell", amountIn = sell ? new BN(BigInt(Math.floor(amount * 10 ** DECIMALS)).toString()) : lamports(amount);
  const currentPoint = await chainNow(conn, coin.cfg.activationType);
  // a buy may be filled in part: the last one before graduation takes only what the curve still sells
  const swapMode = sell ? SwapMode.ExactIn : SwapMode.PartialFill;
  const q = coin.cl.pool.swapQuote2({ virtualPool: coin.v, config: coin.cfg, swapBaseForQuote: sell, amountIn, swapMode, slippageBps, hasReferral: false, currentPoint });
  const unit = sell ? 1e9 : 10 ** DECIMALS;
  return { amountIn, swapMode, min: q.minimumAmountOut, out: Number(q.outputAmount.toString()) / unit, minOut: Number(q.minimumAmountOut.toString()) / unit, feeSol: Number(q.tradingFee.add(q.protocolFee).toString()) / 1e9 };
}
/** seenMin: the least the page promised (whole units). The transaction never accepts less, however the price moved since. */
export async function buildTrade(conn, coin, { owner, side, amount, slippageBps, seenMin = 0 }) {
  const q = await quoteTrade(conn, coin, { side, amount, slippageBps });
  const seen = new BN(String(Math.round(seenMin * (side === "sell" ? 1e9 : 10 ** DECIMALS))));
  if (seen.gt(q.min)) {
    if (q.out < seenMin) throw new HttpError(409, "The price moved. Nothing was sent. Check the new amount, then press again.");
    q.min = seen; q.minOut = seenMin;
  }
  const tx = await coin.cl.pool.swap2({ owner, pool: new PublicKey(coin.pool), swapBaseForQuote: side === "sell", referralTokenAccount: null, swapMode: q.swapMode, amountIn: q.amountIn, minimumAmountOut: q.min });
  return { tx, q };
}
/** The creator's own fees from trades on the curve, paid in SOL to their wallet. */
export const buildClaim = (coin, owner) => coin.cl.creator.claimCreatorTradingFee({ creator: owner, payer: owner, pool: new PublicKey(coin.pool), maxBaseAmount: new BN(0), maxQuoteAmount: coin.v.poolState.creatorQuoteFee });
