// One Deposit, the site's side: the card scores and pool list (lib/bigcoins.mjs), the records and API (functions/onedeposit.mjs)
// and the page (site/one.ts), run for real with the store, the chain, the page and the wallet faked. Offline.
// node --test test/onedeposit-site.test.mjs
import { outDir, load as loadBuilt } from "./built.mjs";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build, buildSync } from "esbuild";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as B from "../netlify/lib/bigcoins.mjs";
import { SOL } from "../netlify/lib/seeit.mjs";
import { cleanPools, oneMessage, oneUpdateMessage, wanted } from "../netlify/lib/onedeposit.mjs";
import { offer, oneHtml, splitText, todayText, works, WALL_RENT } from "../site/one-view.mjs";
import { refused, tick } from "../netlify/functions/bigcoins-tick.mjs";
import * as G from "../guardian-src/onedeposit.mjs";

const pk = () => Keypair.generate().publicKey.toBase58(), GK = Keypair.generate(), DEV = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", SUB = "00000000-0000-0000-0000-000000000001";
const sign = (k, text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), k.secretKey.slice(0, 32)));

// ---- the cards ----
const DAY = 86400, T0 = 1_790_000_000 - (1_790_000_000 % DAY);
const hours = (n, day = 0.04, v = 100) => Array.from({ length: n }, (_, i) => { const at = (x) => 100 * Math.exp((day / 2) * Math.sin((x / 24) * 2 * Math.PI)), p = at(i), q = at(i + 1); return { t: T0 + i * 3600, o: p, c: q, h: Math.max(p, q), l: Math.min(p, q), v }; });
const bell = Array.from({ length: 141 }, (_, i) => 30 * Math.exp(-(((i - 70) / 25) ** 2) / 2)), facts = (o = {}) => ({ pool: "P", binStep: 20, baseFeePct: 0.2, lpFrac: 0.9, tvlSol: 2000, extProfile: bell, ...o });
const row = (mint, o = {}) => ({ address: pk(), token_x: { address: mint, symbol: "X", price: 90 }, token_y: { address: SOL, price: 60 }, pool_config: { bin_step: 20, base_fee_pct: 0.2 }, tvl: 100_000, volume: { "24h": 50_000 }, ...o });
test("cards: a score only with enough data and a liquidity read; the same replay the rule was tested with", () => {
  const cs = hours(24 * 28, 0.04, 300), r = row(B.BIG[0].mint), c = B.cardFor(B.BIG[0], { row: r, facts: facts(), candles: cs });
  const want = B.replayWall(cs.filter((x) => x.t >= cs.at(-1).t - 14 * DAY), { bins: c.bins, pool: facts(), others: 2, sol: 3 }).pct;
  assert.ok(Math.abs(c.score - want) < 0.001 && c.score > 0); assert.equal(typeof c.at, "number");
  for (const o of [{ facts: facts({ extProfile: null }), candles: cs }, { facts: facts(), candles: hours(24 * 9) }, { facts: null, candles: cs }]) assert.equal("score" in B.cardFor(B.BIG[0], { row: r, ...o }), false);
});
test("cards: two pools at most, only ones the wall fits in and Morph Guardian would take; the rest of the card never changes for it", async () => {
  const m = new Map(), store = { get: async (k) => structuredClone(m.get(k) ?? null), setJSON: async (k, v) => void m.set(k, structuredClone(v)) }, mint = B.BIG[0].mint;
  const rows = [row(mint, { tvl: 9e5, pool_config: { bin_step: 2 } }), row(mint, { tvl: 8e5 }), row(mint, { tvl: 7e5 }), row(mint, { tvl: 6e5 }), row(mint, { tvl: 9e6, volume: { "24h": 0 } })];
  const [, a, b, c] = rows.map((r) => r.address), at = Date.now(), one = async (no) => { const { tried, ...x } = (await store.get("cards"))?.btc || {}; await store.setJSON("cards", { btc: x }); return tick({ store, rows: async () => rows, no, now: at, load: async ({ pool }) => ({ facts: facts({ pool }), candles: hours(24 * 28, 0.04, 300), failedRequests: 0 }) }); };
  const seen = [], card = await one(async (p, m) => { assert.equal(m, mint); seen.push(p); return false; }), rest = ({ pools, score, ...x }) => x; assert.deepEqual(seen, [a, b, c], "only pools the wall fits in are read");
  assert.deepEqual(card.pools, [a, b]); assert.ok(card.pool === a && card.score > 0);
  let x = await one(async (p) => p === b); assert.deepEqual(x.pools, [a, c]); assert.equal(x.score, card.score);
  const down = async () => { throw new Error("no rpc"); }; x = await one(down); assert.deepEqual(x.pools, [a, c], "unread: the old ones stay"); assert.equal(x.score, card.score);
  x = await one(async (p) => { if (p === b) throw new Error("no rpc"); return p === c; }); assert.deepEqual(x.pools, [a], "but not one known to be refused");
  x = await one(async (p) => p === a); assert.deepEqual(x.pools, [b, c]); assert.equal("score" in x, false, "the card's own pool is refused: never picked"); assert.deepEqual(rest(x), rest(card), "/big shows the same"); assert.deepEqual(wanted([{ ...x, mint }], [a, b, c].map((pool) => ({ pool, mint })), at), []);
  let early; await one(async () => { early ??= structuredClone(m.get("cards").btc); return false; }); assert.ok(early.tried === at && early.pool === a && early.swingPct === card.swingPct, "the new card is saved before the chain is asked"); assert.deepEqual(early.pools, [b, c]); assert.equal("score" in early, false);
  m.clear(); x = await one(down); assert.deepEqual([x.pools, "score" in x], [[], false], "never read: nothing to sign yet"); assert.deepEqual(rest(x), rest(card));
  assert.equal("pools" in (await tick({ store, rows: async () => [], load: null })), false);
});

test("cards: what Morph Guardian refuses is refused here; an unread chain is an error, not an answer", async () => {
  const mint = B.BIG[0].mint, key = (s) => new PublicKey(s), none = { mint: PublicKey.default }, T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const no = ({ x = mint, y = SOL, owner = TOKEN, tlvData = Buffer.alloc(0), lb = {} } = {}) => refused("p", mint, async () => ({ conn: { getSlot: async () => 100 }, dlmm: { tokenX: { publicKey: key(x), owner: key(owner), mint: { tlvData } }, tokenY: { publicKey: key(y) }, lbPair: { status: 0, activationPoint: 0, activationType: 0, rewardInfos: [none, none], ...lb } } }));
  assert.equal(await no(), false); assert.equal(await no({ owner: T22 }), false); assert.equal(await no({ lb: { activationPoint: 99 } }), false);
  const fee = Buffer.alloc(112); fee.writeUInt16LE(1, 0); fee.writeUInt16LE(108, 2); // a transfer fee
  for (const o of [{ x: SOL, y: mint }, { x: pk() }, { y: pk() }, { owner: pk() }, { owner: T22, tlvData: fee }, { lb: { status: 1 } }, { lb: { activationPoint: 101 } }, { lb: { rewardInfos: [none, { mint: key(pk()) }] } }]) assert.equal(await no(o), true, JSON.stringify(o));
  await assert.rejects(refused("p", mint, async () => { throw new Error("no rpc"); }));
});

// ---- the API, with Netlify Blobs (ETags and all) and the chain faked ----
const w = globalThis.__one = {}, OUT = outDir("onedeposit-site");
const mock = { name: "mocks", setup(b) {
  for (const [f, n] of [[/^@netlify\/blobs$/, "blobs"], [/\/lib\/dlmm\.mjs$/, "dlmm"], [/\/lib\/guardian\.mjs$/, "guardian"]]) b.onResolve({ filter: f }, () => ({ path: n, namespace: "mock" }));
  const js = (n, contents) => b.onLoad({ filter: new RegExp(`^${n}$`), namespace: "mock" }, () => ({ contents, loader: "js", resolveDir: process.cwd() }));
  js("guardian", `export const GUARDIAN_PUBKEY = "${GK.publicKey.toBase58()}";`);
  js("blobs", `const w = globalThis.__one; export const getStore = ({ name }) => { const id = (k) => name + "/" + k, of = (k) => w.db.get(id(k)); return {
    get: async (k) => { if (name === "onedeposit") w.reads++; return of(k) ? JSON.parse(of(k).v) : null; }, getWithMetadata: async (k) => { const x = of(k); await w.between?.(k); return x ? { data: JSON.parse(x.v), etag: x.etag } : null; },
    setJSON: async (k, v, o = {}) => { const x = of(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.etag !== o.onlyIfMatch)) return { modified: false }; w.db.set(id(k), { v: JSON.stringify(v), etag: String(++w.n) }); return { modified: true }; },
    set: async (k, v) => { w.db.set(id(k), { v: JSON.stringify(v), etag: String(++w.n) }); }, delete: async (k) => { await w.dropping?.(name, k); w.db.delete(id(k)); },
    list: async () => ({ blobs: [...w.db.keys()].filter((k) => k.startsWith(name + "/")).map((k) => ({ key: k.slice(name.length + 1) })) }) }; };`);
  js("dlmm", `import { PublicKey } from "@solana/web3.js"; const w = globalThis.__one;
    export class HttpError extends Error { constructor(s, m) { super(m); this.status = s; } } export const withPriority = (tx) => tx; export const handleCached = (_s, f) => f;
    export const pubkey = (v) => { try { return new PublicKey(v); } catch { throw new HttpError(400, "invalid"); } };
    export const handle = (fn) => async (req) => { try { return new Response(JSON.stringify(await fn(req))); } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: e instanceof HttpError ? e.status : 502 }); } };
    export const connection = async () => { if (w.down) throw new HttpError(502, "no rpc"); return { getBalance: async (k) => Math.round((w.sol[k.toBase58()] ?? 0) * 1e9), getMultipleAccountsInfo: async (l) => l.map((k) => (w.sol[k.toBase58()] ? { lamports: w.sol[k.toBase58()] * 1e9 } : null)), getLatestBlockhash: async () => ({ blockhash: "${pk()}" }), getParsedTokenAccountsByOwner: async (k, { programId }) => ({ value: programId.toBase58() === "${TOKEN}" ? (w.coins[k.toBase58()] || []).map((mint) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount: "5" } } } } } })) : [] }) }; };`);
} };
await build({ entryPoints: ["netlify/functions/onedeposit.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/one.mjs`, logLevel: "error", plugins: [mock], banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
const { default: fn, poolList } = await loadBuilt(`${OUT}/one.mjs`);
const out = async (r) => ({ status: r.status, j: await r.json() });
const get = async (q = "") => out(await fn(new Request(`https://x/api/onedeposit?${q}`))), post = async (b) => out(await fn(new Request("https://x/api/onedeposit", { method: "POST", body: JSON.stringify(b) })));
const stored = (o) => JSON.parse(w.db.get(`onedeposit/${o}`).v), put = (k, v) => w.db.set(k, { v: JSON.stringify(v), etag: String(++w.n) });
const beat = (o = {}) => put("guardian/beat", { at: Date.now(), version: "1.8.0", one: true, ...o });
const cards = (n = 3) => put("bigcoins/cards", Object.fromEntries(B.BIG.slice(0, n).map((c, i) => { const p = [pk(), pk()]; return [c.id, { id: c.id, at: Date.now(), pool: p[0], pools: p, bins: 60, score: i - 0.5 }]; })));
let clock = 0; const now = () => (clock = Math.max(clock + 1, Date.now()));
const ask = async (k, action, { at = now(), pools, signed = pools } = {}) => { const owner = k.publicKey.toBase58(), list = action === "start" ? cleanPools(signed ?? (await get()).j.pools) : null; return { action, owner, at, sig: sign(k, oneMessage(action, { owner, at, pools: list })), ...(list ? { pools: pools ?? list } : {}) }; };
const update = async (o, status, more = {}) => { const up = { owner: o, status, keeper: "", subOrgId: "", note: "", view: null, at: now(), ...more }; return { update: up, gsig: sign(GK, oneUpdateMessage(up)) }; };
const person = (sol = 20) => { const k = Keypair.generate(), o = k.publicKey.toBase58(); w.sol[o] = sol; return { k, o }; };
/** A wallet with a ready keeper wallet. */
const ready = async () => { const p = person(), keeper = pk(); assert.equal((await post(await ask(p.k, "start"))).status, 200); assert.equal((await post(await update(p.o, "ready", { keeper, subOrgId: SUB }))).status, 200); return { ...p, keeper }; };
beforeEach(() => { Object.assign(w, { db: new Map(), n: 0, sol: {}, coins: {}, between: null, dropping: null, reads: 0, lag: null, postLost: false, down: false, siteDown: false, fake: null }); process.env.MORPH_ONE_OPEN = "1"; delete process.env.MORPH_ONE_TESTERS; delete process.env.MORPH_ONE_MAX; beat(); cards(); });

test("api: the list a start signs has every coin's best pool first, ten at most", async () => {
  assert.equal((await get()).j.pools.length, 6); cards(7);
  const { j } = await get(), firsts = j.coins.map((c) => c.pool); assert.equal(j.pools.length, 10); assert.ok(firsts.every((p) => j.pools.some((x) => x.pool === p))); assert.deepEqual([j.open, j.min, j.max, j.guardian], [true, 2, 10, true]);
  assert.deepEqual(wanted(j.coins, j.pools)[0].mint, B.BIG[6].mint); assert.equal(poolList([]), null);
});
test("api: start makes one record, asked again it changes nothing; the sub-organization id never shows", async () => {
  const { k, o, keeper } = await ready(), r = await post(await ask(k, "start")); assert.equal(r.j.one.keeper, keeper); assert.equal(r.j.one.status, "ready");
  assert.equal(stored(o).subOrgId, SUB); for (const q of [`owner=${o}`, "guardian=1"]) assert.ok(!JSON.stringify((await get(q)).j).includes(SUB), q);
  const g = (await get("guardian=1")).j; assert.equal(g.keepers[0].signed.action, "start"); assert.equal(g.caps.total, 20);
  const s = g.keepers[0].signed; assert.ok(ed25519.verify(bs58.decode(s.sig), new TextEncoder().encode(oneMessage("start", s)), bs58.decode(o)), "Morph Guardian can check it from the list alone");
});
test("api: refused starts: wrong signature, old, pools not in the list or changed after signing, replayed, poor wallet, full, Guardian not ready", async () => {
  const { k } = person(), code = async (b) => (await post(b)).status, good = (await get()).j.pools;
  assert.equal(await code({ ...(await ask(k, "start")), sig: sign(Keypair.generate(), "x") }), 401);
  assert.equal(await code(await ask(k, "start", { at: Date.now() - 11 * 60e3 })), 400);
  assert.equal(await code(await ask(k, "start", { pools: [{ pool: pk(), mint: B.BIG[0].mint }] })), 409);
  assert.equal(await code(await ask(k, "start", { pools: [{ pool: good[0].pool, mint: B.BIG.find((c) => c.mint !== good[0].mint).mint }] })), 409, "a listed pool under another coin's name");
  assert.equal(await code(await ask(k, "start", { pools: good.slice(0, 2), signed: good })), 401); assert.equal(await code({ ...(await ask(k, "start")), pools: [] }), 400);
  assert.equal(await code(await ask(person(1).k, "start")), 400);
  for (const b of [{ version: "1.7.0" }, { one: undefined }, { one: false }, { at: Date.now() - 3600e3 }]) { beat(b); assert.equal(await code(await ask(k, "start")), 409, JSON.stringify(b)); assert.equal((await get()).j.guardian, false); }
  beat(); process.env.MORPH_ONE_MAX = "1"; await ready(); assert.equal(await code(await ask(k, "start")), 429); assert.equal((await get(`owner=${k.publicKey.toBase58()}`)).j.full, true);
  assert.equal([...w.db.keys()].filter((x) => x.startsWith("onedeposit/")).length, 1, "nothing stored for a refused one");
});
test("api: closed: only testers start and pay in; a withdraw is taken whatever is closed, full, down or late", async () => {
  const { k, o, keeper } = await ready(); process.env.MORPH_ONE_OPEN = "0"; const n = person();
  assert.equal((await post(await ask(n.k, "start"))).status, 403); assert.equal((await get(`owner=${o}&deposit=2`)).status, 403); assert.equal((await get(`owner=${DEV}`)).j.open, true); assert.equal((await get(`owner=${o}`)).j.open, false);
  process.env.MORPH_ONE_TESTERS = `${pk()}, ${n.o}`; assert.equal((await post(await ask(n.k, "start"))).status, 200); assert.equal((await get(`owner=${DEV}`)).j.open, false);
  w.db.delete("guardian/beat"); w.db.delete("bigcoins/cards"); w.down = true; process.env.MORPH_ONE_MAX = "0";
  const r = await post(await ask(k, "withdraw", { at: stored(o).lastAt - 1000 })); assert.equal(r.status, 200, "a clock behind the last request's"); assert.deepEqual([r.j.one.status, r.j.one.keeper], ["withdrawing", keeper]);
  assert.equal((await post(await ask(k, "withdraw"))).status, 200, "and again"); assert.equal((await get(`owner=${o}`)).j.one.status, "withdrawing", "the record reads without the rest");
  assert.equal((await post({ ...(await ask(k, "withdraw")), sig: sign(n.k, "x") })).status, 401); assert.equal((await post(await ask(person().k, "withdraw"))).status, 404);
});
test("api: an older start can't be posted again after a withdraw, also when the withdraw's clock was behind", async () => {
  const { k, o, keeper } = await ready(), at = Date.now() + 60e3, late = await ask(k, "start", { at });
  put(`onedeposit/${o}`, { ...stored(o), lastAt: at }); // the start above is the one in
  assert.equal((await post(await ask(k, "withdraw", { at: Date.now() }))).status, 200);
  clock = Math.max(clock, stored(o).askedAt); assert.equal((await post(await update(o, "withdrawn", { keeper }))).status, 200);
  assert.equal((await post(late)).status, 409); assert.equal(stored(o).status, "withdrawn");
});
test("api: a withdraw asked for while an update is being written is never lost", async () => {
  const { k, o, keeper } = await ready(), wd = await ask(k, "withdraw"), up = await update(o, "running", { keeper });
  let once = true; w.between = async () => { if (once) { once = false; assert.equal((await post(wd)).status, 200); } };
  assert.equal((await post(up)).status, 200); const s = stored(o); assert.deepEqual([s.status, s.signed.action, s.request.action], ["withdrawing", "withdraw", "withdraw"]);
});
test("api: updates: only Morph Guardian's, each newer, never another keeper wallet; an open withdraw stays open until answered", async () => {
  const { k, o, keeper } = await ready(), view = { putIn: 5, total: 5, free: 5, walls: [], moves: [] }, up = await update(o, "running", { keeper, view });
  assert.equal((await post({ ...up, gsig: sign(k, oneUpdateMessage(up.update)) })).status, 401); assert.equal((await post(up)).status, 200); assert.equal((await post(up)).status, 409, "replayed");
  assert.equal((await post(await update(o, "running", { keeper: pk() }))).status, 409); assert.equal(stored(o).keeper, keeper);
  assert.equal((await post(await update(o, "running", { keeper, view: { x: "é".repeat(2100) } }))).status, 200); assert.deepEqual(stored(o).view, view, "too big: the last view stays");
  await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt);
  await post(await update(o, "running", { keeper, note: "one pool didn't answer" })); assert.deepEqual([stored(o).status, !!stored(o).request, stored(o).note], ["withdrawing", true, "one pool didn't answer"]);
  await post(await update(o, "withdrawn", { keeper })); assert.deepEqual([stored(o).status, stored(o).request], ["withdrawn", null]);
});
test("api: starting again: the same pools keep the keeper wallet; others get a new one, only once the old one is empty, and the old one stays on record", async () => {
  const { k, o, keeper } = await ready(), stop = async (kw) => { await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper: kw })); };
  assert.equal((await post(await ask(k, "withdraw"))).status, 200); assert.equal((await post(await ask(k, "start"))).status, 409, "still on its way back");
  await stop(keeper); let r = await post(await ask(k, "start")); assert.deepEqual([r.j.one.keeper, r.j.one.status], [keeper, "creating"]); assert.equal((await get(`owner=${o}&deposit=2`)).status, 409, "no deposit before Morph Guardian says ready");
  await stop(keeper); cards(); w.sol[keeper] = 0.5; assert.equal((await post(await ask(k, "start"))).status, 409);
  w.sol[keeper] = 0; w.coins[keeper] = [B.BIG[1].mint]; assert.equal((await post(await ask(k, "start"))).status, 409); w.coins[keeper] = [pk()]; // (someone else's junk coin doesn't count)
  r = await post(await ask(k, "start")); assert.equal(r.status, 200, JSON.stringify(r.j)); assert.deepEqual([r.j.one.keeper, r.j.one.old], [null, [keeper]]); assert.equal(stored(o).old[0].subOrgId, SUB);
  assert.equal((await get(`owner=${o}&deposit=2`)).status, 409); clock = Math.max(clock, stored(o).askedAt);
  assert.equal((await post(await update(o, "withdrawn", { keeper, at: stored(o).askedAt - 1 }))).status, 409, "a late word about the old wallet"); assert.equal(stored(o).keeper, null);
  const two = pk(); await post(await update(o, "ready", { keeper: two, subOrgId: SUB })); assert.equal(stored(o).keeper, two); assert.equal((await post(await update(o, "running", { keeper }))).status, 409);
});
test("api: no new wallet was made: the old one comes back, so it can still be emptied", async () => {
  const { k, o, keeper } = await ready(); await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); cards(); assert.equal((await post(await ask(k, "start"))).j.one.keeper, null); clock = Math.max(clock, stored(o).askedAt);
  assert.equal((await post(await update(o, "failed", { keeper, note: "it still holds a position" }))).status, 200); const s = stored(o); assert.deepEqual([s.keeper, s.subOrgId, s.status, s.old.length], [keeper, SUB, "failed", 0]);
  assert.equal((await post(await ask(k, "withdraw"))).j.one.keeper, keeper);
});
test("api: a refused start is answered \"withdrawn\": with the same keeper wallet and with new pools, the old one comes back with the note", async () => {
  for (const fresh of [false, true]) { const { k, o, keeper } = await ready(); await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); if (fresh) cards(); assert.equal((await post(await ask(k, "start"))).j.one.keeper, fresh ? null : keeper);
    clock = Math.max(clock, stored(o).askedAt); assert.equal((await post(await update(o, "withdrawn", { keeper, note: "why" }))).status, 200); const s = stored(o); assert.deepEqual([s.status, s.keeper, s.note, s.request, s.old.length], ["withdrawn", keeper, "why", null, 0]); }
});
test("api: a start nobody answered can be asked again after its ten minutes", async () => {
  const { k, o } = person(); await post(await ask(k, "start")); const first = stored(o); await post(await ask(k, "start")); assert.equal(stored(o).signed.sig, first.signed.sig);
  put(`onedeposit/${o}`, { ...first, askedAt: Date.now() - 11 * 60e3 }); await post(await ask(k, "start")); assert.notEqual(stored(o).signed.sig, first.signed.sig);
});
test("api: an old withdraw sent again by anyone changes nothing: not a newer start, not twice; a new one is still taken", async () => {
  const { k, o, keeper } = await ready(), wd = await ask(k, "withdraw"); await post(wd); assert.equal((await get("guardian=1")).j.keepers[0].signed.sig, wd.sig, "anyone can read it");
  clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); assert.equal((await post(wd)).status, 200); assert.equal(stored(o).status, "withdrawn");
  await post(await ask(k, "start")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "ready", { keeper })); await post(await update(o, "running", { keeper }));
  const before = stored(o), r = await post(wd); assert.deepEqual([r.status, r.j.one.status], [200, "running"]); assert.deepEqual(stored(o), before); assert.equal((await post(await ask(k, "withdraw"))).j.one.status, "withdrawing");
  // ...also when new pools gave it a new keeper wallet, and when that was refused and the old one came back
  clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); cards(); await post(await ask(k, "start")); await post(wd); assert.equal(stored(o).status, "creating");
  clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper, note: "no" })); await post(wd); assert.equal(stored(o).status, "withdrawn");
});
test("api: no start until three coins have pools: a keeper wallet keeps its list for good", async () => {
  cards(2); let { j } = await get(); assert.deepEqual(j.pools, []); assert.match(offer({ info: j, mine: null }).off, /worked out/); const c = JSON.parse(w.db.get("bigcoins/cards").v), pools = Object.values(c).flatMap((x) => x.pools.map((pool) => ({ pool, mint: B.BIG.find((b) => b.id === x.id).mint })));
  assert.equal((await post(await ask(person().k, "start", { pools }))).status, 409); cards(3); assert.equal((await get()).j.pools.length, 6);
});
test("api: throwaway wallets: a start takes its place for two hours however it ends; an unfunded wallet past that pays in only if there's room", async () => {
  process.env.MORPH_ONE_MAX = "2"; const one = await ready(); let made = 1; for (let i = 0; i < 6; i++) { const p = person(); if ((await post(await ask(p.k, "start"))).status === 200) made++; await post(await ask(p.k, "withdraw")); await post(await update(p.o, "withdrawn")); } assert.equal(made, 2);
  const age = (o, ms) => put(`onedeposit/${o}`, { ...stored(o), startedAt: Date.now() - ms }); for (const x of (await get("guardian=1")).j.keepers) age(x.owner, 7200e3 + 1);
  assert.equal((await get(`owner=${one.o}&deposit=2`)).status, 200, "late, but there's room"); assert.equal((await get(`owner=${one.o}`)).j.full, false);
  const late = [one]; for (let i = 0; i < 3; i++) { const x = await ready(); age(x.o, 7200e3 + 1); late.push(x); } let paid = 0; for (const x of late) if ((await get(`owner=${x.o}&deposit=2`)).status === 200) { paid++; w.sol[x.keeper] = 2; } assert.equal(paid, 2, "paid, not seen by the server yet: it counts");
  assert.equal((await post(await ask(person().k, "start"))).status, 429); w.sol = Object.fromEntries(Object.entries(w.sol).filter(([k]) => !late.some((x) => x.keeper === k)));
  await ready(); await ready(); assert.equal((await get(`owner=${one.o}&deposit=2`)).status, 429); const m = (await get(`owner=${one.o}`)).j; assert.equal(m.full, true); assert.match(offer({ info: (await get()).j, mine: m, holds: 0 }).off, /taken/);
  put(`onedeposit/${one.o}`, { ...stored(one.o), status: "running" }); assert.equal((await get(`owner=${one.o}&deposit=2`)).status, 200, "one that runs is never held back");
});
test("api: the Guardian's list leaves out what ended over a day ago, without reading it again; its owner still finds it, and a new request puts it back", async () => {
  const p = []; for (let i = 0; i < 5; i++) { const x = await ready(); await post(await ask(x.k, "withdraw")); clock = Math.max(clock, stored(x.o).askedAt); await post(await update(x.o, "withdrawn", { keeper: x.keeper })); p.push(x); }
  const list = async () => (await get("guardian=1")).j.keepers.map((x) => x.owner); assert.equal((await list()).length, 5, "for a day it stays: a request and an update may cross");
  for (const x of p) put(`onedeposit/${x.o}`, { ...stored(x.o), updatedAt: Date.now() - 86401e3 }); assert.deepEqual(await list(), []); w.reads = 0; await list(); await get(`owner=${pk()}`); assert.equal(w.reads, 1, "only that owner's record");
  assert.equal((await get(`owner=${p[0].o}`)).j.one.keeper, p[0].keeper); await post(await ask(p[0].k, "withdraw")); assert.deepEqual(await list(), [p[0].o]); await post(await ask(p[1].k, "start")); assert.equal((await list()).length, 2);
});
test("api: a withdraw asked for at the very moment its old entry is dropped still reaches Morph Guardian", async () => {
  for (const when of ["before", "after"]) { const { k, o, keeper } = await ready(); await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); put(`onedeposit/${o}`, { ...stored(o), updatedAt: Date.now() - 86401e3 });
    const wd = await ask(k, "withdraw"), start = get("guardian=1"); if (when === "after") await start; else w.dropping = async (_n, key) => { if (key === o) { w.dropping = null; assert.equal((await post(wd)).status, 200); } };
    await start; if (when === "after") await post(wd); assert.ok((await get("guardian=1")).j.keepers.some((x) => x.owner === o && x.signed.action === "withdraw"), when); }
});
test("api: a running record that lost its live entry gets it back with the next request, so a withdraw can't stay unseen", async () => {
  const { k, o } = await ready(); w.db.delete(`onedeposit-live/${o}`); assert.ok(!(await get("guardian=1")).j.keepers.some((x) => x.owner === o));
  assert.equal((await post(await ask(k, "withdraw"))).status, 200); assert.ok((await get("guardian=1")).j.keepers.some((x) => x.owner === o && x.signed.action === "withdraw"));
});
test("api: the deposit is one transfer of exactly that much, from the owner to the keeper wallet on record; 2 to 10 SOL counting what's in", async () => {
  const { o, keeper } = await ready(), dep = (x) => get(`owner=${o}&deposit=${x}`), r = await dep("2.5"), tx = Transaction.from(Buffer.from(r.j.tx, "base64")), ix = tx.instructions;
  assert.equal(ix.length, 1); assert.ok(ix[0].programId.equals(SystemProgram.programId)); assert.deepEqual(ix[0].keys.map((x) => x.pubkey.toBase58()), [o, keeper]); assert.equal(ix[0].data.readBigUInt64LE(4), 2_500_000_000n); assert.equal(tx.feePayer.toBase58(), o); assert.equal(r.j.keeper, keeper);
  for (const x of ["", "0", "-1", "1e1", "abc", "1.9", "10.000000001", "2.0000000001", "99999999999"]) assert.equal((await dep(x)).status, 400, x);
  w.sol[keeper] = 0.00001; assert.equal((await dep("10")).status, 200, "dust isn't a deposit"); w.sol[keeper] = 6; assert.equal((await dep("4")).status, 200); assert.equal((await dep("4.1")).status, 400);
  w.sol[keeper] = 0.3; await post(await update(o, "running", { keeper, view: { putIn: 9 } })); assert.equal((await dep("1")).status, 200); assert.equal((await dep("1.5")).status, 400);
  await post(await update(o, "running", { keeper, view: { putIn: 2, free: 0.3 } })); w.sol[keeper] = 8.3; assert.equal((await dep("0.1")).status, 400, "8 more came in since the last look"); w.sol[keeper] = 0.3000004; assert.equal((await dep("8")).status, 200);
  assert.equal((await get(`owner=${pk()}&deposit=2`)).status, 409); beat({ one: false }); assert.equal((await dep("1")).status, 409); assert.equal((await get("owner=abc")).status, 400);
});
test("the heartbeat keeps the One Deposit flag, as a plain true only", () => assert.match(readFileSync("netlify/functions/guardian.mjs", "utf8"), /\.\.\.\(r\.one === true \? \{ one: true \} : \{\}\)/));

// ---- what the page offers ----
const INFO = { open: true, guardian: true, pools: [{ pool: "p", mint: "m" }], coins: [] }, KEEPER = pk(), rec = (status, o = {}) => ({ open: true, full: false, one: { status, keeper: KEEPER, request: { at: Date.now() }, ...o } });
test("page: what's offered in every state; there's always a way out when there may be money in it", () => {
  const at = (mine, o = {}) => offer({ info: INFO, mine, ...o });
  assert.deepEqual([at(null).form, at(null).off, at(null).out], ["start", null, null]);
  for (const [o, re] of [[{ info: null }, /load/], [{ info: { ...INFO, open: false } }, /tested/], [{ info: { ...INFO, guardian: false } }, /isn't ready/], [{ info: { ...INFO, pools: [] } }, /worked out/]]) assert.match(at(null, o).off, re);
  assert.match(at({ one: null, open: true, full: true }).off, /taken/);
  for (const st of ["creating", "ready", "running", "withdrawing", "withdrawn", "failed"]) for (const info of [INFO, null, { ...INFO, open: false, guardian: false, pools: [] }]) for (const holds of [null, 0, 5]) { const o = at({ ...rec(st), open: info === INFO }, { info, holds }); assert.ok(o.out, st); if (info !== INFO && o.form) assert.ok(o.off, `${st}: no money in while it's off`); }
  assert.ok(at(undefined).out); assert.equal(at(undefined).form, null);
  assert.equal(at(rec("creating", { keeper: null })).form, null, "never a deposit before the wallet is there"); assert.equal(at(rec("creating", { keeper: null, request: { at: 1 } })).form, "start"); assert.equal(at(rec("failed", { keeper: null })).out, null);
  assert.equal(at(rec("ready"), { holds: 0 }).form, "deposit"); assert.equal(at(rec("ready"), { holds: 3 }).form, null); assert.deepEqual([at(rec("ready"), { holds: 1 }).lo, at(rec("ready"), { holds: 1 }).hi], [1, 9]);
  assert.equal(at(rec("running", { view: { putIn: 6 } })).hi, 4); assert.equal(at(rec("running", { view: { putIn: 10 } })).form, null); assert.equal(at(rec("running", { view: { putIn: 1 } })).lo, 1);
});
test("page: the running view shows the report, escaped", () => {
  const h = oneHtml({ status: "running", keeper: KEEPER, note: "<b>", guardianAt: Date.now(), view: { putIn: 5, total: 5.04321, free: 1, walls: [{ symbol: "<img>", sol: 1.5, coin: 0.00001234, holds: true }, { symbol: "ZEC", sol: 1.6, coin: 0, holds: false }], moves: [{ at: 1, text: "old", sig: "x\"><script>" }, { at: 2, text: "new<", sig: "5".repeat(88) }] } });
  assert.doesNotMatch(h, /<img|<script|<b>\s*<\/p|e-\d/); assert.match(h, /5\.043 SOL/); assert.match(h, /new&#60;/); assert.match(h, />0\.0000123</); assert.match(h, /Waiting for the price to come back/); assert.ok(h.indexOf("new&#60;") < h.indexOf("old")); assert.ok(h.includes(`solscan.io/tx/${"5".repeat(88)}`));
  assert.match(oneHtml({ status: "running", keeper: KEEPER, view: null }), /first numbers/); assert.equal(oneHtml(null), "");
  assert.match(todayText({ pools: [], coins: [] }), /no coin looks good/);
});
test("page: what's held aside is the server's own number, and it's said for the amount typed", () => {
  assert.equal(WALL_RENT, G.WALL_RENT); for (const x of [0, 0.5, 2, 9.37]) for (const n of [0, 1, 2, 3, 4]) assert.equal(works(x, n), G.freeSol(x, n));
  const f = (o, add, x) => splitText({ lo: 0.1, hi: 10, ...o }, add, x);
  assert.equal(f({ form: "start" }, 2), "2 SOL: about 1.36 can work in the walls, about 0.64 is held aside for position rent and network fees. The rent comes back when you take everything out."); assert.match(f({ form: "deposit" }, 5), /^5 SOL: about 4\.36 can work/); assert.match(f({ form: "deposit" }, 1, { used: 1 }), /^2 SOL: about 1\.36 can work/);
  assert.match(f({ form: "more" }, 3, { view: { free: 0.1, walls: [1, 2, 3] } }), /three walls open, new SOL waits/); assert.match(f({ form: "more" }, 3, { view: { free: 0.5, walls: [1] } }), /^3 SOL: all of it/); assert.match(f({ form: "more" }, 2, { view: { free: 0.02, walls: [] } }), /about 1\.38 can work in the walls, about 0\.62/);
  for (const x of [0, 11, NaN]) assert.equal(f({ form: "start" }, x), ""); assert.equal(f({ form: null }, 2), "");
});
test("page: the running view adds up to the total, with and without coins, also from a report without the rent", () => {
  const rent = 0.516655, w3 = (o = {}) => [0.4533, 0.4559, 0.4585].map((x, i) => ({ symbol: `C${i}`, sol: x, coin: 0, ...(i ? {} : o) })), rows = (v) => Object.fromEntries([...oneHtml({ status: "running", keeper: KEEPER, view: { putIn: 2, moves: [], ...v } }).match(/<dl class="where">.*?<\/dl>/s)[0].matchAll(/<dt>(.*?)<\/dt><dd>(.*?) SOL</g)].map((x) => [x[1], Number(x[2])]));
  for (const [v, want] of [[{ walls: w3(), free: 0.1156, rent, total: 1.999955 }, { "SOL in walls": 1.368, "SOL waiting": 0.016, "Held aside for rent and fees": 0.616 }], [{ walls: w3({ coin: 3 }), free: 0.1156, rent, total: 2.3 }, { "Coins, at today's price": 0.3 }], [{ walls: w3(), free: 0.1156, total: 1.999955 }, { "SOL in walls": 1.368 }], [{ walls: w3(), free: 5.1156, rent, total: 7 }, { "SOL waiting": 5.016 }], [{ walls: [], free: 2, rent: 0, total: 2 }, { "SOL waiting": 1.36, "Held aside for rent and fees": 0.64 }], [{ walls: [], coins: [{ symbol: "X", amount: 2 }], free: 1, rent: 0, total: 1.5 }, { "Coins, at today's price": 0.5 }]]) {
    const r = rows(v); for (const [k, x] of Object.entries(want)) assert.equal(r[k], x, `${k} ${JSON.stringify(r)}`); assert.ok(Math.abs(Object.values(r).reduce((a, b) => a + b) - v.total) < 0.0011, JSON.stringify(r)); }
});

// ---- the page itself: site/one.ts bundled and run with a fake page and wallet against the API above ----
const page = buildSync({ entryPoints: ["site/one.ts"], bundle: true, write: false, format: "iife", target: "es2022", define: { __PRIVATE_PAGE__: "false" } }).outputFiles[0].text, SIG = "5".repeat(88);
async function open(k, { sends = async () => ({ signature: SIG }), storage = new Map(), yes = true } = {}) {
  const o = k.publicKey.toBase58(), els = {}, log = [], timers = [], el = (id) => (els[id] ||= { id, value: "", hidden: false, innerHTML: "", textContent: "", style: {}, on: {}, addEventListener(t, f) { this.on[t] = f; }, querySelector: () => el("x"), setAttribute() {}, appendChild() {} });
  el("amt").value = "2";
  storage.set("morph_wallet", o); storage.set("morph_wallet_name", "Phantom");
  const provider = { isPhantom: true, publicKey: k.publicKey, connect: async () => ({ publicKey: k.publicKey }), on() {}, signMessage: async (m) => { log.push("message"); return { signature: ed25519.sign(m, k.secretKey.slice(0, 32)) }; },
    signAndSendTransaction: async (tx) => { const ix = tx.instructions[0]; log.push(`deposit ${Number(ix.data.readBigUInt64LE(4)) / 1e9} ${ix.keys[1].pubkey.toBase58()}`); const r = await sends(tx); w.sol[ix.keys[1].pubkey.toBase58()] = (w.sol[ix.keys[1].pubkey.toBase58()] || 0) + Number(ix.data.readBigUInt64LE(4)) / 1e9; return r; } };
  const g = { solanaWeb3: { Transaction }, localStorage: { getItem: (x) => storage.get(x) ?? null, setItem: (x, v) => void storage.set(x, v), removeItem: (x) => void storage.delete(x) }, document: { getElementById: el, createElement: () => el("new"), head: el("head"), body: el("body"), referrer: "" },
    navigator: { userAgent: "" }, location: new URL("https://x/one"), confirm: (t) => { log.push(`confirm ${t}`); return yes; }, history: { replaceState() {} }, setTimeout: (f, ms) => { if (ms >= 5000) { timers.push(f); return timers.length; } return setTimeout(f, 0); }, clearTimeout: (i) => { if (typeof i === "number" && timers[i - 1]) timers[i - 1] = null; },
    fetch: async (u, init) => { const x = String(u); if (x.startsWith("/api/onedeposit")) { if (w.siteDown && !init) throw new Error("down"); if (w.fake && x.includes("&deposit=")) return new Response(w.fake); const r = await fn(new Request(`https://x${x}`, init)); if (w.postLost && init) throw new TypeError("Failed to fetch"); return r; } if (x.startsWith("/api/balance")) return new Response(JSON.stringify({ sol: w.lag?.[new URL(`https://x${x}`).searchParams.get("owner")] ?? w.sol[new URL(`https://x${x}`).searchParams.get("owner")] ?? 0 })); if (x.startsWith("/api/status")) return new Response(JSON.stringify({ state: "confirmed" })); return new Response("{}"); } };
  g.window = { ...g, phantom: { solana: provider }, addEventListener() {}, dispatchEvent() {} }; g.window.window = g.window;
  new Function(...Object.keys(g), page)(...Object.values(g));
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 1)); };
  await settle();
  return { els, log, storage, press: async (id) => { if (els[id].hidden || els[id].disabled) throw new Error(`${id} can't be pressed: ${els.state.textContent} / ${els.why.textContent}`); await els[id].on.click(); await settle(); }, wait: async () => { const t = timers.splice(0).filter(Boolean); for (const f of t) f(); await settle(); }, toast: () => els.__toast?.innerHTML || "" };
}
test("page: Start signs once, waits for the keeper wallet, then asks for exactly one deposit to it", async () => {
  const { k, o } = person(), p = await open(k), keeper = pk(); p.els.amt.value = "5"; assert.match(p.els.go.textContent, /Start/); await p.press("go");
  assert.deepEqual(p.log, ["message"]); assert.match(p.els.state.textContent, /Making your keeper wallet/); await p.wait(); assert.equal(p.els.form.hidden, true); assert.deepEqual(p.log, ["message"], "nothing asked before the wallet is there");
  await post(await update(o, "ready", { keeper })); await p.wait(); assert.deepEqual(p.log, ["message", `deposit 5 ${keeper}`]); await p.wait(); assert.equal(p.log.length, 2); assert.match(p.els.state.textContent, /Your SOL is in/); assert.equal(p.els.form.hidden, true);
});
test("page: closed halfway, it goes on from the record: no second message, the amount is remembered, and nothing is asked without a press", async () => {
  const { k, o } = person(), a = await open(k), keeper = pk(); a.els.amt.value = "3"; await a.press("go"); await post(await update(o, "ready", { keeper }));
  const b = await open(k, { storage: a.storage }); assert.deepEqual(b.log, []); assert.match(b.els.state.textContent, /One step left/); assert.equal(b.els.amt.value, "3"); await b.press("go"); assert.deepEqual(b.log, [`deposit 3 ${keeper}`]);
  const c = await open(k, { storage: a.storage }); assert.equal(c.els.form.hidden, true, "it's in: no second deposit offered"); assert.equal(c.els.out.hidden, false);
});
test("page: a deposit whose answer got lost warns before another one; a no in the wallet sends nothing", async () => {
  const { k, o } = person(), keeper = pk(); await post(await ask(k, "start")); await post(await update(o, "ready", { keeper }));
  let why = Object.assign(new Error("User rejected the request."), { code: 4001 }); const p = await open(k, { sends: async () => { throw why; }, yes: false });
  await p.press("go"); assert.match(p.toast(), /Nothing was sent/); why = new Error("message channel closed"); await p.press("go"); assert.match(p.toast(), /confirm whether it was sent/);
  await p.press("go"); assert.match(p.log.at(-1), /^confirm .*may still be on its way/); assert.equal(p.log.filter((x) => x.startsWith("deposit")).length, 2);
});
test("page: paid once, the balance read is behind: it isn't asked for again, also after a reload; once it's all home, a new start asks again", async () => {
  const { k, o } = person(), p = await open(k), keeper = pk(); await p.press("go"); await post(await update(o, "ready", { keeper })); w.lag = { [keeper]: 0 }; await p.wait(); assert.equal(p.log.filter((x) => x.startsWith("deposit")).length, 1);
  await p.wait(); assert.match(p.els.state.textContent, /Your SOL is in/); assert.equal(p.els.form.hidden, true); const q = await open(k, { storage: p.storage }); assert.equal(q.els.form.hidden, true); assert.match(q.els.state.textContent, /Your SOL is in/);
  await q.press("out"); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper })); w.sol[keeper] = 0; w.lag = null; await q.wait(); await q.press("go"); await post(await update(o, "ready", { keeper })); await q.wait(); assert.deepEqual(q.log.slice(-2), ["message", `deposit 2 ${keeper}`]);
});
test("page: the held-aside line follows the typing; SOL that came in after a withdraw is said; a lost answer is said in plain words", async () => {
  const { k, o, keeper } = await ready(), p = await open(k); assert.match(p.els.split.textContent, /^2 SOL: about 1\.36/); p.els.amt.value = "5"; p.els.amt.on.input(); assert.match(p.els.split.textContent, /^5 SOL: about 4\.36/); p.els.amt.value = "x"; p.els.amt.on.input(); assert.equal(p.els.split.hidden, true);
  await post(await ask(k, "withdraw")); clock = Math.max(clock, stored(o).askedAt); await post(await update(o, "withdrawn", { keeper, note: "Everything was sent back to your wallet." })); w.sol[keeper] = 3; await p.wait(); assert.match(p.els.state.textContent, /^3 SOL is in your keeper wallet now/); assert.equal(p.els.out.hidden, false);
  const n = person(), q = await open(n.k); w.postLost = true; await q.press("go"); w.postLost = false; assert.match(q.toast(), /answer from Morph&#39;s site got lost.*No SOL was sent/); await q.wait(); assert.match(q.els.state.textContent, /Making your keeper wallet/);
});
test("page: a built deposit to any other wallet, or of another amount, never reaches the owner's wallet", async () => {
  const { k, o } = person(), keeper = pk(); await post(await ask(k, "start")); await post(await update(o, "ready", { keeper }));
  for (const [to, sol, says] of [[pk(), 2, keeper], [pk(), 2, null], [keeper, 3, keeper]]) {
    const q = await open(k), tx = new Transaction({ feePayer: k.publicKey, recentBlockhash: pk() }).add(SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: new PublicKey(to), lamports: sol * 1e9 })).serialize({ requireAllSignatures: false }).toString("base64");
    w.fake = JSON.stringify({ tx, keeper: says || to }); q.els.amt.value = "2"; await q.press("go"); w.fake = null; assert.deepEqual(q.log, [], `${to} ${sol}`); assert.match(q.toast(), /keeper wallet|amount/);
  }
});
test("page: take everything out works from any state, also when the record can't be read", async () => {
  const { k, o } = person(); await post(await ask(k, "start")); const p = await open(k); await p.press("out"); assert.deepEqual(stored(o).signed.action, "withdraw"); assert.match(p.els.state.textContent, /on its way back/);
  const b = await ready(); w.siteDown = true; const q = await open(b.k); assert.match(q.els.state.textContent, /Couldn't read/); assert.equal(q.els.form.hidden, true); await q.press("out"); w.siteDown = false; assert.equal(stored(b.o).status, "withdrawing");
  const c = await ready(); put(`onedeposit/${c.o}`, { ...stored(c.o), lastAt: Date.now() + 300e3 }); await (await open(c.k)).press("out"); assert.ok(stored(c.o).signed.at > Date.now() + 299e3, "newer than a request from a device whose clock runs ahead");
});
test("page: closed gate: Start is off with one line why, and the wallet is asked for nothing", async () => {
  process.env.MORPH_ONE_OPEN = "0"; const p = await open(person().k); assert.equal(p.els.go.disabled, true); assert.match(p.els.why.textContent, /tested/); await assert.rejects(p.press("go")); assert.deepEqual(p.log, []);
});
test("wiring: the page is built, routed, in the menu and linked; plain words about losing money", () => {
  const s = (f) => readFileSync(f, "utf8"), h = s("site/one.html");
  assert.match(s("site/build.ts"), /"one"/); assert.match(s("netlify.toml"), /from = "\/one"\n {2}to = "\/one\.html"/); assert.match(s("site/menu.ts"), /\["\/one", "One Deposit"/); assert.match(s("site/docs.html"), /<h2 id="one-deposit">/);
  for (const f of ["big", "run", "docs"]) assert.match(s(`site/${f}.html`), /href="\/one"/);
  assert.match(h, /It can lose money/); assert.match(h, /Not a promise/); assert.doesNotMatch(h, /\$MORPH|—/);
});
