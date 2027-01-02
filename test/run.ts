import assert from "node:assert/strict";
import { decode, encode, render } from "../src/core/genome.js";
import { curve, spot, bidAsk, bidAskSol } from "../src/core/presets.js";
import { simulate, DEFAULT_SIM } from "../src/core/sim.js";
import { planSegments, coinGapBins, withCoinGap } from "../src/deploy/plan.js";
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

t("coin gap: the coin side starts that far above the price, the SOL side stays, every piece keeps its value", () => {
  assert.equal(coinGapBins(0, 0.01), 0);
  assert.equal(coinGapBins(5, 0.01), 5); // 1.01^5 = 1.051
  assert.equal(coinGapBins(10, 0.01), 10);
  assert.equal(coinGapBins(20, 0.0025), 74); // 1.0025^74 ≥ 1.2
  for (const s of [spot(20), curve(34), bidAsk(50), spot(5)]) {
    const plan = planSegments(s, 6), total = (a: any[]) => a.reduce((t, l) => t + l.xValueShare + l.yValueShare, 0);
    assert.deepEqual(withCoinGap(plan.segments, 0), plan.segments);
    for (const g of [1, 5, 19]) {
      const out = withCoinGap(plan.segments, g, "x");
      assert.ok(Math.abs(total(out) - total(plan.segments)) < 1e-9, "value kept");
      assert.ok(Math.abs(out.reduce((t, l) => t + l.xValueShare, 0) - plan.xValueShare) < 1e-9, "coin value kept");
      for (const l of out) {
        assert.ok(l.toOffset - l.fromOffset < 70);
        if (l.xValueShare > 0) assert.ok(l.fromOffset >= g && l.yValueShare === 0, `coin starts at bin ${g}`);
        if (l.yValueShare > 0) assert.ok(l.toOffset <= 0 && l.xValueShare === 0, "SOL at or below price");
      }
      assert.equal(Math.min(...out.filter((l) => l.xValueShare > 0).map((l) => l.fromOffset)), g);
      // the coin-is-Y pool is the mirror image
      const y = withCoinGap(plan.segments.map((l) => ({ ...l, fromOffset: -l.toOffset, toOffset: -l.fromOffset, xValueShare: l.yValueShare, yValueShare: l.xValueShare })).reverse(), g, "y");
      assert.equal(Math.max(...y.filter((l) => l.yValueShare > 0).map((l) => l.toOffset)), -g);
    }
  }
});

// keeper site engine (keeper-src/engine.mjs): the website's search, run by the keeper
// @ts-ignore plain JS module
const E: any = await import("../keeper-src/engine.mjs");
t("site engine: training prices and volumes cannot affect held-out preset scores", () => {
  for (const n of [300, 2016]) {
    const split = Math.floor(n * 0.7);
    const close = Array(n).fill(1), volumeUsd = Array(n).fill(10);
    const search = () => E.searchShape({ close, volumeUsd },
      { binStepBps: 100, baseFeePct: 1, tvlUsd: 2000 }, {},
      { generations: 10, population: 16, risk: 0.5 }, 3).presetFitness;
    const baseline = search();
    volumeUsd.fill(100, 0, split);
    assert.equal(search(), baseline);
    for (let i = 0; i < split; i++) close[i] = 1 + (i % 2) * 0.05;
    assert.equal(search(), baseline);
    volumeUsd.fill(100, split);
    assert.notEqual(search(), baseline);
  }
});
t("site engine: off unless asked, sane defaults", () => {
  assert.equal(E.engineOpts({}).on, false);
  const o = E.engineOpts({ shape: { engine: "site", generations: 999, refreshHours: 0 } });
  assert.ok(o.on && o.generations === 150 && o.refreshHours === 1 && o.population === 40 && o.useShapeTrigger);
});
t("site engine: legs are contiguous, within one position each, and span the whole shape around the price", () => {
  for (const s of [spot(10), curve(34), bidAsk(69), { ...curve(40), floor: 0 }]) {
    const { legs } = E.legsOfShape(s);
    assert.ok(legs.length >= 1 && legs.length <= 6);
    for (let i = 0; i < legs.length; i++) {
      assert.ok(legs[i].fromOffset <= legs[i].toOffset && legs[i].toOffset - legs[i].fromOffset < 70);
      if (i) assert.equal(legs[i].fromOffset, legs[i - 1].toOffset + 1);
      assert.ok(legs[i].xValueShare >= 0 && legs[i].yValueShare >= 0);
    }
    assert.equal(legs[0].fromOffset, -s.halfWidth); assert.equal(legs.at(-1).toOffset, s.halfWidth);
    assert.ok(Math.abs(legs.reduce((a: number, l: any) => a + l.xValueShare + l.yValueShare, 0) - 1) < 1e-9);
    assert.ok(legs.every((l: any) => l.toOffset <= 0 || l.yValueShare === 0 || l.fromOffset <= 0), "SOL only at or below price");
  }
});
t("site engine: keeps whichever did best on the held-out candles, and refuses too little history", () => {
  const rng = makeRng(5); let p = 1; const close: number[] = [], volumeUsd: number[] = [];
  for (let i = 0; i < 900; i++) { p *= Math.exp(0.004 * rng.normal()); close.push(p); volumeUsd.push(50 * rng.next()); }
  const r = E.searchShape({ close, volumeUsd }, { binStepBps: 100, baseFeePct: 1, tvlUsd: 2000, yUsd: 100 }, { valueY: 2, remorphCostY: 0.004 }, { ...E.engineOpts({ shape: { engine: "site" } }), generations: 12, population: 20 }, 3);
  assert.equal(r.fitness, Math.max(r.evolvedFitness, r.presetFitness));
  assert.ok(r.picked === "evolved" || /^(spot|curve|bidAsk)-R\d+$/.test(r.picked));
  assert.ok(r.legs.length >= 1 && E.shapeTrigger(r) >= 0.3 && E.shapeTrigger(r) <= 1);
  assert.throws(() => E.searchShape({ close: close.slice(0, 200), volumeUsd: volumeUsd.slice(0, 200) }, { binStepBps: 100, baseFeePct: 1, tvlUsd: 2000 }, {}, E.engineOpts({ shape: { engine: "site" } })), /only 200 candles/);
});
{
  const now = 1_800_000_000, born = now - 30 * 3600;
  let calls = 0;
  const fetchFn = async (u: string) => {
    calls++; const q = new URL(u).searchParams, s = +q.get("start_time")!, e = +q.get("end_time")!;
    assert.ok(e - s <= 8 * 3600, "Meteora serves at most 8 hours of 5-minute candles a request");
    const data = []; for (let x = Math.ceil(s / 300) * 300; x <= e; x += 300) if (x >= born) data.push({ timestamp: x, close: 2, volume: x % 600 ? 3 : -1 });
    return { ok: true, json: async () => ({ data }) };
  };
  const c = await E.fetchCandles("pool", 7, { fetchFn, nowS: now, pause: 0 });
  t("site engine: reads candles in 8-hour pieces, oldest first, once each, and stops where the pool began", () => {
    assert.equal(c.close.length, 30 * 12 + 1);
    assert.ok(c.t.every((x: number, i: number) => !i || x > c.t[i - 1]));
    assert.ok(c.volumeUsd.every((v: number) => v >= 0));
    assert.ok(calls <= 7, `${calls} requests`);
  });
}

console.log(`\n${passed} passed`);
