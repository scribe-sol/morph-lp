// Runs evolution off the main thread so the app stays smooth.
import { decode } from "../src/core/genome.js";
import { Candles, MarketPath, mirrorPath, synthPath, REGIMES, windowsFromCandles } from "../src/core/market.js";
import { presetGrid, bidAskSol, SOL_DEPTHS } from "../src/core/presets.js";
import { makeRng } from "../src/core/rng.js";
import { DEFAULT_SIM, score, SimParams } from "../src/core/sim.js";
import { evolve, GenerationReport } from "../src/core/evolve.js";

type Start = {
  type: "start";
  candles?: Candles;
  sim: Partial<SimParams>;
  gens: number;
  pop: number;
  seed: number;
  risk: number;
};

let gen: Generator<GenerationReport> | null = null;
let paused = false;
let test: MarketPath[] = [];
let sim: SimParams = DEFAULT_SIM;
let risk = 0.5;

function synth(seed: number, count: number) {
  const rng = makeRng(seed);
  const out: MarketPath[] = [];
  for (let i = 0; out.length < count; i++) {
    const p = synthPath(rng, REGIMES[i % REGIMES.length], { steps: 1440, baseTurnover: 0.012, volScale: 1 });
    out.push(p, mirrorPath(p));
  }
  return out.slice(0, count);
}

function tick() {
  if (!gen || paused) return;
  const r = gen.next();
  if (r.done) { postMessage({ type: "done" }); gen = null; return; }
  const g = r.value;
  const t = score(decode(g.best.genes), test, sim, risk);
  postMessage({
    type: "gen",
    generation: g.generation,
    best: { genes: g.best.genes, score: g.best.score },
    test: t,
    mean: g.meanFitness,
    top: g.population.slice(0, 12).map((i) => ({ genes: i.genes, fitness: i.score.fitness, origin: i.origin })),
  });
  setTimeout(tick, 0);
}

onmessage = (e: MessageEvent) => {
  const m = e.data;
  if (m.type === "pause") { paused = true; return; }
  if (m.type === "resume") { if (paused) { paused = false; tick(); } return; }
  if (m.type !== "start") return;
  const s = m as Start;
  sim = { ...DEFAULT_SIM, ...s.sim };
  risk = s.risk;
  let train: MarketPath[];
  try {
    if (s.candles) {
      const c = s.candles;
      const win = Math.min(576, Math.floor(c.close.length * 0.35)); // up to 2 days of 5m candles
      const split = Math.floor(c.close.length * 0.7);
      const early = { ...c, close: c.close.slice(0, split), volumeUsd: c.volumeUsd.slice(0, split) };
      const late = { ...c, close: c.close.slice(split - win), volumeUsd: c.volumeUsd.slice(split - win) };
      train = windowsFromCandles(early, win, 12, makeRng(s.seed));
      test = windowsFromCandles(late, win, 8, makeRng(s.seed + 1));
    } else {
      train = synth(s.seed, 12);
      test = synth(s.seed + 10_000, 24);
    }
  } catch (err: any) {
    postMessage({ type: "error", message: err?.message ?? String(err) });
    return;
  }
  const fam = new Map<string, { name: string; s: ReturnType<typeof score>; genes: number[] }>();
  for (const p of presetGrid()) {
    const sc = score(decode(p.genes), test, sim, risk);
    const f = p.name.split("-")[0];
    if (!fam.has(f) || fam.get(f)!.s.fitness < sc.fitness) fam.set(f, { name: p.name, s: sc, genes: Array.from(p.genes) });
  }
  // One-sided SOL Bid-Ask ladders, placed once: judged against simply holding the SOL.
  for (const d of SOL_DEPTHS) {
    const shape = bidAskSol(d, sim.binStep);
    fam.set(`solbid${d}`, { name: `solbid-${d}`, s: score(shape, test, sim, risk), genes: undefined as any, shape } as any);
  }
  postMessage({ type: "presets", rows: [...fam.values()] });
  gen = evolve(train, { population: s.pop, generations: s.gens, seed: s.seed, riskAversion: risk, immigrants: 3, sim });
  paused = false;
  tick();
};
