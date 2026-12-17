// Minimum shape width (settings "minWidthBins", off by default).
//
// A narrow shape in a trending market is re-centred over and over, and every re-centre locks in what price did to it
// (on the MORPH pool, 234 re-centres during a 4.4× run: about +5.9 SOL of fees, about −34 SOL against just holding).
// minWidthBins floors the total width of
// every main-pool shape the keeper sends (the Swarm's genome, Memory's lean, the quiet and sleep shapes, Evolution 2,
// Launch Armor, pool economics, a shape being put back): when the shape is narrower, it is scaled out around price to
// at least that many bins, held to the same limits as every other widening (at most 69 bins per position, 120 bins
// from price; keeper-src/econ.mjs econWidthLegs), so it can stop short of the floor on a shape that can't stretch that
// far. The Backstop's own pool keeps its own width.
//
// The site scales a shape for volatility after the keeper sends it (×0.8 to ×1.4, unless the shape is sent as is), so
// the floor is applied against the last factor the site used when that was a tightening one.
//
// Pure: no I/O. Unit-tested in test/keeper-trend.test.mjs.
import { econWidthLegs } from "./econ.mjs";

/** settings.minWidthBins → a whole number of bins (3 to 241), or null (off: shapes unchanged). */
export function minWidthOpt(cfg) {
  const v = cfg?.minWidthBins;
  if (v == null || v === false || v === "") return null;
  const x = Number(v);
  if (!Number.isFinite(x) || x < 3) return null;
  return Math.min(241, Math.round(x));
}

/** A shape's total width in bins, from its lowest to its highest offset. */
export function shapeWidth(legs) {
  if (!Array.isArray(legs) || !legs.length) return 0;
  return Math.max(...legs.map((l) => l.toOffset)) - Math.min(...legs.map((l) => l.fromOffset)) + 1;
}

/**
 * Floor the shape's total width at minBins. serverFactor: the factor the site will scale the shape by afterwards
 * (the last volatility factor it used; only a tightening one, below 1, matters; 1 when the shape is sent as is).
 * Returns { legs, k, from, to, short }: k = how much it was widened (1 = untouched), from/to = width before/after
 * (before the site's own scaling), short = the limits stopped it below the floor.
 */
export function floorWidth(legs, minBins, { serverFactor = 1 } = {}) {
  const from = shapeWidth(legs);
  if (!minBins || !(from > 0)) return { legs, k: 1, from, to: from, short: false };
  const f = Number(serverFactor) > 0 && Number(serverFactor) < 1 ? Math.max(0.8, Number(serverFactor)) : 1;
  const want = Math.ceil(minBins / f);
  if (from >= want) return { legs, k: 1, from, to: from, short: false };
  // offsets right at price stay put and k is rounded, so a first try can land a bin or two short: ask a little more
  let k = want / from, ew = econWidthLegs(legs, k), to = shapeWidth(ew.legs);
  for (let i = 0; i < 8 && to < want && ew.k >= Math.round(k * 100) / 100 - 0.001; i++) {
    k = k * (want / Math.max(1, to)) + 0.01;
    const next = econWidthLegs(legs, k), w = shapeWidth(next.legs);
    if (w <= to) break; // held at the limits
    ew = next; to = w;
  }
  return { legs: ew.legs, k: ew.k, from, to, short: to < want };
}
