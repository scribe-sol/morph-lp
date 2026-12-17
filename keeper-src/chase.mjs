// Don't chase pumps (settings pumpRecentreLagMin, pumpRecentreStep).
//
// On the MORPH pool (1% bins) during a 4.4× run the keeper re-centred narrow shapes 234 times: about +5.9 SOL of fees
// but about −34 SOL against just holding. The concern this guards against: a re-centre after a leg up moves the SOL
// side up with price, so the bins where the pool sold its coin stop being there to buy it back on a dip.
//
// In a "trend up" or "pump" market (keeper-src/regime.mjs), when price is past the re-morph point on the UP side (or
// has left the shape above it):
//   1. Lag: the keeper waits pumpRecentreLagMin minutes (counted from when that first happened, reset as soon as price
//      comes back or the market stops trending up) before it moves the shape up. Optional re-morphs (creator fees, a
//      new Swarm split, compounding, top-ups, the fee ladder) wait too: each would re-centre on today's price.
//   2. Step: when it does move up (and on any re-morph made while price sits above the shape's centre in such a
//      market), the shape moves only pumpRecentreStep of the way toward price. The bins between the old centre and
//      price stay in the shape (holding SOL after the sell-off), so a dip buys the coin back there instead of the
//      pool re-buying at the top. Price always stays inside the new shape (at least a quarter of the upper side, at
//      least 2 bins, is kept above it); bins that would land more than 120 below price are cut off.
//
// Safety always wins: the lag is capped at 4 hours (MAX_LAG_MIN); price at least max(10, the shape's half width) bins past
// the top edge moves it at once (part-way, as above); putting withdrawn funds back and moving the Backstop to its own
// pool (migration) are never held (the Backstop pool's own re-centre waits and steps like the shape, its clock starting
// over after each part-way move, as the main shape's does after each re-morph); after the lag the usual cost control,
// daily limits and Range Rescue apply. Guardian pulls are a separate process and are not affected. It can change how
// many re-morphs happen (a part-way move leaves less room above price, so price can leave the top sooner), but every one still goes through the same cost control (30 min apart, 8 a day by default),
// the daily limit and the same position limits, so it can't make re-morphs more frequent than those allow or larger.
//
// Defaults: off (lag 0, step 1: exactly the old behaviour) unless the keeper opts in, with "pumpGuard": true or by
// setting either key; then lag 60 min and step 0.5 for whichever key it doesn't set. A coin-mode Evolution 2 policy
// block does NOT switch it on by itself: in a simulated replay of MORPH's 4.4× run (toy pool model, Dec 2026) the
// lag and the step did no better against holding than re-centring at once, and the step added re-morphs.
// (To make coin-mode policy keepers opt in automatically, add `(!!cfg?.policy && cfg.policy.mode !== "lp")` to optIn.)
//
// Pure: no I/O. Unit-tested in test/keeper-chase.test.mjs.

const MIN = 60_000;
export const MAX_LAG_MIN = 240;
export const PUMP_GUARD = { lagMin: 60, step: 0.5 };
const UP = new Set(["trend up", "pump"]);
const set = (v) => v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v));

/** settings → { lagMin, step, on, source }. on: false = exactly the old behaviour (lag 0, step 1). */
export function pumpOpts(cfg) {
  const hasLag = set(cfg?.pumpRecentreLagMin), hasStep = set(cfg?.pumpRecentreStep);
  const optIn = cfg?.pumpGuard === true || hasLag || hasStep;
  const lagMin = hasLag ? Math.min(MAX_LAG_MIN, Math.max(0, Number(cfg.pumpRecentreLagMin))) : optIn ? PUMP_GUARD.lagMin : 0;
  const step = hasStep ? Math.min(1, Math.max(0, Number(cfg.pumpRecentreStep))) : optIn ? PUMP_GUARD.step : 1;
  return { lagMin, step, on: lagMin > 0 || step < 1, source: optIn ? "settings" : "off" };
}

/** A regime name the guard acts in. */
export const upMarket = (regime) => UP.has(typeof regime === "string" ? regime : regime?.name);

/** Bins past the top edge at which the shape moves without waiting. */
export const forceBins = (half) => Math.max(10, Math.round(Number(half) || 0));

/**
 * One check. args: { regime (name), up (price is past the re-morph point above the centre, or out of the shape above
 * it), outside (bins past the nearest edge), half (the shape's half width), now }. Returns { st, hold, waited (min),
 * forced, why }. hold: true = no re-morph this check (except putting funds back / moving the Backstop to its own pool).
 */
export function pumpHold(st, { regime, up, outside = 0, half = 0, now = Date.now() } = {}, o = pumpOpts({})) {
  const s = { since: Number(st?.since) > 0 ? Number(st.since) : null, holds: Number(st?.holds) > 0 ? Math.floor(Number(st.holds)) : 0, lastHoldAt: Number(st?.lastHoldAt) || null };
  if (!(o.lagMin > 0) || !up || !upMarket(regime)) return { st: { ...s, since: null }, hold: false, waited: 0, forced: false, why: null };
  const since = s.since || now, waited = (now - since) / MIN;
  const lag = Math.min(MAX_LAG_MIN, o.lagMin);
  const forced = (Number(outside) || 0) >= forceBins(half);
  const hold = waited < lag && !forced;
  const out = { ...s, since, ...(hold ? { lastHoldAt: now, holds: s.holds + (s.since ? 0 : 1) } : {}) };
  const why = hold ? `${regime}: price is above the shape's re-morph point; waiting ${Math.ceil(lag - waited)} more min before moving the shape up (pumpRecentreLagMin ${lag}), so a dip can buy the coin back`
    : forced ? `${regime}: price is ${outside} bins past the top of the shape (more than ${forceBins(half)}), moving now`
    : `${regime}: waited ${Math.round(waited)} min, moving the shape up`;
  return { st: out, hold, waited, forced, why };
}

/**
 * Move the shape only part of the way toward price. legs: offsets from the active bin (price), as /api/rebalance takes
 * them. drift: how many bins price is above the bin the shape was centred on (only > 0 moves anything). The shape keeps
 * its legs, widths and per-bin density; it is drawn d = round((1 − step) × drift) bins lower, and each leg's coin and
 * SOL shares are re-split for the side of price its bins now sit on; bins past maxOffset below price are cut off (a leg
 * left with none is dropped). Returns { legs, d } (d = 0: legs unchanged).
 */
export function stepShift(legs, { drift = 0, step = 1, maxOffset = 120 } = {}) {
  if (!Array.isArray(legs) || !legs.length || !(step < 1) || !(drift > 0)) return { legs, d: 0 };
  const hi = Math.max(...legs.map((l) => l.toOffset));
  let d = Math.round((1 - Math.max(0, step)) * drift);
  d = Math.min(d, hi - Math.max(2, Math.ceil(hi * 0.25))); // price stays inside, with room above it
  if (!(d > 0)) return { legs, d: 0 };
  const above = (f, t) => (t >= 0 ? t - Math.max(0, f) + 1 : 0), below = (f, t) => (f <= 0 ? Math.min(0, t) - f + 1 : 0);
  // drawn lower; whatever would land past maxOffset bins below price is cut off (a leg entirely past it is dropped)
  const raw = legs.map((l) => {
    const pa = above(l.fromOffset, l.toOffset), pb = below(l.fromOffset, l.toOffset);
    const mx = pa > 0 ? (Number(l.xValueShare) || 0) / pa : null, my = pb > 0 ? (Number(l.yValueShare) || 0) / pb : null;
    const f = Math.max(-maxOffset, l.fromOffset - d), t = l.toOffset - d;
    return { l, f, t, x: (mx ?? my ?? 0) * above(f, t), y: (my ?? mx ?? 0) * below(f, t) };
  }).filter((r) => r.t >= r.f);
  const sx = raw.reduce((a, r) => a + r.x, 0), sy = raw.reduce((a, r) => a + r.y, 0);
  return { d, legs: raw.map((r) => ({ ...r.l, fromOffset: r.f, toOffset: r.t, xValueShare: sx > 0 ? r.x / sx : 0, yValueShare: sy > 0 ? r.y / sy : 0 })) };
}

/** The centre bin for a satellite pool (the Backstop's) moving part-way from where it sits toward price. */
export function stepCentre(from, to, step) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || !(step < 1) || to <= from) return to;
  return from + Math.max(1, Math.round((to - from) * Math.max(0, step)));
}

/** report.pumpGuard */
export function pumpReport(st, o) {
  if (!o?.on) return null;
  return { lagMin: o.lagMin, step: o.step, source: o.source, holding: !!st?.since, since: st?.since || null, holds: Number(st?.holds) || 0, lastHoldAt: st?.lastHoldAt || null };
}

export function describePump(o) {
  if (!o.on) return "Pump guard: off (re-centres up as soon as price passes the re-morph point, as before). Turn on with pumpGuard: true, or pumpRecentreLagMin / pumpRecentreStep.";
  return `Pump guard (${o.source}): in a trend up or pump, ${o.lagMin > 0 ? `waits ${o.lagMin} min (at most ${MAX_LAG_MIN}) before moving the shape up` : "doesn't wait"}${o.step < 1 ? ` and moves it ${Math.round(o.step * 100)}% of the way to price, keeping the bins below so dips buy the coin back` : ""}. Price far above the shape moves it at once; putting funds back is never held.`;
}
