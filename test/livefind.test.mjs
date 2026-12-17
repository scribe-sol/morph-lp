// /live without &pool= (netlify/lib/livefind.mjs, /api/live-find) and the /live page's symbol. Fixtures only, no network.
// Run: node --test test/livefind.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { pack as packTokenMetadata } from "@solana/spl-token-metadata";
import {
  SOL, isB58, shortMint, cleanSymbol, solPoolsOf, meteoraSearchUrl, pickPool, ownerPoolsFor, registryOwner, findSymbol, within,
  metaplexPda, parseMetaplex, parseToken22Metadata, fromAsset, fromJupiter, fromMeteora,
} from "../netlify/lib/livefind.mjs";

// the coins that showed "invalid wallet" / "$coin" on /live
const TA = "Hmonn6V5txqdG5sgjQs4nWLRFhqT3oySh1iC4j78urPU", TA_KEEPER = "G6kmU3NjAdsDuVJfJL8gHcJdU3mePugfEWJkpYLE3JmL";
const TA_POOL = "43w1Ui6bAqm2ZaK9WJ4bkJp3JgjqDVa8ZtUUcwmTiJRA"; // (fixture: the real pool starts 43w1…)
const BROK = "AhEQuwVHmBufqe9kNpsPah7qUEdAx4kETLD4R4R9pump", BROK_POOL = "5ouVjaptpiNzPPACUYViUSLS7iVU3Wag9far7me4ZPxw";
const TWO = "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump", TWO_POOL = "cC5kYKLWpD1nmCwvb8YGtZjqNuyAbe58b8HeuZiAuJV";
const OTHER_POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", DEEP = "8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj";
const DEV = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX";

const tok = (address, symbol, name = `${symbol} coin`) => ({ address, symbol, name, decimals: 6 });
const solTok = () => ({ address: SOL, symbol: "SOL", name: "Wrapped SOL", decimals: 9 });
const row = (address, coin, tvl, { coinIsX = true, name } = {}) => ({ address, name: name ?? `${coin.symbol}-SOL`, tvl,
  token_x: coinIsX ? coin : solTok(), token_y: coinIsX ? solTok() : coin, pool_config: { bin_step: 100 }, is_blacklisted: false });

test("Meteora's answer → only this coin's coin/SOL pools, deepest first", () => {
  const ans = { data: [
    row(TA_POOL, tok(TA, "TA"), 5_000),
    row(DEEP, tok(TA, "TA"), 50_000, { coinIsX: false }),
    { ...row(OTHER_POOL, tok(TA, "TA"), 90_000), is_blacklisted: true },
    { ...row("4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", tok(TA, "TA"), 99_000), token_y: tok("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC") },
    row(BROK_POOL, tok(BROK, "BROK"), 70_000),
  ] };
  const p = solPoolsOf(TA, ans);
  assert.deepEqual(p.map((x) => x.pool), [DEEP, TA_POOL]);
  assert.equal(p[0].symbol, "TA");
  assert.deepEqual(solPoolsOf(TA, null), []);
  assert.deepEqual(solPoolsOf(TA, { data: "x" }), []);
  assert.match(meteoraSearchUrl(TA), /^https:\/\/dlmm\.datapi\.meteora\.ag\/pools\?query=Hmonn6V5/);
});

test("TA: no &pool=, owner is the keeper wallet → the pool its keeper reports for, not the deeper one", async () => {
  const meteora = solPoolsOf(TA, { data: [row(TA_POOL, tok(TA, "TA"), 5_000), row(DEEP, tok(TA, "TA"), 50_000)] });
  const reports = { [`${TA_POOL}:${TA_KEEPER}`]: { at: 1_700_000_000_000 }, [`${OTHER_POOL}:${TA_KEEPER}`]: { at: 1_800_000_000_000 }, [`${BROK_POOL}:${DEV}`]: { at: 1 } };
  const asked = [];
  const deps = {
    swarmKeys: async () => Object.keys(reports),
    swarmReport: async (k) => reports[k],
    hostedRecords: async () => [],
    registryEntries: async () => [],
    // OTHER_POOL is the keeper's report for a different coin: read on-chain, it isn't TA/SOL, so it's left out
    poolMints: async (pool) => { asked.push(pool); return pool === OTHER_POOL ? { mintX: BROK, mintY: SOL } : null; },
  };
  const mine = await ownerPoolsFor(TA, TA_KEEPER, meteora, deps);
  assert.deepEqual(mine, [{ pool: TA_POOL, source: "keeper", at: 1_700_000_000_000 }]);
  assert.deepEqual(asked, [OTHER_POOL], "a pool Meteora already lists for this coin isn't read on-chain");
  const p = pickPool({ ownerPools: mine, meteora });
  assert.equal(p.pool, TA_POOL); assert.equal(p.source, "keeper");
  assert.deepEqual(p.pools.map((x) => x.pool), [TA_POOL, DEEP]);
  // &pool= always wins
  assert.equal(pickPool({ override: DEEP, ownerPools: mine, meteora }).pool, DEEP);
  assert.equal(pickPool({ override: DEEP, ownerPools: mine, meteora }).source, "link");
  // a keeper report for a pool Meteora doesn't list (brand new) is still found, once its mints check out on-chain
  const fresh = await ownerPoolsFor(TA, TA_KEEPER, [], { ...deps, poolMints: async (pool) => (pool === TA_POOL ? { mintX: SOL, mintY: TA } : { mintX: BROK, mintY: SOL }) });
  assert.deepEqual(fresh.map((x) => x.pool), [TA_POOL]);
});

test("several owner pools: the keeper's freshest report, then hosted, then the coins list; else the deepest pool", async () => {
  const meteora = solPoolsOf(TA, { data: [row(TA_POOL, tok(TA, "TA"), 5_000), row(DEEP, tok(TA, "TA"), 50_000)] });
  const deps = {
    swarmKeys: async () => [`${TA_POOL}:${TA_KEEPER}`, `${DEEP}:${TA_KEEPER}`],
    swarmReport: async (k) => ({ at: k.startsWith(DEEP) ? 2000 : 1000 }),
  };
  assert.equal(pickPool({ ownerPools: await ownerPoolsFor(TA, TA_KEEPER, meteora, deps), meteora }).pool, DEEP, "freshest keeper report");
  // hosted keeper the owner started (records keyed owner:pool, with mints) and a coins-list entry
  const hosted = await ownerPoolsFor(TA, DEV, meteora, {
    hostedRecords: async () => [{ owner: DEV, pool: TA_POOL, mintX: TA, mintY: SOL, keeper: TA_KEEPER, status: "running", updatedAt: 5 },
      { owner: DEV, pool: OTHER_POOL, mintX: BROK, mintY: SOL, status: "running" }, { owner: DEV, pool: DEEP, mintX: TA, mintY: SOL, status: "failed" }],
    registryEntries: async () => [{ pool: DEEP, owner: DEV, mint: TA, last: 9 }, { pool: OTHER_POOL, owner: DEV, mint: BROK, last: 10 }],
  });
  assert.deepEqual(hosted.map((x) => `${x.source}:${x.pool}`).sort(), [`hosted:${TA_POOL}`, `registry:${DEEP}`]);
  assert.equal(pickPool({ ownerPools: hosted, meteora }).pool, TA_POOL, "hosted beats the coins list");
  // nothing of the owner's: the deepest
  assert.equal(pickPool({ ownerPools: [], meteora }).pool, DEEP);
  assert.equal(pickPool({ ownerPools: [], meteora }).source, "meteora");
  assert.deepEqual(pickPool({}), { pool: null, source: null, pools: [] });
  // stores that fail are skipped, never thrown
  const boom = async () => { throw new Error("blobs down"); };
  assert.deepEqual(await ownerPoolsFor(TA, TA_KEEPER, meteora, { swarmKeys: boom, hostedRecords: boom, registryEntries: boom }), []);
  assert.deepEqual(await ownerPoolsFor(TA, "not a wallet", meteora, {}), []);
});

test("BROK and TWO (pump coins with no traceable creator): found from Meteora / the coins list, owner hint when the link has none", async () => {
  const brok = solPoolsOf(BROK, { data: [row(BROK_POOL, tok(BROK, "BROK"), 12_000), row(DEEP, tok(BROK, "BROK"), 3_000)] });
  assert.equal(pickPool({ ownerPools: await ownerPoolsFor(BROK, "", brok, {}), meteora: brok }).pool, BROK_POOL);
  const two = solPoolsOf(TWO, { data: [row(DEEP, tok(TWO, "TWO"), 80_000)] });
  const reg = [{ pool: TWO_POOL, owner: DEV, mint: TWO, last: 50 }, { pool: TWO_POOL, owner: TA_KEEPER, mint: TWO, last: 99 }, { pool: BROK_POOL, owner: DEV, mint: BROK, last: 100 }];
  const own = await ownerPoolsFor(TWO, "", two, { registryEntries: async () => reg });
  const p = pickPool({ ownerPools: own, meteora: two });
  assert.equal(p.pool, TWO_POOL, "a Morph pool on the coins list beats a deeper outside pool");
  assert.equal(registryOwner(TWO, reg, p.pool), TA_KEEPER, "the freshest wallet running it");
  assert.equal(registryOwner(TWO, reg, "nope"), TA_KEEPER);
  assert.equal(registryOwner(BROK, [], BROK_POOL), null);
});

test("symbols: never empty, never 'coin', no '$'; the short mint is first 4…last 4", () => {
  assert.equal(cleanSymbol("$TA"), "TA");
  assert.equal(cleanSymbol("  BROK\u0000\u0000"), "BROK");
  assert.equal(cleanSymbol("coin"), null); assert.equal(cleanSymbol("COIN"), null); assert.equal(cleanSymbol(""), null); assert.equal(cleanSymbol(null), null);
  assert.equal(cleanSymbol("A\u202eB"), "AB");
  assert.equal(shortMint(TA), "Hmon…urPU");
  assert.equal(isB58(TWO_POOL), true); assert.equal(isB58("43w1…"), false);
});

/** A Token-2022 mint account with the metadata pointer and TokenMetadata extensions, as the chain stores it. */
function token22Mint(mint, name, symbol) {
  const base = Buffer.alloc(165); base.writeUInt32LE(0, 0); base[44] = 6; base[45] = 1; // decimals, initialized
  const tlv = (type, val) => { const h = Buffer.alloc(4); h.writeUInt16LE(type, 0); h.writeUInt16LE(val.length, 2); return Buffer.concat([h, val]); };
  const pointer = Buffer.concat([new PublicKey(mint).toBuffer(), new PublicKey(mint).toBuffer()]);
  const meta = Buffer.from(packTokenMetadata({ updateAuthority: new PublicKey(DEV), mint: new PublicKey(mint), name, symbol, uri: "https://example.invalid/m.json", additionalMetadata: [] }));
  return Buffer.concat([base, Buffer.from([1]), tlv(18, pointer), tlv(19, meta)]);
}
/** A Metaplex metadata account (MetadataV1, names padded with NULs as the program writes them). */
function metaplexAccount(mint, name, symbol) {
  const str = (s, n) => { const b = Buffer.alloc(4 + n); b.writeUInt32LE(n, 0); Buffer.from(s).copy(b, 4); return b; };
  return Buffer.concat([Buffer.from([4]), new PublicKey(DEV).toBuffer(), new PublicKey(mint).toBuffer(), str(name, 32), str(symbol, 10), str("https://x.invalid", 200), Buffer.alloc(20)]);
}

test("on-chain metadata: Token-2022 extension and Metaplex account", () => {
  assert.deepEqual(parseToken22Metadata(token22Mint(TWO, "Two Coin", "TWO")), { name: "Two Coin", symbol: "TWO" });
  assert.deepEqual(parseToken22Metadata(token22Mint(TA, "Ta", "$TA")), { name: "Ta", symbol: "TA" });
  assert.equal(parseToken22Metadata(Buffer.alloc(82)), null, "a plain SPL mint has no extensions");
  assert.equal(parseToken22Metadata(Buffer.concat([Buffer.alloc(166), Buffer.from([19, 0, 200, 0, 1, 2])])), null, "a cut-off extension is no answer");
  assert.equal(parseToken22Metadata(null), null);
  assert.deepEqual(parseMetaplex(metaplexAccount(BROK, "Broke", "BROK")), { name: "Broke", symbol: "BROK" });
  assert.equal(parseMetaplex(Buffer.from([1, 2, 3])), null);
  assert.equal(parseMetaplex(Buffer.concat([Buffer.from([4]), Buffer.alloc(64), Buffer.from([255, 255, 255, 255])])), null);
  assert.ok(isB58(metaplexPda(BROK)));
});

test("asset API, Jupiter and Meteora answers", () => {
  assert.deepEqual(fromAsset({ result: { content: { metadata: { name: "Ta", symbol: "TA" } } } }), { name: "Ta", symbol: "TA" });
  assert.equal(fromAsset({ result: { content: { metadata: { symbol: "" } } } }), null);
  assert.equal(fromAsset({ error: { message: "Method not found" } }), null);
  assert.deepEqual(fromJupiter(BROK, [{ id: "x", symbol: "NOPE" }, { id: BROK, symbol: "BROK", name: "Broke" }]), { name: "Broke", symbol: "BROK" });
  assert.equal(fromJupiter(BROK, [{ id: "x", symbol: "NOPE" }]), null, "only this exact mint");
  assert.equal(fromJupiter(BROK, { error: 1 }), null);
  assert.deepEqual(fromMeteora([{ symbol: null, poolName: "TWO-SOL" }]), { name: null, symbol: "TWO" });
  assert.deepEqual(fromMeteora([{ symbol: null, poolName: "SOL-TA" }]), { name: null, symbol: "TA" });
  assert.equal(fromMeteora([{ symbol: null, poolName: "weird" }]), null);
});

test("findSymbol: Morph's own metadata, then on-chain, asset API, Jupiter, then Meteora; failures skipped", async () => {
  const boom = async () => { throw new Error("down"); };
  const meteora = [{ symbol: "MTR", name: "from meteora" }];
  assert.deepEqual(await findSymbol(meteora, { morph: async () => ({ symbol: "OWN", name: "Own" }), onchain: async () => ({ symbol: "CHAIN" }) }), { symbol: "OWN", name: "Own", from: "morph" });
  assert.equal((await findSymbol(meteora, { morph: async () => null, onchain: async () => parseToken22Metadata(token22Mint(TWO, "Two", "TWO")), jupiter: async () => ({ symbol: "J" }) })).symbol, "TWO");
  assert.equal((await findSymbol(meteora, { morph: boom, onchain: boom, asset: async () => ({ symbol: "coin" }), jupiter: async () => ({ symbol: "TA" }) })).symbol, "TA", "'coin' is never a symbol");
  assert.deepEqual(await findSymbol(Promise.resolve(meteora), { morph: boom }), { symbol: "MTR", name: "from meteora", from: "meteora" });
  assert.deepEqual(await findSymbol(Promise.reject(new Error("x")), {}), { symbol: null, name: null, from: null });
  // a slow source is cut off, not waited on
  const t0 = Date.now();
  assert.equal(await within(30, () => new Promise((r) => setTimeout(() => r("late"), 500))), null);
  assert.ok(Date.now() - t0 < 300);
  assert.equal(await within(100, async () => "ok"), "ok");
});

// ---- the page (site/live.ts, read as source) and the function's wiring ----
const live = readFileSync(new URL("../site/live.ts", import.meta.url), "utf8");
const html = readFileSync(new URL("../site/live.html", import.meta.url), "utf8");
const fn = readFileSync(new URL("../netlify/functions/live-find.mjs", import.meta.url), "utf8");

test("/live: finds the pool itself, never posts a missing creator as the wallet, and never shows '$coin'", () => {
  // no "$" + symbol anywhere in the page's own text (cashtag style), and no literal "coin" default
  assert.doesNotMatch(live, /`\$\$\{sym\}/);
  assert.doesNotMatch(live, /sym = "coin"/);
  assert.doesNotMatch(live, /\$\$\{esc\(sym\)\}/);
  // the page's fetch helper is still defined (every API call on /live goes through it)
  assert.match(live, /^async function j\(url: string, init\?: RequestInit\)/m);
  assert.match(live, /const SHORT = `\$\{COIN\.slice\(0, 4\)\}…\$\{COIN\.slice\(-4\)\}`;/);
  assert.match(live, /sym = plainSym\(find\?\.symbol\) \|\| SHORT;/);
  assert.doesNotMatch(html, /\$MORPH/);
  // the pool is looked up by /api/live-find (owner + &pool= override passed on)
  assert.match(live, /j\(`\/api\/live-find\?mint=\$\{COIN\}\$\{owner \? `&owner=\$\{owner\}` : ""\}\$\{isB58\(poolAddr\) \? `&pool=\$\{poolAddr\}` : ""\}`\)/);
  // the standard-pool check only ever asks as a real wallet (the old code sent coin.creator, null for these coins → "invalid wallet")
  assert.doesNotMatch(live, /user: coin\.creator/);
  assert.match(live, /if \(!isB58\(poolAddr\) && !owner && dev\) poolAddr = await stdPool\(\);/);
  assert.match(live, /if \(!isB58\(poolAddr\) && dev\) poolAddr = await stdPool\(\);/);
  // with &owner= the slow creator trace isn't waited on
  assert.match(live, /const coinP = owner \? Promise\.resolve\(null\) : j\(`\/api\/coin\?mint=\$\{COIN\}`\)\.catch\(\(\) => null\);/);
  // the function: read-only, all outside reads time-limited, the symbol read alongside the pool
  assert.match(fn, /export const config = \{ path: "\/api\/live-find" \};/);
  assert.doesNotMatch(fn, /signTx|sendRawTransaction|Keypair/);
  // addresses must decode to real keys; the whole-store listings are shared for a minute on a warm instance
  assert.match(fn, /if \(!isKey\(mint\)\) throw new HttpError\(400/);
  assert.match(fn, /const coinsList = memo\(/); assert.match(fn, /swarmKeys: \(\) => swarmKeyList\(\)/);
  assert.match(fn, /const symP = findSymbol\(meteoraP,/);
  assert.ok(fn.indexOf("const symP") < fn.indexOf("const meteora = await meteoraP"));
});

test("pickPool: a hosted pool found by the owner's wallet carries the keeper wallet that holds the positions", async () => {
  const { pickPool } = await import("../netlify/lib/livefind.mjs");
  const k = "1kUN47dhhRm4uhHE6sNBscTUTuDCALhRjydZYXC9nbU", p = "5ouVjaptpiNzPPACUYViUSLS7iVU3Wag9far7me4ZPxw";
  const r = pickPool({ ownerPools: [{ pool: p, source: "hosted", at: 1, keeper: k }], meteora: [] });
  assert.equal(r.pool, p); assert.equal(r.source, "hosted"); assert.equal(r.keeper, k);
  const r2 = pickPool({ override: p, ownerPools: [{ pool: p, source: "hosted", keeper: k }] });
  assert.equal(r2.keeper, undefined);
});
