// Beat the Hive: what a player may send, the locked match, the judging, the board, the line-up, the card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({ resolve: (s, c, next) => s === "@netlify/blobs" ? { url: "test:blobs", shortCircuit: true } : next(s, c), load: (u, c, next) => u === "test:blobs" ? { format: "module", shortCircuit: true, source: "export const getStore = () => { throw new Error('no store in tests'); };" } : next(u, c) });
const B = await import("../netlify/lib/beat.mjs"), F = await import("../netlify/functions/beat.mjs"), { tick } = await import("../netlify/functions/beat-tick.mjs"), { card } = await import("../netlify/functions/beat-card.mjs");
const COIN = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe", POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", H = 3600, NOW = 1_800_000_000_000 + 1000, T = Math.floor(NOW / 1000 / H) * H;
const facts = { pool: POOL, symbol: "TEST", binStep: 100, baseFeePct: 1, lpFrac: 0.8, tvlSol: 141, extProfile: new Array(141).fill(1) };
const cs = (from, n) => Array.from({ length: n }, (_, i) => { const p = Math.exp(0.08 * Math.sin((from + i) / 4)), q = Math.exp(0.08 * Math.sin((from + i + 1) / 4)); return { t: T + (from + i) * H, o: p, c: q, h: Math.max(p, q) * 1.01, l: Math.min(p, q) * 0.99, v: 8 }; });
const past = { facts, candles: cs(-168, 168), failedRequests: 0 }, later = { facts, candles: cs(-72, 72 + 40), failedRequests: 0 }, entry = { coin: COIN, kind: "spot", width: 30, name: "Moe" };
const mem = () => { const m = new Map(); return { m, get: async (k, o) => { const v = m.get(k); return v == null ? null : o?.type === "json" ? JSON.parse(v) : v; }, set: async (k, v, o) => { if (!(o?.onlyIfNew && m.has(k))) m.set(k, v); }, setJSON: async (k, v, o) => { if ((o?.onlyIfNew && m.has(k)) || (o?.onlyIfMatch && m.get(k) !== o.onlyIfMatch)) return { modified: false }; m.set(k, JSON.stringify(v)); return { modified: true }; }, delete: async (k) => { m.delete(k); }, getWithMetadata: async (k) => { const v = m.get(k); return v == null ? null : { data: JSON.parse(v), etag: v }; }, list: async ({ prefix }) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }) }; };
let ipn = 0; const req = (ip = `10.0.0.${++ipn}`) => new Request("https://x/api/beat", { method: "POST", headers: { "x-nf-client-connection-ip": ip } });
const ID = "abcdefgh12345678";

test("only clean entries: a real address, a known shape, a sane width, a plain name", () => {
  assert.deepEqual(B.parseEntry({ ...entry, name: "  Moe   B " }), { ...entry, name: "Moe B" });
  for (const x of [{ coin: "abc" }, { kind: "constructor" }, { kind: "" }, { width: 0 }, { width: "x" }, { width: 91 }, { name: "a" }, { name: "<b>hey" }, { name: "x".repeat(17) }, { name: "Morph" }, { name: "the hive" }, { name: "n1gger" }, { name: "f.a.g.g.o.t" }, { name: "fag" }, { name: "niqqer" }, { name: "nlgger" }, { name: "Hltler" }, { name: "Sieg Heil" }, { name: "wetback" }, { name: "M0rph" }, { name: "Mor.ph" }, { name: "The H.ive" }, { name: "0fficial" }, { name: "Adm1n" }, { name: "K.k.K" }, { name: "Niiiigger" }, { name: "Niigger" }, { name: "Hiitler" }, { name: "rape" }, { name: "Big Nazi" }, { name: "1488" }, { name: "Mod" }, { name: "MorphTeam" }, { name: "MMorph" }]) assert.ok(B.parseEntry({ ...entry, ...x }).error, JSON.stringify(x));
  for (const name of ["Draper", "Mike", "Steamy", "alpha99", "constructor", "Lola", "Nigel", "Bob_7", "Falcon", "Kakao", "Pakistan 1", "Nigeria", "player 777", "Nazir", "Fagan", "Raccoon", "Spicy", "Crisis", "Kev1515", "Archive", "Supporter", "Ellis15", "Con"]) assert.equal(B.parseEntry({ ...entry, name }).name, name); assert.ok(B.parseEntry(null).error);
});
test("widths turn into bins a Morph shape can have, and back", () => { assert.equal(B.toBins(1, facts), 3); assert.equal(B.toBins(90, facts), 120); const R = B.toBins(30, facts); assert.ok(Math.abs(B.toPct(R, facts) - 30) < 0.6); });
test("a match is locked before its 24 hours start, with the pool as it was", () => {
  const m = B.newMatch(entry, past, [], NOW, ID);
  assert.ok(m.start * 1000 > NOW && m.start % H === 0 && m.end - m.start === 86400); assert.equal(m.poolId, POOL); assert.ok(B.KINDS[m.hive.kind]);
  for (const d of [null, { ...past, failedRequests: 1 }, { ...past, facts: { ...facts, extProfile: null } }, { ...past, facts: { ...facts, tvlSol: 1 } }, { ...past, candles: past.candles.slice(0, 100) }, { ...past, candles: past.candles.slice(-30) }]) assert.ok(B.newMatch(entry, d, [], NOW, ID).error);
});
test("the Hive never sees the match: later candles don't change its pick", () => {
  const a = B.newMatch(entry, past, [], NOW, ID).hive; assert.deepEqual(a, B.hivePick(past.candles, facts)); assert.ok(past.candles.every((c) => c.t < T));
});
test("the same shape is a draw, and the better result wins", () => {
  const m = B.newMatch(entry, past, [], NOW, ID), same = B.score({ ...m, you: m.hive }, later.candles); assert.equal(same.winner, "draw");
  const s = B.score(m, later.candles); assert.equal(s.hours, 24); assert.equal(s.winner, Math.abs(s.you.pct - s.hive.pct) < 0.01 ? "draw" : s.you.pct > s.hive.pct ? "you" : "hive");
  assert.equal(B.score(m, past.candles), null);
});
test("judged only when it's over and read from the same pool; given up after 3 days", () => {
  const m = B.newMatch(entry, past, [], NOW, ID), end = m.end * 1000;
  assert.equal(B.judge(m, later, end), null); assert.ok(B.judge(m, later, end + 3e5).result);
  for (const d of [null, { ...later, failedRequests: 1 }, { ...later, facts: { ...facts, pool: COIN } }]) { assert.equal(B.judge(m, d, end + 3e5), null); assert.ok(B.judge(m, d, end + 4 * 864e5).void); }
  assert.ok(B.judge(m, { ...later, candles: later.candles.slice(0, 75) }, end + 2.1 * 36e5).void);
});
test("a win puts the shape in the line-up under the player's name; a match counts once", () => {
  const m = { ...B.newMatch(entry, past, [], NOW, ID), result: { winner: "you", you: { pct: 1 }, hive: { pct: 0 } } };
  let b = B.addResult(null, m); b = B.addResult(b, m); assert.equal(b.you, 1); assert.equal(b.champs.length, 1); assert.equal(b.champs[0].name, "Moe");
  const back = Math.round((b.champs[0].mult * m.sd) / Math.log(1.01)); assert.ok(Math.abs(back - m.you.R) <= 1);
  b = B.addResult(b, { ...m, id: "x", name: "MOE" }); assert.equal(b.champs.length, 1); assert.equal(Object.keys(b.players).length, 1); assert.equal(B.topPlayers(b)[0].won, 2);
  b = B.addResult(b, { ...m, id: "y", name: "Al", result: { ...m.result, winner: "hive" } }); assert.equal(b.champs.length, 1); assert.deepEqual(B.topPlayers(b).map((p) => p.name), ["MOE", "Al"].map((n) => (n === "MOE" ? "Moe" : n)));
  b = B.addResult(b, { ...m, id: "z", result: undefined, void: "x" }); assert.equal(b.you + b.hive + b.draw, 3);
});
test("a learned shape is used with its owner's name when it did best", () => {
  const plain = B.hivePick(past.candles, facts), sd = B.swing(past.candles), R = plain.R, c = { kind: plain.kind, mult: (R * Math.log(1.01)) / sd, name: "Moe" };
  assert.deepEqual(B.hivePick(past.candles, facts, [c]), { ...plain, by: "Moe" }); assert.deepEqual(B.hivePick(past.candles, facts, [{ kind: "nope", mult: 1 }, { kind: "spot", mult: NaN }, null]), plain);
});
test("the whole way: make, peek, judge once, board; daily limit; nothing private in the answer", async () => {
  const store = mem(), load = async () => past, { match } = await F.make(entry, req("1.2.3.4"), { store, load, now: NOW });
  assert.ok(B.isId(match.id)); assert.equal(match.pool, undefined); assert.equal(match.hive, undefined); assert.equal(match.hivePct, undefined); assert.equal((await F.all({ store, now: NOW })).open[0].hive, undefined); assert.ok((await F.one(match.id, { store, load, now: match.start * 1000 })).match.hivePct > 0);
  assert.ok(![...store.m.values()].join().includes("1.2.3.4") && ![...store.m.keys()].join().includes("1.2.3.4"));
  assert.equal((await F.one(match.id, { store, load, now: NOW })).match.soFar, undefined);
  assert.ok((await F.one(match.id, { store, load: async () => later, now: (match.start + 7200) * 1000 })).match.soFar.hours > 0);
  assert.equal((await F.all({ store })).openCount, 1); assert.deepEqual(await tick({ store, load: async () => later, now: NOW }), { due: 0, done: 0 });
  const after = (match.end + 600) * 1000; assert.deepEqual(await tick({ store, load: async () => { throw 1; }, now: after }), { due: 1, done: 0 });
  assert.deepEqual(await tick({ store, load: async () => later, now: after + 60e3 }), { due: 0, done: 0 }); assert.deepEqual(await tick({ store, load: async () => later, now: after + 31 * 60e3 }), { due: 1, done: 1 });
  const a = await F.all({ store }); assert.equal(a.openCount, 0); assert.equal(a.totals.you + a.totals.hive + a.totals.draw, 1); assert.equal(a.recent[0].id, match.id); assert.ok((await F.one(match.id, { store })).match.result);
  await assert.rejects(F.make(entry, req("1.2.3.4"), { store, load, now: NOW }), /already have a match on this coin/);
  await assert.rejects(F.make(entry, new Request("https://x/api/beat", { method: "POST", headers: { "sec-fetch-site": "cross-site" } }), { store, load, now: NOW }), /Start the match on/);
  await assert.rejects(F.one("../board", { store }), /bad match/); await assert.rejects(F.one("a".repeat(18), { store }), /No such/);
});
test("a crash between saving the result and the board is finished by the next run, counted once", async () => {
  const store = mem(), { match } = await F.make(entry, req(), { store, load: async () => past, now: NOW }), now = (match.end + 600) * 1000, set = store.setJSON;
  store.setJSON = async (k, v) => { if (k === "board") throw new Error("down"); return set(k, v); }; await assert.rejects(tick({ store, load: async () => later, now })); store.setJSON = set;
  await tick({ store, load: async () => { throw new Error("must not read again"); }, now: now + 31 * 60e3 }); const a = await F.all({ store }); assert.equal(a.totals.you + a.totals.hive + a.totals.draw, 1); assert.equal(a.openCount, 0);
});
test("the card draws for a new, a finished and an unjudged match; an unknown one gets the plain card", async () => {
  const store = mem(), m = B.newMatch(entry, past, [], NOW, ID), get = (q) => card(new Request(`https://x/api/beat-card?${q}`), store);
  for (const x of [m, B.judge(m, later, m.end * 1000 + 3e5), { ...m, void: "x" }]) { await store.setJSON(`m/${ID}`, x); const r = await get(`m=${ID}`); assert.equal(r.headers.get("content-type"), "image/png"); assert.equal(Buffer.from(await r.arrayBuffer()).readUInt32BE(16), 1200); assert.match((await (await get(`m=${ID}&format=json`)).json()).title, /Moe vs the Hive/); }
  assert.equal((await get("m=nope")).status, 302);
});
const coinN = (i) => { const a = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; return "So1111111111111111111111111111111111111111" + a[i]; };
test("five a day per person, also when they come at once; one address block can't take the house", async () => {
  const store = mem(), load = async () => past, at = (ip, i) => F.make({ ...entry, coin: coinN(i) }, req(ip), { store, load, now: NOW });
  const good = [...Array(57).keys()].filter((i) => !B.parseEntry({ ...entry, coin: coinN(i) }).error); assert.ok(good.length > 30);
  const r = await Promise.allSettled(good.slice(0, 6).map((i) => at("5.5.5.5", i))); assert.equal(r.filter((x) => x.status === "fulfilled").length, 5);
  let n = 0; for (let k = 0; k < 30; k++) n += (await at(`2001:db8:1:${k.toString(16)}::1`, good[k]).then(() => 1, () => 0)); assert.equal(n, F.PER_NET);
});
test("a missing last hour is waited for, then taken as quiet; a jump too big is said so", () => {
  const m = B.newMatch(entry, past, [], NOW, ID), short = { ...later, candles: later.candles.filter((c) => c.t < m.end - 5 * H) };
  assert.equal(B.judge(m, short, (m.end + 600) * 1000), null); assert.equal(B.judge(m, short, (m.end + 7300) * 1000).result.hours, 19);
  assert.match(B.judge(m, { ...later, candles: later.candles.map((c) => (c.t === m.start + H ? { ...c, h: c.h * 1e12 } : c)) }, (m.end + 600) * 1000).void, /jumped too far/);
});
test("a width the pool can't do is refused before anything is locked", () => { const p = { ...past, facts: { ...facts, binStep: 4 } }; assert.match(B.newMatch({ ...entry, width: 30 }, p, [], NOW, ID).error, /widest shape is 4\.7%/); });
test("a hidden player or match shows as Player; the name constructor is a player like any other", async () => {
  const h = new Set(["badguy", ID]); assert.equal(B.shown("Bad Guy", "", h), "Player"); assert.equal(B.shown("Moe", ID, h), "Player"); assert.equal(B.shown("Moe", "x", h), "Moe");
  const store = mem(); await store.setJSON("board", B.addResult(null, { ...B.newMatch({ ...entry, name: "Bad Guy" }, past, [], NOW, ID), hive: { kind: "spot", R: 9, by: "Bad Guy" }, result: { winner: "hive", you: {}, hive: {} } })); assert.ok(!JSON.stringify((await F.all({ store, now: NOW, hidden: h })).recent).includes("Bad Guy"));
  const b = B.addResult(null, { ...B.newMatch({ ...entry, name: "constructor" }, past, [], NOW, ID), result: { winner: "you", you: {}, hive: {} } }); assert.deepEqual(B.topPlayers(b), [{ name: "constructor", won: 1, lost: 0, drew: 0 }]);
});
test("the card keeps the Hive's pick secret until the start, and old daily hashes are deleted", async () => {
  const m = B.newMatch(entry, past, [], NOW, ID); assert.match(B.cardOf(m, NOW).cells[1][1], /secret/); assert.ok(!/secret/.test(B.cardOf(m, m.start * 1000).cells[1][1]));
  const store = mem(); await store.setJSON("day:2020-01-01", {}); await tick({ store, load: async () => past, now: NOW }); assert.equal(store.m.size, 0);
});
