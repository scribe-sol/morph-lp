// netlify/lib/profit.mjs: does an LP deposit likely earn more in fees than it costs to run?
import test from "node:test";
import assert from "node:assert/strict";
import { estimateProfit, plainSol, IL_LINE, SHARE_LINE } from "../netlify/lib/profit.mjs";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test("fee share is deposit / (tvl + deposit) of the pool's 24h fees", () => {
  const r = estimateProfit({ fees24hSol: 10, tvlSol: 99, depositSol: 1 });
  close(r.feesPerDaySol, 0.1);                 // 1/100 of 10 SOL
  close(r.costPerDaySol, 4 * 0.0005);          // default 4 re-morphs at 0.0005
  close(r.netPerDaySol, 0.1 - 0.002);
  close(r.feeAprPct, 3650);                    // 0.1/1 per day × 365 × 100
  close(r.sharePct, 1);
  close(r.breakEvenDays, Math.round((0.001 / 0.098) * 100) / 100); // open + close (2 × 0.0005) ÷ net/day
  assert.equal(r.verdict, "good");
});

test("rent is refundable: it is not counted as a cost, but it is mentioned", () => {
  const a = estimateProfit({ fees24hSol: 1, tvlSol: 100, depositSol: 1, rentSol: 0.06 });
  const b = estimateProfit({ fees24hSol: 1, tvlSol: 100, depositSol: 1, rentSol: 5 });
  assert.equal(a.costPerDaySol, b.costPerDaySol);
  assert.equal(a.netPerDaySol, b.netPerDaySol);
  assert.ok(a.reasons.some((s) => /0\.06 SOL goes to rent/.test(s) && /comes back/.test(s)));
});

test("every answer says it's an estimate and warns about impermanent loss; never promises profit", () => {
  for (const args of [{ fees24hSol: 10, tvlSol: 50, depositSol: 1 }, { fees24hSol: 0, tvlSol: 50, depositSol: 1 }, {}, { depositSol: 1 }]) {
    const r = estimateProfit(args);
    assert.ok(r.reasons.includes(IL_LINE), "impermanent loss line");
    assert.ok(r.reasons.join(" ").match(/impermanent loss/));
    assert.ok(!/guarantee|risk-free|safe/i.test(r.reasons.join(" ")));
    if (r.verdict !== "unknown") assert.ok(r.reasons.includes(SHARE_LINE));
  }
});

test("poor when fees don't cover running costs; thin when they barely do; good when well above", () => {
  // 1 SOL into a 1000 SOL pool that made 0.1 SOL fees: ~0.0001/day vs 0.002/day costs
  assert.equal(estimateProfit({ fees24hSol: 0.1, tvlSol: 1000, depositSol: 1 }).verdict, "poor");
  // ~0.004/day fees vs 0.002/day costs: positive but under 3× costs
  assert.equal(estimateProfit({ fees24hSol: 4, tvlSol: 999, depositSol: 1 }).verdict, "thin");
  assert.equal(estimateProfit({ fees24hSol: 50, tvlSol: 999, depositSol: 1 }).verdict, "good");
  // no fees at all
  const z = estimateProfit({ fees24hSol: 0, tvlSol: 100, depositSol: 1 });
  assert.equal(z.verdict, "poor");
  assert.equal(z.breakEvenDays, null);
});

test("fewer re-morphs lowers the running cost", () => {
  const busy = estimateProfit({ fees24hSol: 4, tvlSol: 999, depositSol: 1, remorphsPerDay: 4 });
  const calm = estimateProfit({ fees24hSol: 4, tvlSol: 999, depositSol: 1, remorphsPerDay: 0.5 });
  assert.ok(calm.costPerDaySol < busy.costPerDaySol);
  assert.equal(calm.verdict, "good");
});

test("a deposit much bigger than the pool shares the same fees (no free money)", () => {
  const small = estimateProfit({ fees24hSol: 10, tvlSol: 10, depositSol: 1 });
  const big = estimateProfit({ fees24hSol: 10, tvlSol: 10, depositSol: 100 });
  assert.ok(big.feesPerDaySol < 10 && big.feeAprPct < small.feeAprPct);
  assert.ok(big.reasons.some((s) => /big part of this pool/.test(s)));
});

test("missing fees fall back to volume × base fee, and say so", () => {
  const r = estimateProfit({ volume24hSol: 1000, baseFeePct: 1, tvlSol: 99, depositSol: 1, binStep: 100 });
  close(r.feesPerDaySol, 0.1);
  assert.ok(r.reasons.some((s) => /volume × the base fee/.test(s)));
  assert.ok(r.reasons.some((s) => /1% per trade \(bin step 100\)/.test(s)));
});

test("unknown when the pool can't be read or the amount is empty; never throws on junk", () => {
  assert.equal(estimateProfit({ fees24hSol: 1, tvlSol: 0, depositSol: 1 }).verdict, "unknown");
  assert.equal(estimateProfit({ fees24hSol: 1, tvlSol: 10, depositSol: 0 }).verdict, "unknown");
  assert.equal(estimateProfit({ tvlSol: 10, depositSol: 1 }).verdict, "unknown");
  assert.equal(estimateProfit({ fees24hSol: "abc", tvlSol: "x", depositSol: null }).verdict, "unknown");
  assert.equal(estimateProfit().verdict, "unknown");
  const s = estimateProfit({ fees24hSol: "5", tvlSol: "95", depositSol: "5" });
  close(s.feesPerDaySol, 0.25);
});

test("reasons use plain numbers, never scientific notation", () => {
  const r = estimateProfit({ fees24hSol: 0.00001, tvlSol: 5000, depositSol: 0.01 });
  assert.ok(!/\de[-+]?\d/i.test(r.reasons.join(" ")), r.reasons.join(" | "));
  assert.equal(plainSol(0.000000123), "0.000000123");
  assert.equal(plainSol(0.5), "0.5");
  assert.equal(plainSol(1234.5), "1,235");
  assert.equal(plainSol(0), "0");
});
