// One Deposit when the nodes, the site or Turnkey misbehave: the money audit's sequences (Dec 29 2026) on test/onedeposit-chain.mjs, the
// weekly pick, and nextStep() by itself. node --test test/onedeposit-faults.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { world, MIN, HOUR, DAY, BIG } from "./onedeposit-chain.mjs";
import { cleanPools, nextStep, DAY_MS, KEEP_SOL, WEEK_MS } from "../netlify/lib/onedeposit.mjs";

const on = (name, opt, fn) => test(name, async (t) => { const w = world(opt); try { await fn(w, w.recs[0], t); } finally { w.end(); } });
const st = (w, u) => join(w.dir, "hosted/one", u.k.keeper, "state.json"), read = (f) => JSON.parse(readFileSync(f, "utf8")), pools = (k) => [...new Set(k.pos.map((p) => p.pool))].sort();
const home = (w, u, sol) => { const k = w.of(u); assert.equal(u.last.status, "withdrawn", JSON.stringify(w.show(u))); assert.equal(k.pos.length, 0); assert.ok(k.sol < 1e-5 && k.wsol === 0 && !Object.values(k.coins).some((x) => x > 0), JSON.stringify(w.show(u))); assert.ok(Math.abs(k.home.sol - sol) < 0.01, `${k.home.sol} of ${sol}`); };

on("withdraw: a node that answers with no positions doesn't end it, whatever it says for how long", {}, async (w, u) => {
  await w.start(); w.posView = () => []; const live = w.fail; w.fail = (x) => { if (x === "live") throw new Error("busy"); }; w.ask(u, "withdraw"); await w.run(5);
  assert.equal(u.last.status, "withdrawing"); assert.ok(w.of(u).sol >= KEEP_SOL - 1e-4, "enough stays to pay for the closes"); assert.equal(w.of(u).pos.length, 9);
  w.fail = live; await w.run(30); home(w, u, 6); // (still an empty list: the addresses it knows are enough)
});
on("withdraw: the list is empty and the state file is gone: one empty spell doesn't end it", {}, async (w, u) => {
  await w.start(); rmSync(st(w, u)); w.ask(u, "withdraw"); const until = w.now + 40_000; w.posView = (l) => (w.now < until ? [] : l); await w.run(30); home(w, u, 6);
});
on("withdraw right after an open, on nodes a minute behind", {}, async (w, u) => {
  w.boot(); w.ask(u, "start"); await w.run(1); w.fund(u, 6); while (w.of(u).pos.length < 3) await w.run(1, 1000); const hist = w.of(u).hist;
  w.ask(u, "withdraw"); w.posView = () => { let s = hist[0]; for (const h of hist) if (h.t <= w.now - 60_000) s = h; return s.pos; }; await w.run(3, 1000); w.posView = null; await w.run(30); home(w, u, 6);
});
on("withdraw: positions can't be listed at all: the known ones, the coins and the loose SOL still go home", {}, async (w, u) => {
  await w.start(); w.fund(u, 14); w.setBin(w.poolOf(0), 900); w.fail = (x) => { if (x === "positions") throw new Error("refused"); }; w.ask(u, "withdraw"); await w.run(60);
  const k = w.of(u); assert.equal(u.last.status, "withdrawing"); assert.ok(k.home.sol > 17 && k.home.coins[BIG[0].mint] > 0); assert.ok(Math.abs(k.sol - KEEP_SOL) < 0.001); assert.match(u.last.note, /your positions/); w.fail = () => {}; await w.run(90); assert.equal(u.last.status, "withdrawn"); assert.equal(k.sol < 1e-5, true);
});
on("withdraw: wrapped SOL that wouldn't unwrap is not forgotten", {}, async (w, u) => {
  await w.start(); w.of(u).wsol = 3; let n = 0; w.fail = (x) => { if (x === "unwrap" && n++ < 2) throw new Error("timeout"); }; w.ask(u, "withdraw"); await w.run(1); assert.equal(u.last.status, "withdrawing"); await w.run(20); home(w, u, 9);
});
on("withdraw: SOL that lands just after it ended follows, and a new start isn't confused by it", {}, async (w, u) => {
  await w.start(); w.ask(u, "withdraw"); await w.run(3); home(w, u, 6); assert.equal(read(st(w, u)).putIn, 0); assert.match(read(st(w, u)).cursor, /^s\d+$/, "old deposits aren't counted again"); w.fund(u, 4); await w.run(4); home(w, u, 10);
  await w.run(40); w.fund(u, 1); await w.run(10); assert.equal(w.of(u).sol > 0.9, true, "only watched for half an hour"); w.ask(u, "withdraw"); await w.run(3); home(w, u, 11);
  w.ask(u, "start"); await w.run(1); w.fund(u, 6); await w.run(40); assert.equal(w.of(u).pos.length, 9);
});
on("Turnkey hangs while a wallet is made: the other owner's withdraw is done first, and the loop goes on after two minutes", { owners: 2 }, async (w, a, t) => {
  const b = w.recs[1]; w.boot(); w.ask(a, "start"); await w.run(1); w.fund(a, 6); await w.run(20); w.makeHang = new Promise(() => {}); w.ask(b, "start"); w.ask(a, "withdraw");
  t.mock.timers.enable({ apis: ["setTimeout"] }); const tick = w.one.tick(); for (let i = 0; i < 300; i++) await new Promise((r) => setImmediate(r)); home(w, a, 6);
  t.mock.timers.tick(120_000); await tick; assert.equal(b.last.status, "failed"); assert.match(b.last.note, /took too long/); assert.equal(w.made, 1);
});
on("running: an empty answer moves nothing, so there is never a second wall in a pool nor more than the most", {}, async (w, u) => {
  await w.start(25); const n = w.sends; let c = 0; w.posView = (l) => (c++ < 3 ? [] : l); for (let i = 0; i < 40; i++) { await w.run(1); assert.equal(w.dups(w.of(u)), false); } assert.equal(w.sends, n); assert.ok(w.of(u).pos.reduce((t, p) => t + p.y, 0) <= 10.001);
  const v = world(); try { v.boot(); const [x] = v.recs; v.ask(x, "start"); await v.run(1); v.fund(x, 10); while (v.of(x).pos.length < 3) await v.run(1); let d = 0; v.posView = (l) => (d++ < 1 ? [] : l); for (let i = 0; i < 40; i++) { await v.run(1); assert.equal(v.dups(v.of(x)), false); } assert.equal(v.of(x).pos.length, 9); } finally { v.end(); }
});
on("every position's address is on disk before its open is sent", {}, async (w, u) => {
  w.fail = (x, tx) => { if (x === "send" && tx.open) assert.ok(read(st(w, u)).ids[tx.id], "saved first"); }; await w.start(); assert.equal(w.of(u).pos.length, 9); assert.equal(Object.keys(read(st(w, u)).ids).length, 9);
});
on("a price that comes back between the look and the close: the wall stays, nothing counts as failed", {}, async (w, u) => {
  await w.start(); w.now += 2 * DAY; const p = w.poolOf(0); w.setBin(p, 1040); let hit = false; w.fail = (x, pool) => { if (x === "closeTxs" && pool === p && !hit) { hit = true; w.setBin(p, 990); } }; await w.run(20);
  assert.ok(hit); assert.equal(w.of(u).closedWithCoin, 0); assert.equal(w.of(u).pos.filter((x) => x.pool === p).length, 3); assert.deepEqual(read(st(w, u)).tries[`close ${p}`] ?? [], []);
});
on("requests: a withdraw signed on a slow clock still runs after a long outage; a lost record never leads to a second wallet", {}, async (w, u) => {
  await w.start(); const f = join(w.dir, "hosted/one", `${u.o}.json`), rec = read(f); w.ask(u, "withdraw"); writeFileSync(f, JSON.stringify({ ...rec, handled: w.now + 5 * MIN })); w.now += 3 * HOUR; await w.run(3); home(w, u, 6);
  const v = world(); try { await v.start(); const [x] = v.recs, k = v.of(x); v.ask(x, "start"); rmSync(join(v.dir, "hosted"), { recursive: true }); let n = 0; v.fail = (y) => { if (y === "positions" && !n++) throw new Error("x"); }; const old = v.made; v.boot(); await v.run(8); assert.equal(v.made, old); assert.equal(v.of(x), k); } finally { v.end(); }
});
test("nodes up to ten seconds behind, crashes, lost and late sends: nothing left behind, no second wall, no wall closed with coin in it", async () => {
  const rng = (s) => () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (const seed of [7, 11, 16, 30, 75]) {
    const r = rng(seed * 7919), w = world({ owners: 1 + (seed % 2), rnd: r }); try {
      w.boot(); const dep = w.recs.map(() => 2 + r() * (seed % 5 ? 8 : 20)); for (const u of w.recs) w.ask(u, "start"); await w.run(1); w.recs.forEach((u, i) => w.fund(u, dep[i])); w.lag = 10_000;
      w.landProb = (x) => { const v = x(); return v < 0.75 ? "ok" : v < 0.82 ? "late" : v < 0.88 ? "lost" : v < 0.95 ? "rawTimeoutLate" : "preflight"; }; w.fail = (x) => { if (["send", "after", "lamports"].includes(x) && r() < 0.02) { w.gen++; throw new Error("DEAD"); } };
      const go = async () => { const g = w.gen; await w.run(1, 20e3 + r() * 4 * MIN); if (w.gen !== g || r() < 0.01) w.boot(); };
      for (let i = 0; i < 250; i++) { if (r() < 0.2) for (const p of w.POOLS) w.setBin(p.pool, Math.max(850, Math.min(1200, w.bin[p.pool] + Math.round((r() - 0.48) * 14)))); if (r() < 0.02) { w.now += 6 * HOUR; w.recs.forEach((u) => w.snap(w.of(u))); } if (r() < 0.02) w.scores = w.scores.map(() => r() * 6 - 2); await go(); for (const u of w.recs) assert.equal(w.dups(w.of(u)), false, `seed ${seed}`); }
      for (const u of w.recs) assert.equal(w.of(u).closedWithCoin, 0, `seed ${seed}`);
      for (const u of w.recs) w.ask(u, "withdraw"); for (let i = 0; i < 600 && !w.recs.every((u) => u.last?.status === "withdrawn"); i++) await go(); w.fail = () => {}; w.landProb = null; await w.run(3);
      for (const u of w.recs) { const k = w.of(u); assert.equal(u.last.status, "withdrawn"); assert.ok(!k.pos.length && k.sol < 1e-5 && !Object.values(k.coins).some((a) => a > 1e-9), `seed ${seed} ${JSON.stringify(w.show(u))}`); }
    } finally { w.end(); }
  }
});

// ---- the weekly pick ----
on("a pick is once a week: a coin that turns good in between waits, then gets its wall", { scores: [5, 4, -1, -1, -1] }, async (w, u) => {
  await w.start(); assert.deepEqual(pools(w.of(u)), [w.poolOf(0), w.poolOf(1)].sort()); assert.match(u.last.note, /weekly look/); w.scores = [5, 4, 3, -1, -1]; const n = w.sends; await w.run(24 * 6, HOUR); await w.run(20); assert.equal(w.sends, n);
  await w.run(24, HOUR); await w.run(20); assert.deepEqual(pools(w.of(u)), [0, 1, 2].map(w.poolOf).sort());
});
on("new SOL starts a pick at once; dust doesn't; with three walls open it waits and the page says so", { scores: [5, 4, -1, -1, -1] }, async (w, u) => {
  await w.start(); w.scores = [5, 4, 3, -1, -1]; const n = w.sends; w.fund(u, 0.05); await w.run(20); assert.equal(w.sends, n); w.fund(u, 1); await w.run(20); assert.equal(w.of(u).pos.length, 9);
  w.fund(u, 3); const m = w.sends; await w.run(20); assert.equal(w.sends, m); assert.match(u.last.note, /new SOL waits until a wall moves or frees up/);
});
on("a pick stays open for what had to wait, but a day at most", { scores: [5, 4, 3, -1, -1] }, async (w, u) => {
  let bad = true; w.fail = (x, p) => { if (x === "openTxs" && p === w.poolOf(1) && bad) throw new Error("busy"); }; await w.start(); assert.equal(w.of(u).pos.length, 6); assert.ok(read(st(w, u)).pickedAt > 0, "three tries, then it's over");
  const v = world({ scores: [5, 4, 3, -1, -1] }); try { const p = v.poolOf(2); let hold = true; v.fail = (x) => { if (x === "bins") v.bin[p] = hold ? 1000 + 15 * (Math.floor(v.now / MIN) % 2) : 1000; };
    await v.start(); const [x] = v.recs; assert.equal(v.of(x).pos.length, 6); assert.ok(read(st(v, x)).pickFrom > 0); await v.run(12, HOUR); hold = false; await v.run(20); assert.equal(v.of(x).pos.length, 9, "it was tried again"); } finally { v.end(); }
  const y = world({ scores: [5, 4, 3, -1, -1] }); try { const p = y.poolOf(2); let hold = true; y.fail = (x) => { if (x === "bins") y.bin[p] = hold ? 1000 + 15 * (Math.floor(y.now / MIN) % 2) : 1000; };
    await y.start(); const [x] = y.recs; for (let i = 0; i < 26; i++) { y.now += HOUR; await y.run(4); } assert.equal(read(st(y, x)).pickFrom, 0); hold = false; await y.run(40); assert.equal(y.of(x).pos.length, 6, "over: the next one is in a week"); } finally { y.end(); }
});
on("cards without a score don't count as ranked: the weekly look closes nothing for it", {}, async (w, u) => {
  await w.start(); await w.run(24 * 7, HOUR); w.scores = [undefined, undefined, undefined, undefined, undefined]; const n = w.sends; await w.run(70); assert.equal(w.sends, n); assert.equal(w.of(u).pos.length, 9);
});
test("nextStep: opens and closes only in a pick, moves any time", () => {
  const now = 1.8e12, b = (m) => ({ pool: m, mint: m, bins: 60, score: 1 }), wall = (m, o = {}) => ({ pool: m, mint: m, sol: 1.5, coin: true, aboveBins: -5, abovePct: -1, movedAt: 0, ...o }), at = (o) => nextStep({ now, free: 1.5, walls: [wall("A"), wall("B")], best: [b("C")], rankOk: true, pickedAt: now - 2 * DAY_MS, ...o });
  assert.equal(at(), null); assert.equal(at({ pickedAt: 0 }).do, "open"); assert.equal(at({ pickedAt: now - WEEK_MS }).pool, "C"); assert.equal(at({ pickedAt: 0, rankOk: false }), null); assert.deepEqual(at({ pickedAt: 0, free: 0.1 }), { pick: true, do: null });
  const idle = wall("A", { coin: false, aboveBins: 12, abovePct: 6 }); assert.equal(at({ walls: [idle, wall("B")], depthOf: () => 60 }).do, "move"); assert.deepEqual(at({ walls: [idle, wall("B")], pickedAt: 0 }), { do: "close", pool: "A" });
});
test("a coin taken off the list later: no new wallet with it, but one made with it can be read", () => {
  const x = [{ pool: BIG[0].mint, mint: BIG[1].mint }, { pool: BIG[2].mint, mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe" }]; assert.equal(cleanPools(x), null); assert.equal(cleanPools(x, { any: true }).length, 2); assert.equal(cleanPools([{ pool: "x", mint: "y" }], { any: true }), null);
});
