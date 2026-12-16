// Multi-pool Router (keeper-src/router.mjs): volume-weighted targets, one bounded move at a time, off by default.
import test from "node:test";
import assert from "node:assert/strict";
import { routerOpts, routerTargets, routerPlan, routerLadder, routerPools, routerReport, routerIdle, routerPoolsFromList, readRouterVolumes } from "../keeper-src/router.mjs";

const A = "MainPoo1111111111111111111111111111111111111", B = "BackPoo1111111111111111111111111111111111111";
const C = "ExtraPoo111111111111111111111111111111111111", D = "ExtraPoo222222222222222222222222222222222222";
const ON = routerOpts({ router: { enabled: true } });
const sum = (r) => r.targets.reduce((t, x) => t + (x.target || 0), 0);
const tgt = (r, p) => r.targets.find((x) => x.pool === p).target;
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("off by default; settings are clamped", () => {
  assert.equal(routerOpts({}).enabled, false);
  assert.equal(routerOpts({ router: { enabled: "true" } }).enabled, false);
  assert.equal(routerOpts(undefined).enabled, false);
  const d = routerOpts({ router: { enabled: true } });
  assert.deepEqual({ ...d, pools: undefined }, { enabled: true, everyMinutes: 60, band: 0.1, minShare: 0.05, maxShare: 0.95, maxMovePerStep: 0.25, discover: true, pools: undefined });
  const c = routerOpts({ router: { everyMinutes: 1, bandPct: 500, minShare: -1, maxShare: 9, maxMovePerStep: 3, pools: [C, "nope", C, 5] } });
  assert.equal(c.everyMinutes, 15); assert.equal(c.band, 0.5); assert.equal(c.minShare, 0); assert.equal(c.maxShare, 1); assert.equal(c.maxMovePerStep, 0.5);
  assert.deepEqual(c.pools, [C]);
  assert.equal(routerOpts({ router: { everyMinutes: 99999 } }).everyMinutes, 1440);
});

test("targets follow volume and sum to 1", () => {
  const r = routerTargets([{ pool: A, role: "main", vol24Usd: 600 }, { pool: B, role: "backstop", vol24Usd: 300 }, { pool: C, role: "extra", vol24Usd: 100 }], ON);
  assert.equal(r.ok, true);
  close(tgt(r, A), 0.6); close(tgt(r, B), 0.3); close(tgt(r, C), 0.1); close(sum(r), 1);
  assert.ok(r.reasons.length >= 3);
});

test("floor for pools still trading, zero for dead ones, main never below the floor", () => {
  const r = routerTargets([{ pool: A, role: "main", vol24Usd: 0 }, { pool: B, role: "backstop", vol24Usd: 1000 }, { pool: C, role: "extra", vol24Usd: 2 }], ON);
  assert.equal(r.ok, true);
  close(tgt(r, A), 0.05); close(tgt(r, C), 0); close(tgt(r, B), 0.95); close(sum(r), 1); // cap gives way: nowhere else trading
  const r2 = routerTargets([{ pool: A, role: "main", vol24Usd: 980 }, { pool: B, role: "backstop", vol24Usd: 20 }], ON);
  assert.ok(tgt(r2, B) >= 0.05 - 1e-9); close(sum(r2), 1);
});

test("cap holds when other pools trade", () => {
  const r = routerTargets([{ pool: A, role: "main", vol24Usd: 950 }, { pool: B, role: "backstop", vol24Usd: 30 }, { pool: C, role: "extra", vol24Usd: 20 }], { ...ON, maxShare: 0.8 });
  close(tgt(r, A), 0.8); close(sum(r), 1);
  assert.ok(tgt(r, B) > tgt(r, C) && tgt(r, C) >= 0.05 - 1e-9);
});

test("main pool takes everything when it's the only one trading", () => {
  const r = routerTargets([{ pool: A, role: "main", vol24Usd: 500 }, { pool: B, role: "backstop", vol24Usd: 0 }], ON);
  close(tgt(r, A), 1); close(tgt(r, B), 0);
});

test("zero or missing volume never throws and never moves", () => {
  const cases = [[], null, undefined, [{ pool: A, role: "main" }], [{ pool: A, role: "main", vol24Usd: 0 }, { pool: B, role: "backstop", vol24Usd: 0 }],
    [{ pool: A, role: "main", vol24Usd: 100 }, { pool: B, role: "backstop", vol24Usd: NaN }], [{ pool: A, role: "main", vol24Usd: "100" }], [{ pool: B, role: "backstop", vol24Usd: 5 }], [null, 3]];
  for (const pools of cases) {
    const r = routerTargets(pools, ON);
    assert.equal(r.ok, false);
    assert.equal(routerPlan((pools || []).filter(Boolean).map((p) => ({ ...p, valueSol: 1 })), r, ON, 0, 1e13), null);
  }
  // an extra pool with no reading is left out, the rest still works
  const r = routerTargets([{ pool: A, role: "main", vol24Usd: 100 }, { pool: C, role: "extra", vol24Usd: null }], ON);
  assert.equal(r.ok, true); close(tgt(r, A), 1); assert.equal(tgt(r, C), null);
  const lad = routerLadder([], A, B, 10, 1, ON, 0, 1e13);
  assert.equal(lad.t, null); assert.equal(lad.plan.dir, null);
});

test("plan: disabled, band, everyMinutes, maxMovePerStep", () => {
  const pools = [{ pool: A, role: "main", vol24Usd: 500, valueSol: 9 }, { pool: B, role: "backstop", vol24Usd: 500, valueSol: 1 }];
  const t = routerTargets(pools, ON);
  const now = 10 * 3_600_000;
  assert.equal(routerPlan(pools, t, { ...ON, enabled: false }, 0, now), null);
  const p = routerPlan(pools, t, ON, 0, now);
  assert.deepEqual({ from: p.from, to: p.to, share: p.share }, { from: A, to: B, share: 0.25 }); // 40 points off, capped at 25
  assert.equal(routerPlan(pools, t, ON, now - 30 * 60_000, now), null); // too soon
  assert.ok(routerPlan(pools, t, ON, now - 61 * 60_000, now));
  const near = [{ ...pools[0], valueSol: 5.5 }, { ...pools[1], valueSol: 4.5 }]; // 5 points off, band 10
  assert.equal(routerPlan(near, t, ON, 0, now), null);
  assert.equal(routerPlan(near, t, { ...ON, band: 0.04 }, 0, now).share, 0.05);
  // deterministic
  assert.deepEqual(routerPlan(pools, t, ON, 0, now), routerPlan(pools, t, ON, 0, now));
});

test("plan only moves between movable pools, targets rescaled among them", () => {
  const pools = [{ pool: A, role: "main", vol24Usd: 300, valueSol: 5, canMove: true }, { pool: B, role: "backstop", vol24Usd: 300, valueSol: 5, canMove: true },
    { pool: C, role: "extra", vol24Usd: 400, valueSol: 0, canMove: false }];
  const t = routerTargets(pools, ON);
  assert.equal(routerPlan(pools, t, ON, 0, 1e13), null); // 50/50 among movable, already there
  assert.equal(routerPlan([pools[0], pools[2]], t, ON, 0, 1e13), null); // one movable pool: nothing to move between
});

test("routerLadder speaks the Fee Ladder's plan format", () => {
  const vols = [{ pool: A, vol24Usd: 200 }, { pool: B, vol24Usd: 800 }];
  const up = routerLadder(vols, A, B, 9, 1, ON, 0, 1e13);
  assert.equal(up.t.rung, "router"); close(up.t.target, 0.5); close(up.t.volTarget, 0.8); // held to the ladder's 50% cap by default
  assert.equal(up.plan.dir, "up"); close(up.plan.hold, 0.278, 1e-3); // 25% of 10 SOL out of the main pool's 9
  assert.match(up.plan.line, /Multi-pool Router/); assert.match(up.plan.line, /80% by volume, held to the Fee Ladder's cap/);
  // with wider ladder limits the volume target stands
  close(routerLadder(vols, A, B, 9, 1, ON, 0, 1e13, { minShare: 0, maxShare: 1 }).t.target, 0.8);
  const down = routerLadder([{ pool: A, vol24Usd: 900 }, { pool: B, vol24Usd: 100 }], A, B, 4, 6, ON, 0, 1e13);
  assert.equal(down.plan.dir, "down"); close(down.plan.hold, 0.417, 1e-3);
  const capped = routerLadder([{ pool: A, vol24Usd: 900 }, { pool: B, vol24Usd: 100 }], A, B, 1, 9, { ...ON, maxMovePerStep: 0.5 }, 0, 1e13);
  assert.equal(capped.plan.hold, 0.5); // never more than half a pool in one step, like the ladder
  assert.equal(routerLadder(vols, A, B, 9, 1, { ...ON, enabled: false }, 0, 1e13).plan.dir, null);
  assert.equal(routerLadder(vols, A, B, 0, 0, ON, 0, 1e13).plan.dir, null);
  assert.equal(routerLadder(vols, A, B, 9, 1, ON, 1e13 - 60_000, 1e13).plan.dir, null);
});

test("routerLadder keeps the 2% pool inside the Fee Ladder's limits", () => {
  const LD = { minShare: 0.05, maxShare: 0.5, seed: true }, now = 1e13;
  const heavy = [{ pool: A, vol24Usd: 50 }, { pool: B, vol24Usd: 950 }]; // the router alone would aim at 95%
  // already at the ladder's 50% cap: no further "up" move, even though volume says 95%
  const atCap = routerLadder(heavy, A, B, 5, 5, ON, 0, now, LD);
  close(atCap.t.target, 0.5); close(atCap.t.volTarget, 0.95); assert.equal(atCap.plan.dir, null);
  // over the cap (e.g. limits lowered): moves back down toward the cap, not toward 95%
  const over = routerLadder(heavy, A, B, 2, 8, ON, 0, now, LD);
  assert.equal(over.plan.dir, "down"); close(over.plan.hold, 0.3125, 1e-3); // 25% of 10 SOL out of the 2% pool's 8
  // a step never carries the 2% pool past the cap
  for (const [m, b] of [[10, 0.5], [9, 1], [7, 3], [6, 4], [5.5, 4.5]]) {
    const r = routerLadder(heavy, A, B, m, b, { ...ON, maxMovePerStep: 0.5 }, 0, now, LD);
    if (r.plan.dir === "up") assert.ok(b + r.plan.hold * m <= 0.5 * (m + b) + 0.0005 * m, `${m}/${b}`); // hold is rounded to 0.1%
  }
  // floor: a quiet 2% pool still keeps minShare
  const light = [{ pool: A, vol24Usd: 1000 }, { pool: B, vol24Usd: 0 }];
  close(routerLadder(light, A, B, 9, 1, ON, 0, now, { ...LD, minShare: 0.1 }).t.target, 0.1);
  assert.equal(routerLadder(light, A, B, 9.2, 0.8, ON, 0, now, { ...LD, minShare: 0.1 }).plan.dir, null); // 8% vs a 10% floor: inside the band
  // main pool volume 0 (or missing) counts as no reading: nothing moves
  const z = routerLadder([{ pool: A, vol24Usd: 0 }, { pool: B, vol24Usd: 1000 }], A, B, 9, 1, ON, 0, now, LD);
  assert.equal(z.t, null); assert.equal(z.plan.dir, null);
  assert.equal(routerLadder([{ pool: B, vol24Usd: 1000 }], A, B, 9, 1, ON, 0, now, LD).t, null);
  // seed off: an empty 2% pool is never filled; seed on: it is
  assert.equal(routerLadder(heavy, A, B, 10, 0, ON, 0, now, { ...LD, seed: false }).plan.dir, null);
  assert.equal(routerLadder(heavy, A, B, 10, 0, ON, 0, now, LD).plan.dir, "up");
  // seed off still lets a non-empty 2% pool move
  assert.equal(routerLadder(heavy, A, B, 9, 1, ON, 0, now, { ...LD, seed: false }).plan.dir, "up");
  // the report targets (the router's own) are left as they were
  close(atCap.targets.targets.find((x) => x.pool === B).target, 0.95);
});

test("report and idle lines for pools Morph can't move into", () => {
  const pools = routerPools([{ pool: A, vol24Usd: 300 }, { pool: C, vol24Usd: 700, name: "COIN-USDC" }], A, null, 4, 0);
  assert.deepEqual(pools.map((p) => p.role), ["main", "extra"]);
  const t = routerTargets(pools, ON);
  const rep = routerReport(pools, t, ON, { at: 5, readAt: 4 });
  assert.equal(rep.moves, "report-only");
  assert.deepEqual(rep.pools[1], { pool: C, role: "extra", name: "COIN-USDC", vol24Usd: 700, volSharePct: 70, ourSharePct: 0, targetPct: 70 });
  assert.equal(rep.pools[0].ourSharePct, 100);
  assert.match(rep.idle[0], /^70% of this coin's volume trades in pool COIN-USDC Extr…1111 where Morph holds 0%/);
  assert.equal(routerIdle(pools, { targets: [] }).length, 0);
  assert.equal(routerReport(routerPools([], A, B, 1, 1), routerTargets([], ON), ON).moves, "main+backstop");
  assert.ok(!JSON.stringify(rep).match(/e-\d/)); // plain numbers
});

test("pool list parsing and the reader never throw", async () => {
  const coin = "Coin111111111111111111111111111111111111111";
  const SOL = "So11111111111111111111111111111111111111112";
  const list = { data: [{ address: C, name: "X-SOL", token_x: { address: coin }, token_y: { address: SOL }, volume: { "24h": 50 } },
    { address: D, token_x: { address: "Other11111111111111111111111111111111111111" }, token_y: { address: SOL }, volume: { "24h": 9 } },
    { address: "bad" }, null] };
  assert.deepEqual(routerPoolsFromList(list, coin), [{ pool: C, vol24Usd: 50, name: "X-SOL" }]);
  assert.deepEqual(routerPoolsFromList(null, coin), []);
  const fake = async (url) => {
    if (url.includes("query=")) return { ok: true, json: async () => list };
    if (url.endsWith(A)) return { ok: true, json: async () => ({ address: A, volume: { "24h": 100 } }) };
    if (url.endsWith(B)) throw new Error("down");
    if (url.endsWith(D)) return { ok: true, json: async () => ({ address: D, token_x: { address: "Other11111111111111111111111111111111111111" }, token_y: { address: SOL }, volume: { "24h": 1 } }) };
    return { ok: false, json: async () => ({}) };
  };
  const out = await readRouterVolumes({ main: A, backstop: B, coin, o: { pools: [D], discover: true }, fetchFn: fake });
  assert.deepEqual(out, [{ pool: A, role: "main", vol24Usd: 100 }, { pool: B, role: "backstop", vol24Usd: null }, { pool: C, role: "extra", vol24Usd: 50, name: "X-SOL" }]);
  // the Backstop couldn't be read: nothing moves
  assert.equal(routerLadder(out, A, B, 5, 5, ON, 0, 1e13).plan.dir, null);
});
