/**
 * Evolution 2 backtest. Trains on the "train" coins, then judges the result on "test" coins it never saw.
 *
 *   npx tsx src/research/evolve2.ts [--mode lp|coin] [--gens 30] [--pop 40] [--out results/evolution2]
 *
 * Data: data/candles/<SYMBOL>.json (30-minute candles, prices in SOL, volume in USD), written by
 * scripts/fetch-candles.mjs. Each coin's history is cut into 7-day windows; a window where price fell 40%+ from its
 * start at some point counts as a crash window.
 *
 * Stage 1 (survival): genomes are scored only on crash windows; ones that trail holding 50/50 by more than 10% on
 * any crash window are dropped. Stage 2 (profit): survivors compete on median excess return vs holding 50/50 across
 * all training windows, minus half the spread. Children that fail the crash test are thrown out.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { GENE_COUNT, Genes } from "../core/genome.js";
import { presetGrid } from "../core/presets.js";
import { decodePolicy, median, Mode, neutralRiskGenes, POLICY_GENE_COUNT, PolicyScore, RISK_GENES, scorePolicy, simulatePolicy, starterRiskGenes, Window } from "../core/policy.js";
import { makeRng } from "../core/rng.js";
import { LIVE_COSTS } from "../core/sim.js";

const arg = (k: string, d: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const MODE = arg("mode", "lp") as Mode;
const GENS = Number(arg("gens", "30")), POP = Number(arg("pop", "40")), SEED = Number(arg("seed", "11"));
const OUT = arg("out", "results/evolution2");
const WIN = 336, STRIDE = 168; // 7-day windows of 30-minute candles, every 3.5 days
const MY_POSITION_USD = 2000; // the LP being simulated, for its share of the pool
// Every cost a live keeper pays (network + priority fees per move, opening/closing, position rent held outside the
// pool), charged on a deposit of MY_POSITION_USD at --sol-usd. --no-costs reproduces the older, cost-free results.
const SOL_USD = Number(arg("sol-usd", "150"));
const COSTS = process.argv.includes("--no-costs") ? {} : { ...LIVE_COSTS, depositSol: MY_POSITION_USD / SOL_USD };

type Coin = { symbol: string; role: string; pool: string; binStep: number; tvlUsd: number; t: number[]; close: number[]; vol: number[] };

function load(): Coin[] {
  const dir = arg("data", "data/candles");
  return readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "index.json").map((f) => {
    const j = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
    return { symbol: j.symbol, role: j.role, pool: j.pool, binStep: Number(j.binStep) || 20, tvlUsd: Number(j.tvlUsd) || 1e5,
      t: j.candles.map((c: number[]) => c[0]), close: j.candles.map((c: number[]) => c[1]), vol: j.candles.map((c: number[]) => c[4]) };
  }).filter((c) => c.close.length >= WIN);
}

function windows(c: Coin): Window[] {
  const out: Window[] = [];
  const tvl = Math.max(20_000, c.tvlUsd);
  const sim = { ...COSTS, binStep: c.binStep / 10_000, baseFee: c.binStep / 10_000, myShare: MY_POSITION_USD / tvl };
  for (let s = 0; s + WIN <= c.close.length; s += STRIDE) {
    const p0 = Math.log(c.close[s]);
    const logp = new Float64Array(WIN), vol = new Float64Array(WIN);
    let low = 0;
    for (let i = 0; i < WIN; i++) { logp[i] = Math.log(c.close[s + i]) - p0; vol[i] = c.vol[s + i] / tvl; low = Math.min(low, logp[i]); }
    out.push({ logp, vol, coin: c.symbol, start: c.t[s], move: Math.exp(logp[WIN - 1]) - 1, crash: Math.exp(low) - 1 <= -0.4, sim });
  }
  return out;
}

const coins = load();
const train = coins.filter((c) => c.role === "train"), test = coins.filter((c) => c.role === "test");
const trainW = train.flatMap(windows), testW = test.flatMap(windows);
const crashW = trainW.filter((w) => w.crash);
console.log(`mode ${MODE}: ${train.length} training coins (${trainW.length} windows, ${crashW.length} crashes), ${test.length} test coins (${testW.length} windows)`);

const rng = makeRng(SEED);
type Ind = { genes: Genes; s: PolicyScore; origin: string };
const evalAll = (g: Genes, origin: string): Ind => ({ genes: g, origin, s: scorePolicy(g, trainW, MODE) });
const evalCrash = (g: Genes, origin: string): Ind => ({ genes: g, origin, s: scorePolicy(g, crashW.length ? crashW : trainW, MODE) });

// starting population: Meteora preset shapes with the neutral (old Morph), starter (Prometheus) and random risk genes
const presets = presetGrid().map((p) => p.genes);
const randomRisk = () => Array.from({ length: POLICY_GENE_COUNT - GENE_COUNT }, () => rng.next());
const seeds: { g: Genes; o: string }[] = [];
for (const sh of presets.slice(0, 8)) { seeds.push({ g: [...sh, ...neutralRiskGenes()], o: "old Morph" }); seeds.push({ g: [...sh, ...starterRiskGenes()], o: "starter rules" }); }
while (seeds.length < POP * 2) seeds.push({ g: [...Array.from({ length: GENE_COUNT }, () => rng.next()), ...randomRisk()], o: "random" });

const breed = (a: Genes, b: Genes, sigma: number): Genes => a.map((av, i) => {
  const lo = Math.min(av, b[i]), hi = Math.max(av, b[i]), d = (hi - lo) * 0.3;
  let v = lo - d + rng.next() * (hi - lo + 2 * d);
  if (rng.next() < 0.25) v += sigma * rng.normal();
  if (v < 0) v = -v; if (v > 1) v = 2 - v;
  return Math.min(1, Math.max(0, v));
});
const pickFrom = (pop: Ind[]) => { let b = pop[rng.int(pop.length)]; for (let i = 1; i < 3; i++) { const c = pop[rng.int(pop.length)]; if (c.s.fitness > b.s.fitness) b = c; } return b; };

// ---- stage 1: survive crashes ----
const t0 = Date.now();
let pop1 = seeds.map((s) => evalCrash(s.g, s.o)).sort((a, b) => b.s.crashWorst - a.s.crashWorst);
for (let g = 0; g < Math.max(4, Math.round(GENS / 4)); g++) {
  const next = pop1.slice(0, 6);
  while (next.length < POP * 2) { const a = pickFrom(pop1).genes, b = pickFrom(pop1).genes; next.push(evalCrash(breed(a, b, 0.15), "child")); }
  pop1 = next.map((i) => ({ ...i, s: { ...i.s, fitness: i.s.crashWorst } })).sort((a, b) => b.s.crashWorst - a.s.crashWorst);
}
let survivors = pop1.filter((i) => i.s.survives);
console.log(`stage 1: ${survivors.length} of ${pop1.length} survive the crash windows (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
if (survivors.length < 6) survivors = pop1.slice(0, 6); // keep the best crash performers if too few pass

// ---- stage 2: compete on median vs holding ----
let pop = survivors.slice(0, POP).map((i) => evalAll(i.genes, i.origin)).filter((i) => i.s.survives || crashW.length === 0);
const history: { gen: number; best: number; median: number; breakEven: number }[] = [];
for (let g = 0; g < GENS; g++) {
  pop.sort((a, b) => b.s.fitness - a.s.fitness);
  history.push({ gen: g, best: pop[0].s.fitness, median: pop[0].s.median, breakEven: pop[0].s.breakEven });
  if (g % 5 === 0) console.log(`gen ${g}: best median ${(pop[0].s.median * 100).toFixed(2)}% vs hold, break-even ${(pop[0].s.breakEven * 100).toFixed(0)}% of windows (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  const sigma = 0.12 * (1 - 0.7 * (g / Math.max(1, GENS - 1)));
  const next = pop.slice(0, 4);
  let tries = 0;
  while (next.length < POP && tries++ < POP * 4) {
    const child = evalAll(breed(pickFrom(pop).genes, pickFrom(pop).genes, sigma), "child");
    if (child.s.survives || crashW.length === 0) next.push(child);
  }
  pop = next;
}
pop.sort((a, b) => b.s.fitness - a.s.fitness);
const best = pop[0];

// ---- judge on unseen coins ----
const oldBest = seeds.filter((s) => s.o === "old Morph").map((s) => evalAll(s.g, s.o)).sort((a, b) => b.s.fitness - a.s.fitness)[0];
const starterBest = seeds.filter((s) => s.o === "starter rules").map((s) => evalAll(s.g, s.o)).sort((a, b) => b.s.fitness - a.s.fitness)[0];
const judge = (genes: Genes, wins: Window[]) => {
  const pol = decodePolicy(genes);
  const by: Record<string, { ex: number[]; moves: number[]; out: number[]; remorphs: number[] }> = {};
  for (const w of wins) {
    const r = simulatePolicy(pol, w.logp, w.vol, { mode: MODE, sim: w.sim });
    const b = (by[w.coin] ??= { ex: [], moves: [], out: [], remorphs: [] });
    b.ex.push(r.excess); b.moves.push(w.move); b.out.push(r.outShare); b.remorphs.push(r.remorphs);
  }
  const perCoin = Object.entries(by).map(([coin, b]) => ({
    coin, windows: b.ex.length, medianVsHoldPct: +(median(b.ex) * 100).toFixed(2), breakEvenPct: Math.round((b.ex.filter((e) => e >= 0).length / b.ex.length) * 100),
    worstPct: +(Math.min(...b.ex) * 100).toFixed(2), bestPct: +(Math.max(...b.ex) * 100).toFixed(2), medianPriceMovePct: +(median(b.moves) * 100).toFixed(1),
    timeOutOfPoolPct: Math.round(median(b.out) * 100), medianRemorphs: median(b.remorphs),
  }));
  const all = Object.values(by).flatMap((b) => b.ex);
  return { perCoin, medianOfCoinsPct: +(median(perCoin.map((c) => c.medianVsHoldPct))).toFixed(2), medianAllWindowsPct: +(median(all) * 100).toFixed(2),
    breakEvenPct: Math.round((all.filter((e) => e >= 0).length / all.length) * 100), windows: all.length };
};
const pol = decodePolicy(best.genes);
const risk = Object.fromEntries(Object.entries(pol.risk).map(([k, v]) => [k, typeof v === "number" ? +v.toFixed(3) : v]));
const result = {
  mode: MODE, generatedAt: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000),
  setup: { costs: COSTS, windowDays: 7, strideDays: 3.5, candle: "30m", positionUsd: MY_POSITION_USD, generations: GENS, population: POP, seed: SEED, crashRule: "price 40%+ below the window's start at some point", survival: "never trails holding 50/50 by more than 10% on a training crash window", fitness: "median excess vs holding 50/50 minus 0.5 × spread" },
  trainCoins: train.map((c) => c.symbol), testCoins: test.map((c) => c.symbol),
  evolved: { genes: best.genes.map((g) => +g.toFixed(4)), shape: pol.shape, risk, train: best.s, test: judge(best.genes, testW) },
  oldMorph: { train: oldBest.s, test: judge(oldBest.genes, testW) },
  starterRules: { train: starterBest.s, test: judge(starterBest.genes, testW) },
  history, riskGeneNames: RISK_GENES,
};
if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/${MODE}.json`, JSON.stringify(result, null, 1));
const line = (n: string, r: ReturnType<typeof judge>) => console.log(`${n.padEnd(14)} unseen coins: median ${r.medianOfCoinsPct}% vs hold, break-even in ${r.breakEvenPct}% of ${r.windows} windows`);
console.log("");
line("evolved", result.evolved.test); line("old Morph", result.oldMorph.test); line("starter rules", result.starterRules.test);
console.log("risk:", JSON.stringify(risk));
for (const c of result.evolved.test.perCoin) console.log(`  ${c.coin.padEnd(8)} median ${c.medianVsHoldPct}%  break-even ${c.breakEvenPct}%  worst ${c.worstPct}%  price ${c.medianPriceMovePct}%  out ${c.timeOutOfPoolPct}%`);
