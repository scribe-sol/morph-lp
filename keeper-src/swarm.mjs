// The Morph Swarm: the pool's liquidity is split between agents that compete on real fees.
//
//   Scalper   sits right on price, tight and dense: earns on every small trade
//   Flank     the next band out on each side: catches normal swings
//   Backstop  the outer band on each side: holds the line in big moves
//
// All agents are bands of the same contiguous shape in the same pool, owned by the same wallet.
// They never trade against each other. Every generation, each agent's fitness is the fees its
// positions earned per unit of capital it was given. Capital shifts toward the fittest agents
// (never below 10% or above 75% each), and the weakest agent mutates its width. The new genome
// is used on the next re-morph.

export const ROLES = [
  { id: "scalper", name: "Scalper", role: "Right on price. Earns on every small trade." },
  { id: "flank", name: "Flank", role: "The next band out. Catches normal swings." },
  { id: "backstop", name: "Backstop", role: "The outer band. Holds the line in big moves." },
];
const LIMITS = { scalper: [5, 40], flank: [10, 60], backstop: [10, 60] };
const MIN_W = 0.1, MAX_W = 0.75, MAX_HALF = 120;

export function initialGenome() {
  return { generation: 1, startedAt: Date.now(), widths: { scalper: 16, flank: 32, backstop: 32 },
    weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, fees: { scalper: 0, flank: 0, backstop: 0 },
    total: { scalper: 0, flank: 0, backstop: 0 }, seen: {}, history: [] };
}

/** The genome as shape segments, offsets from the active bin. Each agent gets its weight of the SOL and of the coin. */
export function legsOf(g) {
  const { scalper: c, flank: m, backstop: b } = g.widths;
  const bands = [
    { id: "backstop", from: -(c + m + b), to: -(c + m + 1) },
    { id: "flank", from: -(c + m), to: -(c + 1) },
    { id: "scalper", from: -c, to: c },
    { id: "flank", from: c + 1, to: c + m },
    { id: "backstop", from: c + m + 1, to: c + m + b },
  ];
  // bins above / below price per agent, to split each agent's weight across its bands
  const side = {};
  for (const x of bands) {
    const s = (side[x.id] ||= { above: 0, below: 0 });
    s.above += Math.max(0, x.to - Math.max(0, x.from) + 1);
    s.below += Math.max(0, Math.min(0, x.to) - x.from + 1);
  }
  const out = [];
  for (const x of bands) {
    const above = Math.max(0, x.to - Math.max(0, x.from) + 1), below = Math.max(0, Math.min(0, x.to) - x.from + 1);
    const w = g.weights[x.id], s = side[x.id];
    // split anything wider than one Meteora position (69 bins) into equal parts
    const parts = Math.ceil((x.to - x.from + 1) / 69), width = x.to - x.from + 1;
    for (let k = 0, at = x.from; k < parts; k++) {
      const end = k === parts - 1 ? x.to : at + Math.ceil(width / parts) - 1;
      const pa = Math.max(0, end - Math.max(0, at) + 1), pb = Math.max(0, Math.min(0, end) - at + 1);
      out.push({ fromOffset: at, toOffset: end, agent: x.id,
        xValueShare: s.above ? (w * pa) / s.above : 0, yValueShare: s.below ? (w * pb) / s.below : 0 });
      at = end + 1;
    }
    void above; void below;
  }
  return out;
}

/** Which agent a live position belongs to: where its centre sits in the shape, relative to the band edges. */
function agentOf(g, p, centre, halfWidth, backstopElsewhere) {
  const { scalper: c, flank: m, backstop: b } = g.liveWidths || g.widths; // liveWidths: the shape actually in the pool (quiet mode)
  const k = halfWidth / ((backstopElsewhere ? c + m : c + m + b) || 1); // the site widened or tightened the shape for volatility
  const d = Math.abs((p.lowerBinId + p.upperBinId) / 2 - centre);
  return d <= c * k + 0.5 ? "scalper" : d <= (c + m) * k + 0.5 ? "flank" : "backstop";
}

/** Credit each agent with the fees its positions earned since the last look. Value in SOL. */
export function creditFees(g, pos, backstopPos) {
  const s = pos.summary; if (!s) return 0;
  const price = Number(pos.price) || 0; let added = 0;
  const live = new Set();
  const credit = (p, a) => {
    live.add(p.address);
    const v = (p.feeY || 0) + (p.feeX || 0) * price;
    const prev = g.seen[p.address] || 0;
    if (v > prev) { g.fees[a] += v - prev; g.total[a] += v - prev; added += v - prev; }
    g.seen[p.address] = Math.max(prev, v);
  };
  for (const p of pos.positions) credit(p, agentOf(g, p, s.center, s.halfWidth, !!backstopPos));
  // the Backstop's own pool (higher fee tier): everything there is the Backstop's
  for (const p of backstopPos?.positions || []) credit(p, "backstop");
  for (const k of Object.keys(g.seen)) if (!live.has(k)) delete g.seen[k]; // closed positions
  return added;
}

/**
 * Instinct (roadmap phase 2): the toxic-flow sensor. For every position that is still open since the last
 * check, compare holding what it had then with what it holds now, both at today's price (fees excluded; they
 * are counted separately). When trades fill the position and price keeps moving past them, that difference is
 * what the LP lost to price moves and arbitrage (a markout, the per-check form of LVR). Positive = lost.
 * Positions opened or closed in between (re-morphs) are skipped for that step.
 */
export function markout(g, pos, backstopPos) {
  const s = pos.summary, price = Number(pos.price) || 0;
  if (!s || !(price > 0)) return null;
  g.loss ||= { scalper: 0, flank: 0, backstop: 0 };
  g.lossTotal ||= { scalper: 0, flank: 0, backstop: 0 };
  const prev = g.prevPos || {}, now = {}, step = { scalper: 0, flank: 0, backstop: 0 };
  const look = (p, a) => {
    const x = Number(p.amountX) || 0, y = Number(p.amountY) || 0;
    now[p.address] = [x, y];
    const q = prev[p.address]; if (!q) return;
    step[a] += (q[0] * price + q[1]) - (x * price + y);
  };
  for (const p of pos.positions) look(p, agentOf(g, p, s.center, s.halfWidth, !!backstopPos));
  for (const p of backstopPos?.positions || []) look(p, "backstop");
  for (const a of Object.keys(step)) { g.loss[a] += step[a]; g.lossTotal[a] += step[a]; }
  g.prevPos = now;
  return step;
}

/** Fitness per unit of capital: fees, minus what price moves took when net fitness is on (g.netWeight, default 1). */
export function fitnessOf(g, ids) {
  const k = g.netWeight ?? 1;
  const raw = Object.fromEntries(ids.map((id) => [id, (g.fees[id] - k * ((g.loss || {})[id] || 0)) / Math.max(0.05, g.weights[id])]));
  const lo = Math.min(...ids.map((id) => raw[id]));
  // the evolution step needs positive numbers: shift everything up when an agent is net negative, keeping the order
  return lo < 0 ? Object.fromEntries(ids.map((id) => [id, raw[id] - lo + 1e-9])) : raw;
}

/** One generation: shift capital to the fittest, mutate the weakest. Returns a short summary, or null if too early. */
export function evolve(g, minutes, rand = Math.random, pick = null) {
  if (Date.now() - g.startedAt < minutes * 60_000) return null;
  const ids = ROLES.map((r) => r.id);
  const fit = fitnessOf(g, ids);
  const sumFees = ids.reduce((t, id) => t + g.fees[id], 0);
  const before = { ...g.weights }, widthsBefore = { ...g.widths };
  if (sumFees > 0) {
    const mean = ids.reduce((t, id) => t + fit[id], 0) / ids.length;
    const target = Object.fromEntries(ids.map((id) => [id, g.weights[id] * (1 + 0.5 * (fit[id] / (mean || 1) - 1))]));
    const tsum = ids.reduce((t, id) => t + target[id], 0);
    // move at most 10 points per agent per generation, then keep every agent between 10% and 60%
    let w = Object.fromEntries(ids.map((id) => [id, Math.max(g.weights[id] - 0.1, Math.min(g.weights[id] + 0.1, target[id] / tsum))]));
    for (let i = 0; i < 8; i++) {
      const sum = ids.reduce((t, id) => t + w[id], 0);
      w = Object.fromEntries(ids.map((id) => [id, Math.min(MAX_W, Math.max(MIN_W, w[id] / sum))]));
    }
    const sum = ids.reduce((t, id) => t + w[id], 0);
    g.weights = Object.fromEntries(ids.map((id) => [id, Math.round((w[id] / sum) * 1000) / 1000]));
    // the weakest agent mutates its width by up to ±20%
    const worst = ids.reduce((a, b) => (fit[b] < fit[a] ? b : a));
    const [lo, hi] = LIMITS[worst];
    g.widths[worst] = pick ? pick(worst, g.widths[worst]) : Math.max(lo, Math.min(hi, Math.round(g.widths[worst] * (0.8 + 0.4 * rand()))));
    const half = ids.reduce((t, id) => t + g.widths[id], 0);
    if (half > MAX_HALF) g.widths[worst] -= half - MAX_HALF;
  }
  const loss = { ...(g.loss || { scalper: 0, flank: 0, backstop: 0 }) };
  const net = Object.fromEntries(ids.map((id) => [id, Math.round((g.fees[id] - (loss[id] || 0)) * 1e6) / 1e6]));
  const entry = { generation: g.generation, endedAt: Date.now(), fees: { ...g.fees }, loss, net, netFitness: (g.netWeight ?? 1) > 0, weightsBefore: before, weightsAfter: { ...g.weights },
    widthsBefore, widthsAfter: { ...g.widths } };
  g.history = [...(g.history || []), entry].slice(-24);
  g.generation += 1; g.startedAt = Date.now();
  g.fees = { scalper: 0, flank: 0, backstop: 0 }; g.loss = { scalper: 0, flank: 0, backstop: 0 };
  const moved = ids.reduce((t, id) => t + Math.abs(g.weights[id] - before[id]), 0);
  return { entry, moved };
}

/** Sleep mode: a generation that ran asleep is not judged. Its clock restarts and its fees are dropped from the
 *  generation (they stay in the all-time totals). Returns true if a generation was due. */
export function restGeneration(g, minutes) {
  if (Date.now() - g.startedAt < minutes * 60_000) return false;
  g.startedAt = Date.now(); g.fees = { scalper: 0, flank: 0, backstop: 0 }; g.loss = { scalper: 0, flank: 0, backstop: 0 };
  return true;
}

/** The public report the dashboard shows (signed by the keeper before it's published). */
// genome: this Swarm as a Shape Genome (netlify/lib/genome.mjs); seededFrom: the genome it was born from, if any
export function report(g, { pool, owner, minutes, backstopPool, memory, lastStand, quiet, jarvis, feeSplit, instinct, budget, genome, seededFrom }) {
  return { pool, owner, at: Date.now(), budget: budget || undefined, generation: g.generation, startedAt: g.startedAt, minutes, backstopPool: backstopPool || undefined, memory: memory || undefined, lastStand: lastStand || undefined, quiet: quiet || undefined, jarvis: jarvis || undefined, feeSplit: feeSplit || undefined, instinct: instinct || undefined,
    genome: genome || undefined, seededFrom: seededFrom || undefined,
    nextEvolutionAt: g.startedAt + minutes * 60_000,
    agents: ROLES.map((r) => ({ ...r, weight: g.weights[r.id], halfWidth: g.widths[r.id], feesThisGen: g.fees[r.id], feesTotal: g.total[r.id],
      lossThisGen: Math.round(((g.loss || {})[r.id] || 0) * 1e6) / 1e6, lossTotal: Math.round(((g.lossTotal || {})[r.id] || 0) * 1e6) / 1e6 })),
    history: (g.history || []).slice(-12) };
}
