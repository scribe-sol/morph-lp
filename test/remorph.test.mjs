// Re-morph cost control (keeper-src/remorph.mjs): every re-morph has to pay for itself. Offline.
// Run: node --test test/remorph.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { scaleLegs } from "../keeper-src/memory.mjs";
import { econWidthLegs } from "../keeper-src/econ.mjs";
import { remorphOpts, initRemorph, remorphGate, gateWithRescue, remorphWiden, recordRemorph, seedLifetime, recordFailed, recordBlocked, tickOut, batchCost, shapeGeometry, anchorFrom, remorphReport, describeRemorph, COSTS } from "../keeper-src/remorph.mjs";

const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 16, 12);
const o = remorphOpts({});

test("defaults and clamping", () => {
  assert.deepEqual({ ...o, clusterHours: undefined, calmHours: undefined, outMinutes: undefined },
    { minMinutes: 30, maxPerDay: 8, payback: 1.5, widenAfter: 4, widenStep: 1.25, maxWiden: 2, clusterHours: undefined, calmHours: undefined, outMinutes: undefined });
  assert.equal(o.outMinutes, 15);
  const c = remorphOpts({ remorph: { minMinutes: -5, maxPerDay: 999, payback: "x", widenStep: 9, maxWiden: 0.2 } });
  assert.equal(c.minMinutes, 0); assert.equal(c.maxPerDay, 48); assert.equal(c.payback, 1.5); assert.equal(c.widenStep, 2); assert.equal(c.maxWiden, 1);
});

test("too soon and not paid for: skipped, with a plain reason", () => {
  const st = initRemorph({ lastAt: T0 - 12 * MIN });
  const g = remorphGate(st, { reason: "drift", outOfRange: false, feesSinceLastSol: 0.0004, estCostSol: 0.002, now: T0 }, o);
  assert.equal(g.ok, false);
  assert.match(g.why, /the last one was 12 min ago and fees since \(0\.0004 SOL\) don't cover its cost yet \(about 0\.0020 SOL/);
});

test("long enough ago but fees don't cover payback × cost: skipped; covered: allowed", () => {
  const st = initRemorph({ lastAt: T0 - 2 * HOUR });
  assert.equal(remorphGate(st, { reason: "drift", feesSinceLastSol: 0.0029, estCostSol: 0.002, now: T0 }, o).ok, false);
  const g = remorphGate(st, { reason: "drift", feesSinceLastSol: 0.003, estCostSol: 0.002, now: T0 }, o);
  assert.equal(g.ok, true); assert.equal(g.kind, "pays");
});

test("fees cover it but too soon: still skipped", () => {
  const st = initRemorph({ lastAt: T0 - 10 * MIN });
  const g = remorphGate(st, { reason: "optional", feesSinceLastSol: 1, estCostSol: 0.002, now: T0 }, o);
  assert.equal(g.ok, false); assert.match(g.why, /at least 30 min/);
});

test("out of range for 15 min goes ahead without fees; under 15 min it is gated", () => {
  const st = initRemorph({ lastAt: T0 - 5 * MIN });
  assert.equal(remorphGate(st, { reason: "out-of-range", outOfRange: true, minutesOut: 16, feesSinceLastSol: 0, estCostSol: 0.01, now: T0 }, o).ok, true);
  const g = remorphGate(st, { reason: "out-of-range", outOfRange: true, minutesOut: 6, feesSinceLastSol: 0, estCostSol: 0.01, now: T0 }, o);
  assert.equal(g.ok, false); assert.match(g.why, /outside the shape 6 min; after 15 min/);
});

test("maxPerDay holds even out of range; hard safety paths are never blocked", () => {
  let st = initRemorph({});
  for (let i = 0; i < 8; i++) st = recordRemorph(st, { now: T0 - (20 - i) * HOUR, costSol: 0.003 }, o);
  const g = remorphGate(st, { reason: "out-of-range", outOfRange: true, minutesOut: 600, now: T0 }, o);
  assert.equal(g.ok, false); assert.equal(g.kind, "cap"); assert.match(g.why, /8 re-morphs in the last 24h/);
  for (const reason of ["restore", "redeploy", "first-deploy", "last-stand", "withdraw"]) assert.equal(remorphGate(st, { reason, now: T0 }, o).ok, true, reason);
  assert.equal(remorphGate(st, { reason: "migrate", now: T0 }, o).ok, false, "a one-off move still respects the daily limit");
  // a day later the oldest have aged out
  assert.equal(remorphGate(st, { reason: "migrate", now: T0 + 10 * HOUR }, o).ok, true);
});

test("the Backstop keeps its own clock but shares the daily limit", () => {
  let st = recordRemorph(initRemorph({}), { now: T0 - 5 * MIN, pool: "backstop" }, o);
  assert.equal(st.lastAt, null); assert.equal(st.bpLastAt, T0 - 5 * MIN); assert.equal(st.times.length, 1);
  assert.equal(remorphGate(st, { reason: "drift", feesSinceLastSol: 1, estCostSol: 0.001, now: T0 }, o).ok, true);
  assert.equal(remorphGate(st, { reason: "backstop", feesSinceLastSol: 1, estCostSol: 0.001, now: T0, lastAt: st.bpLastAt }, o).ok, false);
});

test("widen grows when re-morphs cluster, caps at maxWiden, eases back after calm 12h steps", () => {
  let st = initRemorph({});
  const ws = [];
  for (let i = 0; i < 8; i++) {
    const now = T0 + i * 30 * MIN;
    const w = remorphWiden(st, now, o, { next: true });
    ws.push(w);
    st = recordRemorph(st, { now, widen: w }, o);
  }
  assert.deepEqual(ws.slice(0, 3), [1, 1, 1]);
  assert.equal(ws[3], 1.25); assert.equal(ws[4], 1.563); assert.equal(ws[5], 1.954); assert.equal(ws[6], 2); assert.equal(ws[7], 2);
  const last = T0 + 7 * 30 * MIN;
  assert.equal(remorphWiden(st, last + 11 * HOUR, o), 2);
  assert.equal(remorphWiden(st, last + 12 * HOUR + MIN, o), 1.6);
  assert.equal(remorphWiden(st, last + 48 * HOUR, o), 1);
});

test("out-of-range timer", () => {
  let r = tickOut({}, true, T0);
  assert.equal(r.minutesOut, 0);
  r = tickOut(r.st, true, T0 + 16 * MIN); assert.equal(r.minutesOut, 16);
  r = tickOut(r.st, false, T0 + 17 * MIN); assert.equal(r.minutesOut, 0); assert.equal(r.st.outSince, null);
});

test("batch cost: signatures + priority + bin-array rent", () => {
  const c = batchCost([{ sigs: 1, priorityLamports: 450_000 }, { sigs: 2, priorityLamports: 800_000, binArrays: 1 }]);
  assert.equal(c.networkSol, 0.001265); assert.equal(c.binArrays, 1); assert.equal(c.rentSol, COSTS.binArrayRentSol); assert.equal(c.totalSol, 0.072765);
});

test("geometry: no anchor = the old reading; anchored one-sided wall isn't 'off centre'", () => {
  const sum = { lowerBinId: 920, upperBinId: 1000, center: 960, halfWidth: 40, drift: 40 }; // SOL wall below price at 1000
  assert.deepEqual(shapeGeometry(sum, 1000, null), { drift: 40, half: 40, inRange: true, outside: 0, out: false, anchored: false });
  const a = anchorFrom(1000, [{ fromBinId: 920, toBinId: 969 }, { fromBinId: 970, toBinId: 1000 }]);
  assert.deepEqual(a, { bin: 1000, lo: 920, hi: 1000, gap: 0 });
  const g = shapeGeometry(sum, 1000, a);
  assert.equal(g.drift, 0); assert.equal(g.half, 80); assert.equal(g.out, false);
  // price ticks up past the wall: not earning, but rebuilding at nearly the same price would make the same wall
  const up1 = shapeGeometry({ ...sum, drift: 41 }, 1001, a);
  assert.equal(up1.inRange, false); assert.equal(up1.out, false);
  // a real move away: out
  const up25 = shapeGeometry({ ...sum, drift: 65 }, 1025, a);
  assert.equal(up25.out, true); assert.equal(up25.drift, 25);
  // positions changed since (redeploy, manual): anchor ignored
  assert.equal(shapeGeometry({ ...sum, lowerBinId: 900 }, 1000, a).anchored, false);
  // symmetric shape anchored = same as before
  const sym = { lowerBinId: 960, upperBinId: 1040, center: 1000, halfWidth: 40, drift: 30 };
  const gs = shapeGeometry(sym, 1030, { bin: 1000, lo: 960, hi: 1040 });
  assert.equal(gs.drift, 30); assert.equal(gs.half, 40); assert.equal(gs.out, false);
  assert.equal(shapeGeometry({ ...sym, drift: 41 }, 1041, { bin: 1000, lo: 960, hi: 1040 }).out, true);
});

test("geometry: a one-sided wall price moved away from is out (real position edges), within the 15-min wait", () => {
  // the default mix "sol": a SOL bid wall at offsets -69..-1, opened at bin 1000
  const a = anchorFrom(1000, [{ fromBinId: 931, toBinId: 999 }]);
  assert.deepEqual(a, { bin: 1000, lo: 931, hi: 999, gap: 1 });
  const sum = (active) => ({ lowerBinId: 931, upperBinId: 999, center: 965, halfWidth: 34, drift: active - 965 });
  const at = shapeGeometry(sum(1000), 1000, a); // right after it was built: one bin from price by construction
  assert.equal(at.out, false); assert.equal(at.outside, 1); assert.equal(at.drift, 0);
  // price up 17 bins: drift 17 is under the 0.6 × 69 trigger, but the wall earns nothing: out (it used to read out: false)
  const up17 = shapeGeometry(sum(1017), 1017, a);
  assert.equal(up17.inRange, false); assert.equal(up17.out, true); assert.equal(up17.outside, 18); assert.equal(up17.drift, 17);
  assert.ok(Math.abs(up17.drift) <= 0.6 * up17.half, "not a drift re-morph: it goes through the out-of-range path");
  // 2 bins past the near edge is out; 1 bin is not
  assert.equal(shapeGeometry(sum(1001), 1001, a).out, true);
  // inside the wall: in range; below it: out
  assert.equal(shapeGeometry(sum(960), 960, a).out, false); assert.equal(shapeGeometry(sum(960), 960, a).inRange, true);
  assert.equal(shapeGeometry(sum(929), 929, a).out, true); assert.equal(shapeGeometry(sum(930), 930, a).out, true, "one bin past the far edge, price 70 bins from the anchor: a real move");
  // it still waits for the 15-minute out-of-range timer (or fees covering the cost), and the daily limit
  const st = initRemorph({ lastAt: T0 - 5 * MIN });
  let t = tickOut(st, up17.out, T0); assert.equal(t.minutesOut, 0);
  assert.equal(remorphGate(t.st, { reason: "out-of-range", outOfRange: true, minutesOut: t.minutesOut, feesSinceLastSol: 0, estCostSol: 0.003, now: T0 }, o).ok, false);
  t = tickOut(t.st, true, T0 + 15 * MIN);
  assert.equal(remorphGate(t.st, { reason: "out-of-range", outOfRange: true, minutesOut: t.minutesOut, feesSinceLastSol: 0, estCostSol: 0.003, now: T0 + 15 * MIN }, o).ok, true);
  // a token sell wall above price (offsets 1..69) mirrors it
  const b = anchorFrom(1000, [{ fromBinId: 1001, toBinId: 1069 }]);
  const tsum = (active) => ({ lowerBinId: 1001, upperBinId: 1069, center: 1035, halfWidth: 34, drift: active - 1035 });
  assert.equal(shapeGeometry(tsum(1000), 1000, b).out, false);
  assert.equal(shapeGeometry(tsum(985), 985, b).out, true);
});

test("geometry: symmetric two-sided shapes read exactly as before (drift, half, out)", () => {
  const anchor = { bin: 1000, lo: 960, hi: 1040 };
  const sym = (active) => ({ lowerBinId: 960, upperBinId: 1040, center: 1000, halfWidth: 40, drift: active - 1000 });
  // the old rule, anchored: out = outside the positions AND |drift| >= max(2, a quarter of the reach)
  const old = (active) => { const drift = active - 1000, half = 40, inR = active >= 960 && active <= 1040; return { drift, half, inRange: inR, out: !inR && Math.abs(drift) >= Math.max(2, 0.25 * half) }; };
  for (let act = 900; act <= 1100; act++) {
    const g = shapeGeometry(sym(act), act, anchor), w = old(act);
    assert.deepEqual([g.drift, g.half, g.inRange, g.out], [w.drift, w.half, w.inRange, w.out], `bin ${act}`);
    // unanchored reading agrees too
    const u = shapeGeometry(sym(act), act, null);
    assert.equal(u.out, w.out, `unanchored bin ${act}`);
  }
  // a narrow symmetric shape: one bin past the edge is out, as before
  const n1 = { bin: 1000, lo: 999, hi: 1001 };
  assert.equal(shapeGeometry({ lowerBinId: 999, upperBinId: 1001 }, 1002, n1).out, true);
});

test("Range Rescue: past the daily limit an out-of-range position still gets re-centred (rescue limits only)", () => {
  // 8 entries in the last 24h: main re-morphs plus Backstop, ladder, restore and failed attempts all count toward maxPerDay
  let st = initRemorph({});
  const kinds = [["drift", "main"], ["backstop", "backstop"], ["ladder", "backstop"], ["restore", "main"], ["out-of-range", "main"], ["drift", "main"], ["backstop", "backstop"], ["drift", "main"]];
  kinds.forEach(([reason, pool], i) => { st = recordRemorph(st, { now: T0 - (8 - i) * HOUR, reason, pool }, o); });
  const args = { reason: "out-of-range", outOfRange: true, minutesOut: 16, feesSinceLastSol: 0, estCostSol: 0.004, now: T0 };
  // without rescue: the cap holds (and the keeper's own cap of 24 isn't reached, so the old Rescue never started)
  const plain = gateWithRescue(st, args, o, { today: 8, cap: 24, rescueAllowed: false });
  assert.equal(plain.gate.ok, false); assert.equal(plain.gate.kind, "cap"); assert.equal(plain.rescue, false);
  // with a rescue left today: goes ahead, as reason "rescue"
  const r = gateWithRescue(st, args, o, { today: 8, cap: 24, rescueAllowed: true });
  assert.equal(r.rescue, true); assert.equal(r.gate.ok, true); assert.equal(r.gate.kind, "rescue"); assert.equal(r.args.reason, "rescue");
  // the 15-minute out-of-range wait still applies to a rescue
  const early = gateWithRescue(st, { ...args, minutesOut: 5 }, o, { today: 8, cap: 24, rescueAllowed: true });
  assert.equal(early.gate.ok, false); assert.notEqual(early.gate.kind, "cap"); assert.match(early.gate.why, /after 15 min it re-morphs anyway/);
  // past the keeper's own cap too
  assert.equal(gateWithRescue(st, args, o, { today: 24, cap: 24, rescueAllowed: true }).gate.ok, true);
  // in range: no rescue, the cap holds; reason "rescue" without being out of range doesn't skip the cap
  assert.equal(gateWithRescue(st, { ...args, outOfRange: false }, o, { today: 8, cap: 24, rescueAllowed: true }).gate.kind, "cap");
  assert.equal(remorphGate(st, { ...args, reason: "rescue", outOfRange: false }, o).kind, "cap");
  // not over the limit: the plain gate decides, no rescue used
  const fresh = gateWithRescue(initRemorph({}), args, o, { today: 0, cap: 24, rescueAllowed: true });
  assert.equal(fresh.rescue, false); assert.equal(fresh.gate.kind, "out-of-range");
  // across a day, with 6 rescues allowed: an out-of-range position is re-centred every time it's been out 15 min
  let s2 = st, rescues = 0;
  for (let i = 0; i < 6; i++) {
    const now = T0 + i * 20 * MIN;
    const g = gateWithRescue(s2, { ...args, now }, o, { today: 8 + i, cap: 24, rescueAllowed: rescues < 6 });
    assert.equal(g.gate.ok, true, `rescue ${i + 1}`);
    s2 = recordRemorph(s2, { now, reason: g.args.reason }, o); rescues++;
  }
  assert.equal(gateWithRescue(s2, { ...args, now: T0 + 2 * HOUR }, o, { today: 14, cap: 24, rescueAllowed: false }).gate.ok, false, "rescuePerDay used up");
});

test("widened one-sided walls keep their near edge next to price, and read in range right after the re-morph", () => {
  // scaleLegs (Memory lean, Launch Armor, econWidthLegs, the cost-control widen 1.25 / 1.5625) used to move -1 to -2 at k > 1.5
  const sol = [{ fromOffset: -34, toOffset: -1, xValueShare: 0, yValueShare: 1 }], tok = [{ fromOffset: 1, toOffset: 34, xValueShare: 1, yValueShare: 0 }];
  for (const k of [1.25, 1.5625, 2]) {
    const w = scaleLegs(sol, k), t = scaleLegs(tok, k);
    assert.equal(w[w.length - 1].toOffset, -1, `SOL wall near edge at ×${k}`); assert.equal(t[0].fromOffset, 1, `token wall near edge at ×${k}`);
    assert.equal(w[0].fromOffset, Math.round(-34 * k)); assert.equal(t[t.length - 1].toOffset, Math.round(34 * k));
  }
  assert.deepEqual(econWidthLegs(sol, 1.5625).legs.map((l) => [l.fromOffset, l.toOffset]), [[-53, -1]]);
  // two-sided shapes scale as before
  assert.deepEqual(scaleLegs([{ fromOffset: -34, toOffset: -1 }, { fromOffset: 0, toOffset: 34 }], 1.5625).map((l) => [l.fromOffset, l.toOffset]), [[-53, -1], [0, 53]]);
  // the re-morph at bin 1000 with the ×1.5625 walls
  const A = 1000;
  const w = scaleLegs(sol, 1.5625).map((l) => ({ fromBinId: A + l.fromOffset, toBinId: A + l.toOffset }));
  const aw = anchorFrom(A, w), sw = (act) => ({ lowerBinId: aw.lo, upperBinId: aw.hi, halfWidth: 26, drift: act - 973 });
  assert.equal(shapeGeometry(sw(A), A, aw).out, false, "SOL wall: in range right after the re-morph");
  assert.equal(shapeGeometry(sw(A + 2), A + 2, aw).out, true, "3 bins past the near edge");
  assert.equal(shapeGeometry(sw(aw.lo - 3), aw.lo - 3, aw).out, true, "3 bins past the far edge");
  const t = scaleLegs(tok, 1.5625).map((l) => ({ fromBinId: A + l.fromOffset, toBinId: A + l.toOffset }));
  const at = anchorFrom(A, t), st = (act) => ({ lowerBinId: at.lo, upperBinId: at.hi, halfWidth: 26, drift: act - 1027 });
  assert.equal(shapeGeometry(st(A), A, at).out, false, "token wall: in range right after the re-morph");
  assert.equal(shapeGeometry(st(A - 2), A - 2, at).out, true, "3 bins past the near edge");
  assert.equal(shapeGeometry(st(at.hi + 3), at.hi + 3, at).out, true, "3 bins past the far edge");
  // a wall that was opened 2 bins from price anyway (older scaling): the anchor is kept, measured from its build-time gap
  const old = anchorFrom(A, [{ fromBinId: 947, toBinId: 998 }]);
  assert.equal(old.gap, 2);
  const so = (act) => ({ lowerBinId: 947, upperBinId: 998, halfWidth: 26, drift: act - 972 });
  const g0 = shapeGeometry(so(A), A, old);
  assert.equal(g0.anchored, true); assert.equal(g0.out, false, "not out right after the re-morph");
  assert.equal(shapeGeometry(so(A + 1), A + 1, old).out, true, "3 bins past the near edge");
  assert.equal(shapeGeometry(so(944), 944, old).out, true, "3 bins past the far edge");
  // an anchor far from its positions isn't trusted
  assert.equal(shapeGeometry(so(A), A, { bin: 1010, lo: 947, hi: 998 }).anchored, false);
});

test("failed attempts back off 5 min, doubling to 30; a success resets it; putting funds back is never held", () => {
  let st = initRemorph({ lastAt: T0 - 2 * HOUR });
  const out = { reason: "out-of-range", outOfRange: true, minutesOut: 60, now: T0 };
  st = recordFailed(st, T0);
  assert.equal(st.fails, 1); assert.equal(st.failHoldUntil, T0 + 5 * MIN); assert.equal(st.times.length, 0, "nothing sent: no daily slot");
  let g = remorphGate(st, { ...out, now: T0 + 4 * MIN }, o);
  assert.equal(g.ok, false); assert.equal(g.kind, "failed"); assert.match(g.why, /the last attempt failed; trying again in 1 min/);
  assert.equal(remorphGate(st, { ...out, reason: "rescue", now: T0 + 4 * MIN }, o).kind, "failed", "rescues back off too");
  assert.equal(remorphGate(st, { reason: "restore", now: T0 + MIN }, o).ok, true);
  assert.equal(remorphGate(st, { ...out, now: T0 + 5 * MIN }, o).ok, true);
  const holds = [];
  for (let i = 0; i < 5; i++) { st = recordFailed(st, T0); holds.push((st.failHoldUntil - T0) / MIN); }
  assert.deepEqual(holds, [10, 20, 30, 30, 30]);
  // a failed attempt that sent something counts toward the daily limit and keeps the run going
  st = recordRemorph(st, { now: T0, reason: "out-of-range", failed: true }, o);
  assert.equal(st.times.length, 1); assert.equal(st.fails, 6);
  // a Backstop batch doesn't end the run; a main re-morph that went through does
  assert.equal(recordRemorph(st, { now: T0, pool: "backstop" }, o).fails, 6);
  const ok = recordRemorph(st, { now: T0 + HOUR }, o);
  assert.equal(ok.fails, 0); assert.equal(ok.failHoldUntil, null);
  // 14 failed rounds of a send that never goes out: no daily slots used, and only a handful of tries in an hour
  let s2 = initRemorph({}), tries = 0;
  for (let m = 0; m < 60; m++) { const now = T0 + m * MIN; if (remorphGate(s2, { ...out, now }, o).ok) { tries++; s2 = recordFailed(s2, now); } }
  assert.ok(tries <= 4, `${tries} tries`); assert.equal(s2.times.length, 0);
});

test("report: last 24h counts, costs, fees, blocked, widen", () => {
  let st = initRemorph({});
  st = recordRemorph(st, { now: T0 - 30 * HOUR, costSol: 1, feesSol: 1 }, o); // older than 24h
  st = recordRemorph(st, { now: T0 - 3 * HOUR, costSol: 0.002, feesSol: 0.004 }, o);
  st = recordRemorph(st, { now: T0 - 1 * HOUR, costSol: 0.003, feesSol: 0.001 }, o);
  st = recordBlocked(st, "the last one was 12 min ago", T0 - 5 * MIN);
  const r = remorphReport(st, T0, o, { unclaimedSol: 0.0005 });
  assert.equal(r.last24h, 2); assert.equal(r.costSol24h, 0.005); assert.equal(r.feesSol24h, 0.0055);
  assert.equal(r.blocked, "the last one was 12 min ago"); assert.equal(r.widen, 1);
  assert.equal(remorphReport(st, T0 + HOUR, o).blocked, null, "an old block isn't reported");
  assert.match(describeRemorph(o), /at most 8 a day/);
});

test("the 6-hour tester scenario: price wobbling across the trigger every few minutes", () => {
  // a re-morph costs 0.004 SOL; the position earns 0.0001 SOL a minute in range; price crosses the trigger every 5 min
  let st = initRemorph({}), fees = 0, last = null, n = 0, cost = 0, earned = 0;
  for (let m = 0; m < 360; m++) {
    const now = T0 + m * MIN;
    fees += 0.0001; earned += 0.0001;
    if (m % 5 !== 0) continue;
    const g = remorphGate(st, { reason: "drift", outOfRange: false, feesSinceLastSol: fees, estCostSol: 0.004, now }, o);
    if (g.ok) { st = recordRemorph(st, { now, costSol: 0.004, feesSol: fees }, o); n++; cost += 0.004; fees = 0; last = now; }
  }
  assert.ok(n <= 12, `${n} re-morphs in 6h`); // at most one per 30 min
  assert.ok(cost < earned / 1.4, `costs ${cost} vs fees ${earned}`);
});

test("lifetime counters: executed (main and 2% pool), failed, blocked once per hold, cost and fees", () => {
  let st = initRemorph(null);
  assert.deepEqual([st.total, st.main, st.failedTotal, st.blockedEpisodes, st.costSolTotal, st.feesSolTotal], [0, 0, 0, 0, 0, 0]);
  const since = st.countingSince;
  assert.ok(since > 0);
  st = recordBlocked(st, "fees don't cover it", T0);
  st = recordBlocked(st, "fees don't cover it", T0 + MIN); // the same hold, checked again
  st = recordBlocked(st, "too soon", T0 + 2 * MIN);
  assert.equal(st.blockedCount, 3); assert.equal(st.blockedEpisodes, 1);
  st = recordRemorph(st, { now: T0 + HOUR, costSol: 0.004, feesSol: 0.02 }, o);
  st = recordRemorph(st, { now: T0 + 2 * HOUR, costSol: 0.002, feesSol: 0.01, reason: "backstop", pool: "backstop" }, o);
  st = recordRemorph(st, { now: T0 + 3 * HOUR, costSol: 0.001, failed: true }, o);
  st = recordBlocked(st, "fees don't cover it", T0 + 4 * HOUR); // a new hold after a re-morph went through
  assert.deepEqual([st.total, st.main, st.failedTotal, st.blockedEpisodes, st.blockedCount], [2, 1, 1, 2, 4]);
  assert.ok(Math.abs(st.costSolTotal - 0.007) < 1e-9); assert.ok(Math.abs(st.feesSolTotal - 0.03) < 1e-9);
  assert.equal(st.countingSince, since, "kept across updates");
  const r = remorphReport(st, T0 + 4 * HOUR, o);
  assert.deepEqual([r.total, r.main, r.failedTotal, r.blockedTotal, r.blockedChecks, r.blockedEpisodes, r.costSolTotal, r.feesSolTotal, r.countingSince], [2, 1, 1, 4, 4, 2, 0.007, 0.03, since]);
  assert.equal(r.totalLowerBound, undefined);
  // the counters survive the state's other updates (tickOut, recordFailed)
  const t = tickOut(recordFailed(st, T0 + 5 * HOUR), true, T0 + 5 * HOUR).st;
  assert.deepEqual([t.total, t.failedTotal, t.blockedEpisodes], [2, 1, 2]);
});

test("lifetime counters: an older keeper's state (no counters) reports total from zero and its old blockedCount as blockedTotal", () => {
  const old = { times: [[T0, 0.003, 0.01, "drift"]], lastAt: T0, blocked: null, blockedCount: 57, widen: 1 };
  const r = remorphReport(old, T0 + MIN, o);
  assert.equal(r.total, 0); assert.equal(r.blockedTotal, 57); assert.equal(r.blockedChecks, 57); assert.equal(r.blockedEpisodes, 0); assert.equal(r.last24h, 1);
  assert.ok(r.countingSince > 0);
  assert.equal(recordRemorph(old, { now: T0 + HOUR }, o).total, 1);
});

test("lifetime counters: seedLifetime starts an older keeper from its Truth Card's re-morph count, once, as a lower bound", () => {
  const old = { times: [], lastAt: T0, blockedCount: 3 };
  const s = seedLifetime(old, { compounds: 199, since: T0 - 4 * 24 * HOUR });
  assert.deepEqual([s.total, s.main, s.totalLowerBound, s.countingSince, s.blockedCount], [199, 199, true, T0 - 4 * 24 * HOUR, 3]);
  const s2 = recordRemorph(s, { now: T0 + HOUR }, o);
  assert.deepEqual([s2.total, s2.main, s2.totalLowerBound], [200, 200, true]);
  const r = remorphReport(s2, T0 + HOUR, o);
  assert.equal(r.total, 200); assert.equal(r.totalLowerBound, true);
  // a state that already counts is left alone; nothing to seed from = unchanged (from zero, exact)
  assert.equal(seedLifetime({ ...s2 }, { compounds: 5 }).total, 200);
  const z = seedLifetime(old, { compounds: 0 });
  assert.equal(z.total, 0); assert.equal(z.totalLowerBound, undefined);
});
