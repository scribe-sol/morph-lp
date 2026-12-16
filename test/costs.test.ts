// Cost accounting in the simulator (src/core/sim.ts) and the Evolution 2 backtester (src/core/policy.ts).
// Offline, a second or two. Run: npx tsx test/costs.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encode, render } from "../src/core/genome.js";
import { bidAskSol, curve, spot } from "../src/core/presets.js";
import { costed, DEFAULT_SIM, keeperRule, LIVE_COSTS, simulate, SimParams, solCosts } from "../src/core/sim.js";
import { decodePolicy, neutralRiskGenes, simulatePolicy } from "../src/core/policy.js";

let n = 0;
const t = (name: string, f: () => void) => { f(); n++; console.log("  ✓ " + name); };
const close = (a: number, b: number, eps = 1e-9, msg = "") => assert.ok(Math.abs(a - b) < eps, `${msg} ${a} vs ${b}`);
const noFee: SimParams = { ...DEFAULT_SIM, baseFee: 0, variableFeeK: 0, slippage: 0, rebalanceFixedCost: 0 };
const mk = (f: (i: number) => number, T = 400, v = 0) => {
  const logp = new Float64Array(T), vol = new Float64Array(T);
  for (let i = 0; i < T; i++) { logp[i] = 0.0001 + f(i); vol[i] = v; }
  return { logp, vol, label: "t" };
};
const flatPath = mk(() => 0);
const D = 5; // SOL deposit

t("live costs match the keeper's own numbers (entry.mjs: 0.003 a re-morph, 0.0575 per position, 0.0715 per bin array)", () => {
  close(LIVE_COSTS.remorphFeeSol + LIVE_COSTS.priorityFeeSol, 0.003);
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.ok(/remorphCostSol\s*:\s*0\.003|state\.remorphCostSol : 0\.003/.test(src), "keeper's default re-morph cost is still 0.003");
  assert.ok(src.includes(`* ${LIVE_COSTS.positionRentSol} +`), "keeper still reserves 0.0575 per position");
  assert.ok(src.includes(`2 * ${LIVE_COSTS.binArrayRentSol}`), "keeper still reserves 0.0715 per bin array");
  const r = keeperRule(2);
  assert.equal(r.gainMultiple, 3); assert.equal(r.horizonSteps, 12); assert.equal(r.maxPerDay, 24);
});

t("defaults charge nothing new: no deposit size, no SOL costs, and the old numbers come out", () => {
  const sc = solCosts({ ...DEFAULT_SIM, remorphFeeSol: 1, priorityFeeSol: 1, openCloseFeeSol: 1, positionRentSol: 1, binArrayRentSol: 1 });
  assert.equal(sc.openClose, 0); assert.equal(sc.rentPerPosition, 0); assert.equal(sc.binArray, 0);
  assert.equal(sc.perRemorph, DEFAULT_SIM.rebalanceFixedCost);
  const r = simulate(curve(), flatPath, DEFAULT_SIM);
  assert.equal(r.costs.network, 0); assert.equal(r.costs.binArrayRent, 0); assert.equal(r.costs.rentLocked, 0);
});

t("flat price: only opening + closing fees are lost; position rent is held out and given back", () => {
  const p = costed(noFee, D, { slippage: 0, positions: 2, binArrayRentSol: 0 });
  const r = simulate(spot(34), flatPath, p);
  const oc = LIVE_COSTS.openCloseFeeSol / D;
  close(r.costs.network, 2 * oc);
  close(r.costs.rentLocked, (2 * LIVE_COSTS.positionRentSol) / D);
  close(r.finalValue, 1 - 2 * oc, 1e-9, "final");
  assert.equal(r.hodlValue, 1, "judged against keeping the SOL");
});

t("rent held out of the pool earns nothing: less fee income than with no rent", () => {
  const vol = mk((i) => 0.001 * Math.sin(i), 400, 0.01);
  const withRent = simulate(curve(20), vol, costed(DEFAULT_SIM, D, { openCloseFeeSol: 0 }));
  const noRent = simulate(curve(20), vol, costed(DEFAULT_SIM, D, { openCloseFeeSol: 0, positionRentSol: 0 }));
  assert.ok(withRent.fees < noRent.fees, `${withRent.fees} < ${noRent.fees}`);
});

t("SOL-funded: buying the coin side pays pool fee + slippage on exactly that share", () => {
  const p = costed({ ...noFee, baseFee: 0.01 }, D, { openCloseFeeSol: 0, positionRentSol: 0, slippage: 0.002 });
  const r = simulate(spot(20), flatPath, p);
  const w = render(spot(20)), xf = w.slice(21).reduce((a, b) => a + b, 0) + w[20] * (1 - (0.0001 / Math.log(1.0025) - Math.floor(0.0001 / Math.log(1.0025))));
  close(r.costs.swap, xf * 0.012, 1e-9, "swap");
  assert.equal(r.holdX, 0);
  // a SOL-only ladder buys nothing
  assert.equal(simulate(bidAskSol(25, 0.0025), flatPath, p).costs.swap, 0);
});

const trend = mk((i) => (i < 200 ? 0.0006 * i : 0.12 - 0.0006 * (i - 200)), 400, 0);
t("every re-morph pays network + priority fees", () => {
  const p = costed(noFee, D, { openCloseFeeSol: 0, positionRentSol: 0, slippage: 0 });
  const r = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, trend, p);
  assert.ok(r.rebalances > 2);
  close(r.costs.network, r.rebalances * (0.003 / D));
  const free = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, trend, { ...p, remorphFeeSol: 0, priorityFeeSol: 0 });
  assert.ok(r.finalValue < free.finalValue);
  // a bigger priority fee costs more
  const pricey = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, trend, { ...p, priorityFeeSol: 0.01 });
  assert.ok(pricey.finalValue < r.finalValue);
});

t("keeper re-morphs never swap: no swap cost after the start, and value is kept (less the fee)", () => {
  const p = costed({ ...DEFAULT_SIM, variableFeeK: 0 }, D, { openCloseFeeSol: 0, positionRentSol: 0 });
  const sw = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, trend, p);
  const ns = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, trend, { ...p, remorphSwaps: false });
  const start = simulate({ ...curve(20), rebalanceTrigger: 99 }, trend, p).costs.swap;
  close(ns.costs.swap, start, 1e-12, "only the opening buy");
  assert.ok(sw.costs.swap > start + 1e-6, "the swapping re-morph pays more swap fees");
  // a re-morph with no swap and no fee moves value from bins to bins without losing any
  const T = 3, logp = new Float64Array([0.0001, 0.06, 0.06]), vol = new Float64Array(T);
  const z = costed(noFee, D, { openCloseFeeSol: 0, positionRentSol: 0, remorphFeeSol: 0, priorityFeeSol: 0, slippage: 0, remorphSwaps: false });
  const a = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, { logp, vol, label: "" }, z);
  const b = simulate({ ...curve(20), rebalanceTrigger: 99 }, { logp, vol, label: "" }, z);
  assert.equal(a.rebalances, 1); close(a.finalValue, b.finalValue, 1e-5, "no value lost re-centring"); // (only the active bin is marked at market vs bin price)
});

t("keeper rule: in range, no re-morph unless fees would win back 3× its cost; out of range it goes", () => {
  const drift = mk((i) => Math.min(0.03, 0.0002 * i), 400, 0); // drifts ~12 bins at 25 bps: past 50% of ±20, still in range
  const p = costed(noFee, D, { remorphSwaps: false, remorphRule: keeperRule(2) });
  const held = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, drift, p);
  assert.equal(held.rebalances, 0); assert.ok(held.costs.skippedRemorphs > 0);
  const free = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, drift, { ...p, remorphRule: undefined });
  assert.ok(free.rebalances >= 1);
  const away = mk((i) => Math.min(0.08, 0.0004 * i), 400, 0); // ~31 bins: out of a ±20 shape
  assert.ok(simulate({ ...curve(20), rebalanceTrigger: 0.5 }, away, p).rebalances >= 1);
});

t("keeper rule: at most maxPerDay re-morphs in any day", () => {
  const saw = mk((i) => 0.08 * ((i % 4) < 2 ? 1 : -1) * ((i % 2) + 1) / 2, 96, 0);
  const p = costed(noFee, D, { remorphSwaps: false, remorphRule: { ...keeperRule(2), maxPerDay: 5 } });
  const r = simulate({ ...curve(10), rebalanceTrigger: 0.3 }, saw, p);
  assert.ok(r.rebalances <= 10, `${r.rebalances} in two days`);
  const uncapped = simulate({ ...curve(10), rebalanceTrigger: 0.3 }, saw, { ...p, remorphRule: { ...keeperRule(2), maxPerDay: 1000 } });
  assert.ok(uncapped.rebalances > 10, `cap binds: ${uncapped.rebalances} without it`);
});

t("bin-array rent: paid for arrays price never reached, once each, never for arrays already in use", () => {
  const sh = bidAskSol(35, 0.0025); // ~172 bins deep, three arrays below price
  const p = costed(noFee, D, { openCloseFeeSol: 0, positionRentSol: 0 });
  const fresh = simulate(sh, flatPath, p);
  assert.ok(fresh.costs.binArrayRent > 0);
  const arrays = fresh.costs.binArrayRent / (LIVE_COSTS.binArrayRentSol / D);
  close(arrays, Math.round(arrays), 1e-9, "whole arrays");
  close(fresh.finalValue, 1 - fresh.costs.binArrayRent, 1e-9, "comes off the value");
  const known = simulate(sh, flatPath, { ...p, visitedLog: [-0.5, 0.5] });
  assert.equal(known.costs.binArrayRent, 0);
  // going back and forth never pays twice for the same array
  const pp = mk((i) => 0.05 * Math.sin(i / 10), 400, 0);
  const r = simulate({ ...curve(20), rebalanceTrigger: 0.5 }, pp, p);
  assert.ok(r.costs.binArrayRent <= 4 * (LIVE_COSTS.binArrayRentSol / D) + 1e-12, String(r.costs.binArrayRent));
});

t("backtester (policy.ts): no deposit size = unchanged; with live costs it pays open/close and every move", () => {
  const g = [...encode({ kernels: [{ mu: 0, sigma: 0.5, p: 2, amp: 1 }], floor: 0.02, halfWidth: 20, rebalanceTrigger: 0.5 }), ...neutralRiskGenes()];
  const pol = decodePolicy(g);
  const base = { binStep: 0.0025, baseFee: 0, variableFeeK: 0, slippage: 0, rebalanceFixedCost: 0 };
  const a = simulatePolicy(pol, flatPath.logp, flatPath.vol, { mode: "coin", sim: base });
  const b = simulatePolicy(pol, flatPath.logp, flatPath.vol, { mode: "coin", sim: { ...base, ...LIVE_COSTS, slippage: 0, depositSol: D } });
  close(a.finalValue, 1, 1e-9);
  close(b.finalValue, 1 - (2 * LIVE_COSTS.openCloseFeeSol) / D, 1e-9, "open + close");
  const ta = simulatePolicy(pol, trend.logp, trend.vol, { mode: "coin", sim: base });
  const tb = simulatePolicy(pol, trend.logp, trend.vol, { mode: "coin", sim: { ...base, ...LIVE_COSTS, slippage: 0, depositSol: D, openCloseFeeSol: 0 } });
  assert.ok(tb.remorphs > 0 && tb.finalValue < ta.finalValue);
});

console.log(`\n${n} passed`);
