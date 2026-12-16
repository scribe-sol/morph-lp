// node --test test/presets.test.mjs
// One-sided setups: the SOL bid wall below price (solbid-<depth>, oneSided "y") and its mirror, the token sell wall
// above price (tokask-<depth>, oneSided "x"). The TypeScript sources are bundled with esbuild here so this runs under
// plain `node --test` like the other .mjs tests.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = fileURLToPath(new URL("..", import.meta.url));

async function bundle(entry, format) {
  const r = await build({ entryPoints: [root + entry], bundle: true, write: false, format, platform: "neutral", target: "es2022", logLevel: "silent" });
  return r.outputFiles[0].text;
}

async function importTs(entry) {
  const code = await bundle(entry, "esm");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

// Load the site's worker in a sandbox and collect what it posts back.
async function runWorker(start) {
  const code = await bundle("site/worker.ts", "iife");
  const posted = [];
  const ctx = { postMessage: (m) => posted.push(m), setTimeout: () => 0, console, Math, Float64Array, Int32Array, Array, Map, Set, Number, String, Object, Error };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  ctx.onmessage({ data: { type: "start", sim: {}, gens: 1, pop: 6, seed: 7, risk: 0.5, ...start } });
  ctx.onmessage({ data: { type: "pause" } });
  return posted;
}

const P = await importTs("src/core/presets.ts");
const G = await importTs("src/core/genome.ts");
const S = await importTs("src/core/sim.ts");
const noFee = { ...S.DEFAULT_SIM, baseFee: 0, variableFeeK: 0, slippage: 0, rebalanceFixedCost: 0 };
const sum = (a, from = 0, to = a.length) => { let t = 0; for (let i = from; i < to; i++) t += a[i]; return t; };
const path = (n, f) => { const logp = new Float64Array(n), vol = new Float64Array(n); for (let i = 0; i < n; i++) logp[i] = f(i); return { logp, vol, label: "t" }; };

test("token wall: nothing at or below the price, all of it above, heaviest at the top", () => {
  for (const bs of [0.0025, 0.01, 0.02]) for (const d of P.TOKEN_DEPTHS) {
    const s = P.bidAskToken(d, bs);
    assert.equal(s.oneSided, "x");
    const w = G.render(s), R = s.halfWidth;
    assert.equal(w.length, 2 * R + 1);
    for (let i = 0; i <= R; i++) assert.equal(w[i], 0, `bin offset ${i - R} must be empty`);
    assert.ok(Math.abs(sum(w, R + 1) - 1) < 1e-12);
    assert.ok(w[2 * R] > w[R + 1], "heavier far above price than just above it");
    // reaches about depth% above the price
    assert.ok(Math.abs((1 + bs) ** R - (1 + d / 100)) <= (1 + d / 100) * bs * 1.01 || R === 3 || R === 200, `${d}% @ ${bs}: R=${R}`);
  }
});

test("token wall is the mirror image of the SOL wall", () => {
  for (const d of [10, 25, 35]) {
    const sol = P.bidAskSol(d, 0.01), tok = P.bidAskToken(d, 0.01);
    assert.equal(sol.oneSided, "y");
    assert.equal(tok.kernels[0].mu, -sol.kernels[0].mu);
    assert.equal(tok.rebalanceTrigger, sol.rebalanceTrigger); // both placed once
    const same = { ...tok, halfWidth: sol.halfWidth }, R = sol.halfWidth;
    const ws = G.render(sol), wt = G.render(same);
    for (let j = 0; j <= R; j++) assert.ok(Math.abs(wt[R + j] - ws[R - j]) < 1e-12, `offset ${j}`);
    // SOL wall: empty at and above price
    for (let i = R; i <= 2 * R; i++) assert.equal(ws[i], 0);
  }
  // a degenerate (all-zero) one-sided shape still keeps its flat fallback on its own side
  const flatX = G.render({ kernels: [], floor: 0, halfWidth: 4, rebalanceTrigger: 1, oneSided: "x" });
  const flatY = G.render({ kernels: [], floor: 0, halfWidth: 4, rebalanceTrigger: 1, oneSided: "y" });
  assert.deepEqual(Array.from(flatX.slice(0, 5)), [0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(flatY.slice(4)), [0, 0, 0, 0, 0]);
  assert.ok(Math.abs(sum(flatX) - 1) < 1e-12 && Math.abs(sum(flatY) - 1) < 1e-12);
});

test("row names: solbid-<depth> / tokask-<depth>, older spellings still resolve", () => {
  assert.equal(P.oneSidedByName("solbid-25", 0.01).side, "y");
  assert.equal(P.oneSidedByName("tokask-25", 0.01).side, "x");
  assert.equal(P.oneSidedByName("solbid25", 0.01).name, "solbid-25");
  assert.equal(P.oneSidedByName("bidAskToken-20", 0.01).name, "tokask-20");
  assert.equal(P.oneSidedByName("spot-R20", 0.01), null);
  assert.equal(P.oneSidedByName("tokask-0", 0.01), null);
  assert.deepEqual(P.oneSidedByName("tokask-20", 0.01).shape, P.bidAskToken(20, 0.01));
  const grid = P.oneSidedGrid(0.0025).map((r) => r.name);
  assert.deepEqual(grid, [...P.SOL_DEPTHS.map((d) => `solbid-${d}`), ...P.TOKEN_DEPTHS.map((d) => `tokask-${d}`)]);
});

test("deposit yardstick: the token wall is funded with coin only and judged against holding the coin", () => {
  const s = P.bidAskToken(25, 0.01);
  // price only falls: nothing fills, it stays coin, exactly like holding the coin
  const down = S.simulate(s, path(400, (i) => (i < 200 ? (-0.2 * i) / 200 : -0.2)), { ...noFee, binStep: 0.01 });
  assert.equal(down.holdX, 1);
  assert.equal(down.costs.swap, 0);
  assert.equal(down.rebalances, 0);
  assert.ok(Math.abs(down.excess) < 1e-9, String(down.excess));
  assert.ok(Math.abs(down.finalValue - Math.exp(-0.2)) < 1e-9);
  // price runs past the whole wall: all coin sold into SOL on the way up, so it ends behind holding the coin
  const up = S.simulate(s, path(400, (i) => (i < 200 ? (0.3 * i) / 200 : 0.3)), { ...noFee, binStep: 0.01 });
  assert.ok(up.finalValue > 1 && up.finalValue < Math.exp(0.3), String(up.finalValue));
  assert.ok(up.excess < 0);
  // mirror check: the SOL wall on the mirrored path behaves the same way (held SOL, swaps nothing)
  const solDown = S.simulate(P.bidAskSol(25, 0.01), path(400, (i) => (i < 200 ? (0.2 * i) / 200 : 0.2)), { ...noFee, binStep: 0.01 });
  assert.equal(solDown.holdX, 0);
  assert.equal(solDown.costs.swap, 0);
  // "sol" yardstick (a SOL-only depositor): buying the coin for the wall is charged
  const fromSol = S.simulate(s, path(50, () => 0), { ...S.DEFAULT_SIM, binStep: 0.01, benchmark: "sol" });
  assert.ok(fromSol.costs.swap > 0);
});

test("worker scores tokask rows alongside solbid rows", { timeout: 120_000 }, async () => {
  const all = (await runWorker({})).find((m) => m.type === "presets");
  assert.ok(all, "worker posted its preset rows");
  const names = all.rows.map((r) => r.name);
  for (const d of P.SOL_DEPTHS) assert.ok(names.includes(`solbid-${d}`), `solbid-${d}`);
  for (const d of P.TOKEN_DEPTHS) assert.ok(names.includes(`tokask-${d}`), `tokask-${d}`);
  for (const r of all.rows.filter((r) => r.shape)) {
    assert.equal(r.side, r.name.startsWith("tokask-") ? "x" : "y");
    assert.equal(r.shape.oneSided, r.side);
    assert.ok(Number.isFinite(r.s.fitness) && Number.isFinite(r.s.meanExcess));
  }
  // two-sided Meteora rows keep their genes and carry no side
  assert.ok(all.rows.some((r) => r.genes && !r.shape && !r.side));
  // asking for specific candidates scores only those (older spellings normalised)
  const some = (await runWorker({ candidates: ["tokask-20", "solbid25", "nope-1"] })).find((m) => m.type === "presets");
  assert.deepEqual(Array.from(some.rows.filter((r) => r.shape), (r) => r.name), ["tokask-20", "solbid-25"]);
});
