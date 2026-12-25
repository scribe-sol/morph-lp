// After graduation: the coin page's liquidity, price and waiting lines (netlify/lib/morphlocked.mjs). The fixture is real program
// state, saved from a run of test/gradbot-e2e.mjs: Meteora's curve, DAMM v2 and DLMM, morph-grad and morph-lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
const { chain, encode, dlmmC, fn, me, mm, newConfig, pad, PROGRAM, poolAt, post, stock } = await import("./morphpad-chain.mjs");
const L = await import("../netlify/lib/morphlocked.mjs"), G = await import("../keeper-src/gradbot.mjs");
const saved = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/morphpad-graduated.json.gz", import.meta.url)))), P = { program: saved.program, preset: saved.preset }, DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", LOCK = "G7KseUgHNWS49LvsJfhQbKsS3tLaNLUbQwsqCSUiUBkH";
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e * Math.abs(b), `${a} vs ${b}`), u = (b, o, v, n = 16) => { for (let i = 0; i < n; i += 8) b.writeBigUInt64LE((v >> BigInt(8 * i)) & (2n ** 64n - 1n), o + i); };

/** A connection that knows only these accounts. change(accounts): what's different from what was saved. */
function world(name, change = () => {}) {
  const s = saved.snaps[name], all = new Map(Object.entries(s.accounts).map(([k, a]) => [k, { owner: new PublicKey(a.owner), data: Buffer.from(a.data, "base64"), lamports: 1e6, executable: false }]));
  change(all, (prefix, size) => [...all.values()].find((a) => String(a.owner).startsWith(prefix) && a.data.length === size).data);
  const hit = (a, f) => f.every((x) => (x.dataSize ? a.data.length === x.dataSize : Buffer.from(bs58.decode(x.memcmp.bytes)).equals(a.data.subarray(x.memcmp.offset, x.memcmp.offset + bs58.decode(x.memcmp.bytes).length))));
  const wire = (a) => (a ? { owner: String(a.owner), lamports: 1e6, executable: false, rentEpoch: 0, data: [a.data.toString("base64"), "base64"] } : null), ctx = (value) => ({ context: { slot: 5 }, value }), one = (k) => ({ pubkey: k, account: wire(all.get(k)) });
  const RPC = { getAccountInfo: ([k]) => ctx(wire(all.get(k))), getMultipleAccounts: ([ks]) => ctx(ks.map((k) => wire(all.get(k)))), getProgramAccounts: ([p, o]) => [...all].filter(([, a]) => String(a.owner) === p && hit(a, o.filters)).map(([k]) => one(k)), getTokenAccountsByOwner: () => ctx((s.nfts ?? []).map(one)) };
  const answer = (x) => (RPC[x.method] ? { jsonrpc: "2.0", id: x.id, result: RPC[x.method](x.params) } : { jsonrpc: "2.0", id: x.id, error: { code: 1, message: `no ${x.method}` } });
  const conn = new Connection("http://saved.test", { commitment: "confirmed", fetch: async (_, o) => { const j = JSON.parse(o.body); return new Response(JSON.stringify(Array.isArray(j) ? j.map(answer) : answer(j))); } });
  return { conn, look: async () => { const live = (await L.livePools(conn, [s.mint], P)).get(s.mint); return { price: live.priceSol, ...(await L.whereIsIt(conn, { mint: s.mint, lock: s.lock }, live, P)) }; } };
}

test("the first coin's real lock pool is where this code looks for it", () => {
  assert.equal(String(pad.lockPoolOf("43AVeo2dWrArVGKP2bFAGqK9wjh75Lj6WVqqoRQmorph")), "8hFCTnC9VWio1pWVhaDDgxixd5XQCmymoka5R4DZtA4y");
});
test("locked: what the Evolving Lock holds, its address, and the price of the pool people trade in", async () => {
  const r = await world("locked").look(); assert.equal(r.state, "locked"); assert.equal(r.locks.length, 1); assert.equal(r.waiting, undefined); near(r.sol, 104.476495856); near(r.coins, 151328267.951); near(r.meteora.sol, 8.5822079); assert.equal(r.pool, saved.snaps.locked.where.pool);
  near(r.price * 1e9, 859.011, 1e-5); // 30 SOL of buys in the lock pool; Meteora's pool still says 400
});
test("the lock pool's price counts only once its lock is sealed, and only where there is liquidity: moving an empty pool is free", async () => {
  for (const f of [(_, of) => { of("G7Kse", 338)[256] = 0; }, (all) => { for (const a of all.values()) if (a.data.length === 10136) a.data.fill(0, 56); },
    // the review's attack: dust left in a bin far above the lock, where the pool was moved for next to nothing
    (all) => { for (const a of all.values()) if (a.data.length === 904) { const x = dlmmC.decode("lbPair", a.data); x.activeId += 40; encode(dlmmC, "lbPair", x).copy(a.data); } for (const a of all.values()) if (a.data.length === 10136) { const x = dlmmC.decode("binArray", a.data); for (const b of x.bins) if (Number(b.amountX) + Number(b.amountY) > 0) { b.amountX = new pad.BN(1); b.amountY = new pad.BN(1); } encode(dlmmC, "binArray", x, 12000).copy(a.data); } }]) near((await world("locked", f).look()).price * 1e9, 400, 1e-3);
});
test("a lock that was opened and never filled isn't one; amounts that can't be read aren't made up", async () => {
  const empty = (all, of) => { of("G7Kse", 338)[256] = 0; for (const [k, a] of all) if (a.data.length === 8120) all.delete(k); };
  const r = await world("locked", empty).look(); assert.equal(r.state, "meteora"); assert.deepEqual(r.locks, []);
  const noBins = (all) => { const k = [...all].find(([, a]) => String(a.owner).startsWith("Token") && a.data.length === 82)[0]; all.delete(k); };
  const x = await world("locked", noBins).look(); assert.equal(x.state, "locked"); assert.equal(x.sol, null); assert.equal(x.coins, null);
  await assert.rejects(world("locked", (all, of) => { noBins(all); of("G7Kse", 338)[256] = 0; }).look(), /couldn't be read/);
});
test("Meteora's permanent lock instead: said, with all of it there", async () => {
  const r = await world("meteora").look(); assert.equal(r.state, "meteora"); near(r.meteora.sol, 24.02495); near(r.price * 1e9, 90, 1e-3);
  // someone gives our address a position in another pool, or none is ours: nothing is claimed about it
  const s = saved.snaps.meteora; await assert.rejects(L.whereIsIt(Object.assign(world("meteora").conn, { getTokenAccountsByOwner: async () => ({ value: [] }) }), { mint: s.mint, lock: "low" }, (await L.dammPools(world("meteora").conn, [s.mint])).get(s.mint), { ...P, program: PROGRAM }), /wasn't found/);
});
test("waiting: one plain line for every reason", async () => {
  const g = "BKtKo", at = (f, lock) => { const w = world("waiting", f); if (lock) saved.snaps.waiting.lock = lock; return w.look().finally(() => { saved.snaps.waiting.lock = "ready"; }); }, clock = (all) => all.get("SysvarC1ock11111111111111111111111111111111").data, now = clock(new Map(Object.entries(saved.snaps.waiting.accounts).map(([k, a]) => [k, { data: Buffer.from(a.data, "base64") }]))).readBigInt64LE(32), pair = (of) => of("LBUZK", 904), later = (s) => (all) => clock(all).writeBigInt64LE(now + BigInt(s), 32);
  assert.match((await at()).waiting, /^Waiting for price readings: 5 of 12 so far, one about every 6 minutes\.$/);
  assert.match((await at(later(1200))).waiting, /: 0 of 12/, "readings too old start over");
  const full = (more = () => {}) => (all, of) => { const d = of(g, 370), p = d.readBigUInt64LE(120); d[320] = 12; for (let i = 1; i < 12; i++) d.copy(d, 120 + 16 * i, 120, 136); d.writeBigInt64LE(now - 100n, 312); assert.ok(p > 0n); more(d, all, of); };
  assert.match((await at(full())).waiting, /first trade in its lock pool\. Anyone can make it\.$/);
  const mintKey = saved.snaps.waiting.mint, trade = (bin) => (d, all, of) => { const b = pair(of), x = dlmmC.decode("lbPair", b); x.vParameters.lastUpdateTimestamp = new pad.BN(1000); x.vParameters.indexReference = bin ?? x.activeId; encode(dlmmC, "lbPair", x).copy(b); };
  assert.equal((await at(full(trade()))).waiting, "Everything is ready. The lock is made next.");
  assert.match((await at(full(trade(500)))).waiting, /trade in its lock pool near the coin's price/);
  assert.match((await at(full((d, all, of) => { trade()(d, all, of); d.writeBigInt64LE(now - 60n, 353); }))).waiting, /^Its lock is open and the liquidity is moving in now\.$/);
  assert.match((await at(full((d) => u(d, 120, 3n * d.readBigUInt64LE(136))))).waiting, /moving too much/);
  assert.match((await at(full((d) => u(d, 104, BigInt(Math.floor(Number(d.readBigUInt64LE(120)) / 3)))))).waiting, /over 2\.5 times/);
  assert.match((await at(later(8 * 86400))).waiting, /7 days are over/); assert.equal((await at()).noLock, undefined);
  assert.match((await at((all) => all.delete(saved.snaps.waiting.where.pool))).waiting, /lock pool isn't open/); assert.equal((await at((all) => all.delete(saved.snaps.waiting.where.pool))).noLock, true);
  const r = await at(); assert.equal(r.state, "making"); assert.ok(r.fallbackAt > Number(now) * 1000); near(r.meteora.sol, 8.5822079); assert.ok(mintKey);
});
test("the graduation bot and the page follow the same rules, reading the same record", () => {
  const d = Buffer.from(Object.values(saved.snaps.locked.accounts).find((a) => a.owner === saved.program).data, "base64"), a = L.readRecord(d), b = G.decodeGrad(d);
  for (const k of ["start", "lastAt", "count", "openedAt"]) assert.equal(a[k], b[k], k); assert.deepEqual(a.prices, b.prices); assert.ok(a.position.equals(b.position));
  let n = 7, both = 0; const rnd = () => (n = (n * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 4000; i++) {
    const at = Math.round(-200 + 20 * rnd()), base = 1.04 ** at * 2 ** 64, wild = rnd() < 0.2 ? 1.2 : 0.02, grad = { count: rnd() < 0.1 ? 5 : 12, lastAt: 1e6 - Math.floor(rnd() * 1000), start: base / (rnd() < 0.2 ? 3 : 1), prices: Array.from({ length: 12 }, () => base * (1 + wild * (rnd() - 0.5))) }, price = base * (1 + 0.12 * (rnd() - 0.5));
    const pair = { binStep: 400, activeId: at + Math.round(4 * rnd()), vParameters: { lastUpdateTimestamp: rnd() < 0.1 ? 0 : 5, indexReference: at + Math.round(3 * (rnd() - 0.5)) } }, bot = G.notNow({ grad, now: 1e6, price, pair }), page = L.waitingFor({ record: grad, now: 1e6, price, pair });
    assert.equal(!!bot, !!page, `${bot} / ${page}`); if (!bot) both++;
  }
  assert.ok(both > 200);
});

// ---- the endpoints: a graduated coin on the test chain, before anything is locked
const graduated = (n, more) => { const mint = stock(n), config = newConfig(); poolAt(mint, config, { isMigrated: 1, creatorQuoteFee: new pad.BN(70_000_000), ...more }); return { mint, config }; };
test("the API: no stale curve price; the creator's leftover curve fees can still be claimed", async () => {
  const { mint, config } = graduated(7001); await mm.addRecord({ mint, config, at: Date.now() });
  const get = async (q = "") => fn("morph-coins", new Request(`https://x/api/morph-coins${q}`));
  let c = (await get(`?mint=${mint}`)).coin; assert.equal(c.stage, "graduated"); assert.equal(c.priceSol, null, "unread is null, not the curve's"); assert.equal(c.capSol, null); assert.equal(c.where, null); near(c.creatorFeesSol, 0.07);
  const d = Buffer.alloc(1112); u(d, 456, BigInt(Math.floor(Math.sqrt(6.5e-4) * 2 ** 64))); d.writeBigUInt64LE(1000n, 472); const [key] = [(await import("@meteora-ag/dynamic-bonding-curve-sdk"))].map((D) => D.deriveDammV2PoolAddress(D.DAMM_V2_MIGRATION_FEE_ADDRESS[6], new PublicKey(mint), pad.SOL_MINT)); chain.set(String(key), { owner: DAMM, data: d });
  c = (await get(`?mint=${mint}`)).coin; near(c.capSol, 650, 1e-6); near(c.priceSol, 6.5e-7); assert.equal(c.where, null, "its position can't be found: not claimed locked"); near((await get()).coins.find((x) => x.mint === mint).capSol, 650);
  chain.set(String(key), { owner: LOCK, data: d }); assert.equal((await get(`?mint=${mint}`)).coin.capSol, null, "only Meteora's own pool counts");
  const claim = await post({ mint, side: "claim", publicKey: me.publicKey.toBase58() }, "morph-trade"); assert.equal(claim.status, 200, claim.error); near(claim.sol, 0.07); assert.ok(claim.tx);
  assert.equal((await post({ mint, side: "claim", publicKey: Keypair.generate().publicKey.toBase58() }, "morph-trade")).status, 403); assert.equal((await post({ mint, side: "buy", amount: 1 }, "morph-trade")).status, 409);
});
test("the pages' words: two approvals are said before the first one; an expired approval says nothing was sent", () => {
  const read = (f) => readFileSync(new URL(`../site/${f}`, import.meta.url), "utf8"), l = read("launch.ts"), p = read("pad.ts"), h = read("launch.html");
  assert.match(h, /id="twice"[^>]*hidden>[^<]*two approvals/); assert.ok(h.indexOf('id="twice"') < h.indexOf('id="go"')); const body = l.slice(l.indexOf("async function launchMorph")); assert.ok(body.indexOf("approve two things") > 0 && body.indexOf("if (!ask(") < body.indexOf("signEachInOrder"));
  const f = new Function("e", `return (${/const inWords = \(e: any\) => (\{.*\});/.exec(l)[1].replace(/^\{/, "() => {")})()`), said = "The approval took too long and the transaction expired. Nothing was sent. Press Launch again.";
  assert.equal(f(new Error("the approval took too long and the transaction expired")), said); assert.equal(f(new Error("Transaction simulation failed: Blockhash not found")), said); assert.equal(f(new Error("it was sent but hasn't confirmed after 60 s")), "it was sent but hasn't confirmed after 60 s");
  for (const x of ["Locked for good", "Making its Evolving Lock", "Locked for good in Meteora's pool", "/lock?a="]) assert.ok(p.includes(x), x);
});
