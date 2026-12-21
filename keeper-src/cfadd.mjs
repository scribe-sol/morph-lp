// Creator fees straight into the SOL-only wall (settings policy.creatorFeeMode: "add").
//
// Off (the default: creatorFeeMode missing or anything but "add") changes nothing anywhere: creator fees wait on
// pump.fun and go into the pool with the next re-morph, as before (settings topUpAtSol, optionalRemorphHours).
//
// With it on, next to the SOL-only wall (policy.solBelow: true), the keeper doesn't wait for a re-morph: once the
// pump.fun creator fees waiting reach policy.creatorFeeAddAtSol (default 0.05 SOL), one transaction claims them and adds
// that SOL to the wall below price, into the wall position nearest below price, without withdrawing or re-opening
// anything. It is never a re-morph (no withdraw, no new shape, the re-morph clock and daily limit don't move).
//
// What one add can do, and nothing else (checked on the exact message bytes the keeper signs, then simulated):
//   claim this wallet's own pump.fun creator fees; wrap SOL into this wallet's own wrapped-SOL account and close it back;
//   one Meteora add_liquidity_by_strategy2 into one of this wallet's own positions in this keeper's pool, with
//   0 coin, at most the planned SOL, and only bins at or below min(active bin − 1, the wall's top). Meteora itself never
//   puts SOL above the active bin. No coin is ever added, nothing is sold, no position is opened or closed.
//   The simulation must show the wallet's coin unchanged and its SOL down by no more than the network fee: the SOL
//   that goes in is the claimed creator fees, never the wallet's own SOL.
//
// Size: everything waiting, less 2% (the same margin re-morphs use), times settings creatorFeesPct (default 100%: the
// claim takes all of it, the rest stays in the wallet as the owner's), only if it is at most policy.creatorFeeAddMaxSol
// (default 1 SOL); more than that waits for the next re-morph as before. Adds are spaced policy.creatorFeeAddEveryMinutes
// (default 30) apart, at most policy.creatorFeeAddMaxPerDay (default 12) a day. A failed add backs off 1, 2, 4 … minutes
// (at most an hour). A sent add that isn't confirmed yet is kept "pending" and booked once, when the chain says it landed
// (or dropped once its blockhash has expired): no other add starts meanwhile.
//
// Booked once per add, at what the pool's SOL reserve really gained in that transaction (read back from the chain; the
// planned amount only if it can't be read): the Truth Card counts it as creator fees put in (cfSol, as a re-morph does with the creator fees
// it claims), the SOL-only wall's ledger counts it in what the wall holds (so the next re-morph's reading can still tell
// wall buys apart), and the Last Stand bank grows by it (as with creator fees a re-morph adds).
//
// Refused (off, with the reason in the log) without the SOL-only wall, on a hosted keeper, without "rpc" in settings,
// with creatorFeesToPool: false, and for LaunchLab creator fees (settings creatorFees: "launchlab").
//
// Pure apart from the I/O handed in (chain, send, put): unit-tested in test/keeper-cfadd.test.mjs.
import { PublicKey, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { PROGRAMS, priorityLamports, DEFAULT_MAX_PRIORITY_SOL } from "./txguard.mjs";
import { initLedger, isClean, SOL_MINT } from "./solbelow.mjs";
import { truthAdd } from "./armor.mjs";
import { initLS } from "./laststand.mjs";
import { wireFromMessage, signBytes } from "./sniperrun.mjs";
import { creatorFeesPct } from "./dust.mjs";

export const WSOL = SOL_MINT;
export const ADD_BY_STRATEGY2 = "03dd95da6f8d76d5";
const SPOT_IMBALANCED = 6; // StrategyType enum in the same IDL: SpotOneSide 0 … SpotImBalanced 6 // add_liquidity_by_strategy2 (Meteora DLMM IDL, @meteora-ag/dlmm 1.9.14)
// its accounts, from the same IDL
export const ADD_ACC = { position: 0, pair: 1, userX: 3, userY: 4, reserveX: 5, reserveY: 6, mintX: 7, mintY: 8, sender: 9, programX: 10, programY: 11 };
const PUMP_COLLECT = "1416567bc61cdb84", PUMP_AMM_COLLECT = "a039592ab58b2b42"; // as keeper-src/txguard.mjs
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MARGIN = 0.98; // of the creator fees waiting: what goes in (the rest stays in the wallet), as on re-morphs
const DAY = 24 * 3_600_000;

const clamp = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const pos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const b58 = (k) => (typeof k === "string" ? k : k?.toBase58?.());
const ata = (owner, mint, prog) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0].toBase58();
const sol4 = (x) => (Number(x) || 0).toFixed(4);

/**
 * settings (+ whether the SOL-only wall is on) → { on, minSol, maxSol, everyMin, maxPerDay } or { on: false, refused? }.
 * Without policy.creatorFeeMode: "add" it is off with no reason (nothing is said at all).
 */
export function cfAddOpts(cfg, sbOn) {
  const p = cfg?.policy && typeof cfg.policy === "object" && !Array.isArray(cfg.policy) ? cfg.policy : null;
  if (!p || p.creatorFeeMode !== "add") return { on: false };
  const no = (why) => ({ on: false, refused: why });
  if (p.enabled === false) return no("the policy block is switched off (policy.enabled: false)");
  if (!sbOn) return no("it needs the SOL-only wall (policy.solBelow: true): the creator-fee SOL goes into that wall");
  if (cfg.hosted) return no("not available on hosted keepers yet");
  if (cfg.creatorFeesToPool === false) return no("creatorFeesToPool is false, so creator fees don't go into the pool at all");
  if (cfg.creatorFees === "launchlab") return no("LaunchLab creator fees keep going in with re-morphs");
  if (typeof cfg.rpc !== "string" || !/^https?:\/\/\S+$/.test(cfg.rpc)) return no('it needs "rpc" in settings (a Solana RPC URL): the keeper builds and simulates this transaction itself');
  if (typeof cfg.pool !== "string" || !B58.test(cfg.pool)) return no("no pool in settings");
  const minSol = clamp(p.creatorFeeAddAtSol, 0.05, 0.01, 5);
  const maxSol = Math.max(minSol, clamp(p.creatorFeeAddMaxSol, 1, 0.01, 10));
  return { on: true, minSol, maxSol, pct: creatorFeesPct(cfg.creatorFeesPct), everyMin: clamp(p.creatorFeeAddEveryMinutes, 30, 5, 1440), maxPerDay: Math.round(clamp(p.creatorFeeAddMaxPerDay, 12, 1, 48)) };
}

/** The start-up line. */
export function describeCfAdd(o) {
  if (o?.refused) return `Creator fees into the wall (policy.creatorFeeMode "add"): off, ${o.refused}. Creator fees go in with re-morphs, as before.`;
  if (!o?.on) return null;
  return `Creator fees into the wall (policy.creatorFeeMode "add"): on. Once ${o.minSol} SOL of creator fees is waiting, one transaction claims it and adds ${o.pct < 100 ? `${o.pct}% of that SOL (the rest stays in your wallet)` : "that SOL"} to the SOL-only wall below price, without a re-morph (nothing withdrawn, no coin added, nothing sold). At most ${o.maxSol} SOL an add (more waits for the next re-morph), ${o.everyMin} min apart, ${o.maxPerDay} a day.`;
}

/** state.cfAdd → a clean record (anything damaged reads as a fresh one; never throws). */
export function initCf(raw) {
  const c = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const n = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const p = c.pending && typeof c.pending === "object" && typeof c.pending.sig === "string" && pos(c.pending.sol) > 0 ? c.pending : null;
  return { totalSol: n(c.totalSol), count: n(c.count), lastAt: n(c.lastAt), times: Array.isArray(c.times) ? c.times.filter((t) => n(t) > 0) : [], pending: p,
    fails: n(c.fails), holdUntil: n(c.holdUntil), saidAt: n(c.saidAt), said: typeof c.said === "string" ? c.said : "" };
}

/**
 * Where (and how much) to add, from a fresh chain reading (pure). claimable: creator fees waiting (SOL). walletSol: the
 * wallet's SOL now. floorSol: the keeper's gas floor (never dipped into). positions: this wallet's positions in the pool
 * [{ address, lowerBinId, upperBinId }]. activeBinId: the pool's active bin. wallTop: the bin the last wall open was
 * built at (state.sbWall.bin): no added SOL sits above it, so the ledger's snap price stays true. ledger: state.solBelow.
 * o.pct (creatorFeesPct): the share of it that goes in; the threshold is on everything waiting.
 * Returns { add: true, sol, lamports, kept, position, minBin, maxBin } or { add: false, why, over? } (kept: under 100%,
 * everything claimed that isn't added, the 2% margin included; 0 at 100%, as before).
 */
export function planCfAdd(o, { claimable = 0, walletSol = 0, floorSol = 0.13, positions = [], activeBinId, wallTop, ledger } = {}) {
  const no = (why, extra = {}) => ({ add: false, why, ...extra });
  if (!o?.on) return no("off");
  const ready = Math.floor(pos(Number(claimable)) * MARGIN * 1e6) / 1e6;
  if (ready < o.minSol) return no(`${sol4(ready)} SOL of creator fees ready, under the ${o.minSol} SOL threshold`);
  const pct = o.pct ?? 100, avail = pct >= 100 ? ready : Math.floor(ready * pct / 100 * 1e6) / 1e6;
  if (avail > o.maxSol) return no(`${sol4(avail)} SOL of creator fees ready, more than the ${o.maxSol} SOL an add may put in: it goes in with the next re-morph`, { over: true });
  if (!(Number(walletSol) >= floorSol)) return no(`the wallet holds ${sol4(walletSol)} SOL, under the ${floorSol.toFixed(2)} SOL gas floor`);
  const L = initLedger(ledger);
  if (L.damaged || !isClean(L.snap)) return no("the wall's last reading can't be trusted yet (it waits for the next re-morph)");
  if (!Number.isInteger(activeBinId) || !Number.isInteger(wallTop)) return no("no SOL-only wall open yet");
  const maxBin = Math.min(activeBinId - 1, wallTop);
  const cands = (positions || []).filter((p) => p && typeof p.address === "string" && B58.test(p.address) && Number.isInteger(p.lowerBinId) && Number.isInteger(p.upperBinId) && p.lowerBinId <= p.upperBinId && p.lowerBinId <= maxBin);
  if (!cands.length) return no("no wall bins below price (price is under the wall)");
  // the position whose part below the cap reaches closest to price (a tie: the one with more bins there)
  const top = (p) => Math.min(p.upperBinId, maxBin);
  const pick = cands.reduce((a, b) => (top(b) > top(a) || (top(b) === top(a) && top(b) - b.lowerBinId > top(a) - a.lowerBinId) ? b : a));
  const lamports = Math.floor(avail * 1e9);
  return { add: true, sol: lamports / 1e9, lamports, kept: pct < 100 ? r9(Math.max(0, pos(Number(claimable)) - lamports / 1e9)) : 0, position: pick.address, minBin: pick.lowerBinId, maxBin: top(pick) };
}

/** add_liquidity_by_strategy2 data → { amountX, amountY (bigint), activeId, slippage, minBin, maxBin, strategy }, or null. */
export function decodeAdd(data) {
  try {
    const d = Buffer.from(data);
    if (d.length < 105 + 4 || d.subarray(0, 8).toString("hex") !== ADD_BY_STRATEGY2) return null;
    const out = { amountX: d.readBigUInt64LE(8), amountY: d.readBigUInt64LE(16), activeId: d.readInt32LE(24), slippage: d.readInt32LE(28), minBin: d.readInt32LE(32), maxBin: d.readInt32LE(36), strategy: d[40] };
    // remaining_accounts_info: a vec of { accounts_type: u8, length: u8 } (the SDK always sends the two transfer-hook
    // slices, X and Y): every slice must be empty (no transfer-hook accounts: no one else's program runs on the transfer)
    const n = d.readUInt32LE(105);
    if (n > 2 || d.length !== 109 + 2 * n) return null;
    for (let i = 0; i < n; i++) if (d[109 + 2 * i + 1] !== 0) return null;
    // the strategy: Spot (the SDK's StrategyType.Spot → spotImBalanced, variant 6) with all-zero parameters (favour Y)
    if (out.strategy !== SPOT_IMBALANCED || !d.subarray(41, 105).equals(Buffer.alloc(64))) return null;
    return out;
  } catch { return null; }
}

/**
 * null if `tx` (a legacy Transaction, as read back from the compiled message) does exactly one creator-fee add for `me`,
 * else the reason it doesn't. Never throws. expect: { position, minBin, maxBin, lamports } (from planCfAdd).
 * opts: { me, pool (poolInfo: read from chain by the keeper), maxPrioritySol }.
 */
export function checkCfAddTx(tx, expect, { me, pool, maxPrioritySol = DEFAULT_MAX_PRIORITY_SOL } = {}) {
  try {
    if (!tx || typeof tx.compileMessage !== "function" || tx.version !== undefined) return "only legacy transactions are checked";
    if (tx.nonceInfo) return "durable-nonce transactions are refused";
    me = new PublicKey(me).toBase58();
    if (b58(tx.feePayer) !== me) return "not paid by this wallet";
    if (!pool || pool.mintY !== WSOL || pool.mintX === WSOL || !pool.pair || !pool.reserveX || !pool.reserveY) return "the pool must have the coin as token X and SOL as token Y";
    if (![PROGRAMS.TOKEN, PROGRAMS.TOKEN22].includes(pool.tokenProgramX) || pool.tokenProgramY !== PROGRAMS.TOKEN) return "unknown token program";
    const msg = tx.compileMessage();
    if (msg.header.numRequiredSignatures !== 1 || msg.accountKeys[0].toBase58() !== me) return "signed by someone other than this wallet alone";
    if (!expect || !B58.test(String(expect.position)) || !Number.isInteger(expect.minBin) || !Number.isInteger(expect.maxBin) || !(Number(expect.lamports) > 0)) return "no planned add to check against";
    const myWsol = ata(me, WSOL, PROGRAMS.TOKEN), myCoin = ata(me, pool.mintX, pool.tokenProgramX);
    const fee = priorityLamports(tx.instructions);
    if (fee > maxPrioritySol * 1e9) return `priority fee ${(fee / 1e9).toFixed(6)} SOL is above the ${maxPrioritySol} SOL limit`;
    let adds = 0, wrapped = 0n, cb = new Set();
    for (const [i, ix] of tx.instructions.entries()) {
      const pid = ix.programId.toBase58(), d = Buffer.from(ix.data), k = ix.keys.map((x) => x.pubkey.toBase58()), where = `instruction ${i + 1}`;
      if (pid === PROGRAMS.CB) {
        if (![2, 3].includes(d[0]) || cb.has(d[0])) return `${where}: unexpected compute-budget instruction`;
        cb.add(d[0]); continue;
      }
      if (pid === PROGRAMS.PUMP) { if (d.subarray(0, 8).toString("hex") !== PUMP_COLLECT || k[0] !== me) return `${where}: pump.fun instruction other than claiming this wallet's creator fees`; continue; }
      if (pid === PROGRAMS.PUMP_AMM) { if (d.subarray(0, 8).toString("hex") !== PUMP_AMM_COLLECT || k[2] !== me || k[5] !== myWsol) return `${where}: PumpSwap instruction other than claiming this wallet's creator fees into its own account`; continue; }
      if (pid === PROGRAMS.ATA) {
        // only this wallet's own wrapped-SOL account, paid by this wallet
        if (!(d.length === 0 || d[0] === 0 || d[0] === 1) || k[0] !== me || k[1] !== myWsol || k[2] !== me || k[3] !== WSOL) return `${where}: creates a token account other than this wallet's wrapped SOL`;
        continue;
      }
      if (pid === PROGRAMS.SYSTEM) {
        if (d.length !== 12 || d.readUInt32LE(0) !== 2 || k[0] !== me || k[1] !== myWsol) return `${where}: SOL transfer other than into this wallet's wrapped-SOL account`;
        wrapped += d.readBigUInt64LE(4); continue;
      }
      if (pid === PROGRAMS.TOKEN) {
        if (d[0] === 17 && k[0] === myWsol) continue; // SyncNative of the wallet's wrapped SOL
        if (d[0] === 9 && k[0] === myWsol && k[1] === me && k[2] === me) continue; // close it back to this wallet
        return `${where}: token instruction ${d[0]} is not allowed`;
      }
      if (pid === PROGRAMS.DLMM) {
        if (d.subarray(0, 8).toString("hex") !== ADD_BY_STRATEGY2) return `${where}: Meteora instruction other than adding liquidity`;
        if (++adds > 1) return `${where}: more than one add`;
        const a = decodeAdd(d);
        if (!a) return `${where}: add_liquidity_by_strategy2 that doesn't read exactly (not the Spot strategy, or carries transfer-hook accounts)`;
        const A = ADD_ACC;
        if (k[A.pair] !== pool.pair) return `${where}: a pool that isn't this keeper's`;
        if (k[A.position] !== expect.position) return `${where}: a position other than the planned one`;
        if (k[A.sender] !== me) return `${where}: signed for someone other than this wallet`;
        if (k[A.userX] !== myCoin || k[A.userY] !== myWsol) return `${where}: token accounts that aren't this wallet's`;
        if (k[A.reserveX] !== pool.reserveX || k[A.reserveY] !== pool.reserveY || k[A.mintX] !== pool.mintX || k[A.mintY] !== WSOL) return `${where}: reserves or mints that aren't this pool's`;
        if (k[A.programX] !== pool.tokenProgramX || k[A.programY] !== PROGRAMS.TOKEN) return `${where}: unexpected token programs`;
        if (a.amountX !== 0n) return `${where}: would add coin`;
        if (!(a.amountY > 0n) || a.amountY > BigInt(Math.floor(Number(expect.lamports)))) return `${where}: adds more SOL than planned`;
        if (a.minBin > a.maxBin || a.minBin < expect.minBin || a.maxBin > expect.maxBin) return `${where}: bins ${a.minBin} to ${a.maxBin} outside the planned ${expect.minBin} to ${expect.maxBin} (at or below price only)`;
        continue;
      }
      return `${where}: program ${pid} is not allowed`;
    }
    if (adds !== 1) return "no add in the transaction";
    if (wrapped > BigInt(Math.floor(Number(expect.lamports)))) return "wraps more SOL than planned";
    return null;
  } catch (e) { return `unreadable transaction (${String(e?.message || e).slice(0, 80)})`; }
}

/** The check on the message as it will be signed: compiled once; { why: null, bytes } or { why, bytes: null }. */
export function cfAddMessage(tx, expect, opts) {
  try {
    if (!tx || typeof tx.compileMessage !== "function" || tx.version !== undefined) return { why: "only legacy transactions are checked", bytes: null };
    if (!tx.feePayer) return { why: "no fee payer set", bytes: null };
    const msg = tx.compileMessage();
    const view = Transaction.populate(msg);
    const why = checkCfAddTx(view, expect, opts) || (opts?.guard ? opts.guard(view) : null);
    return why ? { why, bytes: null } : { why: null, bytes: msg.serialize(), view };
  } catch (e) { return { why: `unreadable transaction (${String(e?.message || e).slice(0, 80)})`, bytes: null }; }
}

/** A token account's amount (raw u64) from account data (Buffer or [base64, "base64"]); null for no account. */
export function tokenAmount(acct) {
  if (!acct) return null;
  const raw = Array.isArray(acct.data) ? Buffer.from(acct.data[0], "base64") : Buffer.from(acct.data || []);
  return raw.length >= 72 ? raw.readBigUInt64LE(64) : null;
}

/**
 * The simulation, read: null if it ran clean, left the wallet's coin exactly as it was and took no more of the wallet's
 * SOL than maxFeeLamports (the creator fees claimed pay for the add), else the reason. sim: { err, logs, accounts:
 * [wallet, coin account, wallet's wrapped-SOL account] (post, as simulateTransaction returns them) }. pre: { lamports,
 * coin (bigint or null), wsolLamports (the wrapped-SOL account's lamports before, 0 if none) }. The wallet's SOL is
 * counted with its wrapped-SOL account (the add closes that account into the wallet), so wrapped SOL that was already
 * there can't hide the wallet's own SOL going in.
 */
export function checkCfAddSim(sim, { pre, maxFeeLamports }) {
  if (!sim) return "no simulation";
  if (sim.err) return `the simulation failed (${typeof sim.err === "string" ? sim.err : JSON.stringify(sim.err)})${(sim.logs || []).length ? `: ${String(sim.logs[sim.logs.length - 1]).slice(0, 120)}` : ""}`;
  const accts = sim.accounts || [];
  const [w, c, ws] = accts;
  if (accts.length < 3 || !w || !Number.isFinite(Number(w.lamports)) || !pre || !Number.isFinite(Number(pre.lamports))) return "the simulation didn't show the wallet's SOL";
  const before = Number(pre.lamports) + (Number(pre.wsolLamports) || 0), after = Number(w.lamports) + (Number(ws?.lamports) || 0);
  if (after < before - Number(maxFeeLamports)) return `the simulation took ${((before - after) / 1e9).toFixed(6)} SOL of the wallet's own SOL (more than the creator fees claimed)`;
  const coinAfter = tokenAmount(c), coinBefore = pre.coin ?? null;
  if ((coinAfter ?? 0n) !== (coinBefore ?? 0n)) return "the simulation changed the wallet's coin";
  return null;
}

/**
 * Book one landed add, exactly once (pure): state → the patch to save. sol: SOL added. price: SOL per coin when it was
 * sent. snapSol / snapPrice: the wall ledger's snap when it was sent (the snap grows by sol only if it is still that
 * snap: a re-morph since then re-read the pool, the add included). truthOn: the Truth Card is kept (Armor on).
 * kept: creator fees the add claimed but left in the wallet (creatorFeesPct): counted in state.cfKept, never swept in.
 */
export function bookCf(state, { sol, kept = 0, price = 0, snapSol, snapPrice, truthOn = true, now = Date.now() }) {
  const s = pos(Number(sol));
  const cf = initCf(state.cfAdd);
  const patch = { cfAdd: { ...cf, totalSol: r9(cf.totalSol + s), count: cf.count + 1, lastAt: now, times: [...cf.times.filter((t) => now - t < DAY), now], pending: null, fails: 0, holdUntil: 0 } };
  if (truthOn && state.truth) patch.truth = truthAdd({ ...state.truth }, { creatorFees: s, price: pos(Number(price)) });
  const L = initLedger(state.solBelow);
  if (L.snap && isClean(L.snap) && Math.abs(L.snap.sol - Number(snapSol)) <= 1e-9 + Math.abs(L.snap.sol) * 1e-9 && (L.snap.price || 0) === (Number(snapPrice) || 0)) {
    const { damaged, ...rest } = L;
    patch.solBelow = { ...rest, snap: { ...L.snap, sol: r9(L.snap.sol + s) }, at: now };
  }
  const ls = initLS(state.ls);
  patch.ls = { ...ls, bank: ls.bank + s };
  if (pos(Number(kept)) > 0) patch.cfKept = r9(pos(Number(state.cfKept)) + pos(Number(kept)));
  return patch;
}

/** report.creatorFeeAdd (only when on). */
export function cfAddReport(raw, o) {
  if (!o?.on) return undefined;
  const c = initCf(raw);
  return { mode: "add", atSol: o.minSol, maxSol: o.maxSol, addedSol: Math.round(c.totalSol * 1e6) / 1e6, adds: c.count, lastAt: c.lastAt || null, pending: !!c.pending };
}

/**
 * What a landed add really put in the pool: the pool's SOL reserve's change in that transaction (only the add moves it
 * there), at most what was planned. If the transaction can't be read back: the planned amount (planned: true).
 */
async function actualSol(chain, p) {
  const lam = typeof chain.added === "function" ? await chain.added(p.sig, p.reserveY).catch(() => null) : null;
  const plannedLam = Math.round(p.sol * 1e9);
  if (typeof lam === "number" && Number.isFinite(lam) && lam > 0) return { sol: Math.min(lam, plannedLam) / 1e9, planned: false };
  return { sol: p.sol, planned: true };
}

const fail = (put, cf, now, say, why) => {
  const fails = Math.min(20, cf.fails + 1), wait = Math.min(3_600_000, 60_000 * 2 ** (fails - 1));
  put({ cfAdd: { ...cf, fails, holdUntil: now + wait } });
  say(`Creator fees into the wall: ${why} Nothing more from it for ${Math.round(wait / 60_000)} min.`);
  return { sent: 0, error: true };
};

/**
 * A sent add that wasn't confirmed: ask the chain once a round. Landed → booked (once); failed or its blockhash expired
 * → dropped (nothing was added). chain: { status(sig) → { state: "confirmed" | "seen" | "failed" | null }, blockHeight(), added }.
 * Returns { pending: bool, booked?: bool }.
 */
export async function cfResolve({ chain, get, put, say, now = Date.now(), truthOn = true }) {
  const cf = initCf(get().cfAdd), p = cf.pending;
  if (!p) return { pending: false };
  const st = await chain.status(p.sig);
  if (st?.state === "confirmed") {
    const a = await actualSol(chain, p);
    put(bookCf(get(), { sol: a.sol, kept: p.kept, price: p.price, snapSol: p.snapSol, snapPrice: p.snapPrice, truthOn, now }));
    say(`Creator fees into the wall: the add sent earlier landed after all, ${sol4(a.sol)} SOL in the wall below price${a.planned ? " (booked as planned: the transaction couldn't be read back)" : ""}.  https://solscan.io/tx/${p.sig}`);
    return { pending: false, booked: true };
  }
  // the network has seen it (processed, not confirmed yet): never dropped while it may still confirm
  if (st?.state === "seen") return { pending: true };
  if (st?.state === "failed") { put({ cfAdd: { ...cf, pending: null } }); say("Creator fees into the wall: the add sent earlier failed on-chain, so nothing was added (the fees wait, as before)."); return { pending: false };
  }
  const h = await chain.blockHeight().catch(() => null);
  if (Number.isFinite(h) && Number.isFinite(Number(p.lvbh)) && h > Number(p.lvbh)) { put({ cfAdd: { ...cf, pending: null } }); say("Creator fees into the wall: the add sent earlier never landed (it expired), so nothing was added."); return { pending: false }; }
  return { pending: true };
}

/**
 * One step, at the end of a keeper round in which nothing else sent a transaction. ctx (from the round): { waiting
 * (creator fees waiting, SOL, as the site read them), price, sbOn, hold (the wall is spent and held), restoring,
 * switching (the switch-over to the wall is due), busy (a re-morph ran this round) }. io: { o, chain (async () → chain),
 * get, put, say, now, me, signer, send, guard (the keeper's own transaction guard), maxPrioritySol, floorSol, truthOn }.
 * chain: { read() → { dlmm, pool (poolInfo), activeBinId, positions, walletSol, claimable, coinAta, wsolAta, pre: { lamports, coin, wsolLamports } },
 * build(dlmm, plan) → { tx, lastValidBlockHeight }, simulate(messageBytes, [wallet, coin account, wrapped-SOL account]) → { err,
 * logs, accounts }, status, blockHeight, added(sig, reserveY) → lamports the pool's SOL reserve gained in that transaction }.
 * Returns { sent: 0 | 1, ... }.
 */
export async function cfAddRound(ctx, io) {
  const { o, get, put, say, now = Date.now(), me, signer, send, guard, maxPrioritySol = DEFAULT_MAX_PRIORITY_SOL, floorSol = 0.13, truthOn = true } = io;
  if (!o?.on || !ctx) return { sent: 0 };
  const st = get(), cf = initCf(st.cfAdd);
  if (cf.pending) return { sent: 0, pending: true };
  if (cf.holdUntil > now) return { sent: 0, held: true };
  if (!ctx.sbOn || ctx.busy || ctx.hold || ctx.restoring || ctx.switching || !st.sbWall) return { sent: 0 };
  if (!(pos(Number(ctx.waiting)) * MARGIN >= o.minSol)) return { sent: 0 };
  if (cf.lastAt && now - cf.lastAt < o.everyMin * 60_000) return { sent: 0 };
  if (cf.times.filter((t) => now - t < DAY).length >= o.maxPerDay) return { sent: 0 };
  let chain, rd;
  try { chain = await io.chain(); rd = await chain.read(); }
  catch (e) { return fail(put, cf, now, say, `couldn't read the pool or wallet (${String(e?.message || e).slice(0, 120)}).`); }
  const plan = planCfAdd(o, { claimable: rd.claimable, walletSol: rd.walletSol, floorSol, positions: rd.positions, activeBinId: rd.activeBinId, wallTop: Number(st.sbWall?.bin), ledger: st.solBelow });
  if (!plan.add) {
    // looks again in 10 min (not every round: no RPC reads in a loop); said once per reason, at most every 6h (a
    // threshold not reached yet isn't worth a line)
    const tell = !/under the .* threshold/.test(plan.why) && (plan.why !== cf.said || now - cf.saidAt > 6 * 3_600_000);
    put({ cfAdd: { ...cf, holdUntil: now + 10 * 60_000, ...(tell ? { said: plan.why, saidAt: now } : {}) } });
    if (tell) say(`Creator fees into the wall: not this time, ${plan.why}.`);
    return { sent: 0, why: plan.why };
  }
  let built;
  try { built = await chain.build(rd.dlmm, plan); }
  catch (e) { return fail(put, cf, now, say, `couldn't build the add (${String(e?.message || e).slice(0, 120)}).`); }
  const chk = cfAddMessage(built.tx, plan, { me, pool: rd.pool, maxPrioritySol, guard });
  if (chk.why) return fail(put, cf, now, say, `refusing to sign the add: ${chk.why}.`);
  let sim;
  try { sim = await chain.simulate(chk.bytes, [me, rd.coinAta, rd.wsolAta]); }
  catch (e) { return fail(put, cf, now, say, `couldn't simulate the add (${String(e?.message || e).slice(0, 120)}).`); }
  const maxFee = 5000 + priorityLamports(chk.view.instructions) + 10_000;
  const bad = checkCfAddSim(sim, { pre: rd.pre, maxFeeLamports: maxFee });
  if (bad) return fail(put, cf, now, say, `not sent: ${bad}.`);
  const sigBytes = signBytes(signer, chk.bytes);
  const sig = bs58.encode(sigBytes);
  const wire = wireFromMessage(chk.bytes, new Map([[me, sigBytes]]));
  // booked as pending before it goes out: however the send ends, it is booked exactly once (here, or by cfResolve)
  const L = initLedger(st.solBelow);
  const pending = { sig, sol: plan.sol, kept: plan.kept, price: pos(Number(ctx.price)), lvbh: Number(built.lastValidBlockHeight) || null, at: now, snapSol: L.snap ? L.snap.sol : null, snapPrice: L.snap?.price || 0, bins: [plan.minBin, plan.maxBin], reserveY: rd.pool.reserveY };
  put({ cfAdd: { ...cf, pending } });
  // the one line per add (also the reason the proof tape shows for this transaction)
  say(`Creator fees into the wall: claiming ${sol4(plan.sol)} SOL of creator fees and adding it to the SOL-only wall below price (bins ${plan.minBin} to ${plan.maxBin})${plan.kept > 0 ? `; ${sol4(plan.kept)} SOL more is claimed and stays in your wallet` : ""}. No re-morph, no coin added.`);
  try {
    await send(wire);
  } catch (e) {
    const m = String(e?.message || e);
    if (/^failed on-chain/.test(m)) { const c2 = initCf(get().cfAdd); put({ cfAdd: { ...c2, pending: null } }); return fail(put, initCf(get().cfAdd), now, say, `the add failed on-chain (${m.slice(0, 120)}); nothing was added.`); }
    // anything else (not confirmed in time, the send's answer lost): it may still land. Kept pending: booked once if the
    // chain says it landed, dropped once its blockhash expires. No new add starts meanwhile.
    const c2 = initCf(get().cfAdd);
    put({ cfAdd: { ...c2, fails: Math.min(20, c2.fails + 1), holdUntil: now + 60_000 } });
    say(`  not confirmed yet (${m.slice(0, 120)}): booked only if the chain shows it landed.`);
    return { sent: 1, pending: true };
  }
  const a = await actualSol(chain, pending);
  put(bookCf(get(), { sol: a.sol, kept: plan.kept, price: pending.price, snapSol: pending.snapSol, snapPrice: pending.snapPrice, truthOn, now }));
  say(`  added ${sol4(a.sol)} SOL${a.planned ? " (booked as planned: the transaction couldn't be read back)" : ""}  https://solscan.io/tx/${sig}`);
  return { sent: 1, sol: a.sol, sig };
}
