// A Shape Genome as deploy segments for /app (phase 4, Species). Pure; no DOM. Tested in test/genome-site.test.mjs.
//
// Same band math as the Swarm's legsOf() in keeper-src/swarm.mjs: Scalper on price (-c..c), Flank the next band out
// on each side, Backstop the outer band; each agent's share of the value is split over its bins above price (held as
// the coin) and at/below price (held as SOL); a band wider than one Meteora position (69 bins) is split into equal parts.
// The site may widen or tighten the whole shape (pool economics' width factor): every band is scaled by the same
// factor, which is how the keeper reads it back (agentOf() in swarm.mjs compares to halfWidth / (c + m + b)).
import { normalizeGenome, AGENTS } from "../netlify/lib/genome.mjs";

export const MAX_POSITION_BINS = 69; // legsOf() splits bands wider than this; /api/build allows < 70
export const BUILD_MAX_LEGS = 8;     // /api/build and /api/rebalance take 1-8 legs
export const BUILD_MAX_OFFSET = 200; // ... with offsets within ±200 bins

/** Widths scaled by f (each at least 1 bin), trimmed in proportion so the shape stays within maxR bins of price. */
export function scaleWidths(widths, f, maxR = BUILD_MAX_OFFSET) {
  const k = f > 0 && Number.isFinite(f) ? f : 1;
  const out = Object.fromEntries(AGENTS.map((id) => [id, Math.max(1, Math.round(widths[id] * k))]));
  const total = AGENTS.reduce((t, id) => t + out[id], 0);
  if (total > maxR) {
    const s = maxR / total;
    for (const id of AGENTS) out[id] = Math.max(1, Math.floor(out[id] * s));
  }
  return out;
}

/** legsOf() for these widths and weights: segments as offsets from the active bin, with the value split. */
export function bandLegs(widths, weights) {
  const { scalper: c, flank: m, backstop: b } = widths;
  const bands = [
    { id: "backstop", from: -(c + m + b), to: -(c + m + 1) },
    { id: "flank", from: -(c + m), to: -(c + 1) },
    { id: "scalper", from: -c, to: c },
    { id: "flank", from: c + 1, to: c + m },
    { id: "backstop", from: c + m + 1, to: c + m + b },
  ];
  const side = {};
  for (const x of bands) {
    const s = (side[x.id] ||= { above: 0, below: 0 });
    s.above += Math.max(0, x.to - Math.max(0, x.from) + 1);
    s.below += Math.max(0, Math.min(0, x.to) - x.from + 1);
  }
  const out = [];
  for (const x of bands) {
    const w = weights[x.id], s = side[x.id], width = x.to - x.from + 1;
    const parts = Math.ceil(width / MAX_POSITION_BINS);
    for (let k = 0, at = x.from; k < parts; k++) {
      const end = k === parts - 1 ? x.to : at + Math.ceil(width / parts) - 1;
      const pa = Math.max(0, end - Math.max(0, at) + 1), pb = Math.max(0, Math.min(0, end) - at + 1);
      const xs = s.above ? (w * pa) / s.above : 0, ys = s.below ? (w * pb) / s.below : 0;
      out.push({ fromOffset: at, toOffset: end, agent: x.id, xValueShare: xs, yValueShare: ys, valueShare: xs + ys });
      at = end + 1;
    }
  }
  return out;
}

/**
 * The deploy plan for a genome. factor: the economics width factor (1 = the genome's own widths). maxR: the furthest
 * offset allowed. maxLegs: positions allowed in one deposit (keep one spare when a coin-side gap may split the
 * Scalper band in two). If the scaled shape would need more positions than that, the factor is lowered until it fits.
 * Returns { genome, problems, widths, halfWidth, factor, segments } or null when the input isn't a genome.
 * @param {any} input
 * @param {{ factor?: number, maxR?: number, maxLegs?: number }} [opts]
 * @returns {{ genome: any, problems: string[], widths: Record<string, number>, halfWidth: number, factor: number,
 *   segments: { fromOffset: number, toOffset: number, agent: string, xValueShare: number, yValueShare: number, valueShare: number }[] } | null}
 */
export function genomePlan(input, { factor = 1, maxR = BUILD_MAX_OFFSET, maxLegs = BUILD_MAX_LEGS } = {}) {
  const { genome, problems } = normalizeGenome(input);
  if (!genome) return null;
  const R = Math.max(3, Math.min(BUILD_MAX_OFFSET, Math.floor(maxR)));
  let f = factor > 0 && Number.isFinite(factor) ? factor : 1, widths, segments;
  for (let i = 0; i < 60; i++) {
    widths = scaleWidths(genome.widths, f, R);
    segments = bandLegs(widths, genome.weights);
    if (segments.length <= maxLegs) break;
    f *= 0.95;
  }
  // legsOf() gives each agent its weight of the coin AND of the SOL (each side sums to 1: a 50/50 value mix). Halved here
  // so valueShare is a fraction of the whole position, as planSegments() gives it; the deposit and /api/rebalance only
  // use the x / y ratios, which don't change.
  segments = segments.map((g) => ({ ...g, xValueShare: g.xValueShare / 2, yValueShare: g.yValueShare / 2, valueShare: g.valueShare / 2 }));
  const halfWidth = AGENTS.reduce((t, id) => t + widths[id], 0);
  const base = AGENTS.reduce((t, id) => t + genome.widths[id], 0);
  return { genome, problems, widths, halfWidth, factor: Math.round((halfWidth / base) * 1000) / 1000, segments };
}

/** "<pool>:<owner>" with each part shortened, for labels. */
export function shortGenomeId(id) {
  const [p, o] = String(id || "").split(":");
  const s = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");
  return o ? `${s(p)}:${s(o)}` : s(p);
}
