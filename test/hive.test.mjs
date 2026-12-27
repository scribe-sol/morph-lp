// The Hive: lessons, the curve, the rotation, and the one place the keeper listens to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve: (s, c, next) => s === "@netlify/blobs" ? { url: "test:blobs", shortCircuit: true } : next(s, c), load: (u, c, next) => u === "test:blobs" ? { format: "module", shortCircuit: true, source: "export const getStore = () => { throw new Error('no store in tests'); };" } : next(u, c) });
const L = await import("../netlify/lib/hive.mjs"), K = await import("../keeper-src/hive.mjs"), M = await import("../keeper-src/memory.mjs");
const { learn } = await import("../netlify/functions/hive-learn.mjs");
const seed = JSON.parse((await import("node:fs")).readFileSync(new URL("../netlify/lib/hive-seed.json", import.meta.url)));

const prof = new Array(141).fill(1), pool = { pool: "P", binStep: 100, baseFeePct: 1, lpFrac: 0.8, tvlSol: 141, extProfile: prof };
const T0 = 20000 * L.DAY, candles = Array.from({ length: 24 * 5 }, (_, i) => { const p = Math.exp(0.05 * Math.sin(i / 3)), q = Math.exp(0.05 * Math.sin((i + 1) / 3)); return { t: T0 + i * 3600, o: p, c: q, h: Math.max(p, q) * 1.01, l: Math.min(p, q) * 0.99, v: 5 }; });
const curve = (best) => ({ scores: K.MULTS.map((m) => -Math.abs(Math.log(m / best))), coins: 20, days: 100 }), tr = { hourlyVolPct: 5, binStep: 100 }, W = { scalper: 16, flank: 32, backstop: 32 };
const dice = (s) => { let x = s; return () => (x = (x * 16807) % 2147483647) / 2147483647; };

test("a lesson is one whole day after 48 hours of history, and only compares widths with each other", () => {
  const l = L.lessonsFrom(candles, pool);
  assert.deepEqual(l.map((x) => (x[0] - T0) / L.DAY), [2, 3, 4]);
  for (const x of l) { assert.equal(x.length, 9); assert.ok(x.slice(1).every((v) => v === null || Math.abs(v) <= L.CAP)); assert.ok(x.filter((v) => v === null).length <= 5); }
  assert.deepEqual(L.lessonsFrom(candles, { ...pool, extProfile: null }), []); assert.deepEqual(L.lessonsFrom(candles, { ...pool, tvlSol: 0.9 }), []); assert.deepEqual(L.lessonsFrom([], pool), []);
  assert.deepEqual(L.lessonsFrom(candles.map((c) => ({ ...c, o: 1, h: 1, l: 1, c: 1 })), pool), []);
});
const day = (d, v) => [d, v, v, v, v, -v, -v, -v, -v], days = (v, n = 3) => Array.from({ length: n }, (_, i) => day(i + 1, v));
test("one vote per coin, however many pools; the asking coin is left out; thin coins don't count; bad and old lessons go", () => {
  const coins = Object.fromEntries("abcdef".split("").map((k, i) => [k, { mint: k, lessons: days(i < 3 ? 1 : -1, 3 + i) }]));
  assert.equal(L.curveOf(coins).scores[0], 0); assert.equal(L.curveOf(coins).coins, 6); assert.equal(L.curveOf(coins, "a").scores[0], -1); assert.equal(L.curveOf({}), null);
  coins.a2 = { mint: "a", morph: true, lessons: days(1) }; assert.equal(L.curveOf(coins).coins, 6); assert.equal(L.curveOf(coins).pools, 1); assert.equal(L.curveOf(coins, "a").coins, 5);
  coins.g = { mint: "g", lessons: days(3, 2) }; assert.equal(L.curveOf(coins).coins, 6);
  assert.equal(L.curveOf(Object.fromEntries("abcd".split("").map((k) => [k, { mint: k, lessons: days(1) }]))), null);
  assert.deepEqual(L.mergeLessons([day(1, 1), [2, 3], day(2, NaN), day(3, 50)], [day(1, 2)]), [day(1, 2)]);
  assert.equal(L.mergeLessons(days(1, 80)).length, L.KEEP_DAYS);
});
test("made-up pools can't turn the curve around", () => {
  const top = (c) => K.MULTS[c.scores.indexOf(Math.max(...c.scores))], clean = L.curveOf(seed);
  const liar = [3, 3, 3, 0, -3, -3, -3, -3], bad = { ...seed }; for (let i = 0; i < 4; i++) bad["x" + i] = { mint: "x" + i, morph: true, lessons: Array.from({ length: 45 }, (_, d) => [d, ...liar]) };
  assert.ok(top(clean) >= 2 && top(L.curveOf(bad)) >= 2);
  const same = { ...seed }; for (let i = 0; i < 40; i++) same["y" + i] = { mint: "y", morph: true, lessons: Array.from({ length: 45 }, (_, d) => [d, ...liar]) }; assert.equal(L.curveOf(same).coins, clean.coins + 1); assert.ok(top(L.curveOf(same)) >= 2);
});
test("a Backstop in its own pool is left out of the width, and the Hive has no say on it", () => {
  const c = curve(3), a = K.hiveRate(c, "scalper", W, tr, { backstopAway: true }), b = K.hiveRate(c, "scalper", { ...W, backstop: 0 }, tr);
  assert.equal(a(16), b(16)); assert.notEqual(a(16), K.hiveRate(c, "scalper", W, tr)(16)); assert.equal(K.hiveRate(c, "backstop", W, tr, { backstopAway: true }), null);
});
test("when every try rates the same, the width stays", () => { for (let s = 1; s < 60; s++) { const p = M.pickWidth(M.initMemory(), "flank", 32, dice(s), () => 1); if (p.why === "hive") assert.equal(p.width, 32); } });
test("the saved first lessons are usable", () => {
  const c = K.cleanCurve(L.curveOf(seed)); assert.ok(c.coins >= 20 && c.days > 500);
  for (const x of Object.values(seed)) assert.equal(L.mergeLessons(x.lessons).length, Math.min(L.KEEP_DAYS, x.lessons.length));
});
test("a wrong or thin answer is no curve", () => {
  const ok = { scores: K.MULTS.map(() => 0), coins: 9, days: 3 }; assert.ok(K.cleanCurve(ok));
  for (const x of [null, {}, { ...ok, scores: [1] }, { ...ok, scores: K.MULTS.map(() => null) }, { ...ok, scores: K.MULTS.map(() => 1e9) }, { ...ok, coins: 4 }]) assert.equal(K.cleanCurve(x), null);
  assert.equal(K.hiveRate(null, "scalper", W, tr), null); assert.equal(K.hiveRate(curve(1), "scalper", W, {}), null); assert.equal(K.hiveRate(curve(1), "scalper", W, { hourlyVolPct: 0, binStep: 100 }), null);
});
test("a new pool takes the Hive's best try, inside the same limits; without the Hive nothing changes", () => {
  const wild = { hourlyVolPct: 12, binStep: 100 }; // the whole shape is about 1.4 times its daily swing, so wider and tighter really rate differently
  for (let s = 1; s < 200; s++) {
    const a = M.pickWidth(M.initMemory(), "flank", 32, dice(s)), z = M.pickWidth(M.initMemory(), "flank", 32, dice(s), null), h = M.pickWidth(M.initMemory(), "flank", 32, dice(s), K.hiveRate(curve(3), "flank", W, wild));
    assert.deepEqual(a, z); assert.equal(a.why, "exploring"); assert.ok(h.width >= 26 && h.width <= 38); if (h.why === "hive") assert.ok(h.width >= a.width && h.width >= 32);
    const t = M.pickWidth(M.initMemory(), "flank", 32, dice(s), K.hiveRate(curve(0.15), "flank", W, wild)); if (t.why === "hive") assert.ok(t.width <= a.width);
  }
});
test("once a pool has 5 scored shapes its own memory decides, whatever the Hive says", () => {
  const m = () => ({ ...M.initMemory(), shapes: Array.from({ length: 12 }, (_, i) => ({ widths: { flank: 26 + i }, minutes: 60, holdScore: 26 + i })) });
  for (let s = 1; s < 100; s++) assert.deepEqual(M.pickWidth(m(), "flank", 32, dice(s), () => { throw new Error("asked the Hive"); }), M.pickWidth(m(), "flank", 32, dice(s)));
});
test("pools take turns, only a pool's own days are its lessons, and a failure keeps what was known", async () => {
  let doc = null; const store = { get: async () => structuredClone(doc), setJSON: async (_, v) => { doc = structuredClone(v); } }, live = async () => ({ entries: [{ pool: "P", mint: "m" }] });
  const go = (load, now) => learn({ store, live, now, load }), good = async () => ({ facts: pool, candles, failedRequests: 0 });
  let r = await go(good, 1e12); assert.equal(r.pool, "P"); assert.equal(r.added, 3); assert.equal(doc.P.morph, true); assert.equal(doc.P.lessons.length, 3); assert.equal(Object.keys(doc).length, 1);
  r = await go(good, 1e12 + 1); assert.notEqual(r.pool, "P"); assert.equal(r.added, 0); // someone else's turn, and the answer was for another pool
  const other = doc[r.pool]; assert.equal(other.lessons.length, seed[r.pool].lessons.length);
  doc = Object.fromEntries(Object.keys(seed).map((k) => [k, { ...seed[k], tried: 2e12 }])); doc.P = { mint: "m", morph: true, lessons: [day(1, 1)], tried: 0, at: 5 };
  r = await go(async () => { throw new Error("down"); }, 2e12); assert.equal(r.ok, false); assert.equal(doc.P.lessons.length, 1); assert.equal(doc.P.at, 5); assert.equal(doc.P.tried, 2e12);
  assert.equal(await go(good, 2e12 + 1), null);
  doc.P.tried = 0; go(() => new Promise(() => {}), 3e12); await new Promise((r) => setTimeout(r, 20)); assert.equal(doc.P.tried, 3e12); assert.equal(doc.P.lessons.length, 1); // cut off half way: its turn is still used up
});
