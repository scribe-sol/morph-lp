// The stale-while-revalidate cache behind /api/project-stats and /api/discover (netlify/lib/snapshot.mjs,
// netlify/lib/discover-cache.mjs): fresh, stale and empty-cache cases, the CDN headers, and the real function files
// (bundled with a fake Netlify Blobs) answering from the saved copy without any outside call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { CACHES, blobCache, readThrough, rebuild, readEnvelope, cdnHeaders, jsonAnswer, waitUntilOf, _resetInflight } from "../netlify/lib/snapshot.mjs";
import { packSnapshot, unpackSnapshot, discoverAnswer, refreshDiscover, RAW_TTL, RAW_KEEP } from "../netlify/lib/discover-cache.mjs";
import { DEFAULTS, QUALITY, BOARD, filterJupiter, rank, parseThresholds } from "../netlify/lib/discover.mjs";

const MIN = 60_000;
/** An in-memory cache with call counts. */
function memCache(env = null) {
  const c = { env, loads: 0, saves: 0 };
  c.load = async () => { c.loads++; return c.env; };
  c.save = async (e) => { c.saves++; c.env = e; };
  return c;
}
const clock = (t) => () => t;

// ---- readThrough -----------------------------------------------------------------------------------------------------
test("empty cache: builds once, saves it with its time, answers it (computed)", async () => {
  _resetInflight();
  const cache = memCache();
  let builds = 0;
  const r = await readThrough({ name: "t1", cache, compute: async (at) => { builds++; return { at, n: 1 }; }, freshMs: 10 * MIN, maxStaleMs: 60 * MIN, now: clock(1_000) });
  assert.equal(r.state, "computed");
  assert.deepEqual(r.value, { at: 1_000, n: 1 });
  assert.equal(builds, 1);
  assert.equal(cache.saves, 1);
  assert.deepEqual(cache.env, { v: 1, at: 1_000, value: { at: 1_000, n: 1 } });
});

test("empty cache: concurrent requests share one build", async () => {
  _resetInflight();
  const cache = memCache();
  let builds = 0, release;
  const gate = new Promise((r) => { release = r; });
  const compute = async () => { builds++; await gate; return { n: builds }; };
  const a = readThrough({ name: "t2", cache, compute, freshMs: MIN, maxStaleMs: 2 * MIN });
  const b = readThrough({ name: "t2", cache, compute, freshMs: MIN, maxStaleMs: 2 * MIN });
  await new Promise((r) => setTimeout(r, 5));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(builds, 1);
  assert.deepEqual(ra.value, rb.value);
});

test("empty cache and the build fails: the error goes out (as before)", async () => {
  _resetInflight();
  await assert.rejects(readThrough({ name: "t3", cache: memCache(), compute: async () => { throw new Error("Meteora down"); }, freshMs: MIN, maxStaleMs: 2 * MIN }), /Meteora down/);
});

test("fresh copy: answered as is, nothing built, nothing saved", async () => {
  _resetInflight();
  const cache = memCache({ v: 1, at: 100_000, value: { at: 100_000, x: "saved" } });
  let builds = 0, bg = 0;
  const r = await readThrough({ name: "t4", cache, compute: async () => { builds++; return {}; }, freshMs: 10 * MIN, maxStaleMs: 60 * MIN,
    background: () => { bg++; }, now: clock(100_000 + 9 * MIN) });
  assert.equal(r.state, "fresh");
  assert.equal(r.value.x, "saved");
  assert.equal(r.at, 100_000);
  assert.equal(r.ageMs, 9 * MIN);
  assert.equal(builds, 0); assert.equal(bg, 0); assert.equal(cache.saves, 0);
});

test("stale copy: answered at once with its own time; one background rebuild saves a new copy", async () => {
  _resetInflight();
  const cache = memCache({ v: 1, at: 0, value: { at: 0, x: "old" } });
  const kept = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const compute = async (at) => { await gate; return { at, x: "new" }; };
  const r = await readThrough({ name: "t5", cache, compute, freshMs: 10 * MIN, maxStaleMs: 60 * MIN, background: (p) => kept.push(p), now: clock(20 * MIN) });
  assert.equal(r.state, "stale");
  assert.equal(r.value.x, "old");            // not waiting for the rebuild
  assert.equal(r.at, 0);
  assert.equal(kept.length, 1);
  // a second stale request while the rebuild runs doesn't start another
  await readThrough({ name: "t5", cache, compute, freshMs: 10 * MIN, maxStaleMs: 60 * MIN, background: (p) => kept.push(p), now: clock(20 * MIN) });
  assert.equal(kept.length, 1);
  release();
  await kept[0];
  assert.equal(cache.env.value.x, "new");
  assert.equal(cache.env.at, 20 * MIN);
});

test("stale copy without waitUntil: answered as is, no build in the request", async () => {
  _resetInflight();
  const cache = memCache({ v: 1, at: 0, value: { x: "old" } });
  let builds = 0;
  const r = await readThrough({ name: "t6", cache, compute: async () => { builds++; return {}; }, freshMs: MIN, maxStaleMs: 60 * MIN, now: clock(30 * MIN) });
  assert.equal(r.state, "stale");
  assert.equal(builds, 0);
});

test("too old: built in the request; if that fails, the old copy is answered (fallback) with its old time", async () => {
  _resetInflight();
  const cache = memCache({ v: 1, at: 0, value: { x: "ancient" } });
  const ok = await readThrough({ name: "t7", cache, compute: async (at) => ({ x: "rebuilt", at }), freshMs: MIN, maxStaleMs: 60 * MIN, now: clock(61 * MIN) });
  assert.equal(ok.state, "computed");
  assert.equal(ok.value.x, "rebuilt");
  _resetInflight();
  const cache2 = memCache({ v: 1, at: 0, value: { x: "ancient" } });
  const fb = await readThrough({ name: "t8", cache: cache2, compute: async () => { throw new Error("RPC down"); }, freshMs: MIN, maxStaleMs: 60 * MIN, now: clock(61 * MIN) });
  assert.equal(fb.state, "fallback");
  assert.equal(fb.value.x, "ancient");
  assert.equal(fb.at, 0);
});

test("fallback is capped: a copy older than maxFallbackMs is not answered when the build fails (the error goes out)", async () => {
  _resetInflight();
  const cache = memCache({ v: 1, at: 0, value: { x: "ancient" } });
  await assert.rejects(readThrough({ name: "t8b", cache, compute: async () => { throw new Error("RPC down"); }, freshMs: MIN, maxStaleMs: 60 * MIN, maxFallbackMs: 3 * 60 * MIN, now: clock(3 * 60 * MIN) }), /RPC down/);
  _resetInflight();
  const ok = await readThrough({ name: "t8c", cache, compute: async () => { throw new Error("RPC down"); }, freshMs: MIN, maxStaleMs: 60 * MIN, maxFallbackMs: 3 * 60 * MIN, now: clock(2 * 60 * MIN) });
  assert.equal(ok.state, "fallback");
  // Discover never answers a copy past its stale window (market caps go out of date): an error, as before
  assert.ok(CACHES.discover.maxFallbackMs <= CACHES.discover.maxStaleMs);
  assert.ok(CACHES.projectStats.maxFallbackMs <= 3 * 60 * MIN);
});

test("a malformed or unreadable copy counts as none; a failed save still answers", async () => {
  _resetInflight();
  for (const bad of [{ at: 1, value: {} }, { v: 1, at: "x", value: {} }, { v: 1, at: 5, value: null }, "junk", 42]) {
    _resetInflight();
    const cache = memCache(bad);
    const r = await readThrough({ name: "t9", cache, compute: async () => ({ ok: true }), freshMs: MIN, maxStaleMs: 2 * MIN, now: clock(10) });
    assert.equal(r.state, "computed", JSON.stringify(bad));
  }
  _resetInflight();
  const broken = { load: async () => { throw new Error("blobs down"); }, save: async () => { throw new Error("blobs down"); } };
  const r = await readThrough({ name: "t10", cache: broken, compute: async () => ({ ok: true }), freshMs: MIN, maxStaleMs: 2 * MIN });
  assert.equal(r.state, "computed");
  assert.deepEqual(r.value, { ok: true });
  assert.equal(readEnvelope({ v: 1, at: 3, value: { a: 1 } }).at, 3);
});

test("blobCache: a slow store read counts as no copy (bounded), saves go to setJSON", async () => {
  const slow = { get: () => new Promise((r) => setTimeout(() => r({ v: 1, at: 1, value: {} }), 200)), setJSON: async () => {} };
  const t0 = Date.now();
  assert.equal(await blobCache(slow, "k", { loadTimeoutMs: 20 }).load(), null);
  assert.ok(Date.now() - t0 < 150);
  const saved = [];
  const st = { get: async (k, o) => { assert.deepEqual(o, { type: "json" }); return { k }; }, setJSON: async (k, v) => saved.push([k, v]) };
  const c = blobCache(st, "latest");
  assert.deepEqual(await c.load(), { k: "latest" });
  await c.save({ v: 1 });
  assert.deepEqual(saved, [["latest", { v: 1 }]]);
});

test("rebuild: a build that returns nothing isn't saved", async () => {
  _resetInflight();
  const cache = memCache();
  await assert.rejects(rebuild("t11", cache, async () => null), /nothing to cache/);
  assert.equal(cache.saves, 0);
});

test("headers: browsers ask again, the CDN keeps it briefly and serves stale while it revalidates", async () => {
  const res = cdnHeaders(new Response("{}"), { sMaxAge: 60, swr: 600, state: "stale", ageMs: 125_400 });
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(res.headers.get("netlify-cdn-cache-control"), "public, durable, s-maxage=60, stale-while-revalidate=600");
  assert.equal(res.headers.get("x-morph-cache"), "stale");
  assert.equal(res.headers.get("x-morph-cache-age"), "125");
  assert.equal(waitUntilOf({}), null);
  const got = [];
  waitUntilOf({ waitUntil: (p) => got.push(p) })(1);
  assert.deepEqual(got, [1]);
});

test("jsonAnswer: 200 JSON, or { error } as 502 with no API key", async () => {
  const ok = await jsonAnswer(async () => ({ a: 1 }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { a: 1 });
  const bad = await jsonAnswer(async () => { throw new Error("failed https://mainnet.helius-rpc.com/?api-key=SECRET9 api_key=SECRET9"); });
  assert.equal(bad.status, 502);
  assert.ok(!(await bad.text()).includes("SECRET9"));
  const e = new Error("nope"); e.status = 400;
  assert.equal((await jsonAnswer(async () => { throw e; })).status, 400);
});

test("cache settings: scheduled builders run well inside the fresh window", () => {
  assert.ok(CACHES.projectStats.freshMs >= 2 * 5 * MIN);   // project-stats-refresh: every 5 minutes
  assert.ok(CACHES.discover.freshMs >= 2 * 2 * MIN);       // discover-refresh: every 2 minutes
  assert.ok(CACHES.discover.maxStaleMs <= RAW_KEEP);
});

// ---- Discover's saved read ---------------------------------------------------------------------------------------------
const NOW = Date.UTC(2026, 11, 16, 12);
const M = ["7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr", "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R"];
const POOLS = ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv", "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y"];
function jupToken(i, extra = {}) {
  return { id: M[i], symbol: `C${i}`, name: `Coin ${i}`, icon: `https://ipfs.example/${i}.png`, mcap: 500_000 * (i + 1), usdPrice: 0.001, liquidity: 100_000, holderCount: 2_000,
    organicScore: 70, audit: { isSus: false, mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 20 },
    stats1h: { buyOrganicVolume: 20_000 * (3 - i), sellOrganicVolume: 10_000, priceChange: 5, numNetBuyers: 40 }, stats24h: { priceChange: 12 },
    firstPool: { createdAt: new Date(NOW - 5 * 86400e3).toISOString() }, tags: [], ...extra };
}
function sampleRead(at = NOW) {
  const { kept } = filterJupiter([0, 1, 2].map((i) => jupToken(i)));
  const candidates = kept.map((j) => {
    const i = M.indexOf(j.mint);
    return { mint: j.mint, pool: POOLS[i], poolName: `C${i}-SOL`, symbol: j.symbol, name: j.name, decimals: 6, tvlUsd: 80_000, volume24hUsd: 900_000, fees24hUsd: 9_000,
      binStep: 100, baseFeePct: 1, marketCapMeteora: j.mcap, freezeDisabledMeteora: true, poolCreatedMs: NOW - 4 * 86400e3, reserves: [], jup: j };
  });
  const chain = new Map(candidates.map((c, i) => [c.mint, { mint: { mintAuthority: i === 2, freezeAuthority: false, supply: 1e15, decimals: 6, risky: [] }, holders: { pct: 18 + i, counted: 10, leftOut: 1 } }]));
  const raw = { at, mode: "trending", candidates, solUsd: 200, chain, notes: [], stats: { jupiterLists: 3, jupiterCoins: 3, passedQuality: 3, withPool: 3, dropped: {} } };
  const byMint = new Map(candidates.map((c, i) => [c.mint, { mc: 600_000 * (i + 1), liq: 50_000, ch1h: 3, ch24h: 10, vol1h: 40_000, vol24h: 800_000, buys1h: 100, sells1h: 80,
    firstMs: NOW - 6 * 86400e3, icon: null, url: `https://dexscreener.com/solana/${c.pool}`, pairs: 1 }]));
  const dex = { at: at + 1_000, byMint, solUsd: 201, notes: ["DexScreener note"], rawAt: at };
  return { raw, dex };
}

test("discover: the saved read, packed and unpacked through JSON, gives exactly the answer the request used to build", () => {
  const read = sampleRead();
  const stored = JSON.parse(JSON.stringify(packSnapshot(read)));
  for (const q of [{}, { minMc: "100000" }, { minMc: "1000000", maxTop10: "10" }]) {
    const t = parseThresholds(q);
    const want = rank({ ...read.raw, dex: read.dex.byMint, solUsd: read.raw.solUsd ?? read.dex.solUsd }, t, { depositSol: 1, board: BOARD });
    const got = discoverAnswer(unpackSnapshot(stored), t);
    assert.deepEqual(got.coins, JSON.parse(JSON.stringify(want)));
    assert.equal(got.at, read.dex.at);
    assert.equal(got.pickedAt, read.raw.at);
    assert.deepEqual(got.notes, ["DexScreener note"]);
    assert.equal(got.partial, true);
    assert.deepEqual(got.thresholds, t);
    assert.deepEqual(got.defaults, DEFAULTS);
    assert.deepEqual(got.quality, QUALITY);
    assert.equal(got.checked, 3);
    assert.deepEqual(Object.keys(got), ["at", "pickedAt", "mode", "solUsd", "depositSol", "thresholds", "defaults", "quality", "checked", "stats", "coins", "notes", "partial", "sources", "disclaimer"]);
  }
  assert.ok(discoverAnswer(unpackSnapshot(stored), parseThresholds({})).coins.some((c) => c.checks.find((k) => k.id === "mint")?.status === "fail"));
  assert.throws(() => unpackSnapshot({ raw: {} }), /malformed/);
});

test("discover refresh: reuses a recent heavy read, re-reads DexScreener every time", async () => {
  const prev = packSnapshot(sampleRead(NOW));
  let raws = 0, dexes = 0;
  const readRawFn = async () => { raws++; return sampleRead(NOW + 20 * MIN).raw; };
  const readDexFn = async (_f, mints) => { dexes++; assert.equal(mints.length, 3); return { at: NOW + 99, byMint: new Map(), solUsd: 199, notes: [] }; };
  const a = await refreshDiscover(prev, { now: NOW + 5 * MIN, readRawFn, readDexFn });
  assert.equal(raws, 0); assert.equal(dexes, 1);
  assert.equal(a.raw.at, NOW);
  assert.equal(a.dex.at, NOW + 99);
  assert.equal(a.dex.rawAt, NOW);
  const b = await refreshDiscover(prev, { now: NOW + RAW_TTL, readRawFn, readDexFn });
  assert.equal(raws, 1); assert.equal(dexes, 2);
  assert.equal(b.raw.at, NOW + 20 * MIN);
  assert.equal(b.dex.rawAt, NOW + 20 * MIN);
  const c = await refreshDiscover(null, { now: NOW, readRawFn, readDexFn });
  assert.equal(raws, 2);
  assert.ok(Array.isArray(c.raw.chain) && Array.isArray(c.dex.byMint));
  JSON.stringify(c); // storable
});

test("discover refresh: a failed heavy read keeps the last one for a while, then fails like before", async () => {
  const prev = packSnapshot(sampleRead(NOW));
  const readRawFn = async () => { throw new Error("Couldn't read Meteora's pool list just now. Try again in a minute."); };
  const readDexFn = async () => ({ at: 1, byMint: new Map(), solUsd: null, notes: [] });
  const kept = await refreshDiscover(prev, { now: NOW + 15 * MIN, readRawFn, readDexFn });
  assert.equal(kept.raw.at, NOW);
  await assert.rejects(refreshDiscover(prev, { now: NOW + RAW_KEEP, readRawFn, readDexFn }), /Meteora/);
  await assert.rejects(refreshDiscover(null, { now: NOW, readRawFn, readDexFn }), /Meteora/);
});

// ---- the real function files, with a fake Netlify Blobs: the request path makes no outside call --------------------------
const FAKE_BLOBS = `
export function getStore(o) { const name = typeof o === "string" ? o : o.name; return globalThis.__blobs.store(name); }
`;
function fakeBlobs(seed = {}) {
  const data = new Map(Object.entries(seed).map(([s, kv]) => [s, new Map(Object.entries(kv))]));
  const log = [];
  const of = (s) => { if (!data.has(s)) data.set(s, new Map()); return data.get(s); };
  return {
    data, log,
    store: (name) => ({
      get: async (k) => { log.push(`get ${name}/${k}`); const v = of(name).get(k); return v === undefined ? null : JSON.parse(JSON.stringify(v)); },
      setJSON: async (k, v) => { log.push(`set ${name}/${k}`); of(name).set(k, JSON.parse(JSON.stringify(v))); },
      list: async (o) => { log.push(`list ${name}`); return { blobs: [...of(name).keys()].filter((k) => !o?.prefix || k.startsWith(o.prefix)).map((key) => ({ key })) }; },
    }),
  };
}
async function bundle(dir, fn) {
  const out = join(dir, `${fn}.mjs`);
  await build({ entryPoints: [new URL(`../netlify/functions/${fn}.mjs`, import.meta.url).pathname], bundle: true, platform: "node", format: "esm", target: "node20", outfile: out, logLevel: "error",
    banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
    plugins: [{ name: "fake-blobs", setup(b) { b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "fake-blobs", namespace: "fake" })); b.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: FAKE_BLOBS, loader: "js" })); } }] });
  return (await import(pathToFileURL(out).href)).default;
}
async function withNoNetwork(fn) {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("no network in this test"); };
  try { return { result: await fn(), calls: () => calls }; } finally { globalThis.fetch = real; }
}

test("/api/discover: answers from the saved read with one blob read and no outside call; thresholds still apply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snapcache-"));
  try {
    const handler = await bundle(dir, "discover");
    const at = Date.now() - 3 * MIN;
    globalThis.__blobs = fakeBlobs({ "discover-cache": { latest: { v: 1, at, value: packSnapshot(sampleRead(at)) } } });
    const { result: res, calls } = await withNoNetwork(() => handler(new Request("https://x.test/api/discover?minMc=1000000"), {}));
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(calls(), 0);
    assert.deepEqual(globalThis.__blobs.log, ["get discover-cache/latest"]);
    assert.equal(res.headers.get("x-morph-cache"), "fresh");
    assert.match(res.headers.get("netlify-cdn-cache-control"), /s-maxage=60, stale-while-revalidate=300/);
    assert.equal(d.thresholds.minMc, 1_000_000);
    assert.equal(d.pickedAt, at);
    assert.ok(d.coins.length > 0);
    // no saved read and every source down: the request tries itself (as before) and gives the same plain error
    globalThis.__blobs = fakeBlobs();
    const { result: res2 } = await withNoNetwork(() => handler(new Request("https://x.test/api/discover"), {}));
    assert.equal(res2.status, 502);
    assert.match((await res2.json()).error, /Meteora/);
  } finally { rmSync(dir, { recursive: true, force: true }); delete globalThis.__blobs; }
});

test("/api/project-stats: a saved answer goes out as is (one blob read, no chain or API call); none saved = built once, then saved", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "snapcache-"));
  try {
    const handler = await bundle(dir, "project-stats");
    const at = Date.now() - 2 * MIN;
    const saved = { v: 1, at, stats: { feesSol: { value: 1.5, n: 3 } }, sample: { verified: 3 }, notComputable: [] };
    globalThis.__blobs = fakeBlobs({ "project-stats-cache": { latest: { v: 1, at, value: saved } } });
    const { result: res, calls } = await withNoNetwork(() => handler(new Request("https://x.test/api/project-stats?bust=1"), {}));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), saved);
    assert.equal(calls(), 0);
    assert.deepEqual(globalThis.__blobs.log, ["get project-stats-cache/latest"]);
    assert.equal(res.headers.get("x-morph-cache"), "fresh");
    assert.match(res.headers.get("netlify-cdn-cache-control"), /s-maxage=60, stale-while-revalidate=600/);

    // stale: still answered from the copy; with waitUntil, one rebuild runs in the background and saves a new copy
    globalThis.__blobs = fakeBlobs({ "project-stats-cache": { latest: { v: 1, at: Date.now() - 20 * MIN, value: saved } } });
    const bg = [];
    const { result: res2 } = await withNoNetwork(() => handler(new Request("https://x.test/api/project-stats"), { waitUntil: (p) => bg.push(p) }));
    assert.equal(res2.headers.get("x-morph-cache"), "stale");
    assert.deepEqual(await res2.json(), saved);
    assert.equal(bg.length, 1);
    await withNoNetwork(() => bg[0]);
    const after = globalThis.__blobs.data.get("project-stats-cache").get("latest");
    assert.ok(after.at > at && after.value.v === 1 && after.value.at === after.at, "a newly built answer was saved");

    // empty cache (empty stores): built in the request with the real builder, then saved; same answer shape
    globalThis.__blobs = fakeBlobs();
    const { result: res3 } = await withNoNetwork(() => handler(new Request("https://x.test/api/project-stats"), {}));
    assert.equal(res3.status, 200);
    assert.equal(res3.headers.get("x-morph-cache"), "computed");
    const d = await res3.json();
    for (const k of ["v", "at", "window", "scope", "sample", "tripod", "stats", "leaderboards", "positions", "flags", "notComputable"]) assert.ok(k in d, k);
    assert.ok(d.sample.onchain, "the on-chain check summary is there");
    const env = globalThis.__blobs.data.get("project-stats-cache").get("latest");
    assert.equal(env.at, d.at);
    assert.deepEqual(env.value, d);
  } finally { rmSync(dir, { recursive: true, force: true }); delete globalThis.__blobs; }
});
