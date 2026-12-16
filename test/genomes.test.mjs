// node --test test/genomes.test.mjs — Copy-Swarm board: entries, results math, ranking, copies, library
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBoard as rawBoard, rankBoard, libraryFor, firstSeen, resultsOf, entryFromReport, validId, traitsFromQuery, countCopies as rawCopies, verifiedKeys } from "../netlify/lib/genomes.mjs";
import { genomeScore } from "../netlify/lib/genome.mjs";

const NOW = Date.parse("2026-12-16T12:00:00Z"), DAY = 86_400_000;
// valid base58 addresses (32-44 chars, no 0 O I l)
const addr = (c) => c.repeat(40).slice(0, 40);
const P1 = addr("A"), O1 = addr("B"), P2 = addr("C"), O2 = addr("D"), P3 = addr("E"), O3 = addr("F"), MINT = addr("G");
const genome = (name, extra = {}) => ({ kind: "morph-genome", v: 1, name, widths: { scalper: 12, flank: 30, backstop: 48 }, weights: { scalper: 0.5, flank: 0.3, backstop: 0.2 }, ...extra });
// most tests treat every report as verified (a registered Morph coin); the verification tests below don't
const keysOf = (reports) => reports.map((r) => `${r.pool}:${r.owner}`);
const buildBoard = (reports, snaps = [], now = NOW, opts = {}) => rawBoard(reports, snaps, now, { verified: keysOf(reports), ...opts });
const countCopies = (reports) => rawCopies(reports, keysOf(reports));
const report = (pool, owner, o = {}) => ({
  pool, owner, at: NOW - 60_000, generation: 5, startedAt: NOW - 30 * 60_000, minutes: 60,
  instinct: { feesTotal: 0.2, lossTotal: 0.05 }, armor: { truth: { valueSol: 10, holdSol: 9.5 } }, genome: genome(`G-${pool.slice(0, 1)}`), ...o,
});

test("results: vs holding %, fees and net per SOL per day over the lineage's age", () => {
  // first snapshot 2 days ago → days = 2
  const r = resultsOf(report(P1, O1), NOW - 2 * DAY, NOW);
  assert.equal(r.days, 2);
  assert.equal(r.vsHoldPct, Math.round((10 / 9.5 - 1) * 100 * 100) / 100); // 5.26
  assert.equal(r.feesPerSolDay, 0.01);                                     // 0.2 / 10 / 2
  assert.equal(r.netPerSolDay, 0.0075);                                    // (0.2 - 0.05) / 10 / 2
  assert.equal(r.generations, 5);
});

test("results: no Truth Card → no vs-hold or per-SOL numbers; days from the Swarm's clock, at least an hour", () => {
  const noTruth = resultsOf(report(P1, O1, { armor: undefined }), null, NOW);
  assert.equal(noTruth.vsHoldPct, null); assert.equal(noTruth.feesPerSolDay, null); assert.equal(noTruth.netPerSolDay, null);
  // generation 5 of 60 min, started 30 min ago → 4 h 30 min
  assert.equal(noTruth.days, Math.round((4.5 / 24) * 100) / 100);
  const fresh = resultsOf(report(P1, O1, { generation: 1, startedAt: NOW - 60_000 }), null, NOW);
  assert.equal(fresh.days, Math.round((1 / 24) * 100) / 100);
  const zeroHold = resultsOf(report(P1, O1, { armor: { truth: { valueSol: 10, holdSol: 0 } } }), null, NOW);
  assert.equal(zeroHold.vsHoldPct, null);
});

test("fees fall back to the agents' totals when instinct has none", () => {
  const r = report(P1, O1, { instinct: undefined, agents: [{ id: "scalper", feesTotal: 0.1 }, { id: "flank", feesTotal: 0.1 }] });
  assert.equal(resultsOf(r, NOW - DAY, NOW).feesPerSolDay, 0.02);
});

test("firstSeen reads snapshot objects and blob keys, earliest wins", () => {
  const m = firstSeen([`day:2026-12-14:${P1}:${O1}`, { pool: P1, owner: O1, at: NOW - DAY }, `day:2026-12-15:${P2}:${O2}`, "junk"]);
  assert.equal(m.get(`${P1}:${O1}`), Date.parse("2026-12-14T00:00:00Z"));
  assert.equal(m.get(`${P2}:${O2}`), Date.parse("2026-12-15T00:00:00Z"));
  assert.equal(m.size, 2);
});

test("board skips stale reports (over 3 days) and reports without a genome", () => {
  const b = buildBoard([
    report(P1, O1),
    report(P2, O2, { at: NOW - 3 * DAY - 1000 }),        // stale
    report(P3, O3, { genome: undefined }),               // no genome
    report(P3, O1, { genome: { kind: "something-else", widths: {} } }), // not a genome
  ], [], NOW);
  assert.deepEqual(b.map((e) => e.id), [`${P1}:${O1}`]);
});

test("entry: normalized genome with origin filled in, results, score, parent", () => {
  const r = report(P1, O1, { seededFrom: { id: `${P2}:${O2}`, name: "Parent", pool: P2, owner: O2 } });
  const [e] = buildBoard([r], [`day:2026-12-14:${P1}:${O1}`], NOW, { mints: { [`${P1}:${O1}`]: MINT } });
  assert.equal(e.id, `${P1}:${O1}`);
  assert.equal(e.genome.kind, "morph-genome");
  assert.deepEqual(e.genome.origin, { pool: P1, owner: O1, mint: MINT });
  assert.equal(e.mint, MINT);
  assert.equal(e.parentId, `${P2}:${O2}`); assert.equal(e.parentName, "Parent");
  assert.equal(e.score, genomeScore(e.results));
  assert.equal(e.genome.results.vsHoldPct, e.results.vsHoldPct);
  assert.equal(e.updatedAt, NOW - 60_000);
  // an origin the genome already names is kept
  const own = entryFromReport(report(P1, O1, { genome: genome("x", { origin: { pool: P3, owner: O3 } }) }), { now: NOW });
  assert.equal(own.genome.origin.pool, P3);
});

test("hostile genome numbers are clamped", () => {
  const [e] = buildBoard([report(P1, O1, { genome: { name: "<b>bad</b>", widths: { scalper: 999, flank: -5, backstop: 60 }, weights: { scalper: 50, flank: 0, backstop: 0 } } })], [], NOW);
  assert.ok(e.genome.widths.scalper <= 40 && e.genome.widths.flank >= 10);
  assert.ok(e.genome.weights.scalper <= 0.75 && e.genome.weights.flank >= 0.1);
  assert.ok(!e.name.includes("<"));
});

test("copies: other reports seeded from an id, live or stale, never itself, one per pool:owner", () => {
  const parent = report(P1, O1);
  const kids = [
    report(P2, O2, { seededFrom: { id: `${P1}:${O1}` } }),
    report(P3, O3, { seededFrom: { pool: P1, owner: O1 }, at: NOW - 10 * DAY }), // stale still counts as a copy
    report(P2, O2, { seededFrom: { id: `${P1}:${O1}` } }),                        // duplicate key ignored
    report(P1, O1, { seededFrom: { id: `${P1}:${O1}` } }),                        // itself: not a copy (duplicate anyway)
  ];
  const b = buildBoard([parent, ...kids], [], NOW);
  assert.equal(b.find((e) => e.id === `${P1}:${O1}`).copies, 2);
  assert.equal(b.find((e) => e.id === `${P2}:${O2}`).copies, 0);
  assert.equal(countCopies([report(P1, O1, { seededFrom: { id: `${P1}:${O1}` } })]).size, 0);
  assert.equal(entryFromReport(report(P1, O1, { seededFrom: { id: `${P1}:${O1}` } }), { now: NOW }).parentId, null);
});

test("rankBoard: score first (no score last), then copies, then most recent", () => {
  const e = (id, score, copies = 0, updatedAt = 0) => ({ id, score, copies, updatedAt });
  const r = rankBoard([e("a", null), e("b", 5), e("c", 5, 2), e("d", 9), e("e", -3), e("f", 5, 2, 10)]);
  assert.deepEqual(r.map((x) => x.id), ["d", "f", "c", "b", "e", "a"]);
});

test("libraryFor: similarity ≥ 0.3, score > 0, exclude id, sorted by similarity × score, limit", () => {
  const T = { turnover: 3, hourlyVolPct: 4, binStep: 100 };
  const ent = (id, traits, score) => ({ id, name: id, score, genome: { traits } });
  const lib = libraryFor([
    ent("same", T, 10),
    ent("close-better", { turnover: 3.5, hourlyVolPct: 4.5, binStep: 100 }, 30),
    ent("far", { turnover: 300, hourlyVolPct: 200, binStep: 1 }, 1000),  // similarity under 0.3
    ent("negative", T, -5),
    ent("noscore", T, null),
    ent("mine", T, 50),
    ent("notraits", undefined, 4),                                       // missing traits = half alike (0.5)
  ], T, "mine");
  const ids = lib.map((x) => x.id);
  assert.ok(!ids.includes("far") && !ids.includes("negative") && !ids.includes("noscore") && !ids.includes("mine"));
  assert.equal(ids[0], "close-better");
  assert.ok(lib.every((x) => x.similarity >= 0.3));
  for (let i = 1; i < lib.length; i++) assert.ok(lib[i - 1].similarity * lib[i - 1].score >= lib[i].similarity * lib[i].score);
  assert.equal(lib.find((x) => x.id === "notraits").similarity, 0.5);
  assert.equal(libraryFor([ent("a", T, 1), ent("b", T, 2), ent("c", T, 3)], T, null, 2).length, 2);
});

test("ids and query traits are validated", () => {
  assert.equal(validId(`${P1}:${O1}`), `${P1}:${O1}`);
  assert.equal(validId(`${P1}`), null); assert.equal(validId(`${P1}:${O1}:x`), null); assert.equal(validId("0OIl:abc"), null);
  assert.deepEqual(traitsFromQuery(new URLSearchParams("turnover=2.5&hourlyVolPct=&binStep=abc")), { turnover: 2.5 });
});

test("verification: only registered Morph coins and hosted keepers are ranked or counted as copies", () => {
  const H = addr("H"), K = addr("J");
  const parent = report(P1, O1);
  const fakeTop = report(P2, O2, { armor: { truth: { valueSol: 10, holdSol: 1 } }, instinct: { feesTotal: 99 } }); // throwaway wallet, huge numbers
  const hostedKid = report(H, K, { seededFrom: { id: `${P1}:${O1}` } });
  const fakeKids = [P3, addr("K"), addr("L")].map((p) => report(p, addr("M"), { seededFrom: { id: `${P1}:${O1}` } }));
  const verified = verifiedKeys([{ pool: P1, owner: O1, mint: MINT }, `${P3}:${O3}`, "junk"], [{ owner: O3, keeper: K, pool: H }, { keeper: "bad", pool: H }]);
  assert.deepEqual([...verified].sort(), [`${P1}:${O1}`, `${P3}:${O3}`, `${H}:${K}`].sort());
  const b = rawBoard([parent, fakeTop, hostedKid, ...fakeKids], [], NOW, { verified });
  assert.deepEqual(b.map((e) => e.id).sort(), [`${P1}:${O1}`, `${H}:${K}`].sort(), "the unverified #1 isn't on the board");
  assert.equal(b.find((e) => e.id === `${P1}:${O1}`).copies, 1, "only the hosted keeper's copy counts");
  assert.equal(rawCopies([parent, hostedKid, ...fakeKids], verified).get(`${P1}:${O1}`), 1);
  // a function or object works as the verified list too; nothing given = nothing verified
  assert.equal(rawBoard([parent], [], NOW, { verified: (id) => id === `${P1}:${O1}` }).length, 1);
  assert.equal(rawBoard([parent], [], NOW, { verified: { [`${P1}:${O1}`]: true } }).length, 1);
  assert.equal(rawBoard([parent], [], NOW).length, 0);
  assert.equal(rawCopies([parent, hostedKid]).size, 0);
  // an unverified genome can still be read by id (entryFromReport), to seed from
  assert.ok(entryFromReport(fakeTop, { now: NOW }));
});
