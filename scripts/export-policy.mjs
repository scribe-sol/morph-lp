// Exports the Evolution 2 risk genes (results/evolution2/{lp,coin}.json, made by the backtest) into the small files
// the keeper page and Morph Guardian ship with: site/policy/{lp,coin}.json = { mode, genes, source, allowExit, ... }.
//
//   node scripts/export-policy.mjs
//
// genes are the decoded risk genes (src/core/policy.ts Risk): plain numbers and words, not the raw 0–1 genome.
// Safety overrides, applied whatever the backtest evolved:
//   - nothing exits by default: exitDrawdown 0, allowExit false, and a quiet market never sits out ("out" -> "stay").
//     (The evolved lp gene exits on a ~4% drop from the peak, which would pull liquidity far too often.)
//   - coinCap is the evolved ceiling only; the keeper uses min(genes.coinCap, settings.coinCap), so the user's own
//     choice (default 0, SOL only) always wins.
// If a results file is missing, neutral genes are written (always in the pool, no market rules) and source says so.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const IN = join(root, "results", "evolution2"), OUT = join(root, "site", "policy");

// decodePolicy(neutralRiskGenes()) from src/core/policy.ts, at 30-minute candles
const NEUTRAL = { exitDrawdown: 0, reenterCooldownSteps: 2, reenterCalm: 0.08, coinCap: 1, trendTilt: 0, deriskSpeed: 10,
  pumpWidth: 1, pumpSlow: 0, pumpCoinCap: 1, quietMove: "stay", exitTo: "sol" };
const KEYS = Object.keys(NEUTRAL);
const r4 = (x) => Math.round(x * 1e4) / 1e4;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const stepMinutes = (candle) => { const m = /^(\d+)(m|h)$/.exec(String(candle || "30m")); return m ? Number(m[1]) * (m[2] === "h" ? 60 : 1) : 30; };

/** Clean decoded risk genes: every key present, numbers in range, words from their lists. */
export function cleanGenes(risk = {}) {
  const g = {};
  for (const k of KEYS) {
    const v = risk[k], d = NEUTRAL[k];
    if (typeof d === "number") g[k] = Number.isFinite(Number(v)) ? Number(v) : d;
    else g[k] = typeof v === "string" ? v : d;
  }
  g.exitDrawdown = r4(clamp(g.exitDrawdown, 0, 0.8));
  g.reenterCooldownSteps = Math.round(clamp(g.reenterCooldownSteps, 1, 1000));
  g.reenterCalm = r4(clamp(g.reenterCalm, 0.001, 0.2));
  for (const k of ["coinCap", "pumpCoinCap", "pumpSlow"]) g[k] = r4(clamp(g[k], 0, 1));
  g.trendTilt = r4(clamp(g.trendTilt, -1, 1));
  g.deriskSpeed = Math.round(clamp(g.deriskSpeed, 1, 10));
  g.pumpWidth = r4(clamp(g.pumpWidth, 1, 3));
  if (!["stay", "sol", "out"].includes(g.quietMove)) g.quietMove = "stay";
  if (!["sol", "half"].includes(g.exitTo)) g.exitTo = "sol";
  return g;
}

/** The exported file for one mode, from that mode's results file (or null for neutral genes). */
export function exportPolicy(mode, results) {
  const evolved = results?.evolved?.risk;
  const genes = cleanGenes(evolved || NEUTRAL);
  const forced = {};
  // never exits by default, in either mode ("coin" never exits at all: pulling a dev's liquidity looks like a rug)
  if (genes.exitDrawdown !== 0) { forced.exitDrawdown = { evolved: genes.exitDrawdown, exported: 0 }; genes.exitDrawdown = 0; }
  if (genes.quietMove === "out") { forced.quietMove = { evolved: "out", exported: "stay" }; genes.quietMove = "stay"; }
  const mins = stepMinutes(results?.setup?.candle);
  genes.reenterCooldownHours = r4((genes.reenterCooldownSteps * mins) / 60);
  return {
    mode,
    genes,
    source: evolved ? `evolved:${results.generatedAt || "unknown"}` : "neutral:no-results",
    allowExit: false,
    candleMinutes: mins,
    note: "genes.coinCap is a ceiling: the keeper uses the lower of it and settings.coinCap (the user's choice, default 0).",
    ...(Object.keys(forced).length ? { forced } : {}),
    ...(evolved && results.evolved.test?.perCoin ? { test: testSummary(results.evolved.test.perCoin) } : {}),
  };
}

function testSummary(perCoin) {
  const v = perCoin.map((c) => Number(c.medianVsHoldPct)).filter(Number.isFinite).sort((a, b) => a - b);
  const med = v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
  return { coins: perCoin.length, medianVsHoldPct: med == null ? null : Math.round(med * 100) / 100, beatHoldCoins: v.filter((x) => x > 0).length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(OUT, { recursive: true });
  for (const mode of ["lp", "coin"]) {
    const f = join(IN, `${mode}.json`);
    let results = null;
    if (existsSync(f)) { try { results = JSON.parse(readFileSync(f, "utf8")); } catch (e) { console.warn(`${f}: ${e.message}`); } }
    if (results && results.mode && results.mode !== mode) { console.warn(`${f} is for mode ${results.mode}; skipped`); results = null; }
    const out = exportPolicy(mode, results);
    writeFileSync(join(OUT, `${mode}.json`), JSON.stringify(out, null, 2) + "\n");
    console.log(`site/policy/${mode}.json: ${out.source}${out.forced ? ` (forced: ${Object.keys(out.forced).join(", ")})` : ""}`);
  }
}
