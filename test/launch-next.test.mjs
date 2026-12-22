// Phase 12: the next steps after a launch, and the lock's "can it be placed yet" answer for a pool nobody has traded in.
import test from "node:test";
import assert from "node:assert/strict";
import { launches, nextSteps, nextWait, pickPool, rememberLaunch, isAddr } from "../site/launch-next.mjs";
import { appLink } from "../site/app-link.mjs";
import { lockReady, NEW_POOL_MSG } from "../netlify/lib/lock-ready.mjs";
import { PRICE_MOVED_MSG } from "../netlify/lib/lock.mjs";

const mint = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe", pool = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner = "9NiBg37QDvWbqBENbshkPhfC5r41KSd9qo2QfmiZHrSf";
const pair = (activeId, indexReference, last, binStep = 100) => ({ activeId, binStep, vParameters: { indexReference, lastUpdateTimestamp: { toString: () => String(last), valueOf: () => last } } });
const store = (v = null) => ({ v, getItem() { return this.v; }, setItem(_k, x) { this.v = x; } });
const by = (s) => Object.fromEntries(nextSteps(s).map((x) => [x.id, x]));

test("a new pool nobody has traded in: not ready, and says so (values read from a simulated pool creation)", () => {
  assert.deepEqual(lockReady(pair(-549, 0, 0, 125)), { ready: false, why: "new", message: NEW_POOL_MSG });
});
test("a traded pool: ready inside the program's 3% band, otherwise the price message", () => {
  assert.deepEqual(lockReady(pair(-683, -684, 1797925764)), { ready: true, why: null, message: "" });
  assert.deepEqual(lockReady(pair(-671, -675, 1797925764)), { ready: false, why: "moved", message: PRICE_MOVED_MSG });
  assert.equal(lockReady(pair(9, 0, 1797925764)).why, "moved"); // a real reference of 0
  assert.equal(lockReady(pair(2, 0, 0)).ready, true); // what the program itself allows
});

test("just launched: only liquidity is open", () => {
  const s = by({ mint });
  assert.deepEqual([s.liquidity.open, s.keeper.open, s.lock.open, s.liquidity.done], [true, false, false, false]);
  assert.deepEqual(appLink(s.liquidity.href.split("?")[1]), { ca: mint, pool: null }); // what /app itself reads
});
test("liquidity in, no trade yet: the keeper opens, the lock waits and says why", () => {
  const s = by({ mint, pool, positions: 3, lock: { ready: false, message: NEW_POOL_MSG } });
  assert.deepEqual([s.liquidity.done, s.keeper.open, s.lock.open, s.lock.text], [true, true, false, NEW_POOL_MSG]);
});
test("after the first trade the lock opens, for that pool", () => {
  const s = by({ mint, pool, positions: 3, lock: { ready: true, message: "" } });
  assert.equal(s.lock.open, true); assert.equal(s.lock.href, `/lock?pool=${pool}`);
});
test("what couldn't be read is never shown as done, empty or ready", () => {
  const s = by({ mint, pool, positions: null, unread: true, lock: null });
  assert.deepEqual([s.liquidity.done, s.keeper.open, s.lock.open], [false, false, false]);
  assert.match(s.liquidity.text, /Couldn't check/); assert.match(s.lock.text, /Couldn't check/);
});

test("launches: newest first, no doubles, at most 10, broken storage is empty", () => {
  const s = store();
  rememberLaunch(s, { mint, owner, symbol: "AAA" }); rememberLaunch(s, { mint: pool, owner }); rememberLaunch(s, { mint, owner, symbol: "BBB" });
  assert.deepEqual(launches(s).map((x) => [x.mint, x.symbol]), [[mint, "BBB"], [pool, ""]]);
  assert.deepEqual(launches(store("{oops")), []);
  assert.deepEqual(launches(store(JSON.stringify([{ mint: "<img>", owner }, null]))), []);
  assert.deepEqual(launches({ getItem() { throw new Error("blocked"); } }), []);
  rememberLaunch({ getItem: () => null, setItem() { throw new Error("full"); } }, { mint, owner });
});
test("isAddr", () => { assert.equal(isAddr(pool), true); for (const x of ["", null, "0x12", pool + "?x=1"]) assert.equal(isAddr(x), false); });

const other = "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR";
test("pickPool: the pool with this wallet's liquidity, else the first; a failed read is never no pool or no liquidity", () => {
  assert.deepEqual(pickPool({ pools: [{ pool, positions: 0 }, { pool: other, positions: 2 }] }), { pool: other, positions: 2, unread: false });
  assert.deepEqual(pickPool({ pools: [{ pool, positions: 0 }] }), { pool, positions: 0, unread: false });
  assert.deepEqual(pickPool({}), { pool: null, positions: null, unread: false });
  assert.deepEqual(pickPool({ unread: true }), { pool: null, positions: null, unread: true });
  assert.deepEqual(pickPool({ pools: [{ pool, positions: null }] }), { pool, positions: null, unread: true });
  assert.deepEqual(pickPool({ pools: [{ pool, positions: 0 }], unread: true }), { pool, positions: null, unread: true });
});
test("a failed read never invites a second deposit", () => {
  const s = by({ mint, ...pickPool({ unread: true }) });
  assert.equal(s.liquidity.action, "Check my liquidity"); assert.equal(s.liquidity.href, "/me");
  assert.equal(by({ mint, ...pickPool({ pools: [{ pool, positions: null }] }) }).liquidity.href, `/app?pool=${pool}#positions`); assert.doesNotMatch(s.liquidity.text, /puts your SOL/i);
});
test("links carry the pool the way /app and /keeper read it", () => {
  const s = by({ mint, pool, positions: 1 });
  assert.deepEqual(appLink(s.liquidity.href.split("?")[1]), { ca: mint, pool });
  assert.equal(s.keeper.href, `/keeper?mint=${mint}&pool=${pool}`);
});
test("reads slow down to every 2 minutes; blocked storage is harmless", () => {
  assert.equal(nextWait(0), 20_000); assert.ok(nextWait(3) > nextWait(2)); assert.equal(nextWait(50), 120_000);
  assert.deepEqual(launches(null), []); rememberLaunch(null, { mint, owner });
});

test("/api/hosted?find=: a failed pool list is an error, not \"no pool\"; an empty list is", async () => {
  // the handler opens its store first; nothing is read from it here
  process.env.NETLIFY_BLOBS_CONTEXT ||= Buffer.from(JSON.stringify({ siteID: "test", token: "test", edgeURL: "https://blobs.invalid" })).toString("base64");
  const get = (await import("../netlify/functions/hosted.mjs")).default, real = globalThis.fetch;
  const ask = async (body) => { globalThis.fetch = async () => new Response(body); try { const r = await get(new Request(`https://x/api/hosted?find=${mint}`)); return [r.status, (await r.json()).error]; } finally { globalThis.fetch = real; } };
  for (const bad of ["<html>bad gateway", '{"error":"x"}']) { const [status, error] = await ask(bad); assert.equal(status, 502); assert.match(error, /pool list didn't answer/); }
  const [status, error] = await ask('{"data":[]}'); assert.equal(status, 404); assert.match(error, /No Meteora coin\/SOL pool/);
});
