// On-chain check behind /api/project-stats: a user keeper's signed report only counts if its wallet really holds Meteora
// DLMM positions in the pools the report covers, and the value it reports isn't above what those positions are worth.
//
// Why: the "coins" registry is written whenever /api/build or /api/rebalance builds a transaction (no signature, no proof
// the deposit landed), so being registered proves nothing. A report's signature proves who sent it, not that its numbers
// are true. The chain does.
//
// Cost: one Blobs read and one write per stats run (every verdict lives in one blob), and RPC only for keepers whose last
// on-chain look is older than ttlMs (1 hour): per keeper one getProgramAccounts (positions by owner + pool) plus a couple
// of getMultipleAccounts (active bin, bin arrays), and per pool one DLMM load, shared by every keeper on that pool.
// At most maxChecks keepers are looked up per run (newest reports first); the rest wait for the next run.
//
// Rules (judge):
//   - no positions (or only empty ones) in the report's pools → not counted ("noPositions"); a look that found none is
//     looked at again after failTtlMs (15 min), not ttlMs, so an honest keeper caught mid re-morph isn't out for an hour
//   - reported valueSol > chain value × (1 + tolPct) + tolSol → not counted ("valueAboveChain"). The tolerance covers
//     price moves between the report and the look (up to ttlMs apart) and pool money waiting in the wallet mid re-morph.
//     Reporting less than the chain shows is allowed: it can't inflate anything.
//   - the Truth Card's valueSol includes pool money waiting in the keeper wallet (re-morph dust and restore, reported as
//     armor.truth.dustSol), which no position shows: dustSol is taken off before the comparison, at most
//     chain × dustPct (5%) + dustSol (0.1 SOL) of it, so a made-up dustSol can't buy more than that.
//   - what the report says went through the position (holdSol, outSol, feesSol, putInSol, creatorFeesSol, compoundedSol,
//     networkFeesSol: the candidate's flowSol, their largest) above chain value × flowMult (20) + tolSol → not counted
//     ("flowsAboveChain"). Only valueSol is checked against the chain directly; without this a wallet with 0.01 SOL in a
//     pool could report 0.06 SOL of value and 1000 SOL of outSol / feesSol and move every users' sum. The bound is wide
//     on purpose: an honest card only gets there after a >20x pump that the position sold into (hold valued today).
//   - a pool that isn't paired with SOL can't be valued in SOL → not counted ("notSolPair")
//   - an RPC failure keeps the last look if there is one (stale: true), else not counted ("rpcError"), retried after failTtlMs
//   - no look yet and no budget left this run → not counted this time ("pending")
//   - sticky: once a report passed, that same report keeps passing without RPC. "Same" = the candidate's fp, a hash of the
//     whole stored report (not its `at`: /api/swarm accepts a new report with the same `at`, so an at-keyed pass could be
//     reused for new numbers). A keeper that stopped and withdrew keeps its last verified report.
//   - time: every look is bounded by checkTimeoutMs and the whole run by startedAt + deadlineMs (the function passes its
//     own start time, so slow store reads before it eat into the budget, not past the function's timeout).
//
// What every verdict also carries (the Arena and the stats use it; see netlify/lib/arena.mjs):
//   - chainSol / chainAt: what the keeper's positions were worth on-chain, and when that was measured. For a pass this is
//     the latest look that found positions ("held" in the cache entry), so a keeper that stopped and withdrew keeps the
//     value its passed report was backed by. The Arena's 0.1 SOL minimum uses this, never the self-reported holdSol.
//   - priceSol: the pool's price (SOL per coin, UI units) at that look, to value the deposit backfill's coin at today's price.
//   - inRangeSeen / inRangeAt: whether the active bin was inside one of the keeper's positions at the latest look (null:
//     no positions or no bin data). The streak tracker breaks a streak on any on-chain look that saw it outside.
//   - chainFeesSol: the unclaimed LP fees inside chainSol (null for a look from before this was kept). The Arena and the
//     stats add it to the fees the deposit backfill saw claimed, to bound a self-run keeper's reported LP fees.
//   - afterSol / afterAt: the first look that found positions taken at or after this exact report (by its `at`), so a
//     keeper that stopped reporting can be compared with the chain right after its last report (netlify/lib/arena.mjs).
//   - sticky passes are refreshed: a sticky pass whose last look (or failed look) is older than ttlMs gets a new look (after the keepers
//     that need a real check, within the same maxChecks and deadline budget). The refresh only updates the numbers above;
//     it never takes the pass away (a keeper that withdrew keeps its last verified report, as before).
import { PublicKey } from "@solana/web3.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const VERIFY_STORE = "verified-positions";
export const VERIFY_KEY = "v1";
export const VERIFY_DEFAULTS = { ttlMs: HOUR, failTtlMs: 15 * MIN, tolPct: 0.5, tolSol: 0.05, dustPct: 0.05, dustSol: 0.1, flowMult: 20, maxChecks: 24, concurrency: 4, checkTimeoutMs: 5_000, deadlineMs: 7_000, cacheTimeoutMs: 1_500, dropAfterMs: 30 * DAY };

// raw token amounts: the SDK gives decimal.js strings (exponent form past 1e21) and BNs; precision past 2^53 doesn't matter here
const amt = (v) => { const n = Number(typeof v === "string" ? v : v?.toString?.() ?? 0); return Number.isFinite(n) && n > 0 ? n : 0; };
class VerifyError extends Error { constructor(reason, msg) { super(msg || reason); this.reason = reason; } }

/** What `owner`'s positions in one loaded pool (a DLMM SDK instance) are worth in SOL, unclaimed fees included. */
export async function positionValueSol(dlmm, owner) {
  const X = dlmm.tokenX.publicKey.toBase58(), Y = dlmm.tokenY.publicKey.toBase58();
  if (X !== SOL_MINT && Y !== SOL_MINT) throw new VerifyError("notSolPair");
  const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(new PublicKey(owner));
  let x = 0, y = 0, fx = 0, fy = 0, inRange = null;
  const bin = Number(activeBin?.binId);
  for (const p of userPositions || []) {
    const d = p.positionData || {};
    x += amt(d.totalXAmount) + amt(d.feeX); y += amt(d.totalYAmount) + amt(d.feeY);
    fx += amt(d.feeX); fy += amt(d.feeY);
    // in range: the active bin inside any of the positions' bin ranges (null when the SDK gave no bin numbers)
    const lo = Number(d.lowerBinId ?? p.lowerBinId), hi = Number(d.upperBinId ?? p.upperBinId);
    if (Number.isFinite(bin) && Number.isFinite(lo) && Number.isFinite(hi)) inRange = inRange === true || (bin >= lo && bin <= hi);
  }
  const ax = x / 10 ** dlmm.tokenX.mint.decimals, ay = y / 10 ** dlmm.tokenY.mint.decimals;
  const xIsCoin = X !== SOL_MINT, p = Number(activeBin?.pricePerToken); // price of X in Y
  const priceSol = xIsCoin ? p : 1 / p;
  const sol = xIsCoin ? ay : ax, coin = xIsCoin ? ax : ay;
  // no usable price: count the SOL side only (never more than is provable)
  const value = sol + (Number.isFinite(priceSol) && priceSol > 0 ? coin * priceSol : 0);
  // the unclaimed LP fees inside that value, at the same price (no price and fees in coin: unknown, null)
  const fX = fx / 10 ** dlmm.tokenX.mint.decimals, fY = fy / 10 ** dlmm.tokenY.mint.decimals;
  const feeSol = xIsCoin ? fY : fX, feeCoin = xIsCoin ? fX : fY;
  const feesSol = Number.isFinite(priceSol) && priceSol > 0 ? feeSol + feeCoin * priceSol : feeCoin > 0 ? null : feeSol;
  return { valueSol: value, feesSol, positions: (userPositions || []).length, priceSol: Number.isFinite(priceSol) && priceSol > 0 ? priceSol : null, inRange: (userPositions || []).length ? inRange : null };
}

/** The verdict for one report against one on-chain look. `rep` = { valueSol, dustSol?, flowSol? } (a bare number = valueSol). */
export function judge(obs, rep, opts = {}) {
  const o = { ...VERIFY_DEFAULTS, ...opts };
  const r = rep != null && typeof rep === "object" ? rep : { valueSol: rep };
  if (!obs || !(obs.positions > 0) || !(obs.chainSol > 0)) return { ok: false, reason: "noPositions" };
  const v = Number(r.valueSol), dust = Math.min(Math.max(0, Number(r.dustSol) || 0), obs.chainSol * o.dustPct + o.dustSol);
  if (r.valueSol != null && Number.isFinite(v) && v - dust > obs.chainSol * (1 + o.tolPct) + o.tolSol) return { ok: false, reason: "valueAboveChain" };
  const f = Number(r.flowSol);
  if (r.flowSol != null && Number.isFinite(f) && f > obs.chainSol * o.flowMult + o.tolSol) return { ok: false, reason: "flowsAboveChain" };
  return { ok: true };
}

const withTimeout = (p, ms) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new VerifyError("rpcError", "timeout")), ms);
  p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
});

/**
 * Verdicts for the keepers that need one.
 *   candidates  [{ key: "<pool>:<keeper wallet>", owner: <keeper wallet>, pools: [main pool, 2% pool?], at, fp, valueSol, dustSol, flowSol }]
 *               fp: a hash of the whole report (sticky passes are keyed on it); no fp = never sticky
 *   cache       { load(): Promise<object|null>, save(object): Promise<void> }   (one blob holding every entry)
 *   loadPool    async (pool) => DLMM SDK instance (the only thing that touches the RPC; tests pass mocks)
 * Returns { verdicts: Map<key, { ok, reason?, chainSol?, chainAt?, priceSol?, chainFeesSol?, afterSol?, afterAt?, inRangeSeen?, inRangeAt?, stale?, via }>, summary }.
 */
export async function verifyKeepers({ candidates = [], cache, loadPool, now = Date.now(), opts = {} }) {
  const o = { ...VERIFY_DEFAULTS, ...opts };
  let entries = {};
  // a cache that can't be read is never written over (that would wipe every sticky pass); both are bounded in time
  let loadFailed = false;
  try { const got = await withTimeout(Promise.resolve().then(() => cache?.load()), o.cacheTimeoutMs); if (got && typeof got === "object" && got.entries && typeof got.entries === "object") entries = got.entries; } catch { loadFailed = true; }
  const poolsOf = (c) => (c.pools || []).join(",");
  const verdicts = new Map(), summary = { candidates: candidates.length, sticky: 0, cached: 0, checked: 0, refreshed: 0, stale: 0, failed: 0, pending: 0, excluded: {} };
  let dirty = false;
  // the on-chain numbers a verdict carries (see the header): chain value from the look itself, or (for a pass) from the
  // last look that found positions; in-range from the latest look
  const chainOf = (c, obs) => {
    const e = entries[c.key], pos = (x) => x && x.pools === poolsOf(c) && x.positions > 0 && x.chainSol > 0;
    const held = pos(e.held) ? e.held : pos(e.obs) ? e.obs : null; // entries from before "held" existed: their last look
    const src = obs || held; // a look judges with its own numbers; a sticky pass (no look this run) with the last that found positions
    const ir = obs && obs.pools === poolsOf(c) ? obs : e.obs && e.obs.pools === poolsOf(c) ? e.obs : null;
    // the first look (that found positions) taken after this report: a keeper that went quiet is compared with it
    const aft = e.after && e.after.rep === c.at && e.after.pools === poolsOf(c) && e.after.chainSol > 0 ? e.after : null;
    return { chainSol: src ? src.chainSol : undefined, chainAt: src ? src.at : null, priceSol: src?.priceSol ?? null,
      chainFeesSol: src && Number.isFinite(src.feesSol) ? src.feesSol : null,
      afterSol: aft ? aft.chainSol : null, afterAt: aft ? aft.at : null,
      inRangeSeen: ir && typeof ir.inRange === "boolean" ? ir.inRange : null, inRangeAt: ir && typeof ir.inRange === "boolean" ? ir.at : null };
  };
  const remember = (c, obs) => {
    const e = entries[c.key]; e.obs = obs; e.err = null;
    if (obs.positions > 0 && obs.chainSol > 0) {
      e.held = obs;
      if (Number(c.at) > 0 && obs.at >= Number(c.at) && !(e.after && e.after.rep === c.at && e.after.pools === obs.pools)) e.after = { rep: c.at, chainSol: obs.chainSol, at: obs.at, pools: obs.pools };
    }
    dirty = true;
  };
  const set = (c, v) => {
    verdicts.set(c.key, v);
    if (v.ok) { const e = entries[c.key]; if (c.fp && e.okFp !== c.fp) { e.okFp = c.fp; delete e.okAt; dirty = true; } }
    else summary.excluded[v.reason] = (summary.excluded[v.reason] || 0) + 1;
  };
  const queue = [], refresh = [];
  const fresh = (e, c) => e.obs && e.obs.pools === poolsOf(c) && now - e.obs.at < (e.obs.positions > 0 && e.obs.chainSol > 0 ? o.ttlMs : o.failTtlMs);
  for (const c of candidates) {
    const e = (entries[c.key] ||= {});
    if (!(now - Number(e.seen || 0) < DAY)) dirty = true; // keep "seen" roughly current without a write every run
    e.seen = now;
    if (c.fp && e.okFp === c.fp) {
      summary.sticky++; verdicts.set(c.key, { ok: true, ...chainOf(c, null), via: "sticky" });
      // its on-chain numbers are refreshed at most every ttlMs, after the real checks. ttlMs also after a look that found
      // no positions or failed: the pass stands whatever a refresh finds, so a withdrawn or unreadable keeper isn't
      // looked at every failTtlMs for good
      const looked = e.obs && e.obs.pools === poolsOf(c) && now - e.obs.at < o.ttlMs, failed = e.err && now - e.err.at < o.ttlMs;
      if (!looked && !failed) refresh.push(c);
      continue;
    }
    // a look is reused for ttlMs (one that found nothing for failTtlMs), and only for the same set of pools
    if (fresh(e, c)) { summary.cached++; set(c, { ...judge(e.obs, c, o), ...chainOf(c, e.obs), via: "cached" }); continue; }
    // a recent failure isn't retried before failTtlMs: the last good look (if any) stands in, else not counted
    if (e.err && now - e.err.at < o.failTtlMs) {
      summary.cached++;
      if (e.obs && e.obs.pools === poolsOf(c) && e.err.reason !== "notSolPair") { summary.stale++; set(c, { ...judge(e.obs, c, o), ...chainOf(c, e.obs), stale: true, via: "stale" }); }
      else set(c, { ok: false, reason: e.err.reason, via: "cached" });
      continue;
    }
    queue.push(c);
  }
  queue.sort((a, b) => b.at - a.at);
  // sticky refreshes: never looked at (no chain value yet) first, then the oldest look
  const lastLook = (c) => { const e = entries[c.key]; return e.obs && e.obs.pools === poolsOf(c) ? Number(e.obs.at) || 0 : -1; };
  refresh.sort((a, b) => lastLook(a) - lastLook(b));
  const budget = Math.max(0, o.maxChecks);
  const todo = [...queue.slice(0, budget), ...refresh.slice(0, Math.max(0, budget - queue.length)).map((c) => ({ ...c, refresh: true }))];
  const later = queue.slice(Math.min(queue.length, budget));
  const pools = new Map(); // one DLMM load per pool per run
  const pool = (p) => { if (!pools.has(p)) pools.set(p, Promise.resolve().then(() => loadPool(p))); return pools.get(p); };
  const deadline = (Number.isFinite(o.startedAt) ? o.startedAt : Date.now()) + o.deadlineMs;
  let closed = false; // past the deadline: late answers are ignored (their look still settles, handled, in the background)
  const look = async (c) => {
    let chainSol = 0, feesSol = 0, positions = 0, pair = null, priceSol = null, inRange = null;
    for (const p of c.pools) {
      const dlmm = await pool(p).catch((e) => { throw e instanceof VerifyError ? e : new VerifyError("rpcError", String(e?.message ?? e)); });
      // the 2% pool must be the same pair as the main pool: positions in some unrelated pool don't back this report
      const mints = [dlmm.tokenX.publicKey.toBase58(), dlmm.tokenY.publicKey.toBase58()].sort().join(":");
      if (pair == null) pair = mints; else if (mints !== pair) continue;
      const r = await positionValueSol(dlmm, c.owner);
      chainSol += r.valueSol; positions += r.positions; feesSol += r.feesSol == null ? NaN : Number(r.feesSol); // unknown in one pool: unknown (null in the verdict)
      if (priceSol == null && r.priceSol > 0) priceSol = r.priceSol;
      if (typeof r.inRange === "boolean") inRange = inRange === true || r.inRange;
    }
    return { chainSol, feesSol, positions, priceSol, inRange, at: now, pools: poolsOf(c) };
  };
  const fallback = (c, reason) => {
    if (c.refresh) return; // a sticky pass keeps its verdict whatever happens to the refresh
    const e = entries[c.key];
    if (e.obs && e.obs.pools === poolsOf(c)) { summary.stale++; set(c, { ...judge(e.obs, c, o), ...chainOf(c, e.obs), stale: true, via: "stale" }); }
    else set(c, { ok: false, reason, via: reason === "pending" ? "pending" : "checked" });
  };
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const c = todo[i++];
      const left = deadline - Date.now();
      if (closed || left <= 0) { if (!closed && !c.refresh) { summary.pending++; fallback(c, "pending"); } continue; }
      try {
        const obs = await withTimeout(look(c), Math.min(o.checkTimeoutMs, left));
        if (closed) continue;
        remember(c, obs);
        if (c.refresh) { summary.refreshed++; verdicts.set(c.key, { ok: true, ...chainOf(c, null), via: "sticky" }); continue; }
        summary.checked++;
        set(c, { ...judge(obs, c, o), ...chainOf(c, obs), via: "checked" });
      } catch (e) {
        if (closed) continue;
        summary.failed++;
        const reason = e instanceof VerifyError ? e.reason : "rpcError";
        entries[c.key].err = { at: now, reason }; dirty = true;
        // a pool that can never be valued in SOL isn't helped by an older look
        if (c.refresh) continue;
        if (reason === "notSolPair") set(c, { ok: false, reason, via: "checked" }); else fallback(c, reason);
      }
    }
  };
  if (todo.length) {
    let timer;
    const stop = new Promise((res) => { timer = setTimeout(res, Math.max(0, deadline - Date.now()) + 50); });
    await Promise.race([Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency, todo.length)) }, worker)), stop]);
    clearTimeout(timer); closed = true;
  }
  for (const c of [...todo, ...later]) if (!verdicts.has(c.key)) { summary.pending++; fallback(c, "pending"); }
  // forget keepers that haven't been asked about for a long time
  for (const [k, e] of Object.entries(entries)) if (!(now - Number(e.seen || 0) < o.dropAfterMs)) { delete entries[k]; dirty = true; }
  if (dirty && cache && !loadFailed) await withTimeout(Promise.resolve().then(() => cache.save({ v: 1, at: now, entries })), o.cacheTimeoutMs).catch(() => {});
  return { verdicts, summary };
}
