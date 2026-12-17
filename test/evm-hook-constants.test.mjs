// The Morph Hook's limits are `internal constant`s in evm-hook/contracts/MorphHook.sol (the public getters were removed
// in security round 4 to keep the contract small), so neither the ABI nor evm-hook/artifacts/MorphHook.json carries them.
// The site, the API and the EVM keeper keep their own copies; this reads the numbers straight out of the contract source
// and fails if any copy has drifted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REF, DRIFT_CHOICES, HOOK_ERROR_TEXT } from "../site/evm-hook-lib.mjs";
import { RULES, FEE_FLOOR, FEE_CEIL, HOOK_ERRORS } from "../netlify/lib/evm-hook.mjs";
import { HOOK_RULES } from "../keeper-evm/hook.mjs";

const SOL = readFileSync(new URL("../evm-hook/contracts/MorphHook.sol", import.meta.url), "utf8");
const C = Object.fromEntries([...SOL.matchAll(/\binternal constant (\w+) = ([\d_]+);/g)].map(([, k, v]) => [k, Number(v.replace(/_/g, ""))]));

test("the contract's constants are all found", () => {
  for (const k of ["FEE_FLOOR", "FEE_CEILING", "MAX_RANGES", "MAX_TICK_DISTANCE", "MIN_RESHAPE_INTERVAL", "MIN_FEE_INTERVAL", "MAX_REF_MOVE", "REF_PERIOD",
    "MIN_CORE_BPS", "CORE_SPACINGS", "CORE_MAX_WIDTH_SPACINGS", "MIN_KEEPER_RESHAPE_INTERVAL", "MIN_EDGE_BPS", "DEFAULT_ANCHOR_DRIFT", "MIN_ANCHOR_DRIFT", "MAX_ANCHOR_DRIFT"])
    assert.ok(Number.isFinite(C[k]), `${k} not found in MorphHook.sol`);
  // the movement budget is 2 x maxAnchorDrift
  assert.match(SOL, /int24\(used\) >= 2 \* drift/);
});

test("API (netlify/lib/evm-hook.mjs) matches the contract", () => {
  assert.equal(FEE_FLOOR, C.FEE_FLOOR); assert.equal(FEE_CEIL, C.FEE_CEILING);
  assert.deepEqual(
    [RULES.maxRefMove, RULES.refPeriod, RULES.minEdgeBps, RULES.defaultAnchorDrift, RULES.minAnchorDrift, RULES.maxAnchorDrift, RULES.refBudgetFactor, RULES.minCoreBps, RULES.coreSpacings, RULES.coreMaxWidthSpacings, RULES.maxRanges, RULES.maxTickDistance, RULES.minReshapeInterval, RULES.minKeeperReshapeInterval, RULES.minFeeInterval],
    [C.MAX_REF_MOVE, C.REF_PERIOD, C.MIN_EDGE_BPS, C.DEFAULT_ANCHOR_DRIFT, C.MIN_ANCHOR_DRIFT, C.MAX_ANCHOR_DRIFT, 2, C.MIN_CORE_BPS, C.CORE_SPACINGS, C.CORE_MAX_WIDTH_SPACINGS, C.MAX_RANGES, C.MAX_TICK_DISTANCE, C.MIN_RESHAPE_INTERVAL, C.MIN_KEEPER_RESHAPE_INTERVAL, C.MIN_FEE_INTERVAL]);
});

test("site (site/evm-hook-lib.mjs) matches the contract", () => {
  assert.deepEqual(
    [REF.maxMove, REF.period, REF.minCoreBps, REF.keeperIntervalSec, REF.coreMaxWidthSpacings, REF.minEdgeBps, REF.defaultAnchorDrift, REF.minAnchorDrift, REF.maxAnchorDrift, REF.refBudgetFactor],
    [C.MAX_REF_MOVE, C.REF_PERIOD, C.MIN_CORE_BPS, C.MIN_KEEPER_RESHAPE_INTERVAL, C.CORE_MAX_WIDTH_SPACINGS, C.MIN_EDGE_BPS, C.DEFAULT_ANCHOR_DRIFT, C.MIN_ANCHOR_DRIFT, C.MAX_ANCHOR_DRIFT, 2]);
  for (const d of DRIFT_CHOICES) {
    const t = typeof d === "number" ? d : d.ticks;
    if (t != null) assert.ok(t >= C.MIN_ANCHOR_DRIFT && t <= C.MAX_ANCHOR_DRIFT, `anchor band choice ${JSON.stringify(d)} outside the hook's range`);
  }
});

test("EVM keeper (keeper-evm/hook.mjs) matches the contract", () => {
  assert.deepEqual(
    [HOOK_RULES.maxDistance, HOOK_RULES.minReshapeSec, HOOK_RULES.keeperReshapeSec, HOOK_RULES.minCoreBps, HOOK_RULES.coreMaxWidth, HOOK_RULES.minEdgeBps, HOOK_RULES.maxRanges],
    [C.MAX_TICK_DISTANCE, C.MIN_RESHAPE_INTERVAL, C.MIN_KEEPER_RESHAPE_INTERVAL, C.MIN_CORE_BPS, C.CORE_MAX_WIDTH_SPACINGS, C.MIN_EDGE_BPS, C.MAX_RANGES]);
});

test("the BadDrift messages quote the contract's anchor range", () => {
  const range = new RegExp(`\\b${C.MIN_ANCHOR_DRIFT} and ${C.MAX_ANCHOR_DRIFT} ticks`);
  assert.match(HOOK_ERROR_TEXT.BadDrift, range);
  assert.match(HOOK_ERRORS.BadDrift, range);
});
