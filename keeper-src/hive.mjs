// The Hive (roadmap phase 18): what every pool learned, shared.
//
// The site keeps, for many real coins, how each width did against the others over a day (netlify/lib/hive.mjs) and turns
// that into one curve: score by width, where width = half-width ÷ the coin's own daily volatility, so a calm coin and a
// wild one can learn from each other. The keeper uses the curve in one place only (memory.mjs pickWidth): while its own
// Memory is too young to judge a width, it takes the Hive's word instead of a random one. From then on its own results
// decide. Limits, gates and the 20% exploring stay as they are, and without a curve nothing changes.
// Off with settings "hive": { "enabled": false }.
//
// Pure functions (the fetch takes fetchFn so it tests offline). The study behind it: research/hive.
export const MULTS = Object.freeze([0.15, 0.25, 0.4, 0.6, 0.9, 1.35, 2, 3]);
export const hiveOpts = (cfg) => ({ enabled: cfg?.hive?.enabled !== false, everyHours: 6, staleDays: 7 });

const fin = (v) => typeof v === "number" && Number.isFinite(v);

/** The answer of /api/hive as a curve, or null when it isn't one (wrong length, not numbers, too few coins). */
export function cleanCurve(j) {
  const s = j?.scores;
  if (!Array.isArray(s) || s.length !== MULTS.length || !s.every((v) => fin(v) && Math.abs(v) <= 100)) return null;
  if (!fin(j.coins) || j.coins < 5) return null;
  return { scores: s.slice(), coins: Math.floor(j.coins), days: fin(j.days) && j.days >= 0 ? Math.floor(j.days) : 0 };
}

/** The curve's score for a width (half-width ÷ daily volatility), straight lines between the points on a log scale. */
export function curveAt(scores, mult) {
  if (!(mult > 0)) return null;
  const x = Math.log(mult), L = MULTS.map(Math.log);
  if (x <= L[0]) return scores[0];
  for (let i = 1; i < L.length; i++) if (x <= L[i]) return scores[i - 1] + ((scores[i] - scores[i - 1]) * (x - L[i - 1])) / (L[i] - L[i - 1]);
  return scores[scores.length - 1];
}

/**
 * How the Hive rates giving `agent` a width: a function width → score, or null when it can't say (no curve, no volatility
 * read, a pool with no real swing). widths: the Swarm's widths now; hourlyVolPct and binStep: this pool's traits (econTraits).
 * backstopAway: the Backstop sits in its own pool, so it isn't part of this pool's shape and the Hive has no say on it.
 */
export function hiveRate(curve, agent, widths, traits, { backstopAway = false } = {}) {
  if (backstopAway && agent === "backstop") return null;
  const hv = traits?.hourlyVolPct, bs = traits?.binStep;
  if (!curve?.scores || !fin(hv) || !fin(bs) || !(hv > 0.05) || !(bs > 0)) return null;
  const others = Object.entries(widths || {}).reduce((t, [id, w]) => t + (id === agent || (backstopAway && id === "backstop") ? 0 : Number(w) || 0), 0);
  const dayVol = (hv / 100) * Math.sqrt(24), bin = Math.log(1 + bs / 1e4);
  return (width) => curveAt(curve.scores, ((others + width) * bin) / dayVol);
}

/** GET <site>/api/hive → a clean curve; throws in plain words when there is none. */
export async function fetchCurve({ site, exclude, fetchFn = fetch, timeoutMs = 15_000 } = {}) {
  const r = await fetchFn(`${site}/api/hive?curve=1${exclude ? `&exclude=${encodeURIComponent(exclude)}` : ""}`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const c = cleanCurve(await r.json());
  if (!c) throw new Error("no usable answer");
  return c;
}
