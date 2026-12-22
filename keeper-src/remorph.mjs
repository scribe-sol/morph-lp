// Re-morph cost control: every re-morph has to pay for itself.
//
// A tester ran the keeper for about 6 hours and the constant re-morphing ate more in network fees than the pool
// earned. Every re-morph withdraws every position and reopens them: one transaction per position each way, each with
// a signature fee and a priority fee (an open is often charged on 800k compute units because it can't be test-run
// before the withdraw lands), plus the rent for any new bin array the shape reaches into (about 0.0715 SOL each,
// never refunded). Position rent comes back when a position closes, and the keeper never swaps.
//
// The rules (settings "remorph", all optional):
//   minMinutes 30   at least this long between re-morphs, unless price has left the shape for good (below)
//   maxPerDay  8    at most this many re-morphs in any 24 hours, on top of maxReMorphsPerDay (out of range included)
//   payback    1.5  the LP fees earned since the last re-morph must be at least payback × what this one costs
//   widenAfter 4    when this many re-morphs land within 6 hours, the next shapes are drawn widenStep (1.25×) wider,
//                   up to maxWiden (2×), and ease back one step per calm 12 hours
// A position that has been fully out of range for 15 minutes earns nothing, so it may re-morph straight away (still
// within maxPerDay; past it, Range Rescue's own rescuePerDay limit). Putting funds back in the pool, Last Stand and
// withdrawals are never blocked.
//
// Pure: no I/O. The keeper keeps the state in state.json (state.remorph). Unit-tested in test/remorph.test.mjs.

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const MAX_GAP = 8; // an anchor more than this many bins past the positions it opened isn't trusted (old reading instead)
const n = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const r6 = (x) => Math.round((Number(x) || 0) * 1e6) / 1e6;
const fmt = (x) => { const v = Number(x) || 0; return v >= 0.01 ? v.toFixed(3) : v.toFixed(4); };

/** Network cost estimates (SOL): a signature is 5,000 lamports; rent for a new bin array is never refunded. */
export const COSTS = { signatureSol: 0.000005, binArrayRentSol: 0.0715, defaultRemorphSol: 0.003 };
// reasons that are never blocked: putting funds back, first deposit, Last Stand, withdrawals
export const HARD = new Set(["restore", "redeploy", "first-deploy", "last-stand", "withdraw"]);
// reasons only held to the daily limit (one-off moves)
export const CAP_ONLY = new Set(["migrate"]);

export function remorphOpts(cfg) {
  const r = cfg?.remorph || {};
  return {
    minMinutes: n(r.minMinutes, 30, 0, 720),
    maxPerDay: Math.round(n(r.maxPerDay, 8, 1, 48)),
    payback: n(r.payback, 1.5, 0, 10),
    widenAfter: Math.round(n(r.widenAfter, 4, 2, 24)),
    widenStep: n(r.widenStep, 1.25, 1, 2),
    maxWiden: n(r.maxWiden, 2, 1, 3),
    outMinutes: n(r.outMinutes, 15, 0, 240), // fully out of range this long: allowed without the payback rule
    clusterHours: 6, calmHours: 12,
  };
}

export function initRemorph(st, { lastAt = null } = {}) {
  const s = st && typeof st === "object" ? st : {};
  return {
    times: Array.isArray(s.times) ? s.times.filter((x) => Array.isArray(x) && Number.isFinite(x[0])) : [], // [at, costSol, feesSol, reason]
    lastAt: Number(s.lastAt) > 0 ? Number(s.lastAt) : Number(lastAt) > 0 ? Number(lastAt) : null,
    bpLastAt: Number(s.bpLastAt) > 0 ? Number(s.bpLastAt) : null,
    widen: Number(s.widen) >= 1 ? Number(s.widen) : 1,
    widenAt: Number(s.widenAt) > 0 ? Number(s.widenAt) : null,
    outSince: Number(s.outSince) > 0 ? Number(s.outSince) : null,
    blocked: s.blocked || null, blockedAt: s.blockedAt || null, blockedCount: Number(s.blockedCount) || 0,
    holdUntil: Number(s.holdUntil) > 0 ? Number(s.holdUntil) : null,
    anchor: s.anchor && Number.isInteger(s.anchor.bin) ? s.anchor : null,
    fails: Number(s.fails) > 0 ? Math.floor(Number(s.fails)) : 0, // failed attempts in a row
    failHoldUntil: Number(s.failHoldUntil) > 0 ? Number(s.failHoldUntil) : null,
    // lifetime counters, published in the report (they start when a keeper first runs a version that has them:
    // countingSince says from when; seedLifetime can start total/main from the Truth Card's re-morph count, a lower
    // bound). total = re-morph batches that went through (main pool and the 2% pool), main = the main pool's alone,
    // failed = attempts that sent something and then stopped, blockedEpisodes = due re-morphs the gate held back
    // (counted once until the next re-morph goes through; blockedCount counts every check it was held, all time)
    total: cnt(s.total), main: cnt(s.main), failedTotal: cnt(s.failedTotal), blockedEpisodes: cnt(s.blockedEpisodes),
    ...(s.totalLowerBound ? { totalLowerBound: true } : {}),
    costSolTotal: Number(s.costSolTotal) > 0 ? Number(s.costSolTotal) : 0, feesSolTotal: Number(s.feesSolTotal) > 0 ? Number(s.feesSolTotal) : 0,
    countingSince: Number(s.countingSince) > 0 ? Number(s.countingSince) : Date.now(),
  };
}
const cnt = (v) => (Number(v) > 0 ? Math.floor(Number(v)) : 0);

const within = (st, ms, now) => st.times.filter((t) => now - t[0] < ms);

/** Track how long the position has been fully out of range. Returns the new state and the minutes out (0 = in range). */
export function tickOut(st, outOfRange, now = Date.now()) {
  const s = initRemorph(st);
  if (!outOfRange) return { st: { ...s, outSince: null }, minutesOut: 0 };
  const since = s.outSince || now;
  return { st: { ...s, outSince: since }, minutesOut: (now - since) / MIN };
}

/**
 * May this re-morph go ahead? args: { reason, outOfRange, minutesOut, feesSinceLastSol, estCostSol, now, lastAt? }.
 * reason: "drift", "out-of-range", "optional" (new Swarm split, compounding, top-ups, ...), "backstop", "ladder",
 * "migrate", or a hard-safety reason (restore, redeploy, first-deploy, last-stand, withdraw), which always passes.
 * lastAt overrides the time of the last re-morph (the Backstop pool keeps its own). Returns { ok, why, kind }.
 */
export function remorphGate(st, args = {}, o = remorphOpts({})) {
  const s = initRemorph(st);
  const now = args.now ?? Date.now();
  const reason = args.reason || "drift";
  if (HARD.has(reason)) return { ok: true, why: null, kind: "safety" };
  // a failed attempt backs off (5 min, doubling to 30 min while they keep failing), out of range and rescues included
  if (s.failHoldUntil > now) return { ok: false, kind: "failed", why: `the last ${s.fails > 1 ? `${s.fails} attempts` : "attempt"} failed; trying again in ${Math.ceil((s.failHoldUntil - now) / MIN)} min.` };
  const today = within(s, DAY, now).length;
  // Range Rescue (reason "rescue", only while price is outside the shape) skips this daily cap: Armor's own
  // rescuePerDay limits it, and the out-of-range wait and payback rules below still apply
  const rescue = reason === "rescue" && !!args.outOfRange;
  if (!rescue && today >= o.maxPerDay) return { ok: false, kind: "cap", why: `${today} re-morphs in the last 24h already (limit ${o.maxPerDay} a day). It waits until the oldest is 24h old${args.outOfRange ? ", even though price is outside the shape" : ""}.` };
  if (CAP_ONLY.has(reason)) return { ok: true, why: null, kind: "one-off" };
  if (args.outOfRange && (Number(args.minutesOut) || 0) >= o.outMinutes) return { ok: true, why: null, kind: rescue ? "rescue" : "out-of-range" };
  const last = args.lastAt !== undefined ? args.lastAt : s.lastAt;
  const mins = last ? (now - last) / MIN : Infinity;
  const fees = Math.max(0, Number(args.feesSinceLastSol) || 0);
  const cost = Math.max(0, Number(args.estCostSol) || 0);
  const need = o.payback * cost;
  const tooSoon = mins < o.minMinutes, unpaid = fees < need;
  if (!tooSoon && !unpaid) return { ok: true, why: null, kind: "pays" };
  const ago = mins < 1 ? "less than a minute" : mins < 120 ? `${Math.round(mins)} min` : `${(mins / 60).toFixed(1)}h`;
  const feeLine = `fees since (${fmt(fees)} SOL) don't cover its cost yet (about ${fmt(cost)} SOL${o.payback !== 1 ? `, needs ${o.payback}× that` : ""})`;
  const outLine = args.outOfRange ? ` Price has been outside the shape ${Math.floor(Number(args.minutesOut) || 0)} min; after ${o.outMinutes} min it re-morphs anyway.` : "";
  const why = tooSoon && unpaid ? `the last one was ${ago} ago and ${feeLine}.`
    : tooSoon ? `the last one was ${ago} ago (at least ${o.minMinutes} min between re-morphs).`
    : `${feeLine}.`;
  return { ok: false, kind: tooSoon ? "soon" : "payback", why: why + outLine };
}

/**
 * The gate with Range Rescue: when the daily limit (this gate's maxPerDay, or the keeper's own maxReMorphsPerDay `cap`
 * counted as `today`) is what blocks a position that is out of range, and Armor still allows a rescue today
 * (`rescueAllowed`), it asks again as reason "rescue", which skips the gate's daily cap (the 15-minute out-of-range
 * wait still applies). Returns { gate, rescue, args } (args: what the batch's second look must use too).
 */
export function gateWithRescue(st, args = {}, o = remorphOpts({}), { today = 0, cap = Infinity, outOfRange = !!args.outOfRange, rescueAllowed = false } = {}) {
  let gate = remorphGate(st, args, o);
  const rescue = !!outOfRange && !!args.outOfRange && !!rescueAllowed && (today >= cap || gate.kind === "cap");
  if (rescue && gate.kind === "cap") { args = { ...args, reason: "rescue" }; gate = remorphGate(st, args, o); }
  return { gate, rescue, args };
}

/** The width multiplier a re-morph made now uses: the current one eased back one widenStep per calm 12h, times another
 * widenStep when this re-morph would be the widenAfter-th within 6 hours (at most maxWiden). */
export function remorphWiden(st, now = Date.now(), o = remorphOpts({}), { next = false } = {}) {
  const s = initRemorph(st);
  let w = s.widen;
  const calmFrom = Math.max(s.lastAt || 0, s.widenAt || 0);
  if (w > 1 && calmFrom > 0) {
    const steps = Math.floor((now - calmFrom) / (o.calmHours * HOUR));
    for (let i = 0; i < steps && w > 1; i++) w = Math.max(1, w / o.widenStep);
  }
  if (next && within(s, o.clusterHours * HOUR, now).length + 1 >= o.widenAfter) w = Math.min(o.maxWiden, w * o.widenStep);
  w = Math.min(o.maxWiden, Math.max(1, w));
  return Math.round(w * 1000) / 1000;
}

/** A keeper from before the lifetime counters: start total and main from the main-pool re-morphs its Truth Card counted
 * (truth.compounds: every re-morph that put LP fees back, since truth.startAt), marked as a lower bound. Only when the
 * stored state has no total yet; otherwise unchanged. */
export function seedLifetime(raw, { compounds = 0, since = null } = {}) {
  const s = initRemorph(raw);
  if (raw && raw.total != null) return s;
  const c = cnt(compounds);
  if (!c) return s;
  return { ...s, total: c, main: c, totalLowerBound: true, countingSince: Number(since) > 0 ? Number(since) : s.countingSince };
}

/** Record a re-morph that went through: when, what it cost, the LP fees it claimed, and the width it used.
 * pool "backstop" re-centres the second pool: it counts toward the daily limit but keeps its own clock. */
export function recordRemorph(st, { now = Date.now(), costSol = 0, feesSol = 0, reason = "drift", widen = null, pool = "main", failed = false } = {}, o = remorphOpts({})) {
  const s = initRemorph(st);
  const times = [...within(s, 2 * DAY, now), [now, r6(costSol), r6(feesSol), String(reason).slice(0, 24)]].slice(-200);
  // lifetime counters: every batch that sent something costs; only one that went through counts as executed
  const life = { costSolTotal: r6(s.costSolTotal + Math.max(0, Number(costSol) || 0)), feesSolTotal: r6(s.feesSolTotal + Math.max(0, Number(feesSol) || 0)),
    ...(failed ? { failedTotal: s.failedTotal + 1 } : { total: s.total + 1, main: s.main + (pool === "main" ? 1 : 0) }) };
  // a main-pool re-morph that went through ends a run of failed attempts; a failed one that sent something keeps it
  const out = { ...s, ...life, times, blocked: null, holdUntil: null, ...(pool === "main" && !failed ? { fails: 0, failHoldUntil: null } : {}) };
  if (pool === "backstop") return { ...out, bpLastAt: now };
  const w = widen == null ? remorphWiden(s, now, o) : Math.min(o.maxWiden, Math.max(1, Number(widen) || 1));
  return { ...out, lastAt: now, widen: w, widenAt: w !== s.widen ? now : s.widenAt };
}

/** A re-morph attempt failed (a send was rejected or failed on-chain): back off 5 min, doubling per failure in a row
 * up to 30 min, so a failing send can't retry every round. It counts toward the daily limit only if something was sent
 * (the keeper calls recordRemorph with failed: true for that), so a send that never went out uses no slot. */
export function recordFailed(st, now = Date.now()) {
  const s = initRemorph(st);
  const fails = s.fails + 1;
  return { ...s, fails, failHoldUntil: now + Math.min(30, 5 * 2 ** (fails - 1)) * MIN };
}

/** A re-morph that was due but held back (for the report and the log). */
export function recordBlocked(st, why, now = Date.now(), holdMinutes = 0) {
  const s = initRemorph(st);
  return { ...s, blocked: why ? String(why).slice(0, 300) : null, blockedAt: why ? now : s.blockedAt, blockedCount: s.blockedCount + (why ? 1 : 0),
    blockedEpisodes: s.blockedEpisodes + (why && !s.blocked ? 1 : 0),
    holdUntil: holdMinutes > 0 ? now + holdMinutes * MIN : s.holdUntil };
}

/** What one built batch will cost before it is signed: signatures + priority fees (from each transaction's compute-budget
 * settings) + rent for every new bin array it opens. txs: [{ sigs, priorityLamports, binArrays }]. */
export function batchCost(txs) {
  let sol = 0, binArrays = 0;
  for (const t of txs || []) {
    sol += (Math.max(1, Number(t.sigs) || 1)) * COSTS.signatureSol + Math.max(0, Number(t.priorityLamports) || 0) / 1e9;
    binArrays += Math.max(0, Number(t.binArrays) || 0);
  }
  return { networkSol: r6(sol), binArrays, rentSol: r6(binArrays * COSTS.binArrayRentSol), totalSol: r6(sol + binArrays * COSTS.binArrayRentSol) };
}

/**
 * Where price is against the shape as it was built. A shape is centred on the bin it was opened at (the anchor); a
 * one-sided shape (a SOL bid wall below price, a coin sell wall above it, or what's left after one side was bought
 * through) has positions that sit entirely on one side, so measuring drift from the positions' own middle would say it
 * is always "off centre" and re-morph it every round. With an anchor that still matches the positions, drift is
 * measured from the anchor and the reach is the farther edge from it; without one it is exactly the old reading.
 * summary: /api/positions summary ({ lowerBinId, upperBinId, center, halfWidth, drift }); active: the active bin.
 * Returns { drift, half, inRange, outside, out, anchored }: inRange = the active bin is inside the positions (they
 * earn); outside = how many bins the active bin is past the nearest opened position edge (0 inside); out = price has
 * left the positions for real. A one-sided wall is opened a bin or so from price (anchor.gap: how far past its near
 * edge the anchor bin was at build time), so on that side it is out once price is at least 2 bins past the edge AND
 * further out than when it was built (gap + 1): right after a re-morph it is never out, whatever the gap. On the other
 * side, or for a shape around price (gap 0), it is out 2 bins past the edge, or past it with price at least 2 bins from
 * the anchor (a two-sided shape: one bin past the edge is out, as before). The cost control (15 minutes out before it
 * re-morphs without paying for itself, the daily limit) keeps this from re-morphing often. Time in range reads !out.
 * Without an anchor all of it is exactly the old reading (|drift| > halfWidth).
 */
export function shapeGeometry(summary, active, anchor) {
  const s = summary || {};
  const lo = s.lowerBinId, hi = s.upperBinId;
  const ok = anchor && Number.isInteger(anchor.bin) && Number.isInteger(active) && Number.isInteger(lo) && Number.isInteger(hi)
    && anchor.lo === lo && anchor.hi === hi && anchor.bin >= lo - MAX_GAP && anchor.bin <= hi + MAX_GAP;
  if (!ok) { const half = Number(s.halfWidth) || 0, drift = Number(s.drift) || 0, inR = Math.abs(drift) <= half; return { drift, half, inRange: inR, outside: inR ? 0 : Math.ceil(Math.abs(drift) - half), out: !inR, anchored: false }; }
  const drift = active - anchor.bin;
  const half = Math.max(1, hi - anchor.bin, anchor.bin - lo);
  const outside = active < lo ? lo - active : active > hi ? active - hi : 0;
  const inRange = outside === 0;
  const aSide = anchor.bin > hi ? 1 : anchor.bin < lo ? -1 : 0, pSide = active > hi ? 1 : active < lo ? -1 : 0;
  const gap = aSide > 0 ? anchor.bin - hi : aSide < 0 ? lo - anchor.bin : 0; // the build-time edge gap (= anchor.gap)
  const out = !inRange && (aSide !== 0 && pSide === aSide ? outside >= Math.max(2, gap + 1) : outside >= 2 || Math.abs(drift) >= 2);
  return { drift, half, inRange, outside, out, anchored: true, gap };
}

/** Price is above a shape that holds only SOL (coin worth under 1%): a SOL-only wall waiting below price, not a problem.
 * geo: shapeGeometry's reading. summary: coin = X, SOL = Y, as everywhere in the keeper. */
export function wallAbove(summary, geo, price) {
  const s = summary || {}, sol = Number(s.amountY) || 0, coin = (Number(s.amountX) || 0) * (Number(price) || 0);
  return !!geo?.out && geo.drift > 0 && sol > 0 && coin < 0.01 * (sol + coin);
}

/** The anchor to remember after a re-morph: the bin it was centred on, the span of the positions it opened, and the
 * build-time edge gap (how many bins the anchor bin sat past the nearest edge; 0 when the positions cover it). */
export function anchorFrom(activeBinId, opened) {
  if (!Number.isInteger(activeBinId) || !Array.isArray(opened) || !opened.length) return null;
  const lo = Math.min(...opened.map((p) => p.fromBinId)), hi = Math.max(...opened.map((p) => p.toBinId));
  if (!Number.isInteger(lo) || !Number.isInteger(hi)) return null;
  return { bin: activeBinId, lo, hi, gap: activeBinId > hi ? activeBinId - hi : activeBinId < lo ? lo - activeBinId : 0 };
}

/** report.remorph: re-morphs, what they cost and the LP fees they claimed in the last 24h, the last block, the widening. */
export function remorphReport(st, now = Date.now(), o = remorphOpts({}), { unclaimedSol = 0 } = {}) {
  const s = initRemorph(st);
  const d = within(s, DAY, now);
  return {
    last24h: d.length, costSol24h: r6(d.reduce((a, t) => a + (Number(t[1]) || 0), 0)),
    feesSol24h: r6(d.reduce((a, t) => a + (Number(t[2]) || 0), 0) + Math.max(0, Number(unclaimedSol) || 0)),
    blocked: s.blocked && now - (s.blockedAt || 0) < 30 * MIN ? s.blocked : null,
    widen: remorphWiden(s, now, o), maxPerDay: o.maxPerDay, minMinutes: o.minMinutes, payback: o.payback, lastAt: s.lastAt,
    // lifetime, since countingSince: re-morph batches that went through (total; main = the main pool's; totalLowerBound:
    // started from the Truth Card's count, so at least this many), attempts that stopped after sending (failedTotal),
    // checks at which a due re-morph was held back by the gate (blockedTotal = state.remorph.blockedCount, kept by
    // every keeper since the cost control shipped; blockedChecks is the same number under its older name), the holds
    // counted once each until the next re-morph (blockedEpisodes, from this version on), and what they cost and the
    // LP fees they claimed
    total: s.total, main: s.main, ...(s.totalLowerBound ? { totalLowerBound: true } : {}), failedTotal: s.failedTotal,
    blockedTotal: s.blockedCount, blockedChecks: s.blockedCount, blockedEpisodes: s.blockedEpisodes,
    costSolTotal: r6(s.costSolTotal), feesSolTotal: r6(s.feesSolTotal), countingSince: s.countingSince,
  };
}

export function describeRemorph(o) {
  return `Re-morph cost control: at least ${o.minMinutes} min between re-morphs, at most ${o.maxPerDay} a day, and each one waits until the LP fees earned since the last cover ${o.payback}× its network cost. Price fully outside the shape for ${o.outMinutes} min re-morphs anyway (within the daily limit). ${o.widenAfter} re-morphs within 6h draw the next shapes ${Math.round((o.widenStep - 1) * 100)}% wider (up to ${o.maxWiden}×).`;
}
