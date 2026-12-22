// Wider shapes on trends, and the keeper's lifetime counters. Offline.
//   keeper-src/width.mjs (minWidthBins), keeper-src/memory.mjs (the nudge floor), keeper-src/policy.mjs (trend width is in
//   test/keeper-policy.test.mjs),
//   keeper-src/ladder.mjs (switches), keeper-src/launch.mjs (activations), and their wiring in keeper-src/entry.mjs.
// Run: node --test test/keeper-trend.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { minWidthOpt, shapeWidth, floorWidth } from "../keeper-src/width.mjs";
import { initMemory, nudge } from "../keeper-src/memory.mjs";
import { initialGenome, legsOf } from "../keeper-src/swarm.mjs";
import { initLadder, recordLadder, ladderReport } from "../keeper-src/ladder.mjs";
import { launchOpts, launchPhase, launchReport, countLaunch } from "../keeper-src/launch.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const swarmLegs = () => legsOf(initialGenome()); // 5 legs, 161 bins

// ---------- minWidthBins ----------

test("minWidthBins: off by default and for junk; whole bins, 3 to 241", () => {
  for (const v of [undefined, null, false, "", 0, 2, -5, "abc", NaN]) assert.equal(minWidthOpt({ minWidthBins: v }), null, String(v));
  assert.equal(minWidthOpt({}), null);
  assert.equal(minWidthOpt({ minWidthBins: 99.6 }), 100);
  assert.equal(minWidthOpt({ minWidthBins: "120" }), 120);
  assert.equal(minWidthOpt({ minWidthBins: 999 }), 241);
});

test("floorWidth: off or already wide enough = the very same legs", () => {
  const L = swarmLegs();
  assert.equal(shapeWidth(L), 161);
  assert.equal(floorWidth(L, null).legs, L);
  const r = floorWidth(L, 161);
  assert.equal(r.legs, L); assert.equal(r.k, 1); assert.equal(r.short, false);
  assert.equal(floorWidth(L, 100).legs, L);
});

test("floorWidth: a narrow shape is widened around price to at least the floor, legs and shares kept", () => {
  const L = swarmLegs();
  const r = floorWidth(L, 200);
  assert.ok(r.to >= 200 && r.to <= 215, `width ${r.to}`);
  assert.equal(r.legs.length, L.length);
  for (const l of r.legs) { assert.ok(l.toOffset - l.fromOffset < 70, "at most 69 bins a position"); assert.ok(Math.abs(l.fromOffset) <= 120 && Math.abs(l.toOffset) <= 120); }
  assert.deepEqual(r.legs.map((l) => [l.xValueShare, l.yValueShare]), L.map((l) => [l.xValueShare, l.yValueShare]));
  // still contiguous, and the band at price still covers price
  for (let i = 1; i < r.legs.length; i++) assert.equal(r.legs[i].fromOffset, r.legs[i - 1].toOffset + 1);
  assert.ok(r.legs.some((l) => l.fromOffset <= 0 && l.toOffset >= 0));
});

test("floorWidth: a one-sided wall keeps its near edge next to price and only reaches further out", () => {
  const wall = [{ fromOffset: -34, toOffset: -1, xValueShare: 0, yValueShare: 1 }];
  const r = floorWidth(wall, 60);
  assert.equal(r.legs[0].toOffset, -1);
  assert.ok(shapeWidth(r.legs) >= 60);
});

test("floorWidth: held to the position limits (says short) rather than breaking a leg", () => {
  const r = floorWidth(swarmLegs(), 300);
  assert.equal(r.short, true);
  assert.ok(r.to <= 241);
  for (const l of r.legs) assert.ok(l.toOffset - l.fromOffset < 70);
});

test("floorWidth: a tightening volatility factor at the site is allowed for", () => {
  const three = swarmLegs().slice(1, 4); // 97 bins
  const plain = floorWidth(three, 120), tight = floorWidth(three, 120, { serverFactor: 0.85 });
  assert.ok(plain.to >= 120);
  assert.ok(tight.to >= Math.ceil(120 / 0.85), `${tight.to}`);
  assert.ok(tight.to * 0.85 >= 120 - 1, "after the site's ×0.85 it is still about the floor");
  // a widening factor (≥ 1) or nonsense changes nothing
  assert.equal(floorWidth(three, 120, { serverFactor: 1.3 }).to, plain.to);
  assert.equal(floorWidth(three, 120, { serverFactor: 0 }).to, plain.to);
});

// ---------- Memory: the width floor ----------

test("memory: the nudge never tightens the Scalper past minWidthBins", () => {
  const calm = () => { const m = initMemory(); for (let i = 0; i < 6; i++) m.shapes.push({ minutes: 60, inRangePct: 95, escapedFast: false }); return m; };
  const g1 = { widths: { scalper: 16, flank: 32, backstop: 32 } };
  assert.match(nudge(calm(), g1), /tightens 16 → 14/);
  const g2 = { widths: { scalper: 16, flank: 32, backstop: 32 } };
  assert.equal(nudge(calm(), g2, { minWidthBins: 161 }), null);
  assert.equal(g2.widths.scalper, 16);
  const g3 = { widths: { scalper: 16, flank: 32, backstop: 32 } };
  assert.match(nudge(calm(), g3, { minWidthBins: 150 }), /tightens/, "a floor below the tightened width doesn't stop it");
});

// ---------- lifetime counters ----------

test("fee ladder: switches count every move for good (the move list keeps 20)", () => {
  let l = initLadder(null);
  assert.equal(l.switches, 0); assert.equal(l.switchesLowerBound, false);
  for (let i = 0; i < 25; i++) l = recordLadder(l, i % 2 ? "up" : "down", 0.1, 0.2, "volatile", i);
  assert.equal(l.moves.length, 20); assert.equal(l.switches, 25);
  const r = ladderReport(l, { share: 0.2 }, { rung: "volatile", target: 0.3 });
  assert.equal(r.switches, 25); assert.equal(r.switchesLowerBound, false); assert.equal(r.moves.length, 6);
});

test("fee ladder: an older keeper starts from the moves it remembers (a lower bound at 20)", () => {
  const few = { lastAt: 5, moves: [{ at: 1 }, { at: 2 }, { at: 3 }] };
  assert.equal(initLadder(few).switches, 3); assert.equal(initLadder(few).switchesLowerBound, false);
  assert.equal(recordLadder(few, "up", 0.1, 0.2, "calm", 9).switches, 4);
  const full = { lastAt: 5, moves: Array.from({ length: 20 }, (_, i) => ({ at: i })) };
  const l = recordLadder(full, "up", 0.1, 0.2, "calm", 99);
  assert.equal(l.switches, 21); assert.equal(l.switchesLowerBound, true);
  assert.equal(ladderReport(l).switchesLowerBound, true);
  // a report from an old state without the field still works
  assert.equal(ladderReport(null).switches, 0);
});

test("launch armor: each off → on is one activation; a restart inside the window isn't a second", () => {
  const o = launchOpts({}), at = 1_000_000_000;
  let c = countLaunch(null, false, false, at);
  assert.deepEqual([c.activations, c.firstAt, c.since], [0, null, at]);
  c = countLaunch(c, false, launchPhase(at, at + HOUR, o).on, at + HOUR);
  assert.equal(c.activations, 1); assert.equal(c.firstAt, at + HOUR);
  c = countLaunch(c, true, true, at + 2 * HOUR); // still on (or restarted with the phase saved as on)
  assert.equal(c.activations, 1);
  c = countLaunch(c, true, false, at + 7 * HOUR);
  c = countLaunch(c, false, true, at + 9 * HOUR); // a new window (launchedAt override)
  assert.equal(c.activations, 2); assert.equal(c.firstAt, at + HOUR); assert.equal(c.since, at);
  const r = launchReport(launchPhase(at, at + HOUR, o), o, c);
  assert.equal(r.activations, 2); assert.equal(r.firstActivatedAt, at + HOUR); assert.equal(r.countingSince, at);
  // older callers: no counts, no new fields
  assert.equal("activations" in launchReport(launchPhase(at, at + HOUR, o), o), false);
});

// ---------- keeper-src/entry.mjs wiring, read as source (it starts the keeper on import) ----------
const entrySrc = () => readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("entry: the width floor is the last step before the batch is built, and holds for a shape being put back", () => {
  const src = entrySrc();
  assert.match(src, /const mwOpt = minWidthOpt\(cfg\);/);
  const launch = src.indexOf("if (lk > 1) { mainLegs = scaleLegs(mainLegs, lk);"), floor = src.indexOf("const fw = floorWidth(mainLegs, mwOpt"), build = src.indexOf("const ask = () => api(\"/api/rebalance\", { pool: cfg.pool");
  assert.ok(launch > 0 && floor > launch && build > floor, `${launch} < ${floor} < ${build}`);
  assert.match(src, /if \(mwOpt\) \{\s*const fw = floorWidth\(mainLegs, mwOpt, \{ serverFactor: \(eOpt\.on && engineLive\) \|\| vsK != null \? 1 : Math\.min\(1, Number\(state\.lastVolFactor\) \|\| 1\) \}\);/);
  assert.match(src, /let put = lgs;[\s\S]{0,300}?if \(mwOpt\) \{ const fw = floorWidth\(put, mwOpt\);/);
  assert.match(src, /nudge\(state\.memory, state\.swarm, \{ minWidthBins: mwOpt \}\)/);
});

test("entry: the report carries the lifetime launch count and the pools the keeper created", () => {
  const src = entrySrc();
  assert.match(src, /launchCount: countLaunch\(state\.launchCount, !!state\.launchPhase\?\.on, lPhase\.on\)/);
  assert.match(src, /launch: state\.launchPhase \? launchReport\(state\.launchPhase, laOpt, state\.launchCount \|\| null\) : undefined,\s*poolsCreated: poolsCreatedReport\(\),/);
  assert.match(src, /\.\.\.\(r\.exists \? \{\} : \{ bpCreated: \{ pool: r\.pool, at: Date\.now\(\), feeBps: r\.feeBps \} \}\)/);
});
