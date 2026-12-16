// node --test test/genome.test.mjs
// Shape Genome (roadmap phase 4, Species): the portable file format shared by the keeper, the API and the site.
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeGenome, normalizeWidths, normalizeWeights, genomeFromSwarm, swarmFromGenome, quietFromGenome, similarity, genomeScore, genomeId,
  WIDTH_LIMITS, MAX_HALF, MIN_WEIGHT, MAX_WEIGHT, AGENTS, GENOME_KIND } from "../netlify/lib/genome.mjs";
import { initialGenome } from "../keeper-src/swarm.mjs";
import { QUIET_DEFAULTS } from "../keeper-src/quiet.mjs";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", OWNER = "D7GP66tVcLhSwTAhwcGYfFeE3dgmkhwHhC8veSvXc4mf";
const MINT = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const sum = (o) => AGENTS.reduce((t, id) => t + o[id], 0);
const rng = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

test("normalizeGenome clamps widths to each agent's limits and says so", () => {
  const { genome, problems } = normalizeGenome({ widths: { scalper: 2, flank: 500, backstop: 30 }, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 } });
  assert.equal(genome.kind, GENOME_KIND);
  assert.equal(genome.widths.scalper, WIDTH_LIMITS.scalper[0]);
  assert.equal(genome.widths.flank, WIDTH_LIMITS.flank[1]);
  assert.equal(genome.widths.backstop, 30);
  assert.ok(problems.some((p) => /scalper width set to 5 bins/.test(p)));
  assert.ok(problems.some((p) => /flank width set to 60 bins/.test(p)));
  assert.equal(problems.length, 2);
});

test("normalizeGenome: a clean genome has no problems and keeps its numbers", () => {
  const raw = { kind: GENOME_KIND, name: "Chop king", widths: { scalper: 12, flank: 30, backstop: 40 }, weights: { scalper: 0.5, flank: 0.3, backstop: 0.2 },
    fee: { backstopShare: 0.15 }, sleep: { enterPct: 0.3, exitPct: 0.6, sleepPct: 0.1, wakePct: 0.3 }, origin: { pool: POOL, owner: OWNER, mint: MINT },
    traits: { turnover: 2.5, hourlyVolPct: 3.1, binStep: 100, liquidityUsd: 50000 }, results: { vsHoldPct: 4.2, feesPerSolDay: 0.01, days: 9 } };
  const { genome, problems } = normalizeGenome(raw);
  assert.deepEqual(problems, []);
  assert.equal(genome.name, "Chop king");
  assert.deepEqual(genome.widths, raw.widths); assert.deepEqual(genome.weights, raw.weights);
  assert.deepEqual(genome.sleep, raw.sleep); assert.deepEqual(genome.traits, raw.traits);
  assert.equal(genome.fee.backstopShare, 0.15);
  assert.deepEqual(genome.origin, raw.origin);
  assert.equal(genomeId(genome.origin), `${POOL}:${OWNER}`);
});

test("normalizeGenome: problems for missing weights, bad sleep order, and things that aren't genomes", () => {
  assert.ok(normalizeGenome({ widths: { scalper: 10, flank: 20, backstop: 20 } }).problems.includes("no weights: equal shares used"));
  const s = normalizeGenome({ widths: {}, weights: {}, sleep: { enterPct: 0.5, exitPct: 0.3, sleepPct: 0.2, wakePct: 0.1 } });
  assert.ok(s.genome.sleep.exitPct > s.genome.sleep.enterPct); assert.ok(s.genome.sleep.wakePct > s.genome.sleep.sleepPct);
  assert.ok(s.problems.includes("quiet exit raised above its entry")); assert.ok(s.problems.includes("wake level raised above the sleep level"));
  assert.equal(normalizeGenome("{nope").genome, null);
  assert.equal(normalizeGenome(null).genome, null);
  assert.equal(normalizeGenome([1, 2]).genome, null);
  assert.equal(normalizeGenome({ kind: "other", widths: {} }).genome, null);
  assert.equal(normalizeGenome({ weights: {} }).genome, null);
  // a JSON string is read like the object
  assert.equal(normalizeGenome(JSON.stringify({ widths: { scalper: 10, flank: 20, backstop: 20 } })).genome.widths.scalper, 10);
});

test("normalizeGenome: null and empty values count as missing, not as 0", () => {
  const { genome } = normalizeGenome({ widths: { scalper: 10, flank: 20, backstop: 20 }, fee: { backstopShare: null }, traits: { turnover: null, hourlyVolPct: "" }, sleep: { enterPct: null } });
  assert.equal(genome.fee, undefined); assert.equal(genome.traits, undefined); assert.equal(genome.sleep, undefined);
  // an address hidden in an array is not an address
  assert.equal(normalizeGenome({ widths: {}, origin: { pool: [POOL] } }).genome.origin, undefined);
});

test("widths over the 120-bin shape are trimmed in proportion and never end up over", () => {
  const w = normalizeWidths({ scalper: 40, flank: 60, backstop: 60 });
  assert.ok(sum(w) <= MAX_HALF, `total ${sum(w)}`);
  assert.ok(sum(w) >= MAX_HALF - 3);
  for (const id of AGENTS) assert.ok(w[id] >= WIDTH_LIMITS[id][0] && w[id] <= WIDTH_LIMITS[id][1]);
  assert.ok(w.flank > w.scalper); // proportions kept
  const r = rng(7);
  for (let i = 0; i < 500; i++) {
    const x = normalizeWidths({ scalper: r() * 80 - 10, flank: r() * 120 - 10, backstop: r() * 120 - 10 });
    assert.ok(sum(x) <= MAX_HALF);
    for (const id of AGENTS) { assert.ok(Number.isInteger(x[id])); assert.ok(x[id] >= WIDTH_LIMITS[id][0] && x[id] <= WIDTH_LIMITS[id][1]); }
  }
});

test("weights stay within 10%–75% and sum to 1", () => {
  const r = rng(11);
  const cases = [{ scalper: 1, flank: 0, backstop: 0 }, { scalper: 100, flank: 1, backstop: 1 }, { scalper: -5, flank: 2, backstop: "x" }, {}, null, { scalper: 0.4, flank: 0.35, backstop: 0.25 }];
  for (let i = 0; i < 300; i++) cases.push({ scalper: r() * 10, flank: r(), backstop: r() * r() });
  for (const c of cases) {
    const w = normalizeWeights(c);
    assert.ok(Math.abs(sum(w) - 1) < 1e-9, `sum ${sum(w)} for ${JSON.stringify(c)}`);
    for (const id of AGENTS) assert.ok(w[id] >= MIN_WEIGHT - 0.001 && w[id] <= MAX_WEIGHT + 0.001, `${id} ${w[id]} for ${JSON.stringify(c)}`);
  }
});

test("swarmFromGenome / genomeFromSwarm round trip", () => {
  const sw = { ...initialGenome(), generation: 14, widths: { scalper: 12, flank: 28, backstop: 44 }, weights: { scalper: 0.45, flank: 0.35, backstop: 0.2 } };
  const g = genomeFromSwarm(sw, { quiet: QUIET_DEFAULTS, backstopShare: 0.12, traits: { turnover: 1.5, hourlyVolPct: 2, binStep: 80 }, origin: { pool: POOL, owner: OWNER, mint: MINT } });
  assert.equal(g.name, "Generation 14");
  assert.deepEqual(g.widths, sw.widths); assert.deepEqual(g.weights, sw.weights);
  assert.deepEqual(g.sleep, { enterPct: 0.4, exitPct: 0.7, sleepPct: 0.15, wakePct: 0.35 });
  assert.equal(g.origin.generation, 14); assert.equal(g.fee.backstopShare, 0.12);
  const back = swarmFromGenome(g, 1000);
  assert.deepEqual(back.widths, sw.widths); assert.deepEqual(back.weights, sw.weights);
  assert.equal(back.generation, 1); assert.equal(back.startedAt, 1000);
  assert.deepEqual(back.fees, { scalper: 0, flank: 0, backstop: 0 }); assert.deepEqual(back.history, []);
  assert.equal(back.seededFrom.pool, POOL); assert.equal(back.seededFrom.name, "Generation 14");
  // the seeded Swarm has every key the base genome has
  for (const k of Object.keys(initialGenome())) assert.ok(k in back, k);
  assert.deepEqual(genomeFromSwarm(back, {}).widths, sw.widths);
  assert.equal(swarmFromGenome({ nope: 1 }), null);
});

test("quietFromGenome sets only the four thresholds, inside their limits", () => {
  const q = quietFromGenome({ sleep: { enterPct: 0.3, exitPct: 0.6, sleepPct: 0.1, wakePct: 0.25, minScalper: 1 } }, QUIET_DEFAULTS);
  assert.equal(q.enterPct, 0.3); assert.equal(q.exitPct, 0.6); assert.equal(q.sleepPct, 0.1); assert.equal(q.wakePct, 0.25);
  assert.equal(q.minScalper, QUIET_DEFAULTS.minScalper); assert.equal(q.checkMinutes, QUIET_DEFAULTS.checkMinutes);
  assert.deepEqual(quietFromGenome({}, QUIET_DEFAULTS), QUIET_DEFAULTS);
  assert.deepEqual(quietFromGenome(null, { a: 1 }), { a: 1 });
  assert.equal(quietFromGenome({ sleep: { enterPct: 9 } }, {}).enterPct, 0.9);
  assert.equal(quietFromGenome({ sleep: { enterPct: "0.3" } }, {}).enterPct, 0.3);
});

test("quietFromGenome keeps exit above entry and wake above sleep after merging a partial genome", () => {
  const q = quietFromGenome({ sleep: { enterPct: 0.9, sleepPct: 0.5 } }, QUIET_DEFAULTS);
  assert.equal(q.enterPct, 0.9); assert.equal(q.exitPct, 1); // raised from the base 0.7
  assert.equal(q.sleepPct, 0.5); assert.equal(q.wakePct, 0.55); // raised from the base 0.35
  // a gap that's already wide enough is left alone
  const ok = quietFromGenome({ sleep: { enterPct: 0.3 } }, QUIET_DEFAULTS);
  assert.equal(ok.exitPct, 0.7); assert.equal(ok.wakePct, 0.35);
  // exit just under entry + 0.1 is raised to exactly entry + 0.1
  assert.equal(quietFromGenome({ sleep: { enterPct: 0.65 } }, QUIET_DEFAULTS).exitPct, 0.75);
  // genome exit below its own entry
  const g = quietFromGenome({ sleep: { enterPct: 0.6, exitPct: 0.3, sleepPct: 0.2, wakePct: 0.1 } }, {});
  assert.ok(g.exitPct >= g.enterPct + 0.1 - 1e-9); assert.ok(g.wakePct >= g.sleepPct + 0.05 - 1e-9);
  // when the cap stops the raise, the entry / sleep level is lowered instead (base outside the limits)
  const c = quietFromGenome({ sleep: { exitPct: 1.5, wakePct: 0.9 } }, { enterPct: 2, sleepPct: 3 });
  assert.equal(c.exitPct, 1.5); assert.equal(c.enterPct, 1.4);
  assert.equal(c.wakePct, 0.9); assert.equal(c.sleepPct, 0.85);
  // no genome thresholds: the base is untouched, even if inconsistent
  assert.deepEqual(quietFromGenome({}, { enterPct: 0.9, exitPct: 0.5 }), { enterPct: 0.9, exitPct: 0.5 });
  // every result passes the hysteresis rule
  for (const e of [0.1, 0.4, 0.7, 0.9]) for (const sl of [0.02, 0.2, 0.5]) {
    const r = quietFromGenome({ sleep: { enterPct: e, sleepPct: sl } }, QUIET_DEFAULTS);
    assert.ok(r.exitPct >= r.enterPct + 0.1 - 1e-9 && r.wakePct >= r.sleepPct + 0.05 - 1e-9, JSON.stringify(r));
  }
});

test("similarity: symmetric, 1 for identical pools, lower for different ones", () => {
  const a = { turnover: 2, hourlyVolPct: 3, binStep: 100 }, b = { turnover: 0.2, hourlyVolPct: 9, binStep: 80 };
  assert.equal(similarity(a, a), 1);
  assert.equal(similarity(a, b), similarity(b, a));
  assert.ok(similarity(a, b) < 0.5);
  assert.ok(similarity(a, { ...a, turnover: 2.2 }) > 0.9);
  assert.equal(similarity({}, {}), 0.5);
  assert.equal(similarity({ turnover: "2", hourlyVolPct: "3", binStep: "100" }, a), 1); // numeric strings read as numbers
  const r = rng(3);
  for (let i = 0; i < 200; i++) {
    const x = { turnover: r() * 50, hourlyVolPct: r() * 20, binStep: [25, 80, 100][i % 3] }, y = { turnover: r() * 50, hourlyVolPct: r() * 20, binStep: 100 };
    const s = similarity(x, y);
    assert.equal(s, similarity(y, x)); assert.ok(s >= 0 && s <= 1);
  }
});

test("genomeScore: null without results, trusted fully after 7 days", () => {
  assert.equal(genomeScore(null), null); assert.equal(genomeScore({ days: 3 }), null);
  assert.equal(genomeScore({ vsHoldPct: 5, feesPerSolDay: 0.01, days: 14 }), 6);
  assert.equal(genomeScore({ vsHoldPct: 5, feesPerSolDay: 0.01, days: 0 }), 0.6);
});

test("hostile inputs never throw", () => {
  const nasty = [undefined, null, 0, 1, -1, NaN, Infinity, "", "x", "[]", "null", true, [], [1], {}, Object.create(null), () => 1, Symbol("s"), 10n,
    { widths: null }, { widths: "abc" }, { widths: [1, 2, 3] }, { widths: { scalper: {}, flank: [], backstop: Symbol("x") } }, { widths: { scalper: 1e308, flank: -1e308, backstop: NaN } },
    { widths: {}, weights: { scalper: Infinity, flank: -Infinity, backstop: 1e-300 } }, { widths: {}, name: { toString() { throw new Error("boom"); } } },
    { widths: {}, sleep: "x", fee: 5, traits: [1], results: "r", origin: 3, parent: { pool: { toString() { throw new Error("boom"); } } } },
    { widths: {}, name: "<script>alert(1)</script>" + "x".repeat(500), origin: { pool: "0".repeat(40), id: "a b" } }, { widths: {}, kind: { toString() { throw new Error("boom"); } } }];
  for (const n of nasty) {
    assert.doesNotThrow(() => normalizeGenome(n), String(typeof n));
    assert.doesNotThrow(() => swarmFromGenome(n));
    assert.doesNotThrow(() => genomeFromSwarm(n, { quiet: n, traits: n, origin: n, parent: n }));
    assert.doesNotThrow(() => quietFromGenome(n, {}));
    assert.doesNotThrow(() => similarity(n, n));
    assert.doesNotThrow(() => similarity(n, { turnover: 1 }));
    assert.doesNotThrow(() => genomeScore(n));
    assert.doesNotThrow(() => genomeId(n));
    const g = normalizeGenome(n).genome;
    if (g) {
      assert.ok(sum(g.widths) <= MAX_HALF); assert.ok(Math.abs(sum(g.weights) - 1) < 1e-9);
      assert.doesNotMatch(g.name, /[<>]/); assert.ok(g.name.length <= 60);
    }
  }
});
