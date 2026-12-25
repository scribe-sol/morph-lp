// Morph Perps, paper version: a saved position brought up to date, what may be opened, what is kept, and the server's side.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as E from "../netlify/lib/perps-engine.mjs";
import * as P from "../netlify/lib/perps.mjs";

// the server reads a made-up pool: everything else in it is the real code
const blobs = new Map(); let pool = null, web = () => null;
registerHooks({
  resolve: (s, c, next) => s === "@netlify/blobs" ? { url: "test:blobs", shortCircuit: true } : s === "./dlmm.mjs" && c.parentURL?.endsWith("/perps-read.mjs") ? { url: "test:dlmm", shortCircuit: true } : next(s, c),
  load: (u, c, next) => u === "test:blobs" ? { format: "module", shortCircuit: true, source: "export const getStore = () => globalThis.__store;" }
    : u === "test:dlmm" ? { format: "module", shortCircuit: true, source: `export * from ${JSON.stringify(new URL("../netlify/lib/dlmm.mjs", import.meta.url).href)}; export const loadPool = (p) => globalThis.__pool(p);` } : next(u, c),
});
globalThis.__store = { async get(k) { return blobs.has(k) ? JSON.parse(blobs.get(k).v) : null; }, async getWithMetadata(k) { const x = blobs.get(k); return x ? { data: JSON.parse(x.v), etag: x.e } : null; },
  async setJSON(k, v, o = {}) { const x = blobs.get(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.e !== o.onlyIfMatch)) return { modified: false }; blobs.set(k, { v: JSON.stringify(v), e: `${Math.random()}` }); return { modified: true }; } };
globalThis.__pool = (p) => pool(p);
const realFetch = globalThis.fetch; globalThis.fetch = async (u) => { const j = await web(new URL(u)); return new Response(JSON.stringify(j ?? {}), { status: j ? 200 : 503 }); }; after(() => { globalThis.fetch = realFetch; });
process.env.MORPH_PERPS_OPEN = "1";
const R = await import("../netlify/lib/perps-read.mjs"), { default: api } = await import("../netlify/functions/perps.mjs");

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e * Math.max(1, Math.abs(b)), `${a} vs ${b}`);
const COIN = Keypair.generate().publicKey.toBase58(), POOL = Keypair.generate().publicKey.toBase58(), T0 = Date.UTC(2026, 11, 20, 12, 2, 30), H = 3600e3;
const closes = Array.from({ length: 144 }, (_, i) => 1e-6 * Math.exp(0.011 * (i % 2))); // moves about 7.6% a day
const reading = (o = {}) => { const step = 0.01, unit = 1e-3, active = Math.round(Math.log((o.price ?? 1e-6) / unit) / Math.log(1 + step)), lo = -760; return { pool: POOL, coin: COIN, symbol: "OWL", name: "Night Owl", at: T0, step, active, unit, price: unit * (1 + step) ** active, fee: 0.002, protocolFee: 0.1, lpFeesDay: 24, lpPerVol: 0.0018, solUsd: 200, ageDays: 30, lo, depth: Array(140).fill(40), locked: [], closes, blocked: [], ...o, }; };
const bin = (r, k) => r.unit * (1 + r.step) ** k;
/** 5-minute candles from T0's slot: price(t) at each slot's end, vol SOL each. */
const candles = (hours, price, vol = 50, from = T0) => { const out = []; let o = price(0); for (let s = Math.floor(from / P.SLOT) * P.SLOT, i = 0; s < from + hours * H; s += P.SLOT, i++) { const c = price((s + P.SLOT - from) / H); out.push({ t: s / 1000, o, h: Math.max(o, c), l: Math.min(o, c), c, v: vol }); o = c; } return out; };
const opened = (r = reading(), side = "short", o = {}) => { const x = P.plan(r, side, o); assert.deepEqual(x.why, []); return P.openAt(r, x.q); };

test("the plan is the engine's own quote, with sensible blanks filled in", () => {
  const r = reading(), x = P.plan(r, "short"), q = E.quote(P.poolOf(r), { side: "short", size: x.q.size, budget: x.q.budget, width: x.width, hours: 24 });
  assert.deepEqual(x.q, q); near(x.width, E.typicalWidth("short", closes, 30, 24)); assert.equal(q.size, 5);
  assert.ok(q.budget >= q.perHour * 24 && q.budget < q.perHour * 24 + 0.0011, "a day of rent"); near(q.maxLoss, q.budget);
  const m = P.needed(r, q), pay = (f) => E.settle({ side: "short", legs: q.legs }, P.poolOf(r, { price: r.price * (1 - f), legs: q.legs })).profit; assert.ok(pay(m) >= q.budget && pay(m - 0.011) < q.budget, "how far it has to fall counts the cost of closing"); assert.ok(m > 1 - q.breakEven / r.price - 0.011);
  const l = P.plan(r, "long").q, up = P.needed(r, l); assert.ok(up > 0 && P.payoffAt(r, l.legs, "long", r.price * (1 + up)) >= l.budget);
});
test("rent and value after hours away are the engine's, step by step", () => {
  const r = reading(), p = opened(r), cs = candles(6, (h) => 1e-6 * (1 - 0.02 * h)), now = { ...r, at: T0 + 5 * H + 77e3 }; Object.assign(now, reading({ price: 0.9e-6 }), { at: now.at });
  const x = P.catchUp(p, now, cs); assert.equal(x.end, null); assert.equal(x.missing, 0); assert.equal(x.pos.meteredAt, now.at);
  let pos = p.pos, last = pos.entry; for (const c of cs) { const s = c.t * 1000, a = Math.max(s, T0), b = Math.min(s + P.SLOT, now.at); if (b <= a) continue; pos = E.accrue(pos, { fees: (c.v * r.lpPerVol * (b - a)) / (Math.min(s + P.SLOT, now.at) - s), lo: Math.min(last, c.l), hi: Math.max(last, c.h), now: b }, P.poolOf(now)); last = c.c; }
  near(x.pos.rent, pos.rent); assert.ok(pos.rent > 0);
  const v = P.worth(x, now), e = E.value(pos, P.poolOf(now, { legs: pos.legs })); assert.deepEqual(v, e); const c = P.closeNow(x, now); near(c.pnl, v.pnl); near(c.traderGets, v.payoff + v.rentLeft); assert.equal(c.reason, "closed");
});
test("days away: it ended when it ended, whatever day the person comes back, at the worst price of those 5 minutes", () => {
  const r = reading(), p = opened(r), cs = candles(400, (h) => 1e-6 * (1 - 0.1 * Math.min(1, h / 12)) * (h > 30 ? 3 : 1), 5);
  const a = P.catchUp(p, { ...r, at: T0 + 24.2 * H }, cs), b = P.catchUp(p, { ...r, at: T0 + 300 * H }, cs); assert.deepEqual(a.end, b.end); assert.equal(a.end.reason, "time limit"); assert.equal(a.end.at, p.pos.until);
  const c = cs.find((x) => (x.t + 300) * 1000 >= p.pos.until); assert.equal(a.end.price, c.h, "a short closes at the highest price of the 5 minutes");
  // rent running out: ends inside the first slot that uses up the budget, and never takes more than the budget
  const busy = candles(400, (h) => 1e-6 * (1 - 0.01 * Math.min(4, h)), 5e4), e = P.catchUp(p, { ...r, at: T0 + 99 * H }, busy).end; assert.equal(e.reason, "rent ran out"); near(e.rent, p.pos.budget); assert.ok(e.at < p.pos.until); assert.ok(e.pnl >= -p.pos.budget);
  // a long takes the lowest price
  const l = opened(r, "long"), le = P.catchUp(l, { ...r, at: T0 + 25 * H }, cs).end; assert.equal(le.price, c.l);
});
test("a hole in the price history: charged at the usual pace, said, and never priced", () => {
  const r = reading(), p = opened(r), all = candles(30, () => 0.97e-6, 0), at = { ...reading({ price: 0.97e-6 }), at: T0 + 10 * H };
  const quiet = P.catchUp(p, at, all); assert.equal(quiet.missing, 0); near(quiet.pos.rent, (E.RULES.minRentDay * p.pos.size * 10) / 24, 1e-6); // no trading: only the floor
  const holes = P.catchUp(p, at, all.filter((c) => c.t * 1000 < T0 + 2 * H || c.t * 1000 > T0 + 5 * H)); assert.ok(Math.abs(holes.missing - 3 * H) <= P.SLOT); assert.ok(holes.pos.rent > quiet.pos.rent * 2);
  // it ends inside the hole: the worse of the two prices known around it
  const q = P.openAt(r, P.plan(r, "short", { hours: 3 }).q), jump = [...candles(1, () => 0.95e-6), ...candles(9, (h) => (h < 4 ? 0 : 0.99e-6)).filter((c) => c.t * 1000 >= T0 + 5 * H)], end = P.catchUp(q, at, jump).end; assert.equal(end.price, 0.99e-6); assert.ok(end.pnl >= -q.pos.budget);
  const none = P.catchUp(p, { ...at, at: T0 + 30 * H }, []); assert.ok(none.end && none.missing >= 23 * H && none.end.pnl >= -p.pos.budget && Number.isFinite(none.end.pnl));
});
test("thin, dead or barred pools can't be opened, and say why; a pool that dies later pays nothing it can't", () => {
  const why = (o, side = "short") => P.plan(reading(o), side).why.join(" ");
  assert.match(why({ depth: Array(140).fill(1) }), /too thin: 2\d SOL near the price.*needs 50/); assert.match(why({ ageDays: 1 }), /too new\. It has to be 3 days old/); assert.match(why({ depth: Array(140).fill(0) }), /^This pool is too thin: 0 SOL[^.]*\.$/, "one reason, once"); assert.match(why({ closes: [] }), /price history/); assert.match(why({ blocked: ["Someone can freeze it."] }), /freeze/);
  assert.match(why({ locked: Array(140).fill(40) }), /too little liquidity/, "locked liquidity is never rented"); const half = P.plan(reading({ locked: Array(140).fill(38) }), "short"); assert.ok(half.q.maxSize <= 0.0501 * half.q.legs.length * 40, "only what isn't locked");
  const own = P.plan(reading(), "short").q; assert.ok(P.plan(reading(), "short", {}, own.legs).q.maxSize < own.maxSize, "what I rent already counts toward the limit");
  for (const o of [{ size: 1e9 }, { size: 0.5 }, { size: NaN }, { size: -3 }, { budget: 1e-9 }, { budget: NaN }, { hours: 100 }, { hours: 0 }, { hours: NaN }, { width: 5 }, { width: 0 }, { width: NaN }]) { const x = P.plan(reading(), "long", o); assert.ok(x.why.length && !/undefined|NaN/.test(x.why.join()), JSON.stringify(o)); }
  const p = opened(), dead = { ...reading({ price: 0.8e-6 }), depth: Array(140).fill(0), at: T0 + 2 * H }, x = P.catchUp(p, dead, candles(3, () => 0.8e-6)); near(P.worth(x, dead).payoff, 0); assert.ok(P.closeNow(x, dead).pnl >= -p.pos.budget);
});
test("when the person comes back changes nothing: fees, SOL price, swap fee and depth are the opening's", () => {
  for (const [side, path] of [["short", (h) => 1e-6 * (1 - 0.02 * Math.min(h, 10))], ["long", (h) => 1e-6 * (1 + 0.05 * Math.min(h, 20))], ["short", () => 1e-6]]) for (const vol of [20, 900]) {
    const p = opened(reading(), side), cs = candles(400, path, vol), ends = [
      {}, { lpPerVol: 0.0036, lpFeesDay: 1 }, { fee: 0.05, protocolFee: 0.2 }, { depth: Array(140).fill(0) }, { depth: Array(300).fill(4000), lo: -900 }, { solUsd: 50 }, { price: 1.4e-6, closes: [1.3e-6] },
    ].map((o, i) => P.catchUp(p, { ...reading(), ...o, at: T0 + (26 + 40 * i) * H }, o.solUsd ? cs.map((c) => ({ ...c, v: c.v * 4 })) : cs).end); // (volume in SOL is made from dollars at the price of the day it's read)
    for (const e of ends) { near(e.pnl, ends[0].pnl); near(e.rent, ends[0].rent); assert.equal(e.at, ends[0].at); assert.equal(e.price, ends[0].price); }
  }
  // looked at in the very minutes it ends in: not final until all of it is in, and then the same
  const p = opened(), cs = candles(30, (h) => 1e-6 * (1 - 0.01 * h)), slot = Math.floor(p.pos.until / 300e3) * 300e3, cut = (at) => cs.filter((c) => c.t * 1000 < at), see = (at) => P.catchUp(p, { ...reading({ price: 0.77e-6 }), at }, cut(at));
  const early = see(p.pos.until + 1000); assert.ok(early.ending && early.end === null); assert.ok(Number.isFinite(P.worth(early, reading()).pnl)); assert.deepEqual(see(slot + 360e3 + 1).end, see(slot + 90 * H).end);
  const late = (at) => P.catchUp(p, { ...reading({ price: 0.77e-6 }), at }, cs.filter((c) => c.t * 1000 < slot)); assert.ok(late(slot + 20 * 60e3).ending, "a late candle is waited for"); assert.ok(late(slot + 40 * 60e3).end, "but not for ever");
});
test("a long far past what was read at the opening is still paid, a short in an emptied pool never more than its size", () => {
  const p = opened(reading(), "long"), e = P.catchUp(p, { ...reading(), at: T0 + 30 * H }, candles(30, (h) => 1e-6 * (1 + h / 8))).end, x = P.catchUp(p, { ...reading(), at: T0 + 30 * H }, candles(30, (h) => 1e-6 * (1 + h / 40))).end; assert.ok(e.pnl > 2 * x.pnl && x.pnl > 0, `${e.pnl} ${x.pnl}`);
});
test("prices that don't agree (a pool the wrong way up) stop everything", () => {
  const r = reading(), up = closes.map((c) => 1 / c); assert.match(P.plan(reading({ closes: up }), "short").why[0], /don't agree/); assert.deepEqual(P.plan(reading({ closes: closes.map((c) => c * 2.9) }), "short").why, []); assert.match(P.plan(reading({ closes: closes.map((c) => c * 3.1) }), "short").why[0], /don't agree/);
  const p = opened(), turned = candles(30, () => 1e-6).map((c) => ({ ...c, o: 1 / c.o, h: 1 / c.l, l: 1 / c.h, c: 1 / c.c })); assert.throws(() => P.catchUp(p, { ...r, at: T0 + 30 * H }, turned), /Nothing was changed/); assert.throws(() => P.catchUp(p, { ...r, closes: up, at: T0 + H }, candles(2, () => 1e-6)), /Nothing was changed/);
});
test("a position left over 60 days closes on its own as a full loss, and only that one", () => {
  const p = opened(), q = opened(); q.id = "other"; let s = P.addOpen(P.addOpen(P.fresh(), p), q); s = P.addClosed(s, p.id, P.tooOld(p)); near(s.balance, 10 - 2 * p.pos.budget); near(s.result, -p.pos.budget); assert.deepEqual([s.open.length, s.closed[0].reason, s.trades, s.won], [1, "too old", 1, 0]); assert.equal(P.load(JSON.stringify(s)).closed.length, 1);
});
test("a coin going to nothing: the long loses its budget and no more, the short wins at most its size", () => {
  const crash = (h) => Math.max(1e-12, 1e-6 * Math.exp(-h)), cs = candles(30, crash, 500);
  for (const side of ["long", "short"]) { const p = opened(reading(), side), end = P.catchUp(p, { ...reading({ price: 0.5e-6 }), at: T0 + 30 * H }, cs).end; assert.ok(end.pnl >= -p.pos.budget && end.pnl <= p.pos.size, `${side} ${end.pnl}`); assert.ok(side === "short" ? end.pnl > 0 : end.pnl < 0, `${side} ${end.pnl}`); }
});
test("the balance: opens, closes and starting over add up; a second tab can't close twice", () => {
  let s = P.fresh(); const p = opened(); s = P.addOpen(s, p); near(s.balance, 10 - p.pos.budget);
  const x = P.catchUp(p, { ...reading(), at: T0 + H }, candles(2, () => 1e-6)), end = P.closeNow(x, reading()); const t = P.addClosed(s, p.id, { ...x, end });
  near(t.balance, 10 + end.pnl); near(t.result, end.pnl); assert.equal(t.trades, 1); assert.equal(t.open.length, 0); assert.deepEqual(P.addClosed(t, p.id, { ...x, end }), t);
  assert.throws(() => P.addOpen({ ...s, balance: 0.001 }, p), /pretend SOL left/); let many = { ...P.fresh(), balance: 1e6 }; for (let i = 0; i < 10; i++) many = P.addOpen(many, { ...p, id: `${i}` }); assert.throws(() => P.addOpen(many, p), /10 positions/);
  assert.deepEqual(P.load(JSON.stringify(t)), JSON.parse(JSON.stringify(t)), "comes back as it was saved"); assert.deepEqual(P.load(JSON.stringify(s)).open[0].pos, JSON.parse(JSON.stringify(p.pos)));
  assert.ok(JSON.stringify(p).length < 60e3, "small enough to keep ten");
});
test("tampered storage: odd entries are dropped, nothing throws, names are only text", () => {
  for (const raw of [null, "", "{", "[]", "1", '"x"', "{}", '{"v":1}', '{"v":2,"balance":1}', '{"v":1,"balance":-5,"trades":0,"won":0,"result":0}', '{"v":1,"balance":1e999,"trades":0,"won":0,"result":0}']) assert.deepEqual(P.load(raw), P.fresh(), String(raw));
  const s = P.addOpen(P.fresh(), opened()), p = JSON.parse(JSON.stringify(s.open[0])), put = (f) => { const c = structuredClone(p); f(c); return P.load(JSON.stringify({ ...s, open: [c] })).open.length; }; assert.equal(put(() => {}), 1);
  for (const f of [(c) => { c.coin = "<img src=x>"; }, (c) => { c.pool = 5; }, (c) => { c.pos.budget = "9"; }, (c) => { c.pos.budget = -1; }, (c) => { c.pos.rent = -5; }, (c) => { c.pos.side = "up"; }, (c) => { c.pos.legs = []; }, (c) => { c.pos.legs[0].p = 0; }, (c) => { c.pos.legs[0].k = 1.5; }, (c) => { c.pos.until = c.pos.openedAt + 1e12; }, (c) => { c.pos.meteredAt += 1; }, (c) => { c.pos = null; }, (c) => { delete c.was; }, (c) => { c.was.depth = Array(1e4).fill(1); }, (c) => { c.was.depth[0] = null; }, (c) => { delete c.was.solUsd; }, (c) => { c.was.lpPerVol = -1; }, (c) => { c.was.fee = 1; }]) assert.equal(put(f), 0, String(f));
  const c = { coin: COIN, pool: POOL, side: "short", size: 5, budget: 1, entry: 1, openedAt: 1, closedAt: 2, price: 1, rent: 1, missing: 0, pnl: -1, id: "a", symbol: "\u202e<b>x".repeat(9), name: 7, reason: {} }, load = (x) => P.load(JSON.stringify({ ...P.fresh(), closed: [x, null, 5] })).closed;
  assert.equal(load(c)[0].symbol.length, 20); assert.ok(!/\u202e/.test(load(c)[0].symbol)); assert.equal(load(c)[0].name, ""); assert.equal(load(c)[0].reason, ""); assert.equal(load({ ...c, pnl: -2 }).length, 0, "no loss beyond the budget");
});

// ---- the server
const rq = createRequire(import.meta.url), { createProgram } = rq("@meteora-ag/dlmm"), { BorshAccountsCoder } = rq("@coral-xyz/anchor"), { Connection } = rq("@solana/web3.js"), LB = createProgram(new Connection("http://localhost:1")), coder = new BorshAccountsCoder(LB.idl), SOL = "So11111111111111111111111111111111111111112";
const blank = (name, size) => { const d = Buffer.alloc(size); Buffer.from(coder.accountLayouts.get(name).discriminator).copy(d); return coder.decode(name, d); }, encode = (name, o) => { const x = coder.accountLayouts.get(name), b = Buffer.alloc(20000), n = x.layout.encode(o, b); return Buffer.concat([Buffer.from(x.discriminator), b.subarray(0, n)]); };
const mint = (info = {}) => ({ data: { parsed: { type: "mint", info: { mintAuthority: null, freezeAuthority: null, supply: "1", decimals: 6, ...info } } } });
const BN = rq("bn.js"), bins = (lo, hi, y = 40e9) => Array.from({ length: hi - lo + 1 }, (_, i) => ({ binId: lo + i, xAmount: new BN(0), yAmount: new BN(String(y)), supply: new BN(1000) }));
/** A made-up pool. solIsX: SOL is the first token. locks: { owner, lower, shares } positions owned by an Evolving Lock. */
const fake = ({ solIsX = false, id = -694, info, locks = [], program = LB } = {}) => {
  const conn = { getParsedAccountInfo: async () => ({ value: mint(info) }), getProgramAccounts: async (p, { filters }) => String(p) === String(LB.programId) ? locks.filter((l) => filters[2].memcmp.bytes === l.owner).map((l) => { const x = blank("positionV2", 20000); x.lbPair = new PublicKey(POOL); x.owner = new PublicKey(l.owner); x.lowerBinId = l.lower; x.upperBinId = l.lower + l.shares.length - 1; l.shares.forEach((s, i) => { x.liquidityShares[i] = new BN(s); }); return { pubkey: Keypair.generate().publicKey, account: { data: encode("positionV2", x), owner: LB.programId } }; }) : filters[0].memcmp.offset === 0 && filters[1].memcmp.offset === 72 ? locks.map((l) => ({ pubkey: new PublicKey(l.owner) })) : [] };
  const asked = []; return { asked, conn, dlmm: { lbPair: { activeId: id, binStep: 100, parameters: { protocolShare: 1000 } }, program, tokenX: { mint: { decimals: solIsX ? 9 : 6 } }, tokenY: { mint: { decimals: solIsX ? 6 : 9 } }, getDynamicFee: () => 1.4, getBinsBetweenLowerAndUpperBound: async (a, b) => { asked.push([a, b]); return { bins: bins(a, b, solIsX ? 40e9 * 1e6 : 40e9) }; } } };
};
const row = (solIsX = false, o = {}) => { const s = { address: SOL, symbol: "SOL", price: 200 }, c = { address: COIN, symbol: "O<W>L\u202e", name: '"><script>alert(1)</script>', price: 0.0002 }; return { address: POOL, name: "x", token_x: solIsX ? s : c, token_y: solIsX ? c : s, tvl: 1e6, pool_config: { bin_step: 100, base_fee_pct: 1 }, fees: { "24h": 5000 }, protocol_fees: { "24h": 500 }, volume: { "24h": 500000 }, created_at: Math.floor(Date.now() / 1000) - 30 * 86400, ...o }; };
const site = (r, bars = () => []) => (u) => u.pathname.endsWith("/ohlcv") ? { data: bars(u.searchParams.get("timeframe"), Number(u.searchParams.get("start_time")), Number(u.searchParams.get("end_time"))) } : u.pathname.endsWith(`/pools/${POOL}`) ? r : u.pathname.endsWith("/pools") ? { data: [r] } : null;
const bars = (tf, a, b) => { const w = tf === "5m" ? 300 : 1800, out = []; for (let t = Math.ceil(a / w) * w; t < b; t += w) out.push({ timestamp: t, open: 1e-6, high: 1.01e-6, low: 0.99e-6, close: 1e-6 * (1 + 0.01 * ((t / w) % 2)), volume: 2000 }); return out; };
const get = async (q = "", ip = `${Math.random()}`) => { R.forget(); const r = await api(new Request(`https://x/api/perps${q}`, { headers: { "x-nf-client-connection-ip": ip } })); return { status: r.status, headers: r.headers, ...(await r.json()) }; }, post = async (b, ip = `${Math.random()}`) => { const r = await api(new Request("https://x/api/perps", { method: "POST", headers: { "x-nf-client-connection-ip": ip }, body: typeof b === "string" ? b : JSON.stringify(b) })); return r.status; };

test("a pool either way round reads the same: ids count up with the coin's price, depth in SOL, fees in SOL", async () => {
  web = site(row(), bars); let f = fake(); pool = async () => f; const a = (await get(`?coin=${COIN}`)).reading;
  near(a.price, 1e-3 * 1.01 ** -694); assert.equal(a.active, -694); near(a.depth[a.active - a.lo], 40); near(a.lpFeesDay, 4500 / 200); near(a.lpPerVol, 0.009); near(a.fee, 0.014); near(a.protocolFee, 0.1); assert.ok(a.ageDays > 29.9 && a.closes.length >= 143);
  assert.deepEqual(P.plan(a, "short").why, []); assert.ok(a.lo + a.depth.length - 1 - a.active >= 47 && a.active - a.lo >= 80, "read past the widest range");
  web = site(row(true), (...x) => bars(...x).map((c) => ({ ...c, open: 1 / c.open, close: 1 / c.close, high: 1 / c.low, low: 1 / c.high }))); f = fake({ solIsX: true, id: 694 }); const b = (await get(`?pool=${POOL}`)).reading;
  assert.equal(b.active, -694); near(b.price, a.price); near(b.closes[5], a.closes[5]); near(b.depth[b.active - b.lo + 3], (40e9 * 1e6 / 1e6) * b.unit * 1.01 ** (b.active + 3), 1e-5); assert.deepEqual(f.asked[0], [-(b.lo + b.depth.length - 1), -b.lo]);
});
test("coins with a tax, a freeze key or a delegate are barred, and so is one that can't be read; names come out as text", async () => {
  web = site(row(), bars); const why = async (info) => { pool = async () => fake({ info }); return (await get(`?pool=${POOL}`)).reading; };
  assert.match((await why({ freezeAuthority: COIN })).blocked[0], /freeze/); assert.match((await why({ extensions: [{ extension: "transferFeeConfig", state: { newerTransferFee: { transferFeeBasisPoints: 100 } } }] })).blocked[0], /1% transfer tax/); assert.match((await why({ extensions: [{ extension: "permanentDelegate", state: { delegate: COIN } }] })).blocked[0], /permanent delegate/);
  assert.match(R.coinBlocks(null)[0], /couldn't be read/); const r = await why({}); assert.deepEqual(r.blocked, []); assert.equal(r.symbol, "O<W>L"); assert.equal(P.plan({ ...r, blocked: ["no"] }, "long").q, null);
  pool = async () => { const f = fake(); f.conn.getProgramAccounts = async () => { throw new Error("busy"); }; return f; }; assert.match((await get(`?pool=${POOL}`)).reading.blocked[0], /locked liquidity couldn't be read/, "never guessed to be none");
});
test("liquidity in an Evolving Lock is found, bin by bin, and never rented", async () => {
  web = site(row(), bars); const owner = Keypair.generate().publicKey.toBase58(); pool = async () => fake({ locks: [{ owner, lower: -700, shares: [1000, 250, 0] }] });
  const r = (await get(`?pool=${POOL}`)).reading, at = (k) => r.locked[k - r.lo]; near(at(-700), 40); near(at(-699), 10); near(at(-698), 0);
  assert.match(P.plan(r, "short", { width: 0.1 }).why.join(), /too little liquidity/, "a fully locked bin in the range stops it");
});
test("open positions: all in one request, times rounded to 5 minutes, each one whole or an error, never half", async () => {
  pool = async () => fake(); web = site(row(), bars); const now = Date.now(), since = Math.floor((now - 30 * H) / 300e3) * 300e3, two = Keypair.generate().publicKey.toBase58();
  const r = await get(`?trades=${POOL}:${since + 7}:${since + 24 * H - 9},${POOL}:${now - 90 * 24 * H}:${now - 89 * 24 * H},${two}:${since}:${since + H}`);
  assert.equal(r.status, 200, r.error); const [a, b, c] = r.trades; assert.equal(a.candles.length, 288 + 1); near(a.candles[0].v, 10); assert.deepEqual(b, { old: true }); assert.ok(c.error); assert.deepEqual(Object.keys(r.readings), [POOL]); assert.equal(r.headers.get("netlify-cdn-cache-control"), null);
  web = (u) => (u.pathname.endsWith("/ohlcv") && u.searchParams.get("timeframe") === "5m" && Number(u.searchParams.get("start_time")) * 1000 > now - 3 * 24 * H ? null : site(row(), bars)(u));
  assert.match((await get(`?trades=${POOL}:${now - 6 * H}:${now}`)).trades[0].error, /Nothing was changed/);
  for (const t of [`${now - 100 * H}:${now}`, "abc:def", `${now}:${now - 9e5}`, `${now}`, `${now + 9 * H}:${now + 10 * H}`, `${now}:${now + H}:1`]) assert.equal((await get(`?trades=${POOL}:${t}`)).status, 400, t);
  assert.equal((await get(`?trades=${Array(11).fill(`${POOL}:${now - H}:${now}`)}`)).status, 400);
});
test("one address per answer: anything else is refused before it costs a thing, and readings are shared for 15 seconds", async () => {
  let calls = 0, reads = 0; web = (u) => { calls++; return site(row(), bars)(u); }; pool = async () => { reads++; return fake(); }; blobs.clear(); const now = Date.now();
  for (const q of ["?since=1", "?until=9", "?x=1", "?pool=" + POOL + "&since=1", `?pool=${POOL}&pool=${POOL}`, `?coin=${COIN}&pool=${POOL}`, "?totals=2", "?totals=07", "?totals=", "?t=a&t=b", "?pool=<script>", "?coin=x", "?trades=", "?Pool=" + POOL]) assert.equal((await get(q)).status, 400, q);
  assert.equal(calls + reads, 0);
  const ask = (q, ip) => api(new Request(`https://x/api/perps${q}`, { headers: { "x-nf-client-connection-ip": ip } })), all = await Promise.all(Array.from({ length: 30 }, (_, i) => ask(`?trades=${POOL}:${now - 6 * H - i * 1000}:${now - i}`, `1.1.1.${i}`))); R.forget();
  assert.ok(all.every((r) => r.status === 200)); assert.equal(reads, 1, "30 people, one reading"); assert.ok(calls <= 1 + 3 + 2, `${calls} calls to Meteora`);
  const codes = []; for (let i = 0; i < 65; i++) codes.push((await ask(`?pool=${POOL}`, "8.8.8.8")).status); assert.deepEqual([codes.filter((c) => c === 200).length, codes.at(-1)], [60, 429]);
  const six = []; for (let i = 0; i < 61; i++) six.push((await ask(`?pool=${POOL}`, `2001:db8:1:2:${i}::1`)).status); assert.equal(six.at(-1), 429, "one IPv6 home is one connection");
});
test("at most 8 requests to Meteora at a time", async () => {
  let on = 0, most = 0; const good = site(row(), bars); pool = async () => fake(); web = async (u) => { most = Math.max(most, ++on); await new Promise((ok) => setTimeout(ok, 2)); on--; return good(u); }; const now = Date.now();
  const r = await get(`?trades=${POOL}:${now - 200 * H}:${now - 128 * H},${POOL}:${now - 72 * H}:${now}`); assert.ok(r.trades.every((t) => t.candles?.length > 800)); assert.equal(most, 8);
});
test("the list holds only coins that can be opened now", async () => {
  const good = { pool: POOL, mint: COIN, ageHours: 500, tvlUsd: 1e6, icon: "javascript:alert(1)" }; pool = async () => fake();
  web = (u) => (u.pathname === "/api/discover" ? { solUsd: 200, coins: [good, { ...good, ageHours: 10 }, { ...good, tvlUsd: 5000 }] } : site(row(), bars)(u)); const l = await get(); assert.equal(l.pools.length, 1); assert.equal(l.pools[0].icon, null); assert.deepEqual(l.pools[0].sides, ["long", "short"]);
  pool = async () => fake({ info: { freezeAuthority: COIN } }); assert.equal((await get()).status, 503);
});
test("totals: counted without names, a fixed size whatever is sent", async () => {
  blobs.clear(); web = site(row(), bars); pool = async () => fake(); const e = { event: "open", side: "long", pool: POOL, budget: 0.3 };
  assert.equal(await post({ ...e, wallet: "me", note: "hello" }), 200); assert.equal(await post({ event: "close", side: "long", pool: POOL, budget: 0.3, result: -0.4 }), 200); assert.equal(await post({ event: "close", side: "short", pool: Keypair.generate().publicKey.toBase58(), budget: 3, result: 7 }), 200);
  const [d] = Object.values((await get("?totals=1")).days); assert.deepEqual(d, { opened: 1, closed: 2, budgets: { "0.1 to 0.5": 1 }, results: { "long: lost under half": 1, "short: 5x or more": 1 }, coins: { [POOL]: { "open long": 1, "close long": 1 }, other: { "close short": 1, won: 1 } }, "open long": 1, "close long": 1, "close short": 1 });
  for (const b of ["{", "x".repeat(600), {}, { ...e, side: "up" }, { ...e, event: "x" }, { ...e, budget: 1e9 }, { ...e, budget: "1" === 1 }, { event: "close", side: "long", pool: POOL, budget: 1 }, { event: "close", side: "long", pool: POOL, budget: 1, result: -5 }, { ...e, side: "__proto__" }]) assert.equal(await post(b), 400, JSON.stringify(b).slice(0, 60));
  let day = null; for (let i = 0; i < 3000; i++) day = R.tally(day, { event: i % 2 ? "open" : "close", side: i % 3 ? "long" : "short", pool: `pool${i}`, budget: 0.02 + (i % 50), result: (i % 9) - 1 }, true); assert.ok(JSON.stringify(day).length < 6000); assert.ok(Object.keys(day.coins).length <= 41);
  blobs.clear(); await Promise.all(Array.from({ length: 3 }, () => R.count(globalThis.__store, e, true))); assert.equal(JSON.parse([...blobs.values()][0].v).opened, 3, "three at once are all counted");
  const codes = []; for (let i = 0; i < 25; i++) codes.push(await post(e, "9.9.9.9")); assert.ok(codes.slice(0, 20).every((c) => c === 200) && codes.slice(20).every((c) => c === 429));
});
test("closed: the API says nothing and the build has no word of it; private: one unlisted page more, and nothing else changes", () => {
  const root = new URL("..", import.meta.url).pathname, KEY = "a long enough secret", off = { MORPH_PERPS_OPEN: "", MORPH_PERPS_TEST_KEY: "" };
  const ask = (env, t = "") => execFileSync(process.execPath, ["--input-type=module", "-e", `const { default: f } = await import(${JSON.stringify(new URL("../netlify/functions/perps.mjs", import.meta.url).href)}); const { PERPS_KEY: k } = await import(${JSON.stringify(new URL("../netlify/lib/perpstest.mjs", import.meta.url).href)}); const t = ${JSON.stringify(t)}.replace("KEY", k), out = []; for (const [q, o] of [["", {}], ["coin=x", {}], ["totals=2", {}], ["", { method: "POST", body: "{" }]]) { const r = await f(new Request("https://x/api/perps?" + [q, t].filter(Boolean).join("&"), o)); out.push(r.status + (await r.text())); } console.log(JSON.stringify([k, ...new Set(out)]))`], { env: { ...process.env, ...off, ...env } }).toString().trim().split("\n").at(-1);
  const nothing = ['404{"error":"Not found."}'], answers = (...a) => JSON.parse(ask(...a)); for (const v of ["", "0", "true"]) assert.deepEqual(answers({ MORPH_PERPS_OPEN: v }).slice(1), nothing, v);
  // the private page's key: right, it answers; missing, wrong, empty or doubled, there is nothing here. Too short a secret is no secret
  const [key, ...good] = answers({ MORPH_PERPS_TEST_KEY: KEY }, "t=KEY"); assert.match(key, /^t-[0-9a-f]{24}$/); assert.ok(!good.some((x) => x.startsWith("404")) && good.some((x) => x.startsWith("400"))); assert.ok(!key.includes(KEY));
  for (const t of ["", "t=", "t=x", "t=KEY0", `t=${encodeURIComponent(KEY)}`, "t=x&t=KEY"]) assert.deepEqual(answers({ MORPH_PERPS_TEST_KEY: KEY }, t).slice(1), nothing, t);
  assert.deepEqual(answers({ MORPH_PERPS_TEST_KEY: "short" }, "t=KEY"), ["", ...nothing]); assert.equal(answers({ MORPH_PERPS_TEST_KEY: KEY, MORPH_PERPS_OPEN: "1" })[0], "", "open to everyone: no private page");
  const dir = mkdtempSync(join(tmpdir(), "perps-")); after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ["site", "netlify", "keeper-src", "keeper-evm", "guardian-src", "bond", "results", "src", "package.json", "tsconfig.json"]) if (existsSync(join(root, f))) cpSync(join(root, f), join(dir, f), { recursive: true, filter: (p) => !/\/(dist|dist-functions|target)(\/|$)/.test(p) });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules")); const b = join(dir, "site/build.ts"); writeFileSync(b, readFileSync(b, "utf8").split("const fnOut =")[0]);
  const make = (env) => { const out = execFileSync(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "site/build.ts"], { cwd: dir, env: { ...process.env, ...off, ...env } }).toString(), d = join(dir, "site/dist"); return { out, files: new Map(readdirSync(d).filter((f) => /\.(html|js|css)$/.test(f)).map((f) => [f, readFileSync(join(d, f), "utf8")])) }; };
  const on = make({ MORPH_PERPS_OPEN: "1", MORPH_PERPS_TEST_KEY: KEY }).files; assert.match(on.get("menu.js"), /"\/perps"/); assert.ok(on.get("perps.html") && on.get("perps.js") && !on.has(`${key}.html`));
  const mine = make({ MORPH_PERPS_TEST_KEY: KEY }), closedNow = make({}).files; // (in this order: the private page is also cleaned away)
  assert.ok(!closedNow.has("perps.html") && !closedNow.has("perps.js") && !closedNow.has(`${key}.html`)); for (const [f, t] of closedNow) assert.ok(!/["'(]\/perps|paper perps/i.test(t), f);
  assert.deepEqual([...mine.files.keys()].filter((f) => !closedNow.has(f)).sort(), [`${key}.html`, `${key}.js`]); for (const [f, t] of closedNow) if (f !== "sw.js") assert.equal(mine.files.get(f), t, `${f} is the closed one, byte for byte`);
  assert.ok(!mine.out.includes(key) && !mine.files.get("sw.js").includes(key)); const h = mine.files.get(`${key}.html`); assert.match(h, /name="robots" content="noindex"/); assert.match(h, /name="referrer" content="no-referrer"/); assert.ok(h.includes(`src="/${key}.js?v=`) && !h.includes('"/perps.js'));
});
test("the words on the page: the rules said plainly, nothing promised", () => {
  const t = readFileSync(new URL("../site/perps.html", import.meta.url), "utf8") + readFileSync(new URL("../site/perps.ts", import.meta.url), "utf8");
  for (const x of ["No price can liquidate you. Your position ends when your rent or time runs out.", "The most you can lose is the rent you put in, and you can lose all of it even if you're right about direction.", "In our tests on past prices, 86% of trades lost.", "earn rent in place of trading fees on the part they lend", "PAPER TRADE"]) assert.ok(t.includes(x), x);
  assert.ok(!/free money|the first |\bfirst ever|risk-free|guaranteed|\/arena|connect wallet/i.test(t.replace(/<!--[\s\S]*?-->|\/\/.*$/gm, "")));
});
