// The Swarm genome as EVM ranges. The Solana Swarm counts widths in Meteora bins (1% each at bin step 100).
// On a Uniswap v3-style pool the unit is one tick-spacing interval (2% at the 1% fee tier, 0.5% at 0.25%...),
// so widths are converted by price distance. Interval 0 holds the current price and is skipped, so every
// position is single-sided: the coin sits above price, the native token below. Each agent gets one range on
// each side, sized by its share of the capital.

const IDS = ["scalper", "flank", "backstop"];

/** Tick-spacing intervals per Meteora bin of `binPct` percent. */
export function intervalsPerBin(tickSpacing, binPct = 1) {
  return Math.log(1 + binPct / 100) / (tickSpacing * Math.log(1.0001));
}

/** Widths in intervals for the genome's widths in bins (each at least 1). */
export function intervalWidths(widths, tickSpacing, binPct = 1) {
  const k = intervalsPerBin(tickSpacing, binPct);
  return Object.fromEntries(IDS.map((id) => [id, Math.max(1, Math.round(widths[id] * k))]));
}

/**
 * Segments for /api/evm/build: [{ from, to, agent, side }] in intervals from price (coin direction),
 * with each agent's share of the native (below) and coin (above).
 */
export function segmentsOf(g, tickSpacing, { binPct = 1, native = 0, coin = 0, coinDecimals = 18, nativeDecimals = 18 } = {}) {
  const w = intervalWidths(g.liveWidths || g.widths, tickSpacing, binPct);
  const out = []; let at = 1;
  for (const id of IDS) {
    const n = w[id], share = g.weights[id];
    out.push({ agent: id, side: "coin", from: at, to: at + n - 1, amount: dec(coin * share, coinDecimals) });
    out.push({ agent: id, side: "native", from: -(at + n - 1), to: -at, amount: dec(native * share, nativeDecimals) });
    at += n;
  }
  return { segments: out.filter((s) => Number(s.amount) > 0), halfIntervals: at - 1, widths: w };
}

/** Which agent a live position belongs to: how far its middle sits from the shape's centre interval. */
export function agentOfRange(p, centreTick, tickSpacing, w) {
  const mid = (p.tickLower + p.tickUpper) / 2, d = Math.abs(mid - centreTick) / tickSpacing;
  return d <= w.scalper + 0.5 ? "scalper" : d <= w.scalper + w.flank + 0.5 ? "flank" : "backstop";
}

/** A decimal string with at most `d` places (rounded down), for the site's amount fields. */
export function dec(x, d = 18) {
  if (!(x > 0) || !isFinite(x)) return "0";
  // whole part and fraction separately, so big amounts don't lose precision
  const p = Math.min(d, 9), whole = Math.floor(x), frac = Math.floor((x - whole) * 10 ** p);
  const s = `${whole.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 0 })}.${String(frac).padStart(p, "0")}`;
  return s.replace(/\.?0+$/, "") || "0";
}
