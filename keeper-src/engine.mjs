// Site engine: the keeper runs the same shape search as morphliquidity.fun (src/core), on this pool's own
// Meteora candles, and deploys the winner. Bundled into the keeper by esbuild, so nothing is sent anywhere.
//
// What it does, the same way the site's Evolve button does:
//   - 5-minute candles, the first 70% to evolve on and the last 30% held out to judge;
//   - Meteora's own Spot / Curve / Bid-Ask shapes at five widths are scored on the same held-out candles;
//   - the keeper deploys whichever did best on the held-out part: the evolved shape or a plain Meteora shape.
// SOL-only Bid-Ask ladders are left out here: they are placed once and never re-morphed, and a keeper re-morph
// would leave the coin they bought sitting in the wallet.
import { decode } from "../src/core/genome.js";
import { windowsFromCandles } from "../src/core/market.js";
import { makeRng } from "../src/core/rng.js";
import { DEFAULT_SIM, score } from "../src/core/sim.js";
import { runToEnd } from "../src/core/evolve.js";
import { presetGrid } from "../src/core/presets.js";
import { planSegments } from "../src/deploy/plan.js";

const num = (v, lo, hi, d) => { const x = Number(v); return Number.isFinite(x) && v !== "" && v != null ? Math.min(hi, Math.max(lo, x)) : d; };

export function engineOpts(cfg) {
  const e = cfg?.shape || {};
  return {
    on: e.engine === "site",
    generations: Math.round(num(e.generations, 10, 150, 50)),
    population: Math.round(num(e.population, 16, 80, 40)),
    risk: num(e.risk, 0, 1, 0.5),
    historyDays: num(e.historyDays, 1, 7, 7),
    // a fresh search happens at most this often, and only right before a re-morph that price forces
    refreshHours: num(e.refreshHours, 1, 168, 12),
    // use the evolved shape's own re-morph point (its trigger gene) instead of the keeper's trigger setting
    useShapeTrigger: e.useShapeTrigger !== false,
  };
}

const MIN_CANDLES = 300;
const CHUNK_S = 8 * 3600; // Meteora serves at most 8 hours of 5-minute candles per request

/** This pool's 5-minute candles from Meteora, oldest first: price in token Y per token X, volume in USD. */
export async function fetchCandles(pool, days = 7, { fetchFn = fetch, nowS = Math.floor(Date.now() / 1000), pause = 250 } = {}) {
  const rows = new Map();
  let emptyRun = 0;
  for (let end = nowS; end > nowS - days * 86400; end -= CHUNK_S) {
    const start = Math.max(end - CHUNK_S, nowS - days * 86400);
    let j = null;
    for (let tries = 0; tries < 3 && !j; tries++) {
      try {
        const r = await fetchFn(`https://dlmm.datapi.meteora.ag/pools/${pool}/ohlcv?timeframe=5m&start_time=${start}&end_time=${end}`);
        if (r.ok) j = await r.json();
        else await new Promise((res) => setTimeout(res, 1500 * (tries + 1)));
      } catch { await new Promise((res) => setTimeout(res, 1500 * (tries + 1))); }
    }
    const data = Array.isArray(j?.data) ? j.data : [];
    for (const c of data) {
      const t = Number(c.timestamp), close = Number(c.close), vol = Number(c.volume);
      if (Number.isFinite(t) && close > 0) rows.set(t, { t, close, vol: Number.isFinite(vol) && vol > 0 ? vol : 0 });
    }
    // two empty 8-hour chunks in a row: the pool didn't exist before that
    emptyRun = data.length ? 0 : emptyRun + 1;
    if (emptyRun >= 2 && rows.size) break;
    if (pause) await new Promise((res) => setTimeout(res, pause));
  }
  const list = [...rows.values()].sort((a, b) => a.t - b.t);
  return { t: list.map((r) => r.t), close: list.map((r) => r.close), volumeUsd: list.map((r) => r.vol) };
}

/** The pool's settings and size from Meteora. */
export async function fetchPool(pool, fetchFn = fetch) {
  const j = await (await fetchFn(`https://dlmm.datapi.meteora.ag/pools/${pool}`)).json();
  const binStepBps = Number(j?.pool_config?.bin_step), baseFeePct = Number(j?.pool_config?.base_fee_pct);
  if (!(binStepBps > 0) || !(baseFeePct >= 0)) throw new Error("couldn't read the pool's bin step and fee from Meteora");
  return { binStepBps, baseFeePct, tvlUsd: Number(j.tvl) || 0, yUsd: Number(j?.token_y?.price) || 0 };
}

/**
 * A shape as keeper legs: up to 6 flat pieces with each side's share of value, ready for /api/rebalance.
 * They always span the whole shape, -halfWidth to +halfWidth, even where an edge piece holds very little:
 * the keeper measures drift from the middle of its positions, so the span has to stay centred on the price.
 */
export function legsOfShape(shape) {
  const plan = planSegments(shape, 6);
  return { legs: plan.segments.map((s) => ({ fromOffset: s.fromOffset, toOffset: s.toOffset, xValueShare: s.xValueShare, yValueShare: s.yValueShare })), fidelity: plan.fidelity };
}

/** The shape's own re-morph point as the keeper's trigger, kept within what the keeper page allows (30–100%). */
export const shapeTrigger = (r) => Math.min(1, Math.max(0.3, Number(r?.trigger) || 1));

/**
 * The site's search on these candles. pool: { binStepBps, baseFeePct, tvlUsd, yUsd }; mine: { valueY, remorphCostY }:
 * the keeper's own liquidity (sets its share of the pool's fees) and what one re-morph really costs in network fees,
 * both in token Y (SOL). The site assumes a tiny fixed cost per re-morph; for a real wallet that would favour shapes
 * that re-morph too often, so the keeper charges the real cost. Returns the shape to deploy and how it was picked.
 */
export function searchShape(candles, pool, mine, o, seed = (Math.random() * 1e9) | 0) {
  const n = candles.close.length;
  if (n < MIN_CANDLES) throw new Error(`only ${n} candles of trading history so far (need ${MIN_CANDLES}, about a day)`);
  const tvl = Math.max(1, Number(pool.tvlUsd) || 0);
  const c = { close: candles.close, volumeUsd: candles.volumeUsd, reserveUsd: tvl };
  const win = Math.min(576, Math.floor(n * 0.35)); // up to 2 days of 5-minute candles, as on the site
  const split = Math.floor(n * 0.7);
  const early = { ...c, close: c.close.slice(0, split), volumeUsd: c.volumeUsd.slice(0, split) };
  const late = { ...c, close: c.close.slice(split - win), volumeUsd: c.volumeUsd.slice(split - win) };
  const train = windowsFromCandles(early, win, 12, makeRng(seed));
  const test = windowsFromCandles(late, win, 8, makeRng(seed + 1));
  const sim = { ...DEFAULT_SIM, binStep: pool.binStepBps / 10_000, baseFee: pool.baseFeePct / 100 };
  const valueY = Number(mine?.valueY) || 0, myUsd = valueY * (Number(pool.yUsd) || 0);
  if (myUsd > 0) sim.myShare = Math.min(0.25, Math.max(0.0005, myUsd / tvl));
  if (valueY > 0 && Number(mine?.remorphCostY) > 0) sim.rebalanceFixedCost = Math.min(0.05, Math.max(DEFAULT_SIM.rebalanceFixedCost, mine.remorphCostY / valueY));
  const { final } = runToEnd(train, { population: o.population, generations: o.generations, seed, riskAversion: o.risk, immigrants: 3, sim });
  // judged with the re-morph point the keeper will really use (30–100% of the way to the edge)
  const evoShape = decode(final.best.genes);
  evoShape.rebalanceTrigger = shapeTrigger({ trigger: evoShape.rebalanceTrigger });
  const evolved = { name: "evolved", shape: evoShape, s: score(evoShape, test, sim, o.risk) };
  let preset = null;
  for (const p of presetGrid()) {
    const sh = decode(p.genes), s = score(sh, test, sim, o.risk);
    if (!preset || s.fitness > preset.s.fitness) preset = { name: p.name, shape: sh, s };
  }
  const pick = preset && preset.s.fitness > evolved.s.fitness ? preset : evolved;
  const { legs, fidelity } = legsOfShape(pick.shape);
  return {
    at: Date.now(), candles: n, generations: o.generations,
    picked: pick.name, halfWidth: pick.shape.halfWidth, trigger: pick.shape.rebalanceTrigger,
    fitness: pick.s.fitness, evolvedFitness: evolved.s.fitness, presetName: preset?.name ?? null, presetFitness: preset?.s.fitness ?? null,
    inRange: pick.s.inRange, fees: pick.s.meanFees, remorphs: pick.s.meanRebalances, fidelity, legs,
  };
}

/** What the dashboard shows about the site engine (nothing it doesn't need). */
export function engineReport(e) {
  if (!e) return { searching: true };
  const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null);
  return { at: e.at || null, candles: e.candles || null, generations: e.generations || null, picked: e.picked || null, halfWidth: e.halfWidth || null,
    trigger: e.trigger != null ? shapeTrigger(e) : null, fitness: r6(e.fitness), evolvedFitness: r6(e.evolvedFitness), presetName: e.presetName || null, presetFitness: r6(e.presetFitness),
    inRange: r6(e.inRange), pieces: Array.isArray(e.legs) ? e.legs.length : null, failedAt: e.failedAt || null, why: e.failedAt && (!e.at || e.failedAt > e.at) ? String(e.why || "").slice(0, 200) : null };
}

const pct = (v) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;
export function describeSearch(r) {
  const what = r.picked === "evolved" ? `an evolved ${2 * r.halfWidth + 1}-bin shape` : `Meteora ${r.picked.replace("-R", " ±")} bins (it beat the evolved shape on the held-out candles)`;
  return `Site engine: searched ${r.generations} generations on ${r.candles} candles and picked ${what}. Held-out score ${pct(r.fitness)} vs holding` +
    (r.picked === "evolved" && r.presetName ? `; best Meteora shape ${pct(r.presetFitness)}` : `; evolved shape ${pct(r.evolvedFitness)}`) + `. Re-morphs when price is ${Math.round(shapeTrigger(r) * 100)}% of the way to the edge.`;
}
