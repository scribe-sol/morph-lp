// A keeper that waited for its coin to graduate (netlify/lib/gradstart.mjs) opens into an EMPTY pool, and anyone may move an
// empty Meteora pool's price for free. So until its first positions are open, the pool's price is checked against the coin's
// graduated market right before the money goes in, and again on the bin the opens were built for. Afterwards the keeper is often
// alone in that pool, with nothing above its SOL to stop a push up: every later re-morph and put-back is checked the same way,
// with room for the pool's ordinary lag. Withdraws never are. Pure; no network.
export const GATE_LATER = 10;

/** settings.launchGate: { offPct } → the furthest the pool may be from the market, in %, or 0 (off). */
export const gateOpt = (cfg) => { const g = cfg?.launchGate; if (!g) return 0; const n = Number(g.offPct); return n > 0 && n <= 10 ? n : 3; };

/**
 * Why nothing may be opened now, or null. pos: /api/positions of the pool · market: { price } of the graduated pool · builtBin:
 * the pool's bin the opens were built around (once they are built).
 */
export function gateWhy({ pos, market, offPct, builtBin = null }) {
  const p = Number(pos?.price), m = Number(market?.price);
  if (!(m > 0) || !(p > 0)) return "Waiting: couldn't check the pool's price against the coin's market just now.";
  if (Math.abs(p / m - 1) * 100 > offPct) return `Waiting: the pool's price is over ${offPct}% away from the coin's market. Nothing was moved.`;
  if (builtBin != null && builtBin !== pos.activeBinId) return "Waiting: the pool's price moved while the opens were built. Nothing was moved.";
  return null;
}
