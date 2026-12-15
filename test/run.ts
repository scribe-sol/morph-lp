import assert from "node:assert/strict";
import { decode, encode, render } from "../src/core/genome.js";
import { curve, spot, bidAsk, bidAskSol } from "../src/core/presets.js";
import { simulate, DEFAULT_SIM } from "../src/core/sim.js";
import { planSegments } from "../src/deploy/plan.js";
import { runToEnd } from "../src/core/evolve.js";
import { synthSet } from "../src/core/market.js";
import { makeRng } from "../src/core/rng.js";

let passed = 0;
const t = (name: string, f: () => void) => { f(); passed++; console.log("  ✓", name); };
const noFee = { ...DEFAULT_SIM, baseFee: 0, variableFeeK: 0, slippage: 0, rebalanceFixedCost: 0 };

t("encode/decode round-trips presets", () => {
  for (const s of [spot(), curve(20), bidAsk(50)]) {
    const d = decode(encode(s));
    assert.equal(d.halfWidth, s.halfWidth);
    assert.ok(Math.abs(d.kernels[0].mu - s.kernels[0].mu) < 1e-9);
  }
});

t("rendered weights are a distribution", () => {
  const w = render(curve(34));
  assert.equal(w.length, 69);
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(w[34] > w[0], "curve peaks at the active bin");
});

t("flat price, no fees → value preserved", () => {
  const n = 500, logp = new Float64Array(n).fill(0.0001), vol = new Float64Array(n);
  const r = simulate(curve(), { logp, vol, label: "flat" }, noFee);
  assert.ok(Math.abs(r.finalValue - 1) < 1e-9, String(r.finalValue));
});

t("price round-trip with no fees is lossless (constant-sum bins)", () => {
  const n = 400, logp = new Float64Array(n), vol = new Float64Array(n);
  for (let i = 0; i < n; i++) logp[i] = 0.0001 + 0.03 * Math.sin((i / (n - 1)) * Math.PI * 2);
  const r = simulate({ ...curve(), rebalanceTrigger: 1.5 }, { logp, vol, label: "rt" }, noFee);
  assert.ok(Math.abs(r.finalValue - 1) < 1e-6, String(r.finalValue));
});

t("one-way move causes impermanent loss vs HODL", () => {
  const n = 300, logp = new Float64Array(n), vol = new Float64Array(n);
  for (let i = 0; i < n; i++) logp[i] = 0.0001 + 0.05 * (i / n);
  const r = simulate({ ...curve(), rebalanceTrigger: 1.5 }, { logp, vol, label: "up" }, noFee);
  assert.ok(r.excess < 0);
});

t("volume earns fees", () => {
  const n = 300, logp = new Float64Array(n).fill(0.0001), vol = new Float64Array(n).fill(0.01);
  const r = simulate(curve(), { logp, vol, label: "fees" }, DEFAULT_SIM);
  assert.ok(r.fees > 0);
});

t("deploy plan covers the whole shape", () => {
  const s = bidAsk(40);
  const p = planSegments(s, 6);
  assert.equal(p.segments[0].fromOffset, -40);
  assert.equal(p.segments.at(-1)!.toOffset, 40);
  assert.ok(Math.abs(p.segments.reduce((a, x) => a + x.valueShare, 0) - 1) < 1e-9);
  assert.ok(p.fidelity > 0.85, String(p.fidelity));
  for (const seg of p.segments) assert.ok(seg.toOffset - seg.fromOffset + 1 <= 70);
});

t("evolution improves fitness and is reproducible", () => {
  const train = synthSet(makeRng(1), 5, { steps: 600, baseTurnover: 0.012, volScale: 1 });
  const a = runToEnd(train, { generations: 8, population: 20, seed: 3 });
  const b = runToEnd(train, { generations: 8, population: 20, seed: 3 });
  assert.ok(a.history.at(-1)!.best >= a.history[0].best);
  assert.deepEqual(a.final.best.genes, b.final.best.genes);
});

t("SOL-only Bid-Ask: SOL only, below price, judged against holding SOL", () => {
  const s = bidAskSol(25, 0.01);
  assert.equal(s.halfWidth, 29);
  const p = planSegments(s, 3);
  assert.ok(p.segments.every((g) => g.toOffset < 0 && g.xValueShare === 0), "nothing at or above price");
  assert.ok(Math.abs(p.segments.reduce((a, x) => a + x.valueShare, 0) - 1) < 1e-9);
  const n = 400, logp = new Float64Array(n), vol = new Float64Array(n);
  for (let i = 0; i < n; i++) logp[i] = i < 200 ? 0.2 * i / 200 : 0.2; // price only rises: nothing fills, it stays SOL
  const r = simulate(s, { logp, vol, label: "up" }, noFee);
  assert.equal(r.holdX, 0);
  assert.ok(Math.abs(r.finalValue - 1) < 1e-9 && Math.abs(r.excess) < 1e-9, `${r.finalValue} ${r.excess}`);
  assert.equal(r.rebalances, 0);
});

t("deposit yardstick: a two-sided shape starts from its own mix, so no swap is charged", () => {
  const n = 50, logp = new Float64Array(n).fill(0.0001), vol = new Float64Array(n);
  const costly = { ...noFee, slippage: 0.01 };
  const asDeposited = simulate(spot(20), { logp, vol, label: "flat" }, costly);
  const fifty = simulate({ ...bidAsk(20), kernels: [{ mu: 0.8, sigma: 0.2, p: 2, amp: 1 }, ...bidAsk(20).kernels.slice(1, 2).map((k) => ({ ...k, amp: 0 })), bidAsk(20).kernels[2]] }, { logp, vol, label: "flat" }, { ...costly, benchmark: "fifty" });
  assert.ok(Math.abs(asDeposited.finalValue - 1) < 1e-9);
  assert.ok(fifty.finalValue < 1, "against 50/50, a coin-heavy shape pays to swap in");
});

console.log(`\n${passed} passed`);
