#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { decode, describe, Genes, render } from "./core/genome.js";
import { synthSet, windowsFromCandles, MarketPath, Candles } from "./core/market.js";
import { presetGrid } from "./core/presets.js";
import { makeRng } from "./core/rng.js";
import { DEFAULT_SIM, score, SimParams } from "./core/sim.js";
import { runToEnd } from "./core/evolve.js";
import { fetchCandles, parseCsv } from "./data/geckoterminal.js";
import { planSegments } from "./deploy/plan.js";

const HELP = `morph — liquidity that evolves its own shape

  morph evolve   [--pool <addr> | --csv <file> --reserve <usd>] [--gens 40] [--pop 48]
                 [--paths 15] [--bin-step 25] [--fee 0.25] [--share 0.02] [--seed 7] [--out runs/best.json]
  morph baseline [same market flags]          score Meteora's Spot/Curve/Bid-Ask presets
  morph plan     --genome runs/best.json [--segments 6]
  morph deploy   --genome runs/best.json --pool <dlmm addr> --budget <tokenY> [--rpc URL]
                 [--keypair ~/.config/solana/id.json] [--live]
  morph keep     --strategy <keeper file from the website> --keypair <file> [--rpc URL]
                 [--interval 60] [--max-per-day 6] [--slippage 1] [--once] [--live]
                 (or --genome runs/best.json --pool <addr> instead of --strategy)
                 Rebalances your positions whenever price drifts past the shape's trigger.

Without --pool/--csv, Morph uses synthetic markets across five regimes
(range, trend up, trend down, chop, jumps). Shapes are trained on one set of
markets and reported on a separate held-out set.`;

function args(argv: string[]) {
  const o: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o[k] = true; else { o[k] = v; i++; }
  }
  return o;
}
const num = (v: unknown, d: number) => (v === undefined || v === true ? d : Number(v));
const pct = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%`;

async function markets(o: Record<string, string | boolean>): Promise<{ train: MarketPath[]; test: MarketPath[]; source: string }> {
  const nTrain = num(o.paths, 20), nTest = num(o["test-paths"], 60);
  let candles: Candles | undefined;
  if (typeof o.pool === "string" && o.command !== "deploy" && o.command !== "keep") {
    console.error(`fetching candles for ${o.pool} from GeckoTerminal…`);
    candles = await fetchCandles(o.pool, { aggregate: num(o.aggregate, 5), pages: num(o.pages, 3) });
  } else if (typeof o.csv === "string") {
    candles = parseCsv(readFileSync(o.csv, "utf8"), num(o.reserve, 1_000_000));
  }
  if (candles) {
    const win = Math.min(num(o.window, 864), Math.floor(candles.close.length * 0.6));
    // train on the earlier 70% of history, test on the most recent 30%
    const split = Math.floor(candles.close.length * 0.7);
    const early = { ...candles, close: candles.close.slice(0, split), volumeUsd: candles.volumeUsd.slice(0, split) };
    const late = { ...candles, close: candles.close.slice(split - win), volumeUsd: candles.volumeUsd.slice(split - win) };
    return {
      train: windowsFromCandles(early, win, nTrain, makeRng(num(o.seed, 7))),
      test: windowsFromCandles(late, win, Math.min(nTest, 8), makeRng(99)),
      source: `${candles.close.length} real candles, TVL $${Math.round(candles.reserveUsd).toLocaleString()}`,
    };
  }
  const seed = num(o.seed, 7);
  return { train: synthSet(makeRng(seed), nTrain), test: synthSet(makeRng(seed + 10_000), nTest), source: "synthetic regimes" };
}

function simFrom(o: Record<string, string | boolean>): SimParams {
  return {
    ...DEFAULT_SIM,
    binStep: num(o["bin-step"], 25) / 10_000,
    baseFee: num(o.fee, 0.25) / 100,
    myShare: num(o.share, DEFAULT_SIM.myShare),
  };
}

function bars(w: Float64Array, width = 60, height = 8): string {
  const cols = Math.min(width, w.length);
  const bucket = new Array(cols).fill(0), count = new Array(cols).fill(0);
  for (let i = 0; i < w.length; i++) { const c = Math.floor((i / w.length) * cols); bucket[c] += w[i]; count[c]++; }
  for (let c = 0; c < cols; c++) bucket[c] /= Math.max(1, count[c]);
  const max = Math.max(...bucket);
  const rows: string[] = [];
  for (let r = height; r >= 1; r--) rows.push("  " + bucket.map((b) => (b / max >= r / height - 0.0625 ? "█" : " ")).join(""));
  const mid = Math.floor(cols / 2);
  rows.push("  " + " ".repeat(mid) + "^ active bin");
  return rows.join("\n");
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const o = args(rest);
  o.command = command ?? "";
  if (!command || command === "help" || o.help) return console.log(HELP);

  if (command === "evolve" || command === "baseline") {
    const sim = simFrom(o);
    const { train, test, source } = await markets(o);
    console.log(`markets: ${source}  (${train.length} train / ${test.length} held-out)`);

    const risk = num(o.risk, 0.5);
    const baselines = presetGrid().map((p) => ({ name: p.name, genes: p.genes, test: score(decode(p.genes), test, sim, risk) }));
    baselines.sort((a, b) => b.test.fitness - a.test.fitness);
    if (command === "baseline") {
      for (const b of baselines) console.log(`  ${b.name.padEnd(12)} score ${pct(b.test.fitness)}  edge vs HODL ${pct(b.test.meanExcess)}  fees ${pct(b.test.meanFees)}  rebalances ${b.test.meanRebalances.toFixed(1)}`);
      return;
    }

    const t0 = Date.now();
    const { final, history } = runToEnd(train, {
      generations: num(o.gens, 40),
      population: num(o.pop, 48),
      seed: num(o.seed, 7),
      riskAversion: risk,
      sim,
    }, (r) => {
      if (r.generation % 5 === 0) console.log(`  gen ${String(r.generation).padStart(3)}  best ${pct(r.best.score.fitness)}  mean ${pct(r.meanFitness)}  diversity ${r.diversity.toFixed(3)}`);
    });
    const best = decode(final.best.genes);
    const test1 = score(best, test, sim, risk);
    const bestPreset = baselines[0];
    console.log(`\nevolved in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log(describe(best));
    console.log(bars(render(best)));
    const row = (label: string, s: typeof test1) =>
      console.log(`  ${label.padEnd(16)} score ${pct(s.fitness).padStart(8)}   edge vs HODL ${pct(s.meanExcess).padStart(8)}   σ ${pct(s.stdExcess).padStart(8)}   worst ${pct(s.worst).padStart(8)}   fees ${pct(s.meanFees).padStart(8)}`);
    console.log(`\nheld-out markets (score = edge − ${risk}·σ):`);
    row("Morph evolved", test1);
    row(`best preset`, bestPreset.test);
    console.log(`  (best preset = ${bestPreset.name}; run \`morph baseline\` for all 15)`);

    const out = typeof o.out === "string" ? o.out : "runs/best.json";
    mkdirSync(out.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    writeFileSync(out, JSON.stringify({
      createdAt: new Date().toISOString(),
      source, sim,
      genes: final.best.genes,
      shape: best,
      train: final.best.score,
      test: test1,
      bestPreset: { name: bestPreset.name, test: bestPreset.test },
      history,
    }, null, 2));
    console.log(`\nsaved ${out}`);
    return;
  }

  if (command === "plan" || command === "deploy") {
    const file = typeof o.genome === "string" ? o.genome : "runs/best.json";
    const genes: Genes = JSON.parse(readFileSync(file, "utf8")).genes;
    const shape = decode(genes);
    if (command === "plan") {
      const plan = planSegments(shape, num(o.segments, 6));
      console.log(describe(shape));
      console.log(`fidelity ${(plan.fidelity * 100).toFixed(1)}% with ${plan.segments.length} Spot positions`);
      for (const s of plan.segments) console.log(`  offset ${String(s.fromOffset).padStart(4)}..${String(s.toOffset).padEnd(4)} ${(s.valueShare * 100).toFixed(1).padStart(5)}% of value`);
      console.log(`value split: ${(plan.xValueShare * 100).toFixed(1)}% token X / ${(plan.yValueShare * 100).toFixed(1)}% token Y`);
      return;
    }
    if (typeof o.pool !== "string" || o.budget === undefined) throw new Error("deploy needs --pool and --budget");
    const { deploy } = await import("./deploy/meteora.js");
    await deploy({
      rpc: typeof o.rpc === "string" ? o.rpc : "https://api.mainnet-beta.solana.com",
      pool: o.pool,
      shape,
      budgetY: num(o.budget, 0),
      keypairPath: typeof o.keypair === "string" ? o.keypair : undefined,
      live: o.live === true,
      maxSegments: num(o.segments, 6),
    });
    return;
  }
  if (command === "keep") {
    if (typeof o.keypair !== "string") throw new Error("keep needs --keypair <file> (the wallet that owns the positions)");
    const { keep } = await import("./deploy/keeper.js");
    await keep({
      rpc: typeof o.rpc === "string" ? o.rpc : "https://api.mainnet-beta.solana.com",
      strategyPath: typeof o.strategy === "string" ? o.strategy : undefined,
      genomePath: typeof o.genome === "string" ? o.genome : undefined,
      pool: typeof o.pool === "string" ? o.pool : undefined,
      keypairPath: o.keypair,
      live: o.live === true,
      once: o.once === true,
      intervalSec: Math.max(15, num(o.interval, 60)),
      slippagePct: o.slippage === undefined ? undefined : num(o.slippage, 1),
      maxRebalancesPerDay: num(o["max-per-day"], 6),
    });
    return;
  }
  console.log(HELP);
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
