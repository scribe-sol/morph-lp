import { test } from "node:test";
import assert from "node:assert/strict";
import { ladderOpts, ladderTarget, ladderPlan, rungOf, recordLadder, initLadder } from "../keeper-src/ladder.mjs";
import { launchOpts, launchPhase, launchHold } from "../keeper-src/launch.mjs";
import { kindOf, findJit, jitSummary } from "../netlify/lib/jit.mjs";

const o = ladderOpts({});

test("ladder rungs follow the volatility factor", () => {
  assert.equal(rungOf(0.8).name, "calm");
  assert.equal(rungOf(1).name, "normal");
  assert.equal(rungOf(undefined).name, "normal");
  assert.equal(rungOf(1.3).name, "volatile");
  assert.equal(rungOf(2.2).name, "wild");
});

test("ladder target leans the evolved Backstop weight and stays in bounds", () => {
  assert.equal(ladderTarget(0.2, 1, o).target, 0.2);
  assert.equal(ladderTarget(0.2, 0.8, o).target, 0.12);
  assert.equal(ladderTarget(0.2, 1.4, o).target, 0.3);
  assert.equal(ladderTarget(0.4, 2, o).target, 0.5); // capped
  assert.equal(ladderTarget(0.02, 0.5, o).target, 0.05); // floor
});

test("ladder plan: no move inside the band, up and down sized to reach target", () => {
  const t = { target: 0.3 };
  assert.equal(ladderPlan(80, 20, { target: 0.22 }, o, 0).dir, null); // 2 points off < 5
  const up = ladderPlan(80, 20, t, o, 0); // need 10 of 100 moved from main (80) → 12.5%
  assert.equal(up.dir, "up"); assert.equal(up.hold, 0.125);
  const down = ladderPlan(60, 40, { target: 0.2 }, o, 0); // 20 of 100 out of the 2% pool (40) → 50%
  assert.equal(down.dir, "down"); assert.equal(down.hold, 0.5);
  assert.equal(ladderPlan(50, 50, { target: 0.05 }, o, 0).hold, 0.5); // capped at half per move
});

test("ladder plan waits between moves; an empty 2% pool is seeded unless seed is off", () => {
  const now = 10_000_000;
  assert.equal(ladderPlan(80, 20, { target: 0.4 }, o, now - 30 * 60_000, now).dir, null);
  assert.equal(ladderPlan(80, 20, { target: 0.4 }, o, now - 61 * 60_000, now).dir, "up");
  assert.equal(ladderPlan(100, 0, { target: 0.4 }, o, 0).dir, "up");
  assert.equal(ladderPlan(100, 0, { target: 0.4 }, ladderOpts({ feeLadder: { seed: false } }), 0).dir, null);
  assert.equal(ladderPlan(80, 20, { target: 0.4 }, ladderOpts({ feeLadder: { enabled: false } }), 0).dir, null);
});

test("ladder records keep the last 20 moves", () => {
  let l = initLadder(null);
  for (let i = 0; i < 25; i++) l = recordLadder(l, "up", 0.1, 0.2, "volatile", i);
  assert.equal(l.moves.length, 20); assert.equal(l.lastAt, 24);
});

test("launch armor: on for the window, full width first half, easing to 1", () => {
  const lo = launchOpts({}), h = 3_600_000, at = 1_000_000_000;
  assert.deepEqual([launchPhase(at, at + 1 * h, lo).on, launchPhase(at, at + 1 * h, lo).k], [true, 1.5]);
  assert.equal(launchPhase(at, at + 4.5 * h, lo).k, 1.25);
  assert.equal(launchPhase(at, at + 6 * h, lo).on, false);
  assert.equal(launchPhase(null, at, lo).on, false);
  assert.equal(launchPhase(at, at + h, launchOpts({ launchArmor: { enabled: false } })).on, false);
  assert.equal(launchPhase(at, at + 8 * h, launchOpts({ launchArmor: { hours: 12 } })).on, true);
});

test("launch armor holds price re-morphs for a few minutes", () => {
  const lo = launchOpts({}), now = 50_000_000;
  const on = { on: true };
  assert.equal(launchHold(on, lo, now - 60_000, now), true);
  assert.equal(launchHold(on, lo, now - 4 * 60_000, now), false);
  assert.equal(launchHold({ on: false }, lo, now - 60_000, now), false);
});

test("jit: labels pool transactions", () => {
  assert.equal(kindOf(["Program log: Instruction: AddLiquidityByStrategy2"]), "add");
  assert.equal(kindOf(["Program log: Instruction: RemoveLiquidityByRange2"]), "remove");
  assert.equal(kindOf(["Program log: Instruction: Swap2"]), "swap");
  assert.equal(kindOf(["Program log: Instruction: AddLiquidity", "Program log: Instruction: RemoveLiquidity"]), "remorph");
});

test("jit: finds add → someone else's swap → remove within the slot window", () => {
  const J = "JiTw4LLet111111111111111111111111111111111", T = "Trader11111111111111111111111111111111111", ME = "Keeper1111111111111111111111111111111111111";
  const txs = [
    { sig: "a", slot: 100, time: 1000, signer: J, kind: "add" },
    { sig: "s", slot: 101, time: 1000, signer: T, kind: "swap" },
    { sig: "r", slot: 103, time: 1001, signer: J, kind: "remove" },
    // slow add/remove: not JIT
    { sig: "a2", slot: 200, time: 1100, signer: J, kind: "add" },
    { sig: "s2", slot: 205, time: 1101, signer: T, kind: "swap" },
    { sig: "r2", slot: 400, time: 1200, signer: J, kind: "remove" },
    // no swap in between: not JIT
    { sig: "a3", slot: 500, time: 1300, signer: J, kind: "add" },
    { sig: "r3", slot: 501, time: 1300, signer: J, kind: "remove" },
    // our own keeper never counts
    { sig: "a4", slot: 600, time: 1400, signer: ME, kind: "add" },
    { sig: "s4", slot: 601, time: 1400, signer: T, kind: "swap" },
    { sig: "r4", slot: 602, time: 1400, signer: ME, kind: "remove" },
  ];
  const ev = findJit(txs, { owner: ME });
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].slots, ev[0].swaps], [3, 1]);
  const sum = jitSummary(ev, txs, 1001_000 + 60_000);
  assert.equal(sum.lastHour, 1); assert.equal(sum.wallets24h, 1);
  assert.ok(!sum.recent[0].wallet.includes(J)); // never the full wallet
});

import { readRegime, tickRegime, regimeOpts } from "../keeper-src/regime.mjs";
const bars = (closes, vol = 1, volPrev = 1) => closes.map((c, i) => ({ close: c, volume: i < closes.length - 12 ? volPrev : vol }));
test("regime: reads pump, dump, trend, chop and quiet from 5-minute candles", () => {
  const flat = Array(12).fill(1);
  const up = Array.from({ length: 12 }, (_, i) => 1 + i * 0.03); // +33% in a straight line
  assert.equal(readRegime(bars([...flat, ...up])).name, "pump");
  assert.equal(readRegime(bars([...flat, ...up.map((x) => 2 - x)])).name, "dump");
  const slow = Array.from({ length: 12 }, (_, i) => 1 + i * 0.006); // +6.6%
  assert.equal(readRegime(bars([...flat, ...slow])).name, "trend up");
  const zig = Array.from({ length: 12 }, (_, i) => (i % 2 ? 1.05 : 1));
  assert.equal(readRegime(bars([...flat, ...zig])).name, "chop");
  assert.equal(readRegime(bars([...flat, ...zig], 0.1, 1)).name, "quiet");
  assert.equal(readRegime(bars([1, 1, 1])), null);
});
test("regime: a change counts only after two reads in a row", () => {
  const o = regimeOpts({});
  let t = tickRegime(null, { name: "chop" }, o, 1);
  assert.equal(t.changed, null); assert.equal(t.r.name, "chop");
  t = tickRegime(t.r, { name: "pump" }, o, 2); assert.equal(t.changed, null);
  t = tickRegime(t.r, { name: "chop" }, o, 3); assert.equal(t.changed, null); // blip
  t = tickRegime(t.r, { name: "pump" }, o, 4); assert.equal(t.changed, null);
  t = tickRegime(t.r, { name: "pump" }, o, 5);
  assert.deepEqual([t.changed.from, t.changed.to, t.r.name], ["chop", "pump", "pump"]);
});

test("ladder seeds an empty 2% pool up to the target", () => {
  const o = ladderOpts({});
  const t = ladderTarget(0.19, 1.14, o);
  const p = ladderPlan(9, 0, t, o, null);
  assert.equal(p.dir, "up");
  assert.ok(Math.abs(p.hold - t.target) < 0.002);
  assert.equal(ladderPlan(9, 0, t, ladderOpts({ feeLadder: { seed: false } }), null).dir, null);
});
