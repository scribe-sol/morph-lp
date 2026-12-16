// node --test test/economics.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { poolEconomics, FLOOR_DAY_PCT, NOFEE_DAY_PCT } from "../netlify/lib/economics.mjs";

const noSci = (r) => r.reasons.forEach((s) => assert.doesNotMatch(s, /\d[eE][-+]?\d/, `scientific notation in: ${s}`));

test("floors are exported", () => {
  assert.equal(FLOOR_DAY_PCT, 0.5); assert.equal(NOFEE_DAY_PCT, 0.05);
});

test("the 0.5 SOL into a $14k pool trap: about 0.5% share, about $0.2/day, not 'pays'", () => {
  const r = poolEconomics({ vol24Usd: 2000, poolLiqUsd: 14000, feePct: 2, solIn: 0.5, solUsd: 150, hourlyVolPct: null, change24Pct: 5, change6Pct: 1, ageHours: 48 });
  assert.equal(r.poolFeesDayUsd, 40);
  assert.equal(r.yourLiqUsd, 75);
  assert.ok(Math.abs(r.yourShare - 0.005) < 0.001, `share ${r.yourShare}`);
  assert.ok(Math.abs(r.yourFeesDayUsd - 0.2) < 0.03, `fees ${r.yourFeesDayUsd}`);
  assert.ok(r.yourFeesDayPct < FLOOR_DAY_PCT);
  assert.equal(r.ilDayPct, null);
  assert.ok(["thin", "no-fees"].includes(r.verdict), r.verdict);
  assert.ok(r.reasons.some((s) => s.includes("$40.00/day")));
  assert.ok(r.reasons.some((s) => s.includes("$0.21/day")));
  assert.ok(r.reasons.some((s) => /won't pay/.test(s)));
  noSci(r);
});

test("a busy chop pool → two-sided-narrow and pays", () => {
  const r = poolEconomics({ vol24Usd: 400_000, poolLiqUsd: 200_000, feePct: 1, solIn: 10, solUsd: 150, hourlyVolPct: 2, change24Pct: 3, change6Pct: -1, ageHours: 200 });
  assert.equal(r.regime, "chop");
  assert.equal(r.positionType, "two-sided-narrow");
  assert.equal(r.verdict, "pays");
  assert.ok(r.netDayPct >= FLOOR_DAY_PCT && r.ilDayPct > 0 && r.netDayPct < r.yourFeesDayPct);
  noSci(r);
});

test("a pump with thin volume and high volatility → sol-bid-ask, concentrated", () => {
  const r = poolEconomics({ vol24Usd: 5000, poolLiqUsd: 15000, feePct: 2, solIn: 1, solUsd: 150, hourlyVolPct: 8, change24Pct: 60, change6Pct: 10, ageHours: 10 });
  assert.equal(r.regime, "trend-up");
  assert.equal(r.positionType, "sol-bid-ask");
  assert.ok(r.widthFactor < 1);
});

test("a dump → sit-out", () => {
  const a = poolEconomics({ vol24Usd: 80_000, poolLiqUsd: 40_000, feePct: 2, solIn: 1, solUsd: 150, hourlyVolPct: 9, change24Pct: -20, change6Pct: -30, ageHours: 20 });
  assert.equal(a.regime, "dump"); assert.equal(a.positionType, "sit-out");
  const b = poolEconomics({ vol24Usd: 80_000, poolLiqUsd: 40_000, feePct: 2, solIn: 1, solUsd: 150, change24Pct: -55, change6Pct: -5 });
  assert.equal(b.regime, "dump"); assert.equal(b.positionType, "sit-out");
});

test("a dead pool → no-fees and sit-out", () => {
  const r = poolEconomics({ vol24Usd: 300, poolLiqUsd: 50_000, feePct: 1, solIn: 1, solUsd: 150, hourlyVolPct: 1, change24Pct: 0, change6Pct: 0 });
  assert.equal(r.regime, "dead"); assert.equal(r.verdict, "no-fees"); assert.equal(r.positionType, "sit-out");
});

test("missing data → unknown, thin, nulls, never throws", () => {
  for (const input of [undefined, null, {}, 42, "x", { vol24Usd: 0, poolLiqUsd: 0, feePct: 0, solIn: 0, solUsd: 0 }, { vol24Usd: "abc", poolLiqUsd: NaN, feePct: Infinity, hourlyVolPct: -3, change24Pct: null }]) {
    const r = poolEconomics(input);
    assert.equal(r.regime, "unknown"); assert.equal(r.verdict, "thin");
    assert.equal(r.poolFeesDayUsd, null); assert.equal(r.yourShare, null); assert.equal(r.yourFeesDayPct, null); assert.equal(r.ilDayPct, null); assert.equal(r.netDayPct, null);
    assert.ok(r.widthFactor >= 0.5 && r.widthFactor <= 2);
    assert.ok(r.reasons.some((s) => /Missing/.test(s)));
  }
  // pool data but no SOL amount: pool fees known, your share unknown
  const p = poolEconomics({ vol24Usd: 2000, poolLiqUsd: 14000, feePct: 2 });
  assert.equal(p.poolFeesDayUsd, 40); assert.equal(p.yourShare, null); assert.equal(p.verdict, "thin");
  assert.ok(p.reasons.some((s) => /your SOL amount/.test(s)));
});

test("concentration: narrow shape gets a bigger share, capped, and loses it when price leaves range", () => {
  const base = { vol24Usd: 400_000, poolLiqUsd: 200_000, feePct: 1, solIn: 10, solUsd: 150, change24Pct: 3, change6Pct: -1 };
  const wide = poolEconomics(base);
  const blind = poolEconomics({ ...base, widthBins: 5 });          // no vol/bin step: capped at 2x
  assert.equal(blind.concentration, 2);
  assert.ok(blind.yourShare > wide.yourShare);
  assert.ok(blind.reasons.some((s) => /capped at 2.00x/.test(s)));
  const calm = poolEconomics({ ...base, widthBins: 20, binStepBps: 100, hourlyVolPct: 1 }); // +/-10% range, ~4.9%/day moves
  assert.equal(calm.inRangeFrac, 1);
  assert.ok(calm.yourShare > wide.yourShare);
  const wild = poolEconomics({ ...base, widthBins: 10, binStepBps: 25, hourlyVolPct: 10 }); // +/-1.25% range, ~49%/day moves
  assert.ok(wild.inRangeFrac < 0.1);
  assert.ok(wild.yourShare < wide.yourShare);
  assert.ok(wild.ilDayPct > poolEconomics({ ...base, hourlyVolPct: 10 }).ilDayPct);
  // active depth given: compared against the liquidity near price
  const act = poolEconomics({ ...base, activeDepthUsd: 20_000 });
  assert.ok(act.yourShare > wide.yourShare);
});

test("widthFactor stays in [0.5, 2] and leans the right way", () => {
  const thin = poolEconomics({ vol24Usd: 5000, poolLiqUsd: 15000, feePct: 1, solIn: 1, solUsd: 150 });
  assert.ok(thin.widthFactor < 1 && thin.widthFactor >= 0.5);
  const deep = poolEconomics({ vol24Usd: 1_000_000, poolLiqUsd: 500_000, feePct: 1, solIn: 1, solUsd: 150 });
  assert.ok(deep.widthFactor > 1 && deep.widthFactor <= 2);
  let seed = 7; const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let k = 0; k < 2000; k++) {
    const r = poolEconomics({ vol24Usd: rand() * 1e8, poolLiqUsd: rand() * 1e7, feePct: rand() * 10, solIn: rand() * 1000, solUsd: 150,
      hourlyVolPct: rand() * 50, change24Pct: rand() * 400 - 100, change6Pct: rand() * 200 - 100, widthBins: 1 + rand() * 200, binStepBps: 1 + rand() * 400 });
    assert.ok(r.widthFactor >= 0.5 && r.widthFactor <= 2, `widthFactor ${r.widthFactor}`);
    assert.ok(r.yourShare >= 0 && r.yourShare <= 1);
    noSci(r);
  }
});

test("little trading but you're most of the pool and it still pays → quiet, not dead, no sit-out", () => {
  // $300/day of volume on a $150 pool at 1%: $3/day of fees, and a $150 position is about half the depth
  const r = poolEconomics({ vol24Usd: 300, poolLiqUsd: 150, feePct: 1, solIn: 1, solUsd: 150, hourlyVolPct: null, change24Pct: 2, change6Pct: 0, ageHours: 48 });
  assert.ok(r.netDayPct >= FLOOR_DAY_PCT, `net ${r.netDayPct}`);
  assert.equal(r.regime, "quiet"); assert.equal(r.verdict, "pays"); assert.equal(r.positionType, "default");
  assert.ok(r.reasons.some((s) => /^Quiet pool/.test(s)));
  assert.ok(!r.reasons.some((s) => /not worth providing liquidity/.test(s)));
  noSci(r);
});
