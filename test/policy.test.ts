import assert from "node:assert/strict";
import { encode } from "../src/core/genome.js";
import { decodePolicy, neutralRiskGenes, simulatePolicy, starterRiskGenes, regimeAt } from "../src/core/policy.js";
let n = 0; const t = (name: string, f: () => void) => { f(); n++; console.log("  ✓ " + name); };
const shape = encode({ kernels: [{ mu: 0, sigma: 0.5, p: 2, amp: 1 }], floor: 0.02, halfWidth: 30, rebalanceTrigger: 0.6 });
const path = (fn: (i: number) => number, T = 336, v = 0.01) => { const lp = new Float64Array(T), vol = new Float64Array(T); for (let i = 0; i < T; i++) { lp[i] = fn(i); vol[i] = v; } return { lp, vol }; };
const sim = { binStep: 0.01, baseFee: 0.01, myShare: 0.02 };

t("flat market: old Morph earns fees and beats holding", () => {
  const { lp, vol } = path((i) => 0.01 * Math.sin(i / 3));
  const r = simulatePolicy(decodePolicy([...shape, ...neutralRiskGenes()]), lp, vol, { mode: "lp", sim });
  assert.ok(r.fees > 0 && r.excess > 0, JSON.stringify(r)); assert.equal(r.exits, 0);
});
t("crash: exiting at a drawdown beats staying in (lp mode)", () => {
  const { lp, vol } = path((i) => (i < 40 ? 0 : -0.012 * (i - 40)));
  const stay = simulatePolicy(decodePolicy([...shape, ...neutralRiskGenes()]), lp, vol, { mode: "lp", sim });
  const g = [...shape, ...neutralRiskGenes()]; g[15] = 0.25; g[16] = 1; // exit at 20% drawdown into SOL, wait 72h
  const exit = simulatePolicy(decodePolicy(g), lp, vol, { mode: "lp", sim });
  assert.ok(exit.exits >= 1 && exit.finalValue > stay.finalValue, `${exit.finalValue} vs ${stay.finalValue}`);
  assert.ok(exit.outShare > 0.5);
});
t("coin mode never leaves the pool and never swaps", () => {
  const { lp, vol } = path((i) => (i < 40 ? 0 : -0.012 * (i - 40)));
  const g = [...shape, ...starterRiskGenes()]; g[15] = 0.25;
  const r = simulatePolicy(decodePolicy(g), lp, vol, { mode: "coin", sim });
  assert.equal(r.exits, 0); assert.equal(r.outShare, 0);
});
t("dead market with 'sit out': it leaves the pool", () => {
  const T = 336, lp = new Float64Array(T), vol = new Float64Array(T);
  for (let i = 0; i < T; i++) { lp[i] = 0.002 * Math.sin(i); vol[i] = i < 30 ? 0.02 : 0.0001; }
  const g = [...shape, ...neutralRiskGenes()]; g[15 + 9] = 0.9;
  const r = simulatePolicy(decodePolicy(g), lp, vol, { mode: "lp", sim });
  assert.ok(r.outShare > 0.5, String(r.outShare));
});
t("regime reading matches the keeper's", () => {
  const { lp, vol } = path((i) => i * 0.02, 40);
  assert.equal(regimeAt(lp, vol, 30, 12), "pump");
  const d = path((i) => -i * 0.02, 40); assert.equal(regimeAt(d.lp, d.vol, 30, 12), "dump");
});
t("benchmark is 50/50 held", () => {
  const { lp, vol } = path((i) => (i * Math.log(2)) / 335);
  const r = simulatePolicy(decodePolicy([...shape, ...neutralRiskGenes()]), lp, vol, { mode: "lp", sim });
  assert.ok(Math.abs(r.hodlValue - 1.5) < 1e-9);
});
console.log(`policy: ${n} passed`);
