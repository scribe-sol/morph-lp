// Morph shapes -> DLMM Pro ranges (netlify/lib/dlmmpro-shape.mjs). Pure maths, no chain, no SDK.
import test from "node:test";
import assert from "node:assert/strict";
import {
  compileShape, priceFromTick, tickFromPrice, uiPriceFromTick, tickFromUiPrice, ticksPerBin, alignTickDown, alignTickUp,
  tickArrayIndex, tickArraysOf, isUsableTick, valuePerLiquidity, validateRanges, sdkRanges, tickRanges, sideOfRange,
  sqrtPriceX64FromTickApprox, MAX_RANGES, MAX_TICK, MIN_TICK,
} from "../netlify/lib/dlmmpro-shape.mjs";

// a small copy of src/core/genome.ts render() (generalised-Gaussian kernels), so these tests stay plain node
function render({ kernels, floor = 0, halfWidth: R, oneSided }) {
  const w = [];
  for (let i = 0; i <= 2 * R; i++) {
    const x = (i - R) / R;
    let v = floor;
    for (const k of kernels) v += k.amp * Math.exp(-Math.pow(Math.abs((x - k.mu) / k.sigma), k.p));
    if (oneSided === "y" && i >= R) v = 0;
    if (oneSided === "x" && i <= R) v = 0;
    w.push(v);
  }
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((v) => v / s);
}
const bell = (R) => render({ halfWidth: R, kernels: [{ mu: 0, sigma: 0.4, p: 2, amp: 1 }] });

function assertWellFormed(c, spacing) {
  assert.ok(c.ranges.length >= 1 && c.ranges.length <= MAX_RANGES, `range count ${c.ranges.length}`);
  validateRanges(c.ranges, spacing); // aligned, sorted, non-overlapping, width > 0, weights 1..255
  for (const r of c.ranges) {
    assert.ok(r.tickLowerId % spacing === 0 && r.tickUpperId % spacing === 0, "on the tick spacing");
    assert.ok(!Object.is(r.tickLowerId, -0) && !Object.is(r.tickUpperId, -0));
    assert.ok(r.tickUpperId > r.tickLowerId, "no zero-width range");
    assert.ok(r.valueShare > 0, "no empty range");
    assert.equal(r.side, sideOfRange(r.tickLowerId, r.tickUpperId, c.currentTick));
  }
  const total = c.ranges.reduce((a, r) => a + r.valueShare, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `value conserved (got ${total})`);
  assert.equal(Math.max(...c.ranges.map((r) => r.liquidity)), 1);
  assert.ok(c.ranges.some((r) => r.weight === 255));
}

test("price <-> tick", () => {
  assert.equal(priceFromTick(0), 1);
  assert.ok(Math.abs(priceFromTick(1) - 1.0001) < 1e-15);
  assert.ok(Math.abs(priceFromTick(-10_000) / Math.pow(1.0001, -10_000) - 1) < 1e-12);
  for (const t of [0, 1, -1, 7, -7, 12345, -12345, 200_000, -200_000, MAX_TICK, MIN_TICK]) {
    assert.equal(tickFromPrice(priceFromTick(t)), t, `round trip ${t}`);
    assert.equal(tickFromPrice(priceFromTick(t) * 1.00004), t, `floor inside tick ${t}`);
    if (t > MIN_TICK) assert.equal(tickFromPrice(priceFromTick(t) * 0.99999), t - 1, `just below ${t}`);
  }
  // human prices: 1 token (6 decimals) = 0.000002 SOL (9 decimals) -> raw price 0.000002 * 10^(9-6)
  const t = tickFromUiPrice(0.000002, 6, 9);
  assert.ok(uiPriceFromTick(t, 6, 9) <= 0.000002 && uiPriceFromTick(t + 1, 6, 9) > 0.000002);
  assert.throws(() => tickFromPrice(0));
  assert.throws(() => tickFromPrice(-1));
  assert.throws(() => tickFromPrice(1e300));
  // Q64.64 sqrt price: tick 0 is exactly 2^64
  assert.equal(sqrtPriceX64FromTickApprox(0), 1n << 64n);
  const s = Number(sqrtPriceX64FromTickApprox(20_000)) / 2 ** 64;
  assert.ok(Math.abs(s / Math.sqrt(Math.pow(1.0001, 20_000)) - 1) < 1e-12);
});

test("ticks per bin, alignment, tick arrays", () => {
  assert.ok(Math.abs(ticksPerBin(100) - 99.5083) < 1e-3); // ln(1.01) / ln(1.0001)
  assert.ok(Math.abs(ticksPerBin(1) - 1) < 1e-4);
  assert.throws(() => ticksPerBin(0));
  assert.equal(alignTickDown(-1, 64), -64);
  assert.equal(alignTickDown(63, 64), 0);
  assert.equal(alignTickUp(1, 64), 64);
  assert.equal(alignTickUp(-63, 64), 0);
  assert.ok(isUsableTick(-128, 64) && !isUsableTick(-100, 64) && !isUsableTick(MAX_TICK + 1, 1));
  // the SDK's tickIndexFromId rule
  assert.equal(tickArrayIndex(0, 1), 0);
  assert.equal(tickArrayIndex(127, 1), 0);
  assert.equal(tickArrayIndex(128, 1), 1);
  assert.equal(tickArrayIndex(-1, 1), -1);
  assert.equal(tickArrayIndex(-128, 1), -1);
  assert.equal(tickArrayIndex(-129, 1), -2);
  assert.equal(tickArrayIndex(-640, 10), -1);
  assert.equal(tickArrayIndex(-1290, 10), -2);
  assert.deepEqual(tickArraysOf([{ tickLowerId: -10, tickUpperId: 10 }, { tickLowerId: 10, tickUpperId: 300 }], 1), [-1, 0, 2]);
});

test("value per unit liquidity follows the CLMM curve", () => {
  // one tick each side of the price hold about the same value; far above/below scales with sqrt(price)
  const c = 0;
  const below = valuePerLiquidity(-1, 0, c), above = valuePerLiquidity(0, 1, c);
  assert.ok(Math.abs(below / above - 1) < 1e-3);
  const far = valuePerLiquidity(10_000, 10_001, c) / valuePerLiquidity(0, 1, c);
  assert.ok(Math.abs(far - Math.pow(1.0001, -10_000 / 2)) < 1e-3, "above: X is worth less per L as price rises (1/sqrt)");
  const farBelow = valuePerLiquidity(-10_001, -10_000, c) / valuePerLiquidity(-1, 0, c);
  assert.ok(Math.abs(farBelow - Math.pow(1.0001, -10_000 / 2)) < 1e-3);
  // straddling = the two parts
  assert.ok(Math.abs(valuePerLiquidity(-5, 5, 0) - (valuePerLiquidity(-5, 0, 0) + valuePerLiquidity(0, 5, 0))) < 1e-15);
});

test("one bin", () => {
  for (const [bs, sp] of [[100, 1], [100, 64], [1, 1], [1, 256], [250, 7]]) {
    const c = compileShape({ weights: [1], binStepBps: bs, tickSpacing: sp, currentTick: 1000 });
    assertWellFormed(c, sp);
    // one range, plus at most one per edge column the bin only partly covers
    assert.ok(c.ranges.length <= 3, `one bin -> at most 3 ranges, got ${c.ranges.length}`);
    assert.ok(c.ranges.some((r) => r.side === "active"), "the active bin straddles the price");
    assert.ok(c.fidelity > 0.95, `fidelity ${c.fidelity}`);
  }
  // a 1-tick bin in a 256-tick pool: the ranges hold the value, but spread 256 times wider than the shape asked for,
  // and binFidelity says so
  const wide = compileShape({ weights: [1], binStepBps: 1, tickSpacing: 256, currentTick: 1000 });
  assert.ok(wide.binFidelity < 0.05);
});

test("more than 45 distinct levels merge down to 45", () => {
  const R = 69, w = Array.from({ length: 2 * R + 1 }, (_, i) => 1 + i); // 139 different levels
  const c = compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: -20_000 });
  assert.equal(c.ranges.length, 45);
  assertWellFormed(c, 1);
  assert.ok(c.fidelity > 0.97, `fidelity ${c.fidelity}`);
  assert.ok(c.binFidelity > 0.97, `binFidelity ${c.binFidelity}`);
  // and a hard limit below 45 is respected
  const c5 = compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: -20_000, maxRanges: 5 });
  assert.ok(c5.ranges.length <= 5);
  assertWellFormed(c5, 1);
  assert.ok(c5.fidelity < c.fidelity, "fewer ranges trace the shape less closely");
});

test("spacing alignment and conservation across spacings, bin steps and prices", () => {
  const shapes = {
    bell: bell(34),
    curve: render({ halfWidth: 20, kernels: [{ mu: 0, sigma: 0.25, p: 1.2, amp: 1 }], floor: 0.02 }),
    bidAsk: render({ halfWidth: 40, kernels: [{ mu: -1, sigma: 0.3, p: 2, amp: 1 }, { mu: 1, sigma: 0.3, p: 2, amp: 1 }] }),
    skewed: render({ halfWidth: 69, kernels: [{ mu: -0.3, sigma: 0.1, p: 6, amp: 1 }, { mu: 0.5, sigma: 0.6, p: 0.7, amp: 0.4 }], floor: 0.05 }),
  };
  for (const [name, w] of Object.entries(shapes))
    for (const sp of [1, 3, 10, 64, 256])
      for (const bs of [1, 20, 100])
        for (const ct of [-300_001, -77, 0, 5, 123_457]) {
          const c = compileShape({ weights: w, binStepBps: bs, tickSpacing: sp, currentTick: ct });
          try { assertWellFormed(c, sp); } catch (e) { e.message = `${name} sp=${sp} bs=${bs} ct=${ct}: ${e.message}`; throw e; }
          assert.ok(c.fidelity > 0 && c.fidelity <= 1 && c.binFidelity <= 1);
        }
});

test("fine spacing traces Morph shapes closely", () => {
  for (const [w, bs] of [[bell(34), 100], [bell(69), 100], [bell(10), 25]]) {
    const c = compileShape({ weights: w, binStepBps: bs, tickSpacing: 1, currentTick: 0 });
    assert.ok(c.binFidelity > 0.985, `binFidelity ${c.binFidelity}`);
    assert.ok(c.quantizedFidelity > 0.98, `quantizedFidelity ${c.quantizedFidelity}`);
  }
});

test("near-equal neighbours merge; different ones stay apart", () => {
  const c = compileShape({ weights: bell(34), binStepBps: 100, tickSpacing: 1, currentTick: 0 });
  for (let i = 0; i + 1 < c.ranges.length; i++) {
    const a = c.ranges[i], b = c.ranges[i + 1];
    if (a.tickUpperId !== b.tickLowerId) continue;
    assert.ok(Math.abs(a.liquidity - b.liquidity) > 0.01 * Math.max(a.liquidity, b.liquidity), "touching ranges within 1% should have merged");
  }
  const loose = compileShape({ weights: bell(34), binStepBps: 100, tickSpacing: 1, currentTick: 0, mergeTolerance: 0.3 });
  assert.ok(loose.ranges.length < c.ranges.length);
  assertWellFormed(loose, 1);
  const none = compileShape({ weights: bell(34), binStepBps: 100, tickSpacing: 1, currentTick: 0, mergeTolerance: 0 });
  assert.ok(none.ranges.length >= c.ranges.length);
  // a shape that already is one flat liquidity level compiles to one range
  const flatL = Array.from({ length: 21 }, (_, i) => valuePerLiquidity((i - 10.5) * 100 + 0.5, (i - 9.5) * 100 + 0.5, 0.5));
  const one = compileShape({ weights: flatL, binStepBps: 100.5, tickSpacing: 1, currentTick: 0 });
  assert.ok(one.ranges.length <= 3, `flat liquidity -> ${one.ranges.length} ranges`);
});

test("one-sided shapes stay on their side", () => {
  const ySide = render({ halfWidth: 30, kernels: [{ mu: -0.5, sigma: 0.4, p: 2, amp: 1 }], oneSided: "y" });
  const xSide = render({ halfWidth: 30, kernels: [{ mu: 0.5, sigma: 0.4, p: 2, amp: 1 }], oneSided: "x" });
  for (const sp of [1, 8, 64, 256]) for (const ct of [-1001, 0, 999]) {
    const y = compileShape({ weights: ySide, binStepBps: 50, tickSpacing: sp, currentTick: ct });
    assert.equal(y.oneSided, "y");
    assertWellFormed(y, sp);
    assert.ok(y.ranges.every((r) => r.side === "bid" && r.tickUpperId <= ct), `SOL-only stays below price (sp ${sp})`);
    const x = compileShape({ weights: xSide, binStepBps: 50, tickSpacing: sp, currentTick: ct });
    assert.equal(x.oneSided, "x");
    assertWellFormed(x, sp);
    assert.ok(x.ranges.every((r) => r.side === "ask" && r.tickLowerId > ct), `token-only stays above price (sp ${sp})`);
  }
  // forced
  const f = compileShape({ weights: bell(10), binStepBps: 50, tickSpacing: 4, currentTick: 0, oneSided: "y" });
  assert.ok(f.ranges.every((r) => r.side === "bid"));
  assertWellFormed(f, 4);
});

test("gaps in a shape stay empty and use no range", () => {
  const w = Array(41).fill(0);
  for (let i = 0; i < 8; i++) { w[i] = 1; w[40 - i] = 1; } // two walls, nothing in between
  const c = compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: 0 });
  assertWellFormed(c, 1);
  // each wall: one range, plus a thin sliver at each edge column the wall only partly covers
  assert.ok(c.ranges.length <= 6, `two flat walls -> few ranges, got ${c.ranges.length}`);
  assert.ok(!c.ranges.some((r) => r.tickLowerId < 0 && r.tickUpperId > 0), "nothing across the empty middle");
  assert.ok(c.binFidelity > 0.97);
});

test("errorTolerance trades sliver ranges for fewer slots", () => {
  const w = Array(41).fill(0);
  for (let i = 0; i < 8; i++) { w[i] = 1; w[40 - i] = 1; }
  const exact = compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: 0 });
  const lean = compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: 0, errorTolerance: 0.01 });
  assertWellFormed(lean, 1);
  assert.ok(lean.ranges.length < exact.ranges.length, `${lean.ranges.length} < ${exact.ranges.length}`);
  assert.ok(lean.binFidelity > 0.97);
  assert.throws(() => compileShape({ weights: w, binStepBps: 100, tickSpacing: 1, currentTick: 0, errorTolerance: -1 }));
});

test("even-length weights with an explicit first offset", () => {
  const c = compileShape({ weights: [1, 2, 3, 4], firstOffset: -4, binStepBps: 10, tickSpacing: 1, currentTick: 50 });
  assertWellFormed(c, 1);
  assert.ok(c.ranges.every((r) => r.side === "bid"), "offsets -4..-1 are all below the price");
});

test("too many cut points are pre-merged and still give a sound result", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const w = Array.from({ length: 3001 }, () => rnd());
  const t0 = Date.now();
  const c = compileShape({ weights: w, binStepBps: 5, tickSpacing: 2, currentTick: 0, maxAtoms: 300 });
  assert.ok(Date.now() - t0 < 5000, "fast enough for a 10-second function");
  assert.ok(c.atoms <= 300);
  assertWellFormed(c, 2);
});

test("deterministic", () => {
  const a = compileShape({ weights: bell(34), binStepBps: 80, tickSpacing: 4, currentTick: -4321 });
  const b = compileShape({ weights: bell(34), binStepBps: 80, tickSpacing: 4, currentTick: -4321 });
  assert.deepEqual(a, b);
});

test("SDK-shaped outputs", () => {
  const c = compileShape({ weights: bell(20), binStepBps: 100, tickSpacing: 10, currentTick: 0 });
  assert.deepEqual(Object.keys(sdkRanges(c)[0]), ["tickLowerId", "tickUpperId", "weight"]);
  assert.deepEqual(Object.keys(tickRanges(c)[0]), ["tickLowerId", "tickUpperId"]);
  assert.equal(c.tickArrays, tickArraysOf(c.ranges, 10).length);
});

test("bad input is refused", () => {
  const ok = { weights: [1, 2, 1], binStepBps: 100, tickSpacing: 1, currentTick: 0 };
  assert.throws(() => compileShape({ ...ok, weights: [] }));
  assert.throws(() => compileShape({ ...ok, weights: [0, 0] }));
  assert.throws(() => compileShape({ ...ok, weights: [1, -1] }));
  assert.throws(() => compileShape({ ...ok, weights: [1, NaN] }));
  assert.throws(() => compileShape({ ...ok, weights: "1,2" }));
  assert.throws(() => compileShape({ ...ok, tickSpacing: 0 }));
  assert.throws(() => compileShape({ ...ok, tickSpacing: 257 }));
  assert.throws(() => compileShape({ ...ok, tickSpacing: 1.5 }));
  assert.throws(() => compileShape({ ...ok, binStepBps: 0 }));
  assert.throws(() => compileShape({ ...ok, currentTick: 0.5 }));
  assert.throws(() => compileShape({ ...ok, currentTick: MAX_TICK + 1 }));
  assert.throws(() => compileShape({ ...ok, maxRanges: 46 }));
  assert.throws(() => compileShape({ ...ok, maxRanges: 0 }));
  assert.throws(() => compileShape({ ...ok, centerTick: 1.5 }));
  assert.throws(() => compileShape({ ...ok, oneSided: "left" }));
  assert.throws(() => compileShape({ ...ok, currentTick: MAX_TICK - 10, binStepBps: 500 }), /tick range/);
  assert.throws(() => validateRanges([{ tickLowerId: 0, tickUpperId: 0 }], 1));
  assert.throws(() => validateRanges([{ tickLowerId: 0, tickUpperId: 10 }, { tickLowerId: 5, tickUpperId: 20 }], 1));
  assert.throws(() => validateRanges([{ tickLowerId: 1, tickUpperId: 10 }], 2));
  assert.throws(() => validateRanges([{ tickLowerId: 0, tickUpperId: 10, weight: 0 }], 1));
  assert.throws(() => validateRanges(Array.from({ length: 46 }, (_, i) => ({ tickLowerId: i, tickUpperId: i + 1 })), 1));
});

test("compileShape caps the search size (keeps a Netlify function inside its time limit)", () => {
  const w = Array.from({ length: 30_000 }, (_, i) => 1 + (i % 7));
  assert.throws(() => compileShape({ weights: w, binStepBps: 1, tickSpacing: 1, currentTick: 0, maxAtoms: 20_000 }), /maxAtoms/);
  // the cap itself, not the wall time (a busy machine took 4 s of the 5 s that was asserted): the search is O(45 * atoms^2)
  const c = compileShape({ weights: w, binStepBps: 1, tickSpacing: 1, currentTick: 0, maxAtoms: 2000 });
  assert.ok(c.atoms <= 2000 && c.columns > 2000, `${c.atoms} atoms from ${c.columns} columns`);
});
