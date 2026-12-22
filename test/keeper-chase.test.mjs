// Don't chase pumps: keeper-src/chase.mjs (pumpRecentreLagMin, pumpRecentreStep) and its wiring in keeper-src/entry.mjs.
// Offline. Run: node --test test/keeper-chase.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pumpOpts, pumpHold, stepShift, stepCentre, upMarket, forceBins, pumpReport, describePump, MAX_LAG_MIN, PUMP_GUARD } from "../keeper-src/chase.mjs";
import { initialGenome, legsOf } from "../keeper-src/swarm.mjs";
import { floorWidth } from "../keeper-src/width.mjs";

const MIN = 60_000, T0 = 1_800_000_000_000;
const coin = JSON.parse(readFileSync(new URL("../site/policy/coin.json", import.meta.url), "utf8"));
const swarm = () => legsOf(initialGenome()); // 161 bins, −80..80

// ---------- settings ----------

test("pumpOpts: off (the old behaviour) unless the keeper opts in; a coin-mode policy block alone doesn't switch it on", () => {
  for (const cfg of [{}, null, { mix: "sol" }, { policy: { mode: "lp", genes: coin.genes } }, { policy: { ...coin, enabled: false } }, { pumpRecentreLagMin: "" },
    { policy: { mode: "coin", genes: coin.genes, source: coin.source } }, { policy: { genes: coin.genes } }, { pumpGuard: "yes" }]) {
    const o = pumpOpts(cfg);
    assert.deepEqual([o.lagMin, o.step, o.on], [0, 1, false], JSON.stringify(cfg));
  }
});

test("pumpOpts: pumpGuard: true, or either key set, gets lag 60 / step 0.5 for whatever isn't set", () => {
  assert.deepEqual(PUMP_GUARD, { lagMin: 60, step: 0.5 });
  let o = pumpOpts({ pumpGuard: true });
  assert.deepEqual([o.lagMin, o.step, o.on, o.source], [60, 0.5, true, "settings"]);
  o = pumpOpts({ pumpGuard: true, policy: { mode: "coin", genes: coin.genes } });
  assert.deepEqual([o.lagMin, o.step], [60, 0.5]);
  o = pumpOpts({ pumpRecentreLagMin: 30 });
  assert.deepEqual([o.lagMin, o.step, o.source], [30, 0.5, "settings"]);
  o = pumpOpts({ pumpRecentreStep: 0.7 });
  assert.deepEqual([o.lagMin, o.step], [60, 0.7]);
  // explicit values win over the policy defaults, and can switch it back to the old behaviour
  o = pumpOpts({ pumpGuard: true, pumpRecentreLagMin: 0, pumpRecentreStep: 1 });
  assert.deepEqual([o.lagMin, o.step, o.on], [0, 1, false]);
  // clamped: the lag never past 4 hours, the step 0 to 1
  assert.equal(pumpOpts({ pumpRecentreLagMin: 9999 }).lagMin, MAX_LAG_MIN);
  assert.equal(MAX_LAG_MIN, 240);
  assert.equal(pumpOpts({ pumpRecentreLagMin: -5 }).lagMin, 0);
  assert.equal(pumpOpts({ pumpRecentreStep: 3 }).step, 1);
  assert.equal(pumpOpts({ pumpRecentreStep: -1 }).step, 0);
  assert.equal(pumpOpts({ pumpRecentreLagMin: "45" }).lagMin, 45);
});

test("upMarket: only trend up and pump", () => {
  for (const r of ["trend up", "pump", { name: "pump" }]) assert.equal(upMarket(r), true);
  for (const r of ["chop", "trend down", "dump", "quiet", null, undefined]) assert.equal(upMarket(r), false);
});

// ---------- the lag ----------

const o60 = pumpOpts({ pumpRecentreLagMin: 60, pumpRecentreStep: 0.5 });

test("pumpHold: off never holds", () => {
  const r = pumpHold(null, { regime: "pump", up: true, outside: 5, half: 40, now: T0 }, pumpOpts({}));
  assert.equal(r.hold, false); assert.equal(r.st.since, null);
});

test("pumpHold: in a trend up, price above the re-morph point waits the lag, then goes", () => {
  let r = pumpHold(null, { regime: "trend up", up: true, outside: 0, half: 40, now: T0 }, o60);
  assert.equal(r.hold, true); assert.equal(r.st.since, T0); assert.equal(r.st.holds, 1);
  assert.match(r.why, /waiting 60 more min/);
  r = pumpHold(r.st, { regime: "trend up", up: true, outside: 3, half: 40, now: T0 + 59 * MIN }, o60);
  assert.equal(r.hold, true); assert.equal(r.st.holds, 1, "one hold, however many checks");
  r = pumpHold(r.st, { regime: "trend up", up: true, outside: 3, half: 40, now: T0 + 60 * MIN }, o60);
  assert.equal(r.hold, false); assert.equal(r.forced, false); assert.match(r.why, /waited 60 min/);
});

test("pumpHold: a dip back (or the market turning) resets the clock; not up = never held", () => {
  let r = pumpHold(null, { regime: "pump", up: true, now: T0 }, o60);
  r = pumpHold(r.st, { regime: "pump", up: false, now: T0 + 30 * MIN }, o60);
  assert.equal(r.hold, false); assert.equal(r.st.since, null);
  r = pumpHold(r.st, { regime: "pump", up: true, now: T0 + 40 * MIN }, o60);
  assert.equal(r.hold, true); assert.equal(r.st.since, T0 + 40 * MIN); assert.equal(r.st.holds, 2);
  for (const regime of ["chop", "trend down", "dump", "quiet", null]) assert.equal(pumpHold(null, { regime, up: true, now: T0 }, o60).hold, false, String(regime));
});

test("pumpHold: price far past the top of the shape moves at once (safety beats the lag)", () => {
  assert.equal(forceBins(40), 40); assert.equal(forceBins(4), 10);
  const r = pumpHold(null, { regime: "pump", up: true, outside: 40, half: 40, now: T0 }, o60);
  assert.equal(r.hold, false); assert.equal(r.forced, true); assert.match(r.why, /past the top/);
  assert.equal(pumpHold(null, { regime: "pump", up: true, outside: 39, half: 40, now: T0 }, o60).hold, true);
});

test("pumpHold: the lag is never more than 4 hours, whatever the settings say", () => {
  const o = pumpOpts({ pumpRecentreLagMin: 100000 });
  let r = pumpHold(null, { regime: "trend up", up: true, now: T0 }, o);
  r = pumpHold(r.st, { regime: "trend up", up: true, now: T0 + 240 * MIN }, o);
  assert.equal(r.hold, false);
});

// ---------- the step ----------

const sum = (legs, k) => legs.reduce((a, l) => a + l[k], 0);

test("stepShift: step 1, no drift or price below the centre = the very same legs", () => {
  const L = swarm();
  assert.equal(stepShift(L, { drift: 30, step: 1 }).legs, L);
  assert.equal(stepShift(L, { drift: 0, step: 0.5 }).legs, L);
  assert.equal(stepShift(L, { drift: -30, step: 0.5 }).legs, L);
});

test("stepShift: moves the shape only part way up; bins below price hold SOL, above hold coin; shares re-split", () => {
  const L = swarm();
  const { legs, d } = stepShift(L, { drift: 40, step: 0.5 });
  assert.equal(d, 20);
  assert.equal(legs.length, L.length);
  legs.forEach((l, i) => {
    assert.equal(l.fromOffset, L[i].fromOffset - 20); assert.equal(l.toOffset, L[i].toOffset - 20);
    if (l.toOffset < 0) assert.equal(l.xValueShare, 0, "entirely below price: no coin");
    if (l.fromOffset > 0) assert.equal(l.yValueShare, 0, "entirely above price: no SOL");
    assert.equal(l.agent, L[i].agent);
  });
  assert.ok(Math.abs(sum(legs, "xValueShare") - 1) < 1e-9); assert.ok(Math.abs(sum(legs, "yValueShare") - 1) < 1e-9);
  // more of the shape (and so more of the SOL) now sits below price, where the pool sold its coin
  const below = (ls) => ls.reduce((a, l) => a + Math.max(0, Math.min(0, l.toOffset) - l.fromOffset + 1), 0);
  assert.ok(below(legs) > below(L));
  // the API's limits: a leg under 70 bins, nothing past 200 (and the keeper's own 120) bins from price
  for (const l of legs) { assert.ok(l.toOffset - l.fromOffset < 70); assert.ok(Math.abs(l.fromOffset) <= 120 && Math.abs(l.toOffset) <= 120); }
});

test("stepShift: price always stays inside the new shape, and nothing goes past 120 bins below price", () => {
  const L = swarm(); // top at +80
  const big = stepShift(L, { drift: 400, step: 0 });
  const top = Math.max(...big.legs.map((l) => l.toOffset)), bottom = Math.min(...big.legs.map((l) => l.fromOffset));
  assert.ok(top >= 20, `a quarter of the upper side stays above price (${top})`);
  assert.ok(bottom >= -120, `${bottom}`);
  // a narrow shape near the 120-bin edge
  const wide = floorWidth(L, 241).legs; // already reaches 120 bins below price: the step still moves it, cutting off the bottom
  const r = stepShift(wide, { drift: 40, step: 0.5 });
  assert.equal(r.d, 20);
  assert.equal(Math.min(...r.legs.map((l) => l.fromOffset)), -120);
  assert.equal(Math.max(...r.legs.map((l) => l.toOffset)), Math.max(...wide.map((l) => l.toOffset)) - 20);
  assert.ok(Math.abs(sum(r.legs, "xValueShare") - 1) < 1e-9 && Math.abs(sum(r.legs, "yValueShare") - 1) < 1e-9);
  for (const l of r.legs) assert.ok(l.toOffset >= l.fromOffset && l.toOffset - l.fromOffset < 70);
  // a SOL-only wall below price (nothing above it) never moves down
  const wall = [{ fromOffset: -34, toOffset: -1, xValueShare: 0, yValueShare: 1 }];
  assert.equal(stepShift(wall, { drift: 20, step: 0.5 }).d, 0);
});

test("stepCentre: the Backstop pool's centre moves part way, at least a bin; down or step 1 = price", () => {
  assert.equal(stepCentre(100, 140, 0.5), 120);
  assert.equal(stepCentre(100, 101, 0.1), 101);
  assert.equal(stepCentre(100, 140, 1), 140);
  assert.equal(stepCentre(140, 100, 0.5), 100);
  assert.equal(stepCentre(null, 100, 0.5), 100);
});

test("report and startup line", () => {
  assert.equal(pumpReport({}, pumpOpts({})), null);
  const r = pumpReport({ since: T0, holds: 3, lastHoldAt: T0 + MIN }, o60);
  assert.deepEqual(r, { lagMin: 60, step: 0.5, source: "settings", holding: true, since: T0, holds: 3, lastHoldAt: T0 + MIN });
  assert.match(describePump(pumpOpts({})), /off/);
  assert.match(describePump(o60), /waits 60 min .* 50% of the way/);
});

// ---------- keeper-src/entry.mjs wiring, read as source (it starts the keeper on import) ----------
const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("entry: the hold only stops price-driven and optional re-morphs; putting funds back and moving the Backstop go ahead", () => {
  assert.match(src, /const pgOpt = pumpOpts\(cfg\);/);
  assert.match(src, /say\(describePump\(pgOpt\)\);/);
  assert.match(src, /const pg = pumpHold\(state\.pumpGuard, \{ regime: state\.regime\?\.name, up: geo\.drift > 0 && \(driftedRaw \|\| geo\.out\), outside: geo\.outside, half: geo\.half, now: Date\.now\(\) \}, pgOpt\);/);
  assert.match(src, /const drifted = driftedRaw && !held && pays && !pumpWait;/);
  // the first branch of the decision: nothing else runs while held, unless restoring or migrating
  const chain = src.indexOf("if (pumpWait && !restoring && !migrate) say(`Pump guard:"), notDue = src.indexOf("else if (!due) say(");
  assert.ok(chain > 0 && notDue > chain && notDue - chain < 600, `${chain} ${notDue}`);
  const run = src.indexOf("else remorphRun: {");
  assert.ok(run > notDue);
});

test("entry: the step is applied after every width step (the floor last) and before the batch is built", () => {
  const floor = src.indexOf("const fw = floorWidth(mainLegs, mwOpt"), shift = src.indexOf("const sh = stepShift(mainLegs, { drift: geo.drift, step: pgOpt.step });"), build = src.indexOf("const ask = () => api(\"/api/rebalance\", { pool: cfg.pool");
  assert.ok(floor > 0 && shift > floor && build > shift, `${floor} ${shift} ${build}`);
  assert.match(src, /if \(pgOpt\.step < 1 && upMarket\(state\.regime\?\.name\) && geo\.drift > 0 && !sleepOn\) \{/);
});

test("entry: the Backstop pool's re-centre waits too and moves part way; a reshape never waits", () => {
  assert.match(src, /const bpPg = pumpHold\(state\.pumpGuardBp,/);
  assert.match(src, /const bpWant = !bpSbHeld && \(state\.bpReshape \|\| \(off > Math\.max\(4, Math\.round\(bw \* 0\.3\)\) && !bpPg\.hold\)\) && done\.filter/);
  assert.match(src, /centerBinId: bpCentre, noScale: true/);
  assert.match(src, /state = \{ \.\.\.state, bpCenter: bpCentre, bpReshape: false, mid: null \};/);
  assert.match(src, /pumpGuard: pumpReport\(state\.pumpGuard, pgOpt\) \|\| undefined/);
});

test("entry: the pump guard's clock starts over after the shape moves (main re-morph; a part-way Backstop re-centre)", () => {
  assert.match(src, /if \(bpCentre !== pos\.activeBinId\) \{ state = \{ \.\.\.state, pumpGuardBp: \{ \.\.\.\(state\.pumpGuardBp \|\| \{\}\), since: null \} \}; saveState\(state\); \}/);
  const rec = src.indexOf("remorph: { ...rm, anchor: anchorFrom(r.activeBinId, r.opened) }"), reset = src.indexOf("if (state.pumpGuard?.since) { state = { ...state, pumpGuard: { ...state.pumpGuard, since: null } }; saveState(state); }");
  assert.ok(rec > 0 && reset > rec && reset - rec < 400, `${rec} ${reset}`);
  // with the guard off its clock never starts (since stays null), so neither line changes anything
  const off = pumpHold(null, { regime: "pump", up: true, outside: 3, half: 30, now: T0 }, pumpOpts({}));
  assert.equal(off.st.since, null);
});
