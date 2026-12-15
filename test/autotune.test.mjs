// node test/autotune.test.mjs
import assert from "node:assert/strict";
import { autotune, readStats, profileOf } from "../keeper-src/autotune.mjs";

let n = 0; const t = (name, f) => { f(); n++; console.log("  ✓", name); };
// hourly closes with a given hourly volatility (alternating up/down moves) and an overall drift
const series = (hv, hours = 72, driftTotal = 0) => { const c = [1]; for (let i = 1; i < hours; i++) c.push(c[i - 1] * Math.exp((i % 2 ? 1 : -1) * hv / 100 + driftTotal / hours)); return c; };

t("no history → standard settings and says so", () => {
  const a = autotune({ hourly: [1, 1.01], liqUsd: 0, vol24Usd: 0 });
  assert.equal(a.profile, "unknown"); assert.equal(a.settings.trigger, 0.6); assert.equal(a.guardian.drop, 20);
  assert.match(a.reasons[0], /Not enough trading history/);
});

t("profiles by hourly volatility", () => {
  assert.equal(profileOf(1), "calm"); assert.equal(profileOf(3), "normal"); assert.equal(profileOf(7), "wild"); assert.equal(profileOf(14), "extreme");
  assert.ok(Math.abs(readStats({ hourly: series(3) }).hourlyVolPct - 3) < 0.2);
});

t("calm coin: tight re-morphs, tight guardian", () => {
  const a = autotune({ hourly: series(1), liqUsd: 500_000, vol24Usd: 600_000 });
  assert.equal(a.profile, "calm"); assert.equal(a.settings.trigger, 0.5); assert.equal(a.guardian.drop, 15); assert.equal(a.settings.slippagePct, 1);
});

t("very wild coin: waits longer, fewer re-morphs, looser guardian, more slippage when thin", () => {
  const a = autotune({ hourly: series(14), liqUsd: 15_000, vol24Usd: 30_000 });
  assert.equal(a.profile, "extreme"); assert.equal(a.settings.trigger, 0.75); assert.equal(a.settings.maxReMorphsPerDay, 12);
  assert.equal(a.guardian.drop, 40); assert.equal(a.settings.slippagePct, 2.5);
  assert.ok(a.reasons.some((r) => /Thin liquidity \(\$15,000\)/.test(r)));
});

t("pumping coin: caps re-morphs at 8 so it doesn't keep selling into the pump", () => {
  const a = autotune({ hourly: series(3, 72, Math.log(3) * 3), liqUsd: 200_000, vol24Usd: 400_000 });
  assert.ok(a.stats.change24Pct > 50); assert.equal(a.settings.maxReMorphsPerDay, 8); assert.ok(a.settings.trigger >= 0.75);
});

t("busy vs quiet pools change evolution and compounding pace", () => {
  assert.equal(autotune({ hourly: series(3), liqUsd: 10_000, vol24Usd: 80_000 }).settings.generationMinutes, 30);
  const q = autotune({ hourly: series(3), liqUsd: 100_000, vol24Usd: 10_000 });
  assert.equal(q.settings.generationMinutes, 120); assert.equal(q.settings.compoundEveryHours, 6);
});

t("new pool gets a Launch Armor reason; every reason is plain text with no scientific notation", () => {
  const a = autotune({ hourly: series(6, 5), liqUsd: 8_000, vol24Usd: 50_000, ageHours: 3 });
  assert.ok(a.reasons.some((r) => /3h old/.test(r)));
  for (const r of a.reasons) assert.ok(!/\de[-+]?\d/.test(r), r);
});

console.log(`autotune: ${n} passed`);
