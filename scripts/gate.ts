/**
 * Ship gate: does a rule beat "one-sided SOL Bid-Ask placed once, never touched" with every cost counted?
 *
 *   npx tsx scripts/gate.ts [--data data/candles] [--deposit 5] [--sol-usd 150] [--baseline-depth 25]
 *                           [--gens 50] [--pop 40] [--seed 1] [--split 0.7] [--min-pools 50] [--json results/gate.json]
 *
 * For each pool with cached candles (data/candles/<SYMBOL>.json, written by scripts/fetch-candles.mjs):
 *   - the first 70% of the candles is all a rule may learn from: the keeper's own site engine (keeper-src/engine.mjs
 *     searchShape, exactly as the keeper calls it) searches there;
 *   - the last 30% is held out and every candidate, and the baseline, is run once over it, start to end;
 *   - every cost is charged (src/core/sim.ts LIVE_COSTS): network + priority fees per re-morph, opening and closing,
 *     refundable position rent held outside the pool, rent for bin arrays price has not been in, pool fee + slippage
 *     on the swap that buys a two-sided shape's coin side out of SOL; re-morphs follow the live keeper (no swaps,
 *     in-range re-morphs only when fees should win back 3× the cost, at most 24 a day).
 * Edge = candidate's final value − baseline's final value, both in SOL, in % of the deposit (IL is inside both).
 * A candidate passes if its median edge across pools is above zero. The gate needs at least --min-pools pools.
 * Exit code: 0 all pass on enough pools, 1 some candidate loses, 2 none loses but there were too few pools.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { decode, render, Shape } from "../src/core/genome.js";
import { MarketPath } from "../src/core/market.js";
import { bidAskSol, presetGrid, SOL_DEPTHS } from "../src/core/presets.js";
import { costed, DEFAULT_SIM, keeperRule, simulate, SimParams, SimResult } from "../src/core/sim.js";
import { planSegments } from "../src/deploy/plan.js";
import { searchShape } from "../keeper-src/engine.mjs";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const DATA = arg("data", "data/candles");
const DEPOSIT = Number(arg("deposit", "5")); // SOL
const SOL_USD = Number(arg("sol-usd", "150"));
const DEPTH = Number(arg("baseline-depth", "25"));
const GENS = Number(arg("gens", "50")), POP = Number(arg("pop", "40")), SEED = Number(arg("seed", "1"));
const SPLIT = Number(arg("split", "0.7"));
const MIN_POOLS = Number(arg("min-pools", "50"));
const JSON_OUT = arg("json", "");
// Other LPs' liquidity (sim.ts models it as a bell around a moving average of price). The site's defaults (18 bins
// wide, following price at 1% a 5-minute step) let price outrun everyone else in a trend, and then the simulated
// position collects nearly all of the pool's fees: hundreds of % in two weeks. A ship gate has to be conservative, so
// here everyone else's liquidity follows price closely and is spread over a price range, not a bin count.
const EXT_ALPHA = Number(arg("ext-alpha", "0.5")); // share of the gap to price other LPs close each candle
const EXT_SIGMA_PCT = Number(arg("ext-sigma-pct", "5")); // one standard deviation of other LPs' liquidity, % of price
const REMORPH_COST_SOL = 0.003; // what the keeper hands the engine before it has measured a re-morph (entry.mjs)

type Pool = { symbol: string; binStep: number; baseFee: number; tvlUsd: number; stepsPerHour: number; close: number[]; vol: number[] };

function loadPools(): { pools: Pool[]; skipped: string[] } {
  const pools: Pool[] = [], skipped: string[] = [];
  for (const f of readdirSync(DATA).filter((f) => f.endsWith(".json") && f !== "index.json").sort()) {
    const j = JSON.parse(readFileSync(`${DATA}/${f}`, "utf8"));
    const c: number[][] = j.candles || [];
    const tf = String(j.timeframe || "30m"), mins = tf.endsWith("m") ? Number(tf.slice(0, -1)) : tf.endsWith("h") ? 60 * Number(tf.slice(0, -1)) : 30;
    const binStepBps = Number(j.poolConfig?.bin_step ?? j.binStep);
    const feePct = Number(j.poolConfig?.base_fee_pct);
    if (!(binStepBps > 0) || c.length * SPLIT < 300) { skipped.push(`${j.symbol} (${c.length} candles)`); continue; }
    pools.push({ symbol: j.symbol, binStep: binStepBps / 10_000, baseFee: feePct >= 0 ? feePct / 100 : binStepBps / 10_000, tvlUsd: Math.max(1, Number(j.tvlUsd) || 0),
      stepsPerHour: 60 / mins, close: c.map((r) => r[1]), vol: c.map((r) => r[4]) });
  }
  return { pools, skipped };
}

/** The legs the keeper deploys (flat pieces), as bin weights around the active bin. */
function weightsOfLegs(legs: { fromOffset: number; toOffset: number; xValueShare: number; yValueShare: number }[], R: number) {
  const w = new Float64Array(2 * R + 1);
  for (const l of legs) {
    const len = l.toOffset - l.fromOffset + 1, v = (l.xValueShare + l.yValueShare) / len;
    for (let o = l.fromOffset; o <= l.toOffset; o++) if (o >= -R && o <= R) w[o + R] += v;
  }
  const s = w.reduce((a, b) => a + b, 0);
  for (let i = 0; i < w.length; i++) w[i] = s > 0 ? w[i] / s : 1 / w.length;
  return w;
}

type Cand = { name: string; shape: Shape; weights?: Float64Array; positions: number; keeperRun: boolean };
const positionsOf = (s: Shape) => planSegments(s, 6).segments.length;

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : NaN; };
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / (a.length || 1);

const { pools, skipped } = loadPools();
const t0 = Date.now();
console.log(`gate: ${pools.length} pools${skipped.length ? ` (skipped, too little history: ${skipped.join(", ")})` : ""}; deposit ${DEPOSIT} SOL at $${SOL_USD}; ` +
  `other LPs follow price at ${EXT_ALPHA} a candle, spread ±${EXT_SIGMA_PCT}%; learn on the first ${Math.round(SPLIT * 100)}%, judge on the last ${Math.round((1 - SPLIT) * 100)}%; baseline: SOL Bid-Ask ${DEPTH}% deep, placed once`);

type Row = { pool: string; edge: number; value: number; remorphs: number; skipped: number; network: number; swap: number; binArrayRent: number; rentLocked: number; fees: number };
const rows = new Map<string, Row[]>();
const add = (name: string, r: Row) => { if (!rows.has(name)) rows.set(name, []); rows.get(name)!.push(r); };
const baseRows: { pool: string; value: number; costs: SimResult["costs"]; priceMovePct: number }[] = [];

for (const pl of pools) {
  const n = pl.close.length, split = Math.floor(n * SPLIT);
  const myShare = Math.min(0.25, Math.max(0.0005, (DEPOSIT * SOL_USD) / pl.tvlUsd));
  // held-out path, log price relative to where it starts
  const p0 = Math.log(pl.close[split]);
  const T = n - split, logp = new Float64Array(T), vol = new Float64Array(T);
  for (let i = 0; i < T; i++) { logp[i] = Math.log(pl.close[split + i]) - p0; vol[i] = pl.vol[split + i] / pl.tvlUsd; }
  const path: MarketPath = { logp, vol, label: pl.symbol };
  let lo = 0, hi = 0;
  for (let i = 0; i < split; i++) { const v = Math.log(pl.close[i]) - p0; lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const extSigmaBins = Math.max(3, Math.log(1 + EXT_SIGMA_PCT / 100) / Math.log(1 + pl.binStep));
  const base: SimParams = { ...DEFAULT_SIM, binStep: pl.binStep, baseFee: pl.baseFee, myShare, extEmaAlpha: EXT_ALPHA, extSigmaBins };
  const live = (positions: number, keeperRun: boolean) => costed(base, DEPOSIT, { positions, visitedLog: [lo, hi], ...(keeperRun ? { remorphSwaps: false, remorphRule: keeperRule(pl.stepsPerHour) } : {}) });

  // baseline: one-sided SOL Bid-Ask, placed once, never touched
  const bShape = bidAskSol(DEPTH, pl.binStep);
  const b = simulate(bShape, path, live(positionsOf(bShape), false));
  baseRows.push({ pool: pl.symbol, value: b.finalValue, costs: b.costs, priceMovePct: (Math.exp(logp[T - 1]) - 1) * 100 });

  const cands: Cand[] = [];
  // 1) the keeper's site engine, searched on the first 70% only, deployed as the legs the keeper would place
  const train = { close: pl.close.slice(0, split), volumeUsd: pl.vol.slice(0, split) };
  const e = searchShape(train, { binStepBps: pl.binStep * 10_000, baseFeePct: pl.baseFee * 100, tvlUsd: pl.tvlUsd, yUsd: SOL_USD },
    { valueY: DEPOSIT, remorphCostY: REMORPH_COST_SOL }, { generations: GENS, population: POP, risk: 0.5 }, SEED);
  const eShape: Shape = { kernels: [], floor: 0, halfWidth: e.halfWidth, rebalanceTrigger: e.trigger };
  cands.push({ name: "engine pick (keeper rules)", shape: eShape, weights: weightsOfLegs(e.legs, e.halfWidth), positions: e.legs.length, keeperRun: true });
  // 2) the keeper with no engine: its plain ±34-bin first deploy, re-morph at 60% to the edge (entry.mjs defaults)
  const flat: Shape = { kernels: [], floor: 1, halfWidth: 34, rebalanceTrigger: 0.6 };
  cands.push({ name: "keeper default ±34, 60%", shape: flat, positions: 2, keeperRun: true });
  // 3) Meteora presets at five widths, re-morph at the edge, run the way the keeper runs them
  for (const p of presetGrid()) { const s = decode(p.genes); cands.push({ name: `${p.name} (keeper rules)`, shape: s, positions: positionsOf(s), keeperRun: true }); }
  // 4) the other SOL Bid-Ask depths, also placed once
  for (const d of SOL_DEPTHS) if (d !== DEPTH) { const s = bidAskSol(d, pl.binStep); cands.push({ name: `SOL Bid-Ask ${d}% once`, shape: s, positions: positionsOf(s), keeperRun: false }); }

  for (const c of cands) {
    const r = simulate(c.shape, path, live(c.positions, c.keeperRun), c.weights ?? render(c.shape));
    add(c.name, { pool: pl.symbol, edge: (r.finalValue - b.finalValue) * 100, value: r.finalValue, remorphs: r.rebalances, skipped: r.costs.skippedRemorphs,
      network: r.costs.network * 100, swap: r.costs.swap * 100, binArrayRent: r.costs.binArrayRent * 100, rentLocked: r.costs.rentLocked * 100, fees: r.fees * 100 });
  }
  process.stdout.write(`  ${pl.symbol.padEnd(8)} held-out ${T} candles, price ${((Math.exp(logp[T - 1]) - 1) * 100).toFixed(1)}%, engine picked ${e.picked} (±${e.halfWidth}, ${e.legs.length} legs)  [${((Date.now() - t0) / 1000).toFixed(0)}s]\n`);
}

const enough = pools.length >= MIN_POOLS;
const f2 = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
console.log("");
console.log(`baseline (SOL Bid-Ask ${DEPTH}% once): median value ${f2((median(baseRows.map((r) => r.value)) - 1) * 100)}% of deposit, ` +
  `mean costs: network ${mean(baseRows.map((r) => r.costs.network * 100)).toFixed(3)}%, bin-array rent ${mean(baseRows.map((r) => r.costs.binArrayRent * 100)).toFixed(3)}%, position rent held out ${mean(baseRows.map((r) => r.costs.rentLocked * 100)).toFixed(2)}%`);
console.log("");
const head = ["candidate", "pools", "win%", "median edge%", "mean edge%", "worst pool", "remorphs", "held back", "fees%", "costs%", "verdict"];
const table: string[][] = [];
const summary: any[] = [];
let anyFail = false;
for (const [name, rs] of rows) {
  const edges = rs.map((r) => r.edge), med = median(edges), worst = rs.reduce((a, b) => (b.edge < a.edge ? b : a));
  const pass = med > 0;
  if (!pass) anyFail = true;
  const costs = mean(rs.map((r) => r.network + r.swap + r.binArrayRent));
  table.push([name, String(rs.length), `${Math.round((100 * edges.filter((e) => e > 0).length) / rs.length)}%`, f2(med), f2(mean(edges)), `${worst.pool} ${f2(worst.edge)}`,
    mean(rs.map((r) => r.remorphs)).toFixed(1), mean(rs.map((r) => r.skipped)).toFixed(0), median(rs.map((r) => r.fees)).toFixed(2), costs.toFixed(2), pass ? (enough ? "PASS" : "pass*") : "FAIL"]);
  summary.push({ name, pools: rs.length, winRate: edges.filter((e) => e > 0).length / rs.length, medianEdgePct: med, meanEdgePct: mean(edges), worst: { pool: worst.pool, edgePct: worst.edge }, pass, perPool: rs });
}
const wid = head.map((h, i) => Math.max(h.length, ...table.map((r) => r[i].length)));
const line = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(wid[i]) : c.padStart(wid[i]))).join("  ");
console.log(line(head)); console.log(wid.map((w) => "-".repeat(w)).join("  "));
for (const r of table) console.log(line(r));
console.log("");
console.log("edge = candidate final value − baseline final value, SOL, % of deposit, on held-out candles. fees% = LP fees earned (median). costs% = network + swap + bin-array rent (mean). remorphs/held back = mean per pool.");
if (!enough) console.log(`INSUFFICIENT POOLS: ${pools.length} < ${MIN_POOLS}. "pass*" beat the baseline on the pools there are, but nothing can ship on this gate until it runs on ${MIN_POOLS}+ pools.`);
console.log(anyFail ? "GATE: FAIL — at least one candidate does not beat the baseline on median edge." : enough ? "GATE: PASS" : "GATE: NOT ENOUGH POOLS");
if (JSON_OUT) {
  mkdirSync(dirname(JSON_OUT), { recursive: true });
  writeFileSync(JSON_OUT, JSON.stringify({ generatedAt: new Date().toISOString(), setup: { extAlpha: EXT_ALPHA, extSigmaPct: EXT_SIGMA_PCT, deposit: DEPOSIT, solUsd: SOL_USD, baselineDepth: DEPTH, gens: GENS, pop: POP, seed: SEED, split: SPLIT, minPools: MIN_POOLS }, pools: pools.length, skipped, enough, baseline: baseRows, candidates: summary }, null, 1));
}
process.exit(anyFail ? 1 : enough ? 0 : 2);
