// What keeps the open launchpad standing: limits, the address stock, no leftovers from launches that fail, coins the owner hides,
// the test coin, and the graduation bot's list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { chain, coin, fn, m, me, mm, mt, newConfig, pad, poolAt, post, sim, stock } from "./morphpad-chain.mjs";
const { HIDDEN } = await import("../netlify/lib/hidden.mjs"), { default: metaFn } = await import("../netlify/functions/meta.mjs"), { default: coinsFn } = await import("../netlify/functions/morph-coins.mjs");
const from = (ip, b, f = "morph-launch") => fn(f, new Request("https://x/api", { method: "POST", headers: { "x-nf-client-connection-ip": ip }, body: JSON.stringify(b) })), who = () => Keypair.generate().publicKey.toBase58();
const keys = (p) => [...m.keys()].filter((k) => k.startsWith(p)), pictures = () => keys("img/").length + keys("meta/").length + keys("banner/").length, age = (ms) => { for (const k of keys("lease/")) { const x = m.get(k), l = JSON.parse(x.v); l.at -= ms; l.until -= ms; if (l.sent) l.sent -= ms; m.set(k, { ...x, v: JSON.stringify(l) }); } };
const open = async () => (await fn("morph-launch", new Request("https://x/api/morph-launch"))).open, list = (q = "", ip = "") => coinsFn(new Request(`https://x/api/morph-coins${q}`, { headers: ip ? { "x-nf-client-connection-ip": ip } : {} }));
const signed = (r, k = me) => { const t = VersionedTransaction.deserialize(Buffer.from(r.tx, "base64")); t.sign([k]); return Buffer.from(t.serialize()).toString("base64"); };

test("a launch that fails its test run stores nothing, and one the wallet turned down is cleared away", async () => {
  m.clear(); const mint = stock(8001), config = newConfig(), b = { ...coin, config, banner: "data:image/png;base64,AAAA" }, ip = "3.3.3.1";
  sim.lamports = 0; const poor = await from(ip, { ...b, devBuySol: 49 }); sim.lamports = 10e9; assert.notEqual(poor.status, 200); assert.equal(pictures(), 0); assert.equal(keys("lease/").length, 0);
  assert.equal((await from(ip, { ...b, image: "data:image/svg+xml;base64,AAAA" })).status, 400); assert.equal(keys("lease/").length, 0);
  let r = await from(ip, b); assert.equal(r.mint, mint, r.error); assert.equal(pictures(), 3);
  for (const [i, x] of [["3.3.3.2", coin.publicKey], [ip, who()]]) { await from(i, { mint, publicKey: x, drop: true }); assert.equal(pictures(), 3, "only from the same connection, for the same wallet"); }
  assert.deepEqual(await from(ip, { mint, publicKey: coin.publicKey, drop: true }), { status: 200 }); assert.deepEqual([...m.keys()], [`free/${mint}`]);
  // a second try takes the first one's place: only one set of pictures
  await from(ip, b); await from(ip, b); assert.equal(pictures(), 3);
  // signed and sent: from then on nothing takes it away
  r = await from(ip, b); assert.equal((await post({ mint, signed: signed(r) })).status, 200); await from(ip, { mint, publicKey: coin.publicKey, drop: true }); assert.equal(pictures(), 3); assert.equal(keys("lease/").length, 1);
  await assert.rejects(mm.lease({ owner: "x", ip: "3.3.3.9", exists: async () => false }), /No address/, "nor hands its address to the next person");
  // the same launch sent twice: the second is refused because it's there already, and changes nothing
  chain.set(mint, { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: Buffer.alloc(82) }); sim.failSend = true; assert.notEqual((await post({ mint, signed: signed(r) })).status, 200); sim.failSend = false; assert.equal(pictures(), 3); assert.equal((await mm.records()).length, 1);
});
test("pictures of launches nobody finished are swept away later, those of launched coins never", async () => {
  m.clear(); const [a, b] = [stock(8011), stock(8012)], config = newConfig(); await from("3.3.4.1", { ...coin, config }); await from("3.3.4.2", { ...coin, publicKey: who(), config }); assert.equal(pictures(), 4);
  chain.set(b, { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: Buffer.alloc(82) }); stock(8013); age(20 * 60_000);
  assert.ok(await mm.lease({ owner: "z", ip: "3.3.4.3", exists: async (x) => !!chain.get(x) })); assert.equal(pictures(), 2); assert.ok(m.has(`used/${b}`) && m.has(`free/${a}`));
});
test("the stock: held addresses don't count, one connection holds two at most, and a few connections can't keep everybody out", async () => {
  m.clear(); for (let i = 0; i < 6; i++) stock(8100 + i); const free = async () => false, take = (ip, owner = who(), now) => mm.lease({ owner, ip, exists: free, ...(now ? { now } : {}) }), T = Date.now();
  assert.equal(await mm.stockCount(), 6); assert.equal(await open(), true);
  for (const ip of ["5.1.1.1", "5.1.1.2", "5.1.1.3"]) { await take(ip); await take(ip); await assert.rejects(take(ip), /unfinished launches/); }
  assert.equal(await mm.stockCount(), 0); assert.equal(await open(), false, "not said to be open while nobody can have one"); await assert.rejects(take("6.6.6.6"), /No address/);
  // two minutes later the next people get the oldest ones, although all six are still held
  assert.equal(await mm.stockCount(undefined, T + 121_000), 6); const [x, y] = [await take("6.6.6.6", "w", T + 121_000), await take("6.6.6.7", "w2", T + 121_000)]; assert.notEqual(x, y); assert.equal(await mm.stockCount(undefined, T + 122_000), 4);
  // while there are free ones, nobody loses a held one
  const extra = stock(8110); assert.equal(await take("6.6.6.8", "w3", T + 125_000), extra);
});
test("limits: each connection its own, on every launchpad endpoint, and Netlify's own rule on each", async () => {
  m.clear(); const codes = async (n, f) => { const out = []; for (let i = 0; i < n; i++) out.push((await f()).status); return out; };
  const l = await codes(17, () => from("7.7.7.1", { publicKey: "bad" })); assert.ok(l.slice(0, 15).every((x) => x === 400) && l[16] === 429); assert.equal((await from("7.7.7.2", { publicKey: "bad" })).status, 400);
  assert.equal((await codes(61, () => from("7.7.7.1", { mint: "bad" }, "morph-trade"))).at(-1), 429); assert.equal((await codes(61, () => list("?mint=bad", "7.7.7.1"))).at(-1), 429);
  assert.equal((await from("7.7.7.1", { mints: [], at: 1, sig: "" })).status, 403, "the owner's stock uploads aren't held up by it");
  for (const f of ["launch", "trade", "coins"]) { const { config } = await import(`../netlify/functions/morph-${f}.mjs`); assert.equal(config.path, `/api/morph-${f}`); assert.ok(config.rateLimit.windowSize === 60 && config.rateLimit.windowLimit <= 90 && config.rateLimit.aggregateBy.includes("ip")); }
  assert.equal((await list("?x=1")).headers.get("netlify-vary"), "query=mint|t|since", "an extra parameter is the same cached answer"); assert.equal((await list("?since=0")).headers.get("netlify-cdn-cache-control"), null);
});
test("a hidden coin: page, list, picture, details and trades are gone; it says so, and everyone else's stay", async () => {
  m.clear(); const [a, b] = [stock(8201), stock(8202)], config = newConfig(), ids = [];
  for (const mint of [a, b]) { const r = await from(`8.8.1.${ids.length}`, { ...coin, publicKey: who(), config, banner: "data:image/png;base64,AAAA" }); assert.equal(r.mint, mint, r.error); ids.push(JSON.parse(m.get(`lease/${mint}`).v).meta); poolAt(mint, config); await mm.addRecord({ mint, config, at: ids.length }); }
  const status = async (id, part = "") => (await metaFn(new Request(`https://x/api/meta/${id}${part}`))).status, page = async (x) => { const r = await list(`?mint=${x}`); return [r.status, (await r.json()).error]; };
  for (const p of ["", "/image", "/banner"]) assert.equal(await status(ids[0], p), 200, p);
  HIDDEN.add(a); try {
    assert.deepEqual(await page(a), [410, "This coin isn't shown on Morph."]); assert.equal((await page(b))[0], 200); assert.deepEqual((await (await list()).json()).coins.map((c) => c.mint), [b]);
    for (const p of ["", "/image", "/banner"]) { assert.equal(await status(ids[0], p), 404, p); assert.equal(await status(ids[1], p), 200, p); }
    assert.equal((await post({ mint: a, side: "buy", amount: 1 }, "morph-trade")).status, 410);
    assert.ok((await (await list("?since=0")).json()).coins.some((c) => c.mint === a), "the bot still knows it: its liquidity still gets locked");
  } finally { HIDDEN.delete(a); }
  HIDDEN.add(ids[1]); assert.equal(await status(ids[1], "/image"), 404, "a details id works too"); HIDDEN.delete(ids[1]);
});
test("the bot's list: every coin, however many, in order, from any moment on; closed with the launchpad", async () => {
  m.clear(); const n = 2300, mints = Array.from({ length: n }, () => who()), config = newConfig(); for (const [i, mint] of mints.entries()) m.set(`coin/${mint}.${config}.${1e6 + i}`, { v: "{}", e: "x" });
  const got = []; let calls = 0; for (let next = 0; next !== null; calls++) { const j = await (await list(`?since=${next}`)).json(); got.push(...j.coins); next = j.next; }
  assert.equal(calls, 3); assert.deepEqual([...new Set(got.map((c) => c.mint))], mints); assert.equal(got[5].pool, String(pad.poolOf(mints[5], config)));
  const late = await (await list(`?since=${1e6 + n - 2}`)).json(); assert.equal(late.coins.length, 2); assert.equal(late.next, null); assert.equal((await list("?since=abc")).status, 400);
});
test("the team's test coin: its page stays, said to be one; another coin that raised as little stays out", async () => {
  m.clear(); const tiny = { startCapSol: 0.35, gradCapSol: 4.67 }, [a, b] = [stock(8301), stock(8302)], config = newConfig(tiny); for (const mint of [a, b]) { poolAt(mint, config); await mm.addRecord({ mint, config, at: 1 }); }
  assert.deepEqual(mt.TEST_COINS, ["43AVeo2dWrArVGKP2bFAGqK9wjh75Lj6WVqqoRQmorph"]); const get = async (x) => (await (await list(`?mint=${x}`)).json()).coin;
  assert.equal(await get(a), undefined); mt.TEST_COINS.push(a); try { const c = await get(a); assert.equal(c.testLaunch, true); assert.notEqual(c.lock, "low"); assert.equal(await get(b), undefined); assert.equal((await (await list()).json()).coins.length, 0, "not in the list"); } finally { mt.TEST_COINS.pop(); }
  assert.equal(mt.TEST_LINE, "Test launch by the Morph team"); assert.match(readFileSync(new URL("../site/pad.ts", import.meta.url), "utf8"), /c\.testLaunch \? `[^`]*\$\{TEST_LINE\}/);
});
test("the 7-day step is never said to be automatic", () => {
  const words = [mt.GRAD_LINE, mt.LOW_LINE, ...["ready", "low", "wrong", "missing"].map(mt.lockLine), ...["../netlify/lib/morphlocked.mjs", "../site/pad.ts"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8"))];
  for (const w of words) { assert.match(w, /anyone can (now )?lock/); assert.ok(!/gets? locked for good in Meteora|is locked for good in Meteora's pool instead|about to be locked|within \$?\{?\w+\}? days/.test(w), w.slice(0, 200)); }
});
