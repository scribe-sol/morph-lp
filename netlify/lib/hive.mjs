// The Hive (roadmap phase 18), the site's half: what every pool's market teaches about how wide a shape should be.
//
// One lesson = one coin, one day. The day is replayed with our replay (seeit.mjs, the keeper's own re-morph rules) once
// for each width, and what is kept is how each width did against the average of all of them that day. A crash hurts every
// width, so only the difference teaches. Widths are measured in the coin's own daily swing (the 48 hours before), so a
// calm coin and a wild one can be put together. Every coin counts once in the curve, however many days or pools it has, and
// the curve is the middle coin (the median), not the average, so a few odd or made-up pools can't bend it.
//
// Pure functions; netlify/functions/hive.mjs answers with the curve, hive-learn.mjs adds lessons. research/hive tests it.
import { MULTS } from "../../keeper-src/hive.mjs";
import { pathOf, runStrategy, hasProfile } from "./seeit.mjs";

export { MULTS };
export const DAY = 86400, KEEP_DAYS = 45, MIN_SOL = 1, MIN_LESSONS = 3, CAP = 3, MAX_HALF = 120; // the keeper's shapes reach at most 120 bins each side
const HOUR = 3600, LOOK = 48 * HOUR, r3 = (x) => Math.round(x * 1000) / 1000;
const mean = (a) => a.reduce((t, v) => t + v, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const okLesson = (l) => Array.isArray(l) && l.length === MULTS.length + 1 && Number.isFinite(l[0]) && l.slice(1).every((v) => v === null || (Number.isFinite(v) && Math.abs(v) <= CAP));

/** 1-hour candles (oldest first) + the pool's facts → lessons [[day start (s), ...one number per MULTS]], whole UTC days only.
 * A width the keeper couldn't use on this pool (past 120 bins, or under 3) is null: it was never really tried. */
export function lessonsFrom(candles, pool) {
  if (!Array.isArray(candles) || !candles.length || !hasProfile(pool) || !(pool.tvlSol >= MIN_SOL)) return [];
  const out = [], bin = Math.log(1 + pool.binStep / 1e4), last = candles[candles.length - 1].t + HOUR, dep = pool.tvlSol * 0.02;
  for (let t = Math.ceil((candles[0].t + LOOK) / DAY) * DAY; t + DAY <= last; t += DAY) {
    const before = candles.filter((c) => c.t >= t - LOOK && c.t < t), day = candles.filter((c) => c.t >= t && c.t < t + DAY);
    if (before.length < 24 || day.length < 12) continue;
    let s = 0; for (let i = 1; i < before.length; i++) s += Math.log(before[i].c / before[i - 1].c) ** 2;
    const sd = Math.sqrt((s / (before.length - 1)) * 24);
    if (!(sd > 0.003) || day.some((c) => Math.log(c.h / c.l) / bin > 2000)) continue; // no real swing, or a jump too big to replay
    const pts = pathOf(day, pool.binStep);
    const y = MULTS.map((m) => Math.round((m * sd) / bin)).map((R) => (R < 3 || R > MAX_HALF ? null : runStrategy(pts, { shape: { kind: "spot", R }, pool, depositSol: dep, remorphCostSol: dep * 0.0001 }).vsHoldPct));
    const tried = y.filter((v) => v !== null);
    if (tried.length < 3 || !tried.every(Number.isFinite)) continue;
    const m = mean(tried);
    out.push([t, ...y.map((v) => (v === null ? null : r3(Math.max(-CAP, Math.min(CAP, (v - m) / Math.max(0.2, sd * 10))))))]);
  }
  return out;
}

/** Old and new lessons of one coin together: one per day (the new one wins), the last KEEP_DAYS lessons. */
export function mergeLessons(a = [], b = []) {
  const m = new Map([...a, ...b].filter(okLesson).map((l) => [l[0], l]));
  return [...m.values()].sort((x, y) => x[0] - y[0]).slice(-KEEP_DAYS);
}

/** All pools' lessons → { scores, coins, days, pools }, or null. coins: { [pool]: { mint, lessons, morph } }; exclude: the
 * pool asking (its coin's other pools are left out too). A coin needs MIN_LESSONS days to count; a width needs 5 coins, else
 * it takes its neighbour's score. */
export function curveOf(coins, exclude = null) {
  const own = coins?.[exclude]?.mint, by = new Map();
  for (const [p, c] of Object.entries(coins || {})) { const lessons = (c?.lessons || []).filter(okLesson); if (p !== exclude && !(own && c.mint === own) && lessons.length) { const k = c.mint || p, x = by.get(k) || { lessons: [], pools: 0 }; x.lessons.push(...lessons); if (c.morph) x.pools++; by.set(k, x); } }
  const list = [...by.values()].filter((c) => c.lessons.length >= MIN_LESSONS);
  const raw = MULTS.map((_, i) => { const per = list.map((c) => c.lessons.map((l) => l[i + 1]).filter((v) => v !== null)).filter((v) => v.length >= MIN_LESSONS).map(mean); return per.length >= 5 ? r3(median(per)) : null; });
  if (raw.filter((v) => v !== null).length < 3) return null;
  const near = (i) => { for (let d = 0; d < raw.length; d++) for (const j of [i - d, i + d]) if (raw[j] != null) return raw[j]; };
  return { scores: raw.map((_, i) => near(i)), coins: list.length, days: list.reduce((t, c) => t + c.lessons.length, 0), pools: list.reduce((t, c) => t + c.pools, 0) };
}

/** Which pool learns next: never tried first, then the one tried longest ago (nothing tried in the last 20 hours). */
export function nextPool(want, coins, now) {
  return want.filter((w) => !(now - (coins[w.pool]?.tried || 0) < 20 * HOUR * 1000)).sort((a, b) => (coins[a.pool]?.tried || 0) - (coins[b.pool]?.tried || 0))[0] || null;
}
