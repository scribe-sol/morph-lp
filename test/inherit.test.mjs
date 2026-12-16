// node --test test/inherit.test.mjs
// Species in the keeper (keeper-src/inherit.mjs): seeding a Swarm from a genome and Jarvis's inherited newborns. Offline.
import test from "node:test";
import assert from "node:assert/strict";
import { inheritOpts, econTraits, loadSeed, loadSeedRetry, bornLine, fetchLibrary, cleanLibrary, pickInherited, farEnough } from "../keeper-src/inherit.mjs";
import { review, describe as describeJarvis, initJarvis, JARVIS_DEFAULTS, jarvisReport } from "../keeper-src/jarvis.mjs";
import { initialGenome, report } from "../keeper-src/swarm.mjs";
import { WIDTH_LIMITS, MAX_HALF } from "../netlify/lib/genome.mjs";

const POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", OWNER = "D7GP66tVcLhSwTAhwcGYfFeE3dgmkhwHhC8veSvXc4mf";
const OTHER = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const SELF = `${POOL}:${OWNER}`;
const noSci = (s) => assert.doesNotMatch(s, /\d[eE][-+]?\d/, `scientific notation in: ${s}`);
const traits = { turnover: 2, hourlyVolPct: 3, binStep: 100 };
const entry = (id, widths, t = traits, score = 5, name = id) => ({ id, name, score, genome: { name, widths, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 }, traits: t } });
const widths = { scalper: 16, flank: 32, backstop: 32 };
const seq = (...xs) => { let i = 0; return () => xs[i++ % xs.length]; };
const fakeFetch = (body, { ok = true, status = 200, seen = [] } = {}) => async (url, init) => { seen.push({ url, init }); return { ok, status, json: async () => body }; };

test("settings: inherit on by default, every 6h, 50% alike", () => {
  assert.deepEqual(inheritOpts({}), { enabled: true, everyHours: 6, minSimilarity: 0.5 });
  assert.equal(inheritOpts({ inherit: { enabled: false } }).enabled, false);
  assert.equal(inheritOpts(null).enabled, true);
});

test("econTraits: turnover is a day's volume over liquidity", () => {
  assert.deepEqual(econTraits({ vol24Usd: 250000, poolLiqUsd: 100000, hourlyVolPct: 3.21234, binStepBps: 100 }), { turnover: 2.5, hourlyVolPct: 3.212, binStep: 100, liquidityUsd: 100000 });
  assert.deepEqual(econTraits({ vol24Usd: NaN, poolLiqUsd: 0, hourlyVolPct: null, binStepBps: NaN }), { liquidityUsd: 0 });
  assert.equal(econTraits({}), null); assert.equal(econTraits(null), null);
});

test("pickInherited: takes a similar coin's width for the dying agent", () => {
  const lib = [entry("A:1", { scalper: 10, flank: 20, backstop: 40 })];
  const r = pickInherited("flank", 32, widths, lib, traits, () => 0.3, { selfId: SELF });
  assert.deepEqual(r, { width: 20, from: { id: "A:1", name: "A:1", similarity: 1 } });
});

test("pickInherited: null on an empty library, without traits, or with nothing alike enough", () => {
  assert.equal(pickInherited("flank", 32, widths, [], traits, Math.random), null);
  assert.equal(pickInherited("flank", 32, widths, null, traits, Math.random), null);
  assert.equal(pickInherited("flank", 32, widths, [entry("A:1", { scalper: 10, flank: 20, backstop: 40 })], null, Math.random), null);
  const far = entry("B:1", { scalper: 10, flank: 20, backstop: 40 }, { turnover: 0.01, hourlyVolPct: 40, binStep: 25 });
  assert.equal(pickInherited("flank", 32, widths, [far], traits, () => 0.5), null);
  // no traits on the genome: can't be compared, so not used
  const blind = entry("C:1", { scalper: 10, flank: 20, backstop: 40 }, undefined); delete blind.genome.traits;
  assert.equal(pickInherited("flank", 32, widths, [blind], traits, () => 0.5), null);
  assert.equal(pickInherited("nope", 32, widths, [entry("A:1", { scalper: 10, flank: 20, backstop: 40 })], traits, () => 0.5), null);
});

test("pickInherited: never its own genome", () => {
  const lib = [entry(SELF, { scalper: 10, flank: 20, backstop: 40 })];
  assert.equal(pickInherited("flank", 32, widths, lib, traits, () => 0.1, { selfId: SELF }), null);
  assert.equal(pickInherited("flank", 32, widths, lib, traits, () => 0.1, { selfId: "other:x" }).width, 20);
});

test("pickInherited: at least 30% (and 3 bins) from the failed width, else the next candidate", () => {
  const near = entry("near:1", { scalper: 10, flank: 30, backstop: 40 }, traits, 1000); // 30 vs 32: too close, and heavily weighted
  const ok = entry("ok:1", { scalper: 10, flank: 50, backstop: 40 }, traits, 1);
  const r = pickInherited("flank", 32, widths, [near, ok], traits, () => 0);
  assert.equal(r.width, 50); assert.equal(r.from.id, "ok:1");
  assert.equal(pickInherited("flank", 32, widths, [near], traits, () => 0), null);
  assert.ok(farEnough(22, 32) && !farEnough(23, 32) && farEnough(13, 10) && !farEnough(12, 10));
});

test("pickInherited: held to the agent's limits and the 120-bin shape", () => {
  // others take 40 + 60 = 100 bins: the backstop's 60 is clamped to 20
  const r = pickInherited("backstop", 50, { scalper: 40, flank: 60, backstop: 50 }, [entry("w:1", { scalper: 10, flank: 20, backstop: 60 })], traits, () => 0);
  assert.equal(r.width, 20);
  assert.ok(40 + 60 + r.width <= MAX_HALF);
  // no room at all for the scalper (60 + 60 + 5 > 120)
  assert.equal(pickInherited("scalper", 30, { scalper: 30, flank: 60, backstop: 60 }, [entry("w:1", { scalper: 5, flank: 20, backstop: 20 })], traits, () => 0), null);
  // random libraries: every pick is inside the limits, fits and is far enough
  let n = 0;
  for (let i = 0; i < 300; i++) {
    const lib = Array.from({ length: 6 }, (_, k) => entry(`r${i}:${k}`, { scalper: 5 + ((i * 7 + k * 3) % 36), flank: 10 + ((i * 5 + k * 11) % 51), backstop: 10 + ((i * 3 + k * 13) % 51) },
      { turnover: 1 + (k % 3), hourlyVolPct: 2 + (i % 4), binStep: 100 }, k - 2));
    const ag = ["scalper", "flank", "backstop"][i % 3], ws = { scalper: 5 + (i % 30), flank: 10 + (i % 45), backstop: 10 + ((i * 2) % 45) }, old = ws[ag];
    const r2 = pickInherited(ag, old, ws, lib, traits, Math.random);
    if (!r2) continue;
    n++;
    const [lo, hi] = WIDTH_LIMITS[ag], others = Object.entries(ws).filter(([a]) => a !== ag).reduce((t, [, v]) => t + v, 0);
    assert.ok(Number.isInteger(r2.width) && r2.width >= lo && r2.width <= hi);
    assert.ok(others + r2.width <= MAX_HALF);
    assert.ok(farEnough(r2.width, old));
    assert.ok(r2.from.similarity >= 0.5);
  }
  assert.ok(n > 50);
});

test("pickInherited: weighted by similarity × score (a null or poor score still has a small chance)", () => {
  const good = entry("good:1", { scalper: 10, flank: 50, backstop: 40 }, traits, 9.9);
  const poor = entry("poor:1", { scalper: 10, flank: 12, backstop: 40 }, traits, null);
  let g = 0;
  for (let i = 0; i < 1000; i++) if (pickInherited("flank", 32, widths, [poor, good], traits, () => i / 1000).from.id === "good:1") g++;
  assert.equal(g, 990); // 0.1 : 9.9
});

test("cleanLibrary drops junk and keeps at most 30", () => {
  const junk = [null, 1, "x", { id: "a", genome: null }, { id: "bad id!", genome: { widths: {}, origin: { pool: POOL, owner: OWNER } } }, { genome: { widths: {} } }];
  const lib = cleanLibrary([...junk, ...Array.from({ length: 40 }, (_, i) => entry(`g:${i}`, widths))]);
  assert.equal(lib.length, 30);
  assert.equal(lib[0].id, SELF); // a bad id falls back to the genome's origin
  assert.deepEqual(cleanLibrary("nope"), []);
});

test("fetchLibrary: the query it sends and the answer it expects", async () => {
  const seen = [];
  const lib = await fetchLibrary({ turnover: 2.5, hourlyVolPct: 3.1, binStep: 100 }, { site: "https://example.test", exclude: SELF, fetchFn: fakeFetch({ genomes: [entry("A:1", widths)] }, { seen }) });
  const u = new URL(seen[0].url);
  assert.equal(u.pathname, "/api/genomes");
  assert.deepEqual(Object.fromEntries(u.searchParams), { library: "1", turnover: "2.5", hourlyVolPct: "3.1", binStep: "100", exclude: SELF });
  assert.ok(seen[0].init.signal); // 15s timeout
  assert.equal(lib.length, 1); assert.equal(lib[0].id, "A:1");
  await assert.rejects(fetchLibrary(traits, { site: "https://example.test", fetchFn: fakeFetch({}, { ok: false, status: 503 }) }), /HTTP 503/);
  await assert.rejects(fetchLibrary(traits, { site: "https://example.test", fetchFn: fakeFetch({ nope: 1 }) }), /no genome list/);
});

test("loadSeed: from a genome in settings, or by id from the API", async () => {
  const raw = { name: "Chop king", widths: { scalper: 12, flank: 30, backstop: 40 }, weights: { scalper: 0.5, flank: 0.3, backstop: 0.2 }, origin: { pool: OTHER, owner: OWNER }, sleep: { enterPct: 0.3 } };
  const a = await loadSeed(raw, { now: 5 });
  assert.deepEqual(a.swarm.widths, raw.widths); assert.equal(a.swarm.startedAt, 5); assert.equal(a.swarm.generation, 1);
  assert.deepEqual(a.parent, { id: `${OTHER}:${OWNER}`, name: "Chop king", pool: OTHER, owner: OWNER });
  const line = bornLine(a);
  assert.equal(line, 'The Swarm is born from genome "Chop king" (from pool 797q…EWwe): Scalper 50%, Flank 30%, Backstop 20% of the liquidity, at 12, 30 and 40 bins.');
  noSci(line);
  const seen = [];
  const b = await loadSeed(` ${OTHER}:${OWNER} `, { site: "https://example.test", fetchFn: fakeFetch({ genome: raw }, { seen }) });
  assert.equal(seen[0].url, `https://example.test/api/genomes?id=${encodeURIComponent(`${OTHER}:${OWNER}`)}`);
  assert.deepEqual(b.swarm.weights, raw.weights);
  // a genome without an origin keeps the id it was asked for; no pool, no "(from pool …)"
  const c = await loadSeed("abc:def", { site: "https://example.test", fetchFn: fakeFetch({ genome: { name: "Plain", widths: {} } }) });
  assert.equal(c.parent.id, "abc:def"); assert.match(bornLine(c), /^The Swarm is born from genome "Plain": /);
  await assert.rejects(loadSeed("abc:def", { site: "https://example.test", fetchFn: fakeFetch({}, { ok: false, status: 404 }) }), /HTTP 404/);
  await assert.rejects(loadSeed("abc:def", { site: "https://example.test", fetchFn: fakeFetch({ genome: null }) }), /no genome/);
  await assert.rejects(loadSeed("not an id!", { site: "x" }), /<pool>:<owner>/);
  await assert.rejects(loadSeed({ nope: 1 }, {}), /no widths/);
});

test("loadSeedRetry: retries a network / server failure, not a clear no", async () => {
  const raw = { name: "Chop king", widths: { scalper: 12, flank: 30, backstop: 40 }, weights: { scalper: 0.5, flank: 0.3, backstop: 0.2 } };
  const waits = [], retries = [];
  const sleep = async (ms) => { waits.push(ms); };
  // fails twice (network, then 503), works the third time
  let n = 0;
  const flaky = async () => { n++; if (n === 1) throw new Error("fetch failed"); if (n === 2) return { ok: false, status: 503, json: async () => ({}) }; return { ok: true, status: 200, json: async () => ({ genome: raw }) }; };
  const a = await loadSeedRetry("abc:def", { site: "https://example.test", fetchFn: flaky, sleep, onRetry: (e, i) => retries.push([e.message, i]) });
  assert.deepEqual(a.swarm.widths, raw.widths); assert.equal(n, 3);
  assert.deepEqual(waits, [10_000, 10_000]); assert.deepEqual(retries, [["fetch failed", 1], ["HTTP 503", 2]]);
  // always down: gives up after 3 tries and says how many
  let m = 0;
  const down = async () => { m++; throw new Error("fetch failed"); };
  await assert.rejects(loadSeedRetry("abc:def", { site: "x", fetchFn: down, sleep: async () => {} }), (e) => e.transient === true && e.attempts === 3);
  assert.equal(m, 3);
  // a broken answer counts as passing trouble too
  let k = 0;
  const bad = async () => { k++; return { ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } }; };
  await assert.rejects(loadSeedRetry("abc:def", { site: "x", fetchFn: bad, sleep: async () => {}, attempts: 2 }), /bad json/); assert.equal(k, 2);
  // a clear no is not retried
  let c = 0;
  const no = async () => { c++; return { ok: false, status: 404, json: async () => ({ error: "no genome with that id" }) }; };
  await assert.rejects(loadSeedRetry("abc:def", { site: "x", fetchFn: no, sleep: async () => { throw new Error("should not wait"); } }), (e) => !e.transient && e.attempts === 1 && /no genome/.test(e.message));
  assert.equal(c, 1);
  await assert.rejects(loadSeedRetry("not an id!", { site: "x", sleep: async () => { throw new Error("should not wait"); } }), /<pool>:<owner>/);
  // a genome object needs no fetch
  assert.equal((await loadSeedRetry(raw, { now: 7 })).swarm.startedAt, 7);
});

// ---- Jarvis with and without inherited newborns ----
// three generations where the Flank earns nothing while the others earn: it fails three in a row and dies
function failingSwarm() {
  const g = initialGenome();
  const w = { scalper: 0.4, flank: 0.35, backstop: 0.25 };
  g.history = [1, 2, 3].map((n) => ({ generation: n, endedAt: n * 3_600_000, fees: { scalper: 0.01, flank: 0, backstop: 0.005 }, weightsBefore: w, weightsAfter: w, widthsBefore: { ...g.widths }, widthsAfter: { ...g.widths } }));
  g.generation = 4;
  return g;
}
const strip = (r) => JSON.parse(JSON.stringify(r, (k, v) => (k === "at" ? undefined : v)));

test("Jarvis without a hook: unchanged (same newborn width for a fixed rand)", () => {
  const a = failingSwarm(), ra = review(a, null, JARVIS_DEFAULTS, () => 0.9);
  const d = ra.acts[0];
  assert.equal(d.kind, "death"); assert.equal(d.agent, "flank");
  // freshWidth: round(10 + 0.9 × (60 − 10)) = 55, at least 30% away from 32
  assert.equal(d.newWidth, 55); assert.equal(a.widths.flank, 55); assert.equal(d.newShare, 0.1); assert.equal(d.newborn, 2);
  assert.equal(d.inheritedFrom, undefined);
  assert.equal(describeJarvis(d), "Jarvis: the Flank failed 3 generations in a row. It dies. Flank #2 is born at 55 bins (was 32) with 10% of the liquidity.");
  // a hook that finds nothing, or a broken hook, gives exactly the same result
  for (const inherit of [undefined, () => null, () => { throw new Error("x"); }, () => ({ width: 33, from: {} }), () => ({ width: 500, from: {} }), () => ({ width: "40" })]) {
    const b = failingSwarm(), rb = review(b, null, { ...JARVIS_DEFAULTS, inherit }, () => 0.9);
    assert.deepEqual(strip(rb), strip(ra)); assert.deepEqual(b.widths, a.widths); assert.deepEqual(b.weights, a.weights);
  }
});

test("Jarvis with a hook: the newborn takes the inherited width, and says where it came from", () => {
  const lib = [entry("A:1", { scalper: 10, flank: 20, backstop: 40 }, { turnover: 2.4, hourlyVolPct: 3.3, binStep: 100 }, 5, "Chop king")];
  const g = failingSwarm();
  const r = review(g, initJarvis(), { ...JARVIS_DEFAULTS, inherit: (agent, old, ws, rand) => pickInherited(agent, old, ws, lib, traits, rand, { selfId: SELF }) }, () => 0.9);
  const d = r.acts[0];
  assert.equal(d.newWidth, 20); assert.equal(g.widths.flank, 20);
  assert.equal(d.inheritedFrom.id, "A:1"); assert.equal(d.inheritedFrom.name, "Chop king");
  assert.ok(d.inheritedFrom.similarity > 0.8 && d.inheritedFrom.similarity < 1);
  const line = describeJarvis(d);
  assert.match(line, /^Jarvis: the Flank failed 3 generations in a row and retires\. Its newborn, Flank #2, takes a 20-bin width \(was 32\) from genome "Chop king" \(a coin \d+% alike\), with 10% of the liquidity\.$/);
  noSci(line);
  // the death record (with its source) is in the public report
  assert.equal(jarvisReport(r.j).deaths[0].inheritedFrom.name, "Chop king");
  assert.deepEqual(r.j.deaths[0].inheritedFrom, d.inheritedFrom);
});

test("the Swarm report carries the genome and where it was seeded from", () => {
  const g = initialGenome();
  const r = report(g, { pool: POOL, owner: OWNER, minutes: 60, genome: { kind: "morph-genome", widths: g.widths }, seededFrom: { id: "A:1", name: "Chop king" } });
  assert.equal(r.genome.kind, "morph-genome"); assert.equal(r.seededFrom.name, "Chop king");
  const plain = report(g, { pool: POOL, owner: OWNER, minutes: 60 });
  assert.equal("genome" in JSON.parse(JSON.stringify(plain)), false);
  assert.equal("seededFrom" in JSON.parse(JSON.stringify(plain)), false);
});
