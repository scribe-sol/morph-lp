// node --test test/projectstats-volume.test.mjs — trading volume in the pools Morph manages (Meteora's data API, mocked
// fetch; the Blobs cache is an in-memory object) and new keeper positions from the daily snapshots
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeProjectStats, volumeCandidates, PROJECT, MIN_POOL_SHARE } from "../netlify/lib/projectstats.mjs";
import { poolVolumes, parsePool, parseCandles, METEORA_DATA_API, VOLUME_DEFAULTS } from "../netlify/lib/poolvolume.mjs";
import { drafts, CA } from "../scripts/stats-post.mjs";

const SOLM = "So11111111111111111111111111111111111111112";
const NOW = Date.parse("2026-12-16T12:00:00Z"), MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const OK = () => ({ ok: true });
const addr = (c) => c.repeat(40).slice(0, 40);
const DEV = PROJECT.wallets[0], MAIN = PROJECT.mainPool, BS = PROJECT.backstopPool;
const P1 = addr("A"), U1 = addr("B"), P2 = addr("C"), U2 = addr("D"), KEEPER = addr("E"), M1 = addr("G"), M2 = addr("H"), STRANGER = addr("J"), BIG = addr("K"), U4 = addr("L");
const day = (n) => new Date(NOW - n * DAY).toISOString().slice(0, 10);

const truth = (o) => ({ valueSol: 10, holdSol: 10, outSol: 0, networkFeesSol: 0, feesSol: 0, putInSol: 0, creatorFeesSol: 0, days: 3, since: NOW - 3 * DAY, ...o });
const report = (pool, owner, o = {}) => ({ pool, owner, at: NOW - 5 * MIN, armor: { truth: truth(o.truth || {}), range: {} }, ...(o.extra || {}) });

// the dev runs the main pool and the 2% pool (one report); U1 self-runs P1 (registered); U2's hosted keeper runs P2
const devR = report(MAIN, DEV, { truth: { valueSol: 20, holdSol: 20 }, extra: { backstopPool: BS } });
const u1R = report(P1, U1, { truth: { valueSol: 4, holdSol: 4 } });
const u2R = report(P2, KEEPER, { truth: { valueSol: 1, holdSol: 1 } });
// a stranger's signed report for a pool Morph never built for them, and a registered dust keeper in a very busy pool
const strangerR = report(BIG, STRANGER, { truth: { valueSol: 1000, holdSol: 1 } });
const dustR = report(BIG, U4, { truth: { valueSol: 0.1, holdSol: 0.1 } });
const coins = [{ pool: MAIN, owner: DEV, mint: PROJECT.mint }, { pool: P1, owner: U1, mint: M1 }, { pool: BIG, owner: U4, mint: M2 }];
const hosted = [{ owner: U2, pool: P2, keeper: KEEPER, mintX: M2, mintY: SOLM, status: "running" }];
const reports = [devR, u1R, u2R, strangerR, dustR];

// a real-shaped answer (trimmed from GET https://dlmm.datapi.meteora.ag/pools/9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG
// on 2026-12-17): USD figures, token prices in USD, created_at in ms
const poolJson = (pool, { vol = 5905.3969294207045, fees = 67.71661254309649, tvl = 649.3173538956178, solUsd = 56.14310941209345, coinIsX = true } = {}) => {
  const coin = { address: M1, symbol: "COIN", decimals: 6, price: 0.00011255840510731616 }, sol = { address: SOLM, symbol: "SOL", decimals: 9, price: solUsd };
  return { address: pool, name: "COIN-SOL", token_x: coinIsX ? coin : sol, token_y: coinIsX ? sol : coin, tvl, current_price: 2.011234729201e-6, created_at: 1797105016000,
    volume: { "30m": 6.73, "1h": 31.83, "2h": 260.77, "4h": 433.2, "12h": 2234.19, "24h": vol },
    fees: { "30m": 0.06, "1h": 0.35, "2h": 4.34, "4h": 6.16, "12h": 27.87, "24h": fees },
    protocol_fees: { "24h": 7.47 }, cumulative_metrics: { volume: 64008.05, fees: 972.41 }, is_blacklisted: false };
};
// 4-hour candles: `per` USD each, from `days` days ago up to now (the shape of /pools/<pool>/ohlcv)
const candles = (per = 100, days = 8) => {
  const data = [], t1 = Math.floor(NOW / 1000 / 14_400) * 14_400;
  for (let t = t1 - days * 86_400; t <= t1; t += 14_400) data.push({ timestamp: t, timestamp_str: new Date(t * 1000).toISOString(), open: 1, high: 1, low: 1, close: 1, volume: per });
  return { start_time: data[0].timestamp, end_time: t1, timeframe: "4h", data };
};
const memCache = (init = null) => { const c = { data: init, saves: 0, load: async () => c.data, save: async (v) => { c.saves++; c.data = JSON.parse(JSON.stringify(v)); } }; return c; };
// a mocked fetch: answers[pool] = { info, ohlcv } (objects, or "down" for a 500, or "throw" for a network error)
function mockFetch(answers, calls = []) {
  return async (url) => {
    calls.push(url);
    const m = /\/pools\/([^/?]+)(\/ohlcv)?/.exec(url), a = answers[m?.[1]] || {};
    const body = m?.[2] ? a.ohlcv : a.info;
    if (body === "throw") throw new Error("network down");
    if (body === "down" || body == null) return { ok: false, status: body == null ? 404 : 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
}
const dailyKeys = [
  ...[12, 11, 6, 5, 4, 3, 2, 1, 0].map((n) => `day:${day(n)}:${MAIN}:${DEV}`), // tracked since day 12: every day of the week
  ...[2, 1, 0].map((n) => `day:${day(n)}:${P1}:${U1}`),  // U1 started 2 days ago
  `day:${day(0)}:${P2}:${KEEPER}`,                        // U2's hosted keeper started today
  `day:${day(0)}:${BIG}:${STRANGER}`, `day:${day(0)}:${BIG}:${U4}`,
];
const run = (poolVolume, extra = {}) => computeProjectStats({ reports, coins, hosted, dailyKeys, now: NOW, onchain: OK, poolVolume, ...extra });

test("parse: the real field names; numbers checked; an answer for another pool refused", () => {
  const p = parsePool(MAIN, poolJson(MAIN));
  assert.equal(p.ok, true);
  assert.equal(p.vol24Usd, 5905.3969294207045); assert.equal(p.fees24Usd, 67.71661254309649); assert.equal(p.tvlUsd, 649.3173538956178);
  assert.equal(p.solUsd, 56.14310941209345); assert.equal(p.createdAt, 1797105016000);
  assert.equal(parsePool(MAIN, poolJson(MAIN, { coinIsX: false })).solUsd, 56.14310941209345); // SOL as token X
  assert.deepEqual(parsePool(MAIN, poolJson(P1)), { ok: false, error: "wrongPool" });
  assert.deepEqual(parsePool(MAIN, { address: MAIN, volume: {} }), { ok: false, error: "missingFields" });
  assert.deepEqual(parsePool(MAIN, { address: MAIN, volume: { "24h": -5 } }), { ok: false, error: "missingFields" });
  assert.deepEqual(parsePool(MAIN, null), { ok: false, error: "badAnswer" });
  assert.equal(parsePool(MAIN, { ...poolJson(MAIN), fees: null }).fees24Usd, null);
  assert.equal(parseCandles({ nope: 1 }), null);
  assert.deepEqual(parseCandles({ data: [{ timestamp: 20, volume: 2 }, { timestamp: 10, volume: "1.5" }, { timestamp: 30, volume: "x" }, { timestamp: 5, volume: 9 }] }, 10), [[10, 1.5], [20, 2]]);
});

test("happy path: one look per pool (info + 4h candles), cached for 10 minutes, numbers in the stats", async () => {
  const calls = [], cache = memCache();
  const answers = { [MAIN]: { info: poolJson(MAIN), ohlcv: candles(100) }, [BS]: { info: poolJson(BS, { vol: 500, fees: 10, tvl: 300 }), ohlcv: candles(10) },
    [P1]: { info: poolJson(P1, { vol: 1000, fees: 10, tvl: 2000 }), ohlcv: candles(50) }, [P2]: { info: poolJson(P2, { vol: 200, fees: 2, tvl: 100 }), ohlcv: candles(20) },
    [BIG]: { info: poolJson(BIG, { vol: 5e7, fees: 5e5, tvl: 2e7 }), ohlcv: candles(1e6) } };
  const pools = volumeCandidates({ reports, coins, hosted, now: NOW });
  assert.deepEqual(pools.slice(0, 2), [MAIN, BS]); // ours first
  assert.deepEqual(new Set(pools), new Set([MAIN, BS, P1, P2, BIG])); // the dust keeper is vouched (registered): looked up, judged later
  const { volumes, summary } = await poolVolumes({ pools, cache, fetch: mockFetch(answers, calls), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(summary.looked, pools.length);
  assert.ok(calls.some((u) => u === `${METEORA_DATA_API}/pools/${MAIN}`));
  assert.ok(calls.some((u) => u.startsWith(`${METEORA_DATA_API}/pools/${MAIN}/ohlcv?timeframe=4h&start_time=`)));
  assert.equal(volumes[MAIN].ok, true); assert.ok(volumes[MAIN].candles.length > 40);
  assert.equal(cache.saves, 1);
  // again 5 minutes later: no call at all
  const calls2 = [];
  const again = await poolVolumes({ pools, cache, fetch: mockFetch(answers, calls2), now: NOW + 5 * MIN, opts: { startedAt: Date.now() } });
  assert.equal(calls2.length, 0); assert.equal(again.summary.cached, pools.length);
  // 11 minutes later: looked at again
  const calls3 = [];
  await poolVolumes({ pools, cache, fetch: mockFetch(answers, calls3), now: NOW + 11 * MIN, opts: { startedAt: Date.now() } });
  assert.equal(calls3.length, pools.length * 2);

  const s = run(volumes);
  const v = s.stats.volume24hUsd;
  // main + 2% pool (ours) + P1 (U1: 4 SOL of a 2000/56.14 ≈ 35.6 SOL pool = 11%) + P2 (hosted: 1 SOL of ≈ 1.78 SOL); BIG (no entry) left out.
  // U2's hosted keeper was first seen today (UTC), so P2 counts only today's 4-hour candles (00, 04, 08, 12: 4 × 20), not
  // Meteora's whole rolling 24h (200)
  assert.equal(v.value, 5905.4 + 500 + 1000 + 80);
  assert.equal(v.n, 4); assert.equal(v.of, 5); assert.deepEqual(v.leftOut, { morphShareBelowMin: 1 }); assert.equal(v.partial, 1);
  assert.equal(v.unit, "USD"); assert.equal(v.group, "traction");
  assert.equal(v.byScope.project.value, 6405.4); assert.equal(v.byScope.users.value, 1080);
  assert.equal(v.feesUsd, null); // a partial pool's share of its 24h fees isn't known
  assert.equal(v.byScope.project.feesUsd, r2(67.71661254309649 + 10));
  assert.ok(Math.abs(v.valueSol - 7485.4 / 56.14310941209345) < 1e-4);
  assert.match(v.label, /pools Morph manages/); assert.match(v.definition, /all traders/);
  assert.ok(!s.notComputable.some((x) => x.id === "volume24hUsd" || x.id === "volume7dUsd"));
  assert.ok(s.notComputable.some((x) => x.id === "volumeThroughMorph")); // still not what filled against Morph
  // 7d: the dev reported every day this week → 7 days of candles on the main pool (42 four-hour candles, ±1 at the edge)
  const w = s.stats.volume7dUsd;
  assert.equal(w.n, 4); assert.equal(w.candleHours, 4);
  // candles that started in the last 7 days on the given days ago (0 = today)
  const daysOf = (n) => answers[MAIN].ohlcv.data.filter((c) => c.timestamp * 1000 >= NOW - 7 * DAY && c.timestamp * 1000 <= NOW && [...Array(n).keys()].map(day).includes(new Date(c.timestamp * 1000).toISOString().slice(0, 10))).length;
  // the dev reported every day of the last 7 (the window's first afternoon, 7 days ago, had no report: not counted);
  // U1 started 2 days ago: only its days count; U2's hosted keeper started today
  assert.equal(daysOf(7), 6 * 6 + 4); // 6 whole days + today up to 12:00 (00, 04, 08, 12)
  assert.equal(w.value, daysOf(7) * 100 + daysOf(7) * 10 + daysOf(3) * 50 + daysOf(1) * 20);
  assert.ok(w.notCountedUsd > 0);
  assert.equal(w.label, "Traded in pools Morph manages (all traders), last 7 days");
});

test("the API down: volume stats are notComputable, the endpoint still answers; a recent good look is kept (stale)", async () => {
  const pools = [MAIN, BS, P1, P2];
  const down = { [MAIN]: { info: "down", ohlcv: "down" }, [BS]: { info: "throw", ohlcv: "throw" }, [P1]: { info: "down" }, [P2]: { info: "throw" } };
  const cache = memCache();
  const { volumes, summary } = await poolVolumes({ pools, cache, fetch: mockFetch(down), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(summary.failed, 4);
  for (const p of pools) assert.deepEqual({ ok: volumes[p].ok, error: volumes[p].error }, { ok: false, error: "apiError" });
  const s = run(volumes);
  assert.equal(s.stats.volume24hUsd.value, null); assert.equal(s.stats.volume24hUsd.n, 0);
  assert.equal(s.stats.volume24hUsd.leftOut.apiError, 4);
  assert.ok(s.notComputable.some((x) => x.id === "volume24hUsd")); assert.ok(s.notComputable.some((x) => x.id === "volume7dUsd"));
  // the rest of the stats are unaffected
  assert.equal(s.stats.tvlSol.value, 25.1);
  // nothing read at all (the function's volume step failed): same, and nothing throws
  const none = run(null);
  assert.equal(none.stats.volume24hUsd.value, null); assert.equal(none.stats.volume24hUsd.leftOut.apiNotRead, 5);
  // a fetch that throws synchronously never escapes
  const boom = await poolVolumes({ pools, cache: memCache(), fetch: () => { throw new Error("boom"); }, now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(boom.summary.failed, 4);
  // a good look, then Meteora down 12 minutes later: the good numbers stay (marked stale) for up to an hour, then go
  const c2 = memCache(), good = { [MAIN]: { info: poolJson(MAIN), ohlcv: candles() } };
  await poolVolumes({ pools: [MAIN], cache: c2, fetch: mockFetch(good), now: NOW, opts: { startedAt: Date.now() } });
  const later = await poolVolumes({ pools: [MAIN], cache: c2, fetch: mockFetch(down), now: NOW + 12 * MIN, opts: { startedAt: Date.now() } });
  assert.equal(later.volumes[MAIN].ok, true); assert.equal(later.volumes[MAIN].stale, true);
  // within the 3-minute retry wait: no new call
  const calls = [];
  await poolVolumes({ pools: [MAIN], cache: c2, fetch: mockFetch(down, calls), now: NOW + 13 * MIN, opts: { startedAt: Date.now() } });
  assert.equal(calls.length, 0);
  const old = await poolVolumes({ pools: [MAIN], cache: c2, fetch: mockFetch(down), now: NOW + 61 * MIN, opts: { startedAt: Date.now() } });
  assert.equal(old.volumes[MAIN].ok, false);
  // a cache that can't be read is never overwritten
  const bad = { saves: 0, load: async () => { throw new Error("blobs down"); }, save: async () => { bad.saves++; } };
  const r = await poolVolumes({ pools: [MAIN], cache: bad, fetch: mockFetch(good), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(r.volumes[MAIN].ok, true); assert.equal(bad.saves, 0); assert.equal(r.summary.loadFailed, true);
});

test("a slow API can't hold the endpoint: the run stops at its deadline", async () => {
  const slow = async () => new Promise(() => {}); // never answers
  const t0 = Date.now();
  const { volumes, summary } = await poolVolumes({ pools: [MAIN, BS, P1, P2, M1, M2], fetch: slow, now: NOW, opts: { startedAt: t0, deadlineMs: 300, timeoutMs: 200 } });
  assert.ok(Date.now() - t0 < 2_000);
  assert.ok(summary.looked + summary.skipped <= 6);
  assert.ok(Object.values(volumes).every((e) => e.ok === false));
});

test("missing fields: no 24h volume = pool left out; no fees = feesUsd unknown; no candles = 24h only", async () => {
  const noVol = poolJson(P1); delete noVol.volume;
  const noFees = poolJson(MAIN); delete noFees.fees;
  const answers = { [MAIN]: { info: noFees, ohlcv: { data: "nope" } }, [BS]: { info: poolJson(BS, { vol: 500 }), ohlcv: candles(10) }, [P1]: { info: noVol, ohlcv: candles(50) }, [P2]: { info: { ...poolJson(P2), tvl: null }, ohlcv: candles(20) } };
  const { volumes } = await poolVolumes({ pools: [MAIN, BS, P1, P2], fetch: mockFetch(answers), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(volumes[P1].error, "missingFields");
  assert.equal(volumes[MAIN].candles, null); assert.equal(volumes[MAIN].candlesError, "missingFields");
  const s = run(volumes);
  const v = s.stats.volume24hUsd;
  // MAIN and BS (ours) count; P1 has no volume; P2 is a users' pool whose TVL is unknown, so its Morph share can't be checked
  // (BIG, the dust keeper's pool, wasn't looked up here: notFetched)
  assert.equal(v.n, 2); assert.equal(v.of, 5); assert.equal(v.value, 5905.4 + 500);
  assert.equal(v.feesUsd, null);
  assert.deepEqual(v.leftOut, { missingFields: 1, shareUnknown: 1, notFetched: 1 });
  assert.match(v.note, /3 of 5 pools left out.*floor/);
  const w = s.stats.volume7dUsd;
  assert.equal(w.n, 1); assert.equal(w.leftOut.noCandles, 1);
  // a malformed cache entry can't throw or count
  const junk = run({ [MAIN]: { ok: true, vol24Usd: "lots", candles: "x" }, [BS]: "nope", [P1]: { ok: false, error: "<script>" } });
  assert.equal(junk.stats.volume24hUsd.value, null);
  assert.ok(!JSON.stringify(junk.stats.volume24hUsd).includes("<script>"));
});

test("anti-spoofing: only pools of verified keepers count; a dust position can't borrow a busy pool's volume", async () => {
  const answers = { [MAIN]: { info: poolJson(MAIN), ohlcv: candles(100) }, [BIG]: { info: poolJson(BIG, { vol: 50_000_000, tvl: 20_000_000 }), ohlcv: candles(1e6) } };
  // an entry for a pool no verified keeper runs (the stranger's) is ignored even when it is handed in
  const s = computeProjectStats({ reports: [devR, strangerR], coins, hosted, dailyKeys, now: NOW, onchain: OK, poolVolume: { [MAIN]: { ok: true, at: NOW, ...parsePool(MAIN, poolJson(MAIN)), candles: [] }, [BIG]: { ok: true, at: NOW, ...parsePool(BIG, poolJson(BIG, { vol: 5e7, tvl: 2e7 })), candles: [] } } });
  assert.equal(s.stats.volume24hUsd.value, 5905.4); assert.equal(s.stats.volume24hUsd.of, 2); // main + 2% pool, no BIG
  // the stranger isn't vouched, so the function never even looks the pool up
  assert.ok(!volumeCandidates({ reports: [devR, strangerR], coins, hosted, now: NOW }).includes(BIG));
  // a registered keeper with 0.1 SOL in a $20M pool: fetched, but its share is far below MIN_POOL_SHARE → left out
  const { volumes } = await poolVolumes({ pools: [MAIN, BIG], fetch: mockFetch(answers), now: NOW, opts: { startedAt: Date.now() } });
  const d = computeProjectStats({ reports: [devR, dustR], coins, hosted, dailyKeys, now: NOW, onchain: OK, poolVolume: volumes });
  assert.equal(d.stats.volume24hUsd.value, 5905.4); assert.equal(d.stats.volume24hUsd.leftOut.morphShareBelowMin, 1);
  assert.equal(d.stats.volume7dUsd.leftOut.morphShareBelowMin, 1);
  // the same keeper failing the on-chain check isn't a row at all
  const nope = computeProjectStats({ reports: [devR, dustR], coins, hosted, now: NOW, onchain: () => ({ ok: false, reason: "noPositions" }), poolVolume: volumes });
  assert.equal(nope.stats.volume24hUsd.of, 2);
  // the users' share uses the on-chain value where it was measured, not what the report claims
  const liar = report(BIG, U4, { truth: { valueSol: 1e9, holdSol: 1e9 } });
  const l = computeProjectStats({ reports: [liar], coins, now: NOW, onchain: () => ({ ok: true, chainSol: 0.1 }), poolVolume: volumes });
  assert.equal(l.stats.volume24hUsd.value, null); assert.equal(l.stats.volume24hUsd.leftOut.morphShareBelowMin, 1);
  // a real stake (≥ MIN_POOL_SHARE of TVL, valued on-chain) counts
  const tvlSol = 2e7 / 56.14310941209345;
  const stake = tvlSol * MIN_POOL_SHARE * 1.01;
  const bigR = report(BIG, U4, { truth: { valueSol: stake, holdSol: stake } });
  const bigDays = [3, 2, 1, 0].map((n) => `day:${day(n)}:${BIG}:${U4}`); // running there for days: Meteora's whole 24h
  const big = computeProjectStats({ reports: [bigR], coins, dailyKeys: bigDays, now: NOW, onchain: () => ({ ok: true, chainSol: stake }), poolVolume: volumes });
  assert.equal(big.stats.volume24hUsd.value, 5e7);
  // first seen today (no earlier snapshot): only today's 4-hour candles (00, 04, 08, 12)
  const newBig = computeProjectStats({ reports: [bigR], coins, now: NOW, onchain: () => ({ ok: true, chainSol: stake }), poolVolume: volumes });
  assert.equal(newBig.stats.volume24hUsd.value, 4e6); assert.equal(newBig.stats.volume24hUsd.partial, 1);
  // the wallet holding that much in the pool isn't enough: Morph's keeper must run it (its Truth Card), e.g. not a keeper
  // that withdrew to dust after its last on-chain look, or a wallet with its own manual positions there
  const dustNow = computeProjectStats({ reports: [dustR], coins, now: NOW, onchain: () => ({ ok: true, chainSol: stake }), poolVolume: volumes });
  assert.equal(dustNow.stats.volume24hUsd.value, null); assert.equal(dustNow.stats.volume24hUsd.leftOut.morphShareBelowMin, 1);
  // and one users' pool carrying more than half of the users' volume is flagged, like every other users' sum
  assert.ok(big.flags.some((f) => f.stat === "volume24hUsd"));
});

test("7d counts only days a keeper reported; daily tracking younger than a week says 'since'", () => {
  const e = { ok: true, at: NOW, ...parsePool(MAIN, poolJson(MAIN)), candles: candles(100).data.map((c) => [c.timestamp, c.volume]) };
  // tracking began 2 days ago, the dev reported on those days only
  const dk = [2, 1, 0].map((n) => `day:${day(n)}:${MAIN}:${DEV}`);
  const s = computeProjectStats({ reports: [devR], coins, dailyKeys: dk, now: NOW, onchain: OK, poolVolume: { [MAIN]: e } });
  const w = s.stats.volume7dUsd;
  const want = e.candles.filter(([t]) => t * 1000 >= NOW - 7 * DAY && t * 1000 <= NOW && [day(0), day(1), day(2)].includes(new Date(t * 1000).toISOString().slice(0, 10))).length * 100;
  assert.equal(w.value, want);
  assert.equal(w.label, `Traded in pools Morph manages (all traders), since ${day(2)}`); assert.equal(w.since, day(2)); assert.equal(w.trackedSince, day(2));
  assert.match(w.window, new RegExp(`since ${day(2)}`));
  // no daily snapshots at all: only the day of the keeper's latest report counts (a floor, never more)
  const bare = computeProjectStats({ reports: [devR], coins, now: NOW, onchain: OK, poolVolume: { [MAIN]: e } });
  assert.ok(bare.stats.volume7dUsd.value <= w.value && bare.stats.volume7dUsd.value > 0);
});

test("new keeper positions: 7 days and 24 hours from the first daily snapshot; first tracked day never counts", () => {
  const s = run(null);
  const p7 = s.stats.newPositions7d;
  // DEV first seen on the first tracked day (not new); U1 2 days ago, KEEPER today, U4 today; STRANGER unverified
  assert.equal(p7.value, 3); assert.equal(p7.byScope.users.value, 3); assert.equal(p7.byScope.project.value, 0);
  assert.equal(p7.previous7d, 0); assert.equal(p7.perDay.at(-1).positions, 2);
  assert.equal(p7.n, 4); // verified keepers with snapshots
  const p24 = s.stats.newPositions24h;
  assert.equal(p24.value, 2); // today's two; U1 (2 days ago) isn't
  // first seen yesterday: counted only if its Truth Card started within the last 24h; not saying = not counted (floor)
  const dk = [`day:${day(5)}:${MAIN}:${DEV}`, `day:${day(1)}:${P1}:${U1}`, `day:${day(1)}:${P2}:${KEEPER}`];
  const fresh = { ...u1R, armor: { truth: truth({ valueSol: 4, holdSol: 4, since: NOW - 20 * HOUR }), range: {} } };
  const oldCard = { ...u2R, armor: { truth: truth({ valueSol: 1, holdSol: 1, since: NOW - 30 * HOUR }), range: {} } };
  const a = computeProjectStats({ reports: [devR, fresh, oldCard], coins, hosted, dailyKeys: dk, now: NOW, onchain: OK });
  assert.equal(a.stats.newPositions24h.value, 1); assert.equal(a.stats.newPositions7d.value, 2);
  const noCard = { ...u2R, armor: { range: {} } };
  const b = computeProjectStats({ reports: [devR, fresh, noCard], coins, hosted, dailyKeys: dk, now: NOW, onchain: OK });
  assert.equal(b.stats.newPositions24h.value, 1); assert.match(b.stats.newPositions24h.note, /1 keeper first seen yesterday.*floor/);
  // no snapshots: notComputable, never 0
  const none = computeProjectStats({ reports: [devR], coins, now: NOW, onchain: OK });
  assert.equal(none.stats.newPositions7d.value, null); assert.equal(none.stats.newPositions24h.value, null);
  assert.ok(none.notComputable.some((x) => x.id === "newPositions7d")); assert.ok(none.notComputable.some((x) => x.id === "newPositions24h"));
  // unique keeper owners active in 7 days, all scopes together
  assert.equal(s.stats.keepers7d.wallets, 4); // DEV, U1, U2 (owner of the hosted keeper), U4
});

test("no wallet address in the volume stats; the post draft says it's everyone's trading", async () => {
  const answers = { [MAIN]: { info: poolJson(MAIN), ohlcv: candles(100) }, [BS]: { info: poolJson(BS, { vol: 500 }), ohlcv: candles(10) }, [P1]: { info: poolJson(P1, { vol: 1000, tvl: 2000 }), ohlcv: candles(50) } };
  const { volumes } = await poolVolumes({ pools: [MAIN, BS, P1], fetch: mockFetch(answers), now: NOW, opts: { startedAt: Date.now() } });
  const s = JSON.parse(JSON.stringify(run(volumes)));
  for (const id of ["volume24hUsd", "volume7dUsd", "newPositions7d", "newPositions24h"]) {
    const j = JSON.stringify(s.stats[id]);
    for (const w of [U1, U2, KEEPER, STRANGER, U4, ...PROJECT.wallets]) assert.ok(!j.includes(w), `${id} ${w}`);
  }
  const t = drafts(s)[1];
  assert.equal(t.set, "traction");
  assert.ok(t.stats.includes("volume7dUsd"), t.text);
  assert.match(t.text, /pools Morph manages/); assert.match(t.text, /all traders/);
  assert.match(t.text, /\$\d/);
  assert.ok(!/\de[-+]?\d/.test(t.text.replace(CA, "")));
  assert.ok(t.text.length <= 600); assert.equal(t.text.split("\n").pop(), CA);
  // no volume: no volume line (never "$0")
  const nov = drafts(JSON.parse(JSON.stringify(run(null))))[1];
  assert.ok(!nov.stats.includes("volume7dUsd") && !nov.stats.includes("volume24hUsd")); assert.ok(!/\$0\b/.test(nov.text));
});

test("a users' 2% pool counts only when Meteora shows the same pair as its main pool", () => {
  // U1 (4 SOL on-chain in P1) names a busy pool of another coin as its "2% pool": the on-chain check sums the wallet's
  // positions across both and doesn't fail on a different pair, so only Meteora's pair keeps it out
  const OTHER = addr("M");
  const other = (pool, o) => { const j = poolJson(pool, o); j.token_x = { ...j.token_x, address: OTHER }; return j; };
  const e = (pool, j) => ({ ok: true, at: NOW, ...parsePool(pool, j), candles: [] });
  const u1bp = (bp) => report(P1, U1, { truth: { valueSol: 4, holdSol: 4 }, extra: { backstopPool: bp } });
  const dailyKeys = [3, 2, 1, 0].flatMap((n) => [`day:${day(n)}:${P1}:${U1}`, `day:${day(n)}:${BIG}:${U4}`]); // both running for days
  const hot = other(BIG, { vol: 3e6, fees: 3e4, tvl: 3000 }); // 4 SOL is ≥ 5% of a $3,000 pool
  const pv = { [P1]: e(P1, poolJson(P1, { vol: 1000, tvl: 2000 })), [BIG]: e(BIG, hot) };
  const a = computeProjectStats({ reports: [u1bp(BIG)], coins, dailyKeys, now: NOW, onchain: () => ({ ok: true, chainSol: 4 }), poolVolume: pv });
  assert.equal(a.stats.volume24hUsd.value, 1000); assert.equal(a.stats.volume24hUsd.leftOut.pairMismatch, 1); assert.equal(a.stats.volume24hUsd.of, 2);
  // the same pair (the coin's real 2% pool) counts
  const pv2 = { ...pv, [BIG]: e(BIG, poolJson(BIG, { vol: 300, tvl: 3000 })) };
  const b = computeProjectStats({ reports: [u1bp(BIG)], coins, dailyKeys, now: NOW, onchain: () => ({ ok: true, chainSol: 4 }), poolVolume: pv2 });
  assert.equal(b.stats.volume24hUsd.value, 1300);
  // Meteora's answer without the token mints: not confirmed, left out (a floor)
  const noMints = { ...pv2, [BIG]: { ...pv2[BIG], mints: null } };
  const c = computeProjectStats({ reports: [u1bp(BIG)], coins, dailyKeys, now: NOW, onchain: () => ({ ok: true, chainSol: 4 }), poolVolume: noMints });
  assert.equal(c.stats.volume24hUsd.value, 1000); assert.equal(c.stats.volume24hUsd.leftOut.pairUnknown, 1);
  // a pool that is another verified keeper's main pool still counts through that keeper
  const u4R = report(BIG, U4, { truth: { valueSol: 4, holdSol: 4 } });
  const d = computeProjectStats({ reports: [u1bp(BIG), u4R], coins, dailyKeys, now: NOW, onchain: () => ({ ok: true, chainSol: 4 }), poolVolume: pv });
  assert.equal(d.stats.volume24hUsd.value, 1000 + 3e6); assert.equal(d.stats.volume24hUsd.n, 2);
  // the project's own 2% pool is trusted (no pair needed)
  const p = computeProjectStats({ reports: [devR], coins, dailyKeys: [3, 2, 1, 0].map((n) => `day:${day(n)}:${MAIN}:${DEV}`), now: NOW, onchain: OK, poolVolume: { [MAIN]: { ...e(MAIN, poolJson(MAIN)), mints: null }, [BS]: { ...e(BS, poolJson(BS, { vol: 500 })), mints: null } } });
  assert.equal(p.stats.volume24hUsd.value, 6405.4);
  assert.deepEqual(parsePool(MAIN, poolJson(MAIN)).mints, [M1, SOLM].sort());
});

test("24h: a keeper that stopped reporting counts only the candles while it ran", () => {
  const e = { ok: true, at: NOW, ...parsePool(P1, poolJson(P1, { vol: 1000, tvl: 2000 })), candles: candles(30).data.map((c) => [c.timestamp, c.volume]) };
  const stopped = { ...report(P1, U1, { truth: { valueSol: 4, holdSol: 4 } }), at: NOW - 10 * HOUR }; // last report 02:00
  const dk = [3, 2, 1, 0].map((n) => `day:${day(n)}:${P1}:${U1}`);
  const s = computeProjectStats({ reports: [stopped], coins, dailyKeys: dk, now: NOW, onchain: OK, poolVolume: { [P1]: e } });
  // candles overlapping [12:00 yesterday, 02:00 today]: 12, 16, 20, 00 → 4 × 30 (not Meteora's rolling 1000)
  assert.equal(s.stats.volume24hUsd.value, 120); assert.equal(s.stats.volume24hUsd.partial, 1);
  // and never more than Meteora's own rolling 24h
  const capped = computeProjectStats({ reports: [stopped], coins, dailyKeys: dk, now: NOW, onchain: OK, poolVolume: { [P1]: { ...e, vol24Usd: 100 } } });
  assert.equal(capped.stats.volume24hUsd.value, 100);
  // a partial pool without candles is left out
  const nc = computeProjectStats({ reports: [stopped], coins, dailyKeys: dk, now: NOW, onchain: OK, poolVolume: { [P1]: { ...e, candles: null } } });
  assert.equal(nc.stats.volume24hUsd.value, null); assert.equal(nc.stats.volume24hUsd.leftOut.partialNoCandles, 1);
});

test("newPositions24h: a Truth Card started after the first-seen day doesn't count as new", () => {
  const dk = [`day:${day(5)}:${MAIN}:${DEV}`, `day:${day(1)}:${P1}:${U1}`];
  const reset = { ...u1R, armor: { truth: truth({ valueSol: 4, holdSol: 4, since: NOW - 2 * HOUR }), range: {} } }; // reset today
  const s = computeProjectStats({ reports: [devR, reset], coins, dailyKeys: dk, now: NOW, onchain: OK });
  assert.equal(s.stats.newPositions24h.value, 0); assert.match(s.stats.newPositions24h.note, /floor/);
});

test("cache: an unreadable blob limits looks; a wrong-shaped blob is ignored; the blob stays bounded", async () => {
  const pools = [MAIN, BS, P1, P2, BIG], answers = Object.fromEntries(pools.map((p) => [p, { info: poolJson(p), ohlcv: candles() }]));
  const calls = [];
  const bad = { load: async () => { throw new Error("blobs down"); }, save: async () => {} };
  const r = await poolVolumes({ pools, cache: bad, fetch: mockFetch(answers, calls), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(calls.length, 2 * VOLUME_DEFAULTS.loadFailedLooks); assert.equal(r.summary.skipped, pools.length - VOLUME_DEFAULTS.loadFailedLooks);
  assert.equal(r.volumes[MAIN].ok, true);
  const arr = memCache({ v: 1, at: NOW, pools: [] });
  await poolVolumes({ pools: [MAIN], cache: arr, fetch: mockFetch(answers), now: NOW, opts: { startedAt: Date.now() } });
  assert.equal(arr.data.pools[MAIN].ok, true);
  const many = memCache({ v: 1, at: NOW, pools: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [addr(String.fromCharCode(78 + i)), { ok: false, at: NOW - i * MIN, error: "apiError" }])) });
  await poolVolumes({ pools: [MAIN], cache: many, fetch: mockFetch(answers), now: NOW, opts: { startedAt: Date.now(), maxEntries: 4 } });
  assert.equal(Object.keys(many.data.pools).length, 4); assert.ok(many.data.pools[MAIN]);
});

test("defaults: at most one look per pool per 10 minutes", () => {
  assert.equal(VOLUME_DEFAULTS.ttlMs, 10 * MIN); assert.ok(VOLUME_DEFAULTS.failTtlMs >= 3 * MIN);
});

function r2(x) { return Math.round(x * 100) / 100; }

test("the share rule applies to the project's own keepers outside the MORPH pools (a 1 SOL showcase in a busy pool doesn't add its volume)", () => {
  const SHOW = addr("S");
  const showR = report(SHOW, DEV, { truth: { valueSol: 1, holdSol: 1 } });
  const volumes = {
    [MAIN]: { ok: true, vol24Usd: 100, fees24Usd: 1, tvlUsd: 50, solUsd: 50, at: NOW, candles: [] },
    [SHOW]: { ok: true, vol24Usd: 900000, fees24Usd: 9000, tvlUsd: 2e6, solUsd: 50, at: NOW, candles: [] },
  };
  const s = computeProjectStats({ reports: [devR, showR], coins: [...coins, { pool: SHOW, owner: DEV, mint: M2 }], hosted: [], dailyKeys: [`day:${day(3)}:${MAIN}:${DEV}`, `day:${day(3)}:${SHOW}:${DEV}`], now: NOW, onchain: OK, poolVolume: volumes });
  const v = s.stats.volume24hUsd;
  assert.equal(v.leftOut.morphShareBelowMin, 1);
  assert.ok(v.value < 900000, "the showcase pool's volume must not be counted");
  // the same keeper holding 10% of a small pool counts
  const s2 = computeProjectStats({ reports: [devR, report(SHOW, DEV, { truth: { valueSol: 1, holdSol: 1 } })], coins: [...coins, { pool: SHOW, owner: DEV, mint: M2 }], hosted: [], dailyKeys: [`day:${day(3)}:${MAIN}:${DEV}`, `day:${day(3)}:${SHOW}:${DEV}`], now: NOW, onchain: OK, poolVolume: { ...volumes, [SHOW]: { ...volumes[SHOW], vol24Usd: 300, tvlUsd: 500 } } });
  assert.ok(s2.stats.volume24hUsd.value >= 300);
});
