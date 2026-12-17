// Fitness = vs just holding, everywhere shapes are scored. Offline.
//   keeper-src/swarm.mjs (the per-agent ledger, fitness, evolve), keeper-src/jarvis.mjs (kill / rollback),
//   keeper-src/memory.mjs (width learning and the time-of-day lean), and the startup line in keeper-src/entry.mjs.
//   vsHold = (end value + LP fees + anything withdrawn) − (start holdings + anything added), all at END prices.
// Run: node --test test/keeper-hold.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initialGenome, markout, fitnessOf, evolve, vsHoldOf, resetHold, restGeneration, creditFees } from "../keeper-src/swarm.mjs";
import { review, initJarvis } from "../keeper-src/jarvis.mjs";
import { initMemory, openShape, tickShape, closeShape, predict, pickWidth, widthLean, memoryReport, vsHoldShape } from "../keeper-src/memory.mjs";

const MIN = 60_000, HOUR = 60 * MIN, IDS = ["scalper", "flank", "backstop"];
const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} ≠ ${b}`);
// one check: positions around bin 1000 (Scalper ±16, Flank to ±48, Backstop to ±80 for the default genome)
const pos = (price, list) => ({ price, summary: { center: 1000, halfWidth: 80 }, positions: list });
const P = (address, lo, hi, x, y, fx = 0, fy = 0) => ({ address, lowerBinId: lo, upperBinId: hi, amountX: x, amountY: y, feeX: fx, feeY: fy });
const SC = [995, 1005], FL = [1020, 1040], BS = [1060, 1075]; // a Scalper, a Flank and a Backstop position

// ---------- the Swarm's ledger ----------

test("swarm: coin sold into a pump and not bought back is charged at the end price, even though it earned fees", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 100, 0), P("f", ...FL, 0, 50)]));           // start: Scalper 100 coin, Flank 50 SOL
  markout(g, pos(2, [P("a", ...SC, 0, 150, 0, 5), P("f", ...FL, 0, 50)]));      // price 1 → 2: sold 100 coin for 150 SOL, 5 SOL fees
  markout(g, pos(2, [P("b", ...SC, 0, 155), P("f", ...FL, 0, 50)]));            // re-morph: a out (150 + 5 fee), b in (155 SOL)
  markout(g, pos(3, [P("b", ...SC, 0, 155), P("f", ...FL, 0, 50)]));            // price on to 3, the SOL side never bought back
  const v = vsHoldOf(g);
  // Scalper: (0 + 0 − 100) × 3 + (155 + 155 − 155) = −145; holding the 100 coin would be worth 300
  near(v.scalper, -145); near(v.flank, 0); near(v.backstop, 0);
  g.fees = { scalper: 5, flank: 0.01, backstop: 0.01 };
  const f = fitnessOf(g, IDS);
  assert.ok(f.scalper < f.flank && f.scalper < f.backstop, "fees alone don't make the Scalper win");
});

test("swarm: a re-morph that withdraws and puts the same coin and SOL back nets to zero, whatever price does after", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 50, 50)]));
  markout(g, pos(1, [P("b", ...SC, 50, 50)])); // a closed, b opened with the same
  markout(g, pos(4, [P("b", ...SC, 50, 50)])); // price ×4, nothing traded
  near(vsHoldOf(g).scalper, 0);
});

test("swarm: LP fees count (unclaimed in the position, or withdrawn with it), new money added doesn't", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 50, 50)]));
  markout(g, pos(1, [P("a", ...SC, 50, 50, 1, 2)]));          // 1 coin + 2 SOL of fees, unclaimed
  near(vsHoldOf(g).scalper, 3);
  markout(g, pos(1, [P("b", ...SC, 51, 52), P("c", ...FL, 0, 10)])); // re-morph puts the fees back; c = 10 SOL of creator fees (new money)
  const v = vsHoldOf(g);
  near(v.scalper, 3); near(v.flank, 0);
});

test("swarm: what is withdrawn and kept out (an owner's fee share, leftovers) is credited, not lost", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 50, 50, 0, 4)]));
  markout(g, pos(1, [P("b", ...SC, 50, 52)])); // 2 of the 4 SOL of fees went to the owner's wallet
  near(vsHoldOf(g).scalper, 0, 1e-9); // start counted the 4 SOL of fees already there; all of it is accounted for
  const g2 = initialGenome();
  markout(g2, pos(1, [P("a", ...SC, 50, 50)]));
  markout(g2, pos(1, [P("a", ...SC, 50, 50, 0, 4)]));
  markout(g2, pos(1, [P("b", ...SC, 50, 52)]));
  near(vsHoldOf(g2).scalper, 4, 1e-9); // 4 SOL of fees earned in the window: 2 back in, 2 withdrawn
});

test("swarm: a position re-labelled to another agent moves between them without making or losing anything", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 10, 10)]));
  g.liveWidths = { scalper: 2, flank: 32, backstop: 32 }; // the live shape changed: the same position now reads as Flank
  markout(g, pos(1, [P("a", ...SC, 10, 10)]));
  markout(g, pos(2, [P("a", ...SC, 10, 10)]));
  const v = vsHoldOf(g);
  near(v.scalper + v.flank + v.backstop, 0);
});

test("swarm: the Backstop's own pool counts for the Backstop; a reading that drops a position and finds it again nets out", () => {
  const g = initialGenome();
  markout(g, pos(1, [P("a", ...SC, 10, 10)]), { positions: [P("z", 0, 10, 100, 0)] });
  markout(g, pos(1.5, [P("a", ...SC, 10, 10)]), { positions: [P("z", 0, 10, 0, 120)] }); // sold 100 coin for 120 SOL
  markout(g, pos(1.5, [P("a", ...SC, 10, 10)]), { positions: [] });                        // glitch: gone this check
  markout(g, pos(1.5, [P("a", ...SC, 10, 10)]), { positions: [P("z", 0, 10, 0, 120)] });  // back
  near(vsHoldOf(g).backstop, 120 - 150);
});

test("swarm: evolve records vs-hold per agent and starts the next window from what each agent holds", () => {
  const g = initialGenome(); g.startedAt = Date.now() - 61 * MIN;
  markout(g, pos(1, [P("a", ...SC, 100, 0), P("f", ...FL, 0, 50), P("k", ...BS, 0, 30)]));
  markout(g, pos(2, [P("a", ...SC, 0, 150, 0, 5), P("f", ...FL, 0, 50, 0, 0.5), P("k", ...BS, 0, 30, 0, 0.2)]));
  creditFees(g, pos(2, [P("a", ...SC, 0, 150, 0, 5), P("f", ...FL, 0, 50, 0, 0.5), P("k", ...BS, 0, 30, 0, 0.2)]));
  const w0 = { ...g.weights };
  const ev = evolve(g, 60, () => 0.5);
  assert.equal(ev.entry.scoredOn, "vsHold");
  near(ev.entry.vsHold.scalper, -45); near(ev.entry.vsHold.flank, 0.5); near(ev.entry.vsHold.backstop, 0.2);
  assert.ok(g.weights.scalper < w0.scalper, "capital moves away from the agent that sold the pump");
  // the new window starts at zero, from the holdings at the last check
  for (const id of IDS) near(vsHoldOf(g)[id], 0);
  markout(g, pos(2, [P("a", ...SC, 0, 150, 0, 5), P("f", ...FL, 0, 50, 0, 0.5), P("k", ...BS, 0, 30, 0, 0.2)]));
  near(vsHoldOf(g).scalper, 0);
});

test("swarm: without a ledger yet (state from an older keeper) it scores fees minus markout, never fees alone", () => {
  const g = initialGenome();
  g.prevPos = { old: [10, 10] }; // older format: no agent
  g.fees = { scalper: 0.05, flank: 0.02, backstop: 0.01 }; g.loss = { scalper: 0.08, flank: 0, backstop: 0 };
  assert.equal(vsHoldOf(g), null);
  const f = fitnessOf(g, IDS);
  assert.ok(f.scalper < f.flank);
  resetHold(g); assert.equal(g.vh, null, "no agent known: no window yet");
  markout(g, pos(1, [P("a", ...SC, 10, 10)])); // the first check of this version starts it
  near(vsHoldOf(g).scalper, 0);
  assert.equal(restGeneration({ ...g, startedAt: Date.now() - 2 * HOUR }, 60), true);
});

test("swarm: vs-hold alone can't make the step bigger than fees could: the same clamp (±10 points, then renormalised)", () => {
  // the biggest step the old fee scoring could take from this genome, over extreme fee splits
  let maxFees = 0, maxAgent = 0;
  for (const f of [[1, 1e-6, 1e-6], [1e-6, 1, 1e-6], [1e-6, 1e-6, 1], [1, 1, 1e-6], [1, 1e-6, 1], [1e-6, 1, 1]]) {
    const g = initialGenome(); g.startedAt = Date.now() - 61 * MIN; g.fees = { scalper: f[0], flank: f[1], backstop: f[2] };
    const w0 = { ...g.weights }, ev = evolve(g, 60, () => 0.5);
    maxFees = Math.max(maxFees, ev.moved); for (const id of IDS) maxAgent = Math.max(maxAgent, Math.abs(g.weights[id] - w0[id]));
  }
  for (const [a, b] of [[1e6, 1], [1, 1e6]]) {
    const g = initialGenome(); g.startedAt = Date.now() - 61 * MIN;
    markout(g, pos(1, [P("a", ...SC, a, 0), P("f", ...FL, 0, b)]));
    markout(g, pos(100, [P("a", ...SC, 0, a), P("f", ...FL, b / 100, 0)]));
    g.fees = { scalper: 1, flank: 0.001, backstop: 0.001 };
    const w0 = { ...g.weights }, ev = evolve(g, 60, () => 0.5);
    assert.ok(ev.moved <= maxFees + 1e-9, `${ev.moved} vs ${maxFees}`);
    for (const id of IDS) { assert.ok(Math.abs(g.weights[id] - w0[id]) <= maxAgent + 1e-9); assert.ok(g.weights[id] >= 0.1 && g.weights[id] <= 0.75); }
    for (const id of IDS) assert.ok(g.widths[id] >= 5 && g.widths[id] <= 60);
  }
});

// ---------- Jarvis ----------

const entry = (gen, vsHold, fees = { scalper: 0.02, flank: 0.01, backstop: 0.01 }, endedAt = Date.now()) => ({ generation: gen, endedAt, fees, net: { ...fees }, netFitness: true,
  ...(vsHold ? { vsHold, scoredOn: "vsHold" } : {}), weightsBefore: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, weightsAfter: { scalper: 0.4, flank: 0.35, backstop: 0.25 },
  widthsBefore: { scalper: 16, flank: 32, backstop: 32 }, widthsAfter: { scalper: 16, flank: 32, backstop: 32 } });

test("jarvis: an agent that earned the most fees but lost to holding fails; all behind holding fails nobody", () => {
  let g = initialGenome(); g.history = [entry(5, { scalper: -0.5, flank: 0.01, backstop: 0.005 })];
  let r = review(g, { ...initJarvis(), seeded: true });
  assert.equal(r.j.streak.scalper, 1); assert.equal(r.j.streak.flank, 0);
  g = initialGenome(); g.history = [entry(5, { scalper: -0.5, flank: -0.1, backstop: -0.2 })];
  r = review(g, { ...initJarvis(), seeded: true });
  assert.deepEqual(r.j.streak, { scalper: 0, flank: 0, backstop: 0 });
  // an older entry without vsHold is still judged as before (net)
  g = initialGenome(); g.history = [entry(5, null, { scalper: 0.02, flank: 0.01, backstop: 0.01 })];
  r = review(g, { ...initJarvis(), seeded: true });
  assert.deepEqual(r.j.streak, { scalper: 0, flank: 0, backstop: 0 });
});

test("jarvis: the lineage check compares vs-hold per hour when every generation has it, else fees", () => {
  const t0 = Date.now() - 10 * HOUR;
  // fees climb (a narrow shape chasing the pump) while vs-hold collapses: fees would never roll it back, vs-hold does
  const vs = [0.5, 0.6, 0.55, 0.5, -0.4, -0.5, -0.6];
  const g = initialGenome();
  g.history = vs.map((v, i) => entry(i + 1, { scalper: v, flank: 0, backstop: 0 }, { scalper: 0.01 * (i + 1), flank: 0, backstop: 0 }, t0 + i * HOUR));
  const r = review(g, { ...initJarvis(), seeded: true });
  const rb = r.acts.find((a) => a.kind === "rollback");
  assert.ok(rb, "rolled back to the generation that did best vs holding");
  assert.equal(rb.scoredOn, "vsHold"); assert.equal(rb.restored, 2);
  // the same fees with no vsHold anywhere: fees per hour keep rising, no rollback
  const g2 = initialGenome();
  g2.history = vs.map((v, i) => entry(i + 1, null, { scalper: 0.01 * (i + 1), flank: 0, backstop: 0 }, t0 + i * HOUR));
  assert.equal(review(g2, { ...initJarvis(), seeded: true }).acts.some((a) => a.kind === "rollback"), false);
});

// ---------- Memory ----------

function shape(m, t0, { start, end, fees = 0, widths = { scalper: 16, flank: 32, backstop: 32 }, half = 40, minutes = 60, hour = 3 }) {
  const real = Date.now;
  try {
    Date.now = () => t0;
    openShape(m, { widths, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, volFactor: 1, active: 0, value: start[0] * start[2] + start[1], halfWidth: half });
    m.current.hour = hour;
    tickShape(m, { added: 0, drift: 0, scalperBins: 16, held: { x: start[0], y: start[1], price: start[2] } });
    tickShape(m, { added: fees, drift: 0, scalperBins: 16, held: { x: end[0], y: end[1], price: end[2] } });
    Date.now = () => t0 + minutes * MIN;
    return closeShape(m, "price moved");
  } finally { Date.now = real; }
}

test("memory: a shape is scored vs holding (end holdings vs start holdings at the end price), fees kept for the report", () => {
  const m = initMemory();
  // 5 SOL + 5000 coin at 0.001 (10 SOL); price doubles, the shape sold 2500 coin for 3.75 SOL, fees 0.1 SOL inside
  const s = shape(m, 0, { start: [5000, 5, 0.001], end: [2500, 8.85, 0.002], fees: 0.1 });
  near(s.vsHold, (2500 - 5000) * 0.002 + (8.85 - 5), 1e-9); // −5 + 3.85 = −1.15
  near(s.holdScore, s.vsHold / 10 / 1, 1e-12);
  assert.ok(s.score > 0, "the fee score is still there, for the report");
  // without two readings (an older shape) there is no hold score
  const m2 = initMemory(); m2.current = { at: 0, widths: {}, weights: {}, value: 10, fees: 0, checks: 0, inRange: 0, maxDrift: 0 };
  tickShape(m2, { added: 0.1, drift: 0, scalperBins: 16 });
  assert.equal(vsHoldShape(m2.current), null);
});

test("memory: in a trend, narrow shapes that earn more fees but sell the run no longer win", () => {
  const m = initMemory();
  for (let i = 0; i < 6; i++) shape(m, i * 10 * HOUR, { start: [5000, 5, 0.001], end: [0, 10.4, 0.0015], widths: { scalper: 10, flank: 32, backstop: 32 } }); // sold it all
  for (let i = 6; i < 12; i++) shape(m, i * 10 * HOUR, { start: [5000, 5, 0.001], end: [3500, 6.9, 0.0015], widths: { scalper: 30, flank: 32, backstop: 32 } });
  // narrow: 10.4 − (5 + 7.5) = −2.1; wide: (3500 − 5000) × 0.0015 + 1.9 = −0.35
  assert.ok(predict(m, "scalper", 30).score > predict(m, "scalper", 10).score);
  const rand = (() => { const xs = [0.9, 0.0, 0.1, 0.2, 0.3, 1.0, 0.99, 0.5]; let i = 0; return () => xs[i++ % xs.length]; })();
  const p = pickWidth(m, "scalper", 20, rand);
  assert.equal(p.why, "memory"); assert.ok(p.width >= 20, `picks the wider try (${p.width})`);
  assert.match(m.lessons.at(-1).text, /vs just holding/);
});

test("memory: shapes from before (fee score only) are left out, so Memory relearns: exploring, no lean", () => {
  const m = initMemory();
  for (let i = 0; i < 10; i++) m.shapes.push({ at: i, minutes: 60, widths: { scalper: 10 }, score: 1, halfWidth: 20 + i * 5, hour: 3 });
  assert.equal(predict(m, "scalper", 10), null);
  assert.equal(pickWidth(m, "scalper", 10, () => 0.5).why, "exploring");
  const w = widthLean(m, 3);
  assert.equal(w.k, 1); assert.match(w.why, /learning \(0 of 8/);
});

test("memory: the time-of-day lean goes wider when tighter shapes did worse vs holding, even with more fees", () => {
  const m = initMemory();
  for (let i = 0; i < 5; i++) m.shapes.push({ at: i, minutes: 60, widths: {}, score: 0.03, vsHold: -0.2, holdScore: -0.02, halfWidth: 20, hour: 3 });
  for (let i = 0; i < 5; i++) m.shapes.push({ at: 10 + i, minutes: 60, widths: {}, score: 0.01, vsHold: 0.05, holdScore: 0.005, halfWidth: 60, hour: 3 });
  const w = widthLean(m, 3);
  assert.ok(w.k > 1 && w.k <= 1.2, `${w.k}`); assert.match(w.why, /wider shapes did \d+% better vs just holding/);
  // both behind holding: the one that lost less still wins
  const m2 = initMemory();
  for (let i = 0; i < 5; i++) m2.shapes.push({ minutes: 60, widths: {}, score: 0.03, holdScore: -0.05, halfWidth: 20, hour: 3 });
  for (let i = 0; i < 5; i++) m2.shapes.push({ minutes: 60, widths: {}, score: 0.01, holdScore: -0.01, halfWidth: 60, hour: 3 });
  assert.ok(widthLean(m2, 3).k > 1);
});

test("memory report: vs-hold fields; best is the best vs holding; an old memory still reports", () => {
  const m = initMemory();
  shape(m, 0, { start: [0, 10, 1], end: [0, 10.5, 1], fees: 0.5, minutes: 30, widths: { scalper: 30, flank: 32, backstop: 32 } });
  shape(m, HOUR, { start: [5, 5, 1], end: [0, 10.2, 2], fees: 0.9, minutes: 30, widths: { scalper: 8, flank: 32, backstop: 32 } });
  const r = memoryReport(m);
  assert.equal(r.scoredOn, "vsHold"); assert.equal(r.scoredVsHold, 2);
  assert.equal(r.best.widths.scalper, 30, "the shape that beat holding, not the one with the most fees");
  assert.ok(Number.isFinite(r.avgHoldScore)); assert.ok("holdScore" in r.recent[0]);
  const old = memoryReport(initMemory());
  assert.equal(old.remembered, 0); assert.equal(old.avgHoldScore, null); assert.equal(old.best, null);
});

// ---------- startup line ----------

test("entry: the startup line says agents are scored on vs just holding; netFitness: false can't bring back fees only", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.match(src, /say\(`Instinct: agents are scored on vs just holding/);
  assert.match(src, /state\.swarm\.netWeight = 1;/);
  assert.match(src, /tickShape\(state\.memory, \{ added: earned, drift: s\.drift, scalperBins: w\.scalper \* k, held: \{ x: s\.amountX \+ s\.feeX, y: s\.amountY \+ s\.feeY, price: pos\.price \} \}\)/);
  assert.match(src, /state\.swarm\.startedAt = Date\.now\(\); state\.swarm\.fees = \{ scalper: 0, flank: 0, backstop: 0 \}; resetHold\(state\.swarm\);/);
  assert.doesNotMatch(src, /memOpt|netScore/);
});

// ---------- damaged state ----------

test("swarm: a damaged ledger in state (missing or broken parts) restarts from now instead of throwing every check", () => {
  for (const bad of [{ hold: { scalper: [1, 1] } }, { hold: zero(), out: null }, { hold: zero(), out: { scalper: 5, flank: [0, 0], backstop: [0, 0] } }, { hold: zero(), out: { ...zero(), flank: [null, 0] } }]) {
    const g = initialGenome();
    g.vh = bad; g.prevPos = { A: [1, 1, "scalper", 1, 1], Z: [2, 2, "flank", 2, 2] };
    assert.equal(vsHoldOf({ vh: { ...bad, now: zero(), price: 1 } }), null);
    markout(g, pos(1, [P("A", ...SC, 1, 1)]));
    assert.deepEqual(g.vh.hold, { scalper: [1, 1], flank: [0, 0], backstop: [0, 0] });
    assert.deepEqual(g.vh.out, { scalper: [0, 0], flank: [0, 0], backstop: [0, 0] });
    assert.deepEqual(vsHoldOf(g), { scalper: 0, flank: 0, backstop: 0 });
  }
  function zero() { return { scalper: [0, 0], flank: [0, 0], backstop: [0, 0] }; }
});
