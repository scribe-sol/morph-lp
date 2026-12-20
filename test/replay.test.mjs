// node --test test/replay.test.mjs
// "See it on your coin" (netlify/lib/seeit.mjs, GET /api/see-it): canned candles only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  SEEIT, isAddress, parseSeeItQuery, pickPoolRow, poolFacts, parseCandles, profileSol, shapeWeights, candidateShapes,
  pathOf, runStrategy, seeItReplay, plain, solUsdSeries, hasProfile, NO_LIQUIDITY, LIQUIDITY_READ_FAILED, USDC,
} from "../netlify/lib/seeit.mjs";

const COIN = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const SOL = "So11111111111111111111111111111111111111112";
// other LPs: 300 SOL spread over ±34 bins around price (the shape most memecoin LPs use), as an on-chain reading would give
const PROFILE = Array.from({ length: 141 }, (_, i) => (Math.abs(i - 70) <= 34 ? 300 / 69 : 0));
const POOL = { binStep: 100, baseFeePct: 1, tvlSol: 300, lpFrac: 0.8, extProfile: PROFILE };
const T0 = 1_760_000_400 - (1_760_000_400 % 3600);

// a deterministic market: `hours` 1-hour candles; drift per hour, noise, volume (SOL per hour)
function market({ hours = 168, start = 0.00001, drift = 0, noise = 0.05, vol = 300, seed = 11, from = T0 } = {}) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  let p = start; const out = [];
  for (let i = 0; i < hours; i++) {
    const o = p, c = o * (1 + drift + (rnd() - 0.5) * noise);
    out.push({ t: from + i * 3600, o, h: Math.max(o, c) * (1 + rnd() * 0.02), l: Math.min(o, c) * (1 - rnd() * 0.02), c, v: vol * (0.5 + rnd()) });
    p = c;
  }
  return out;
}

test("input checks: base58 32-byte addresses, plain SOL amounts, days 3-7; nothing guessed", () => {
  assert.equal(isAddress(COIN), true);
  assert.equal(isAddress(SOL), true);
  assert.equal(isAddress("1".repeat(44)), false); // base58 but not 32 bytes
  assert.equal(isAddress("0OIl" + COIN.slice(4)), false);
  assert.equal(isAddress(""), false);
  const ok = parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "0.5" }));
  assert.deepEqual(ok, { coin: COIN, pool: null, sol: 0.5, days: 7 });
  assert.equal(parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "2", days: "3", pool: SOL })).days, 3);
  for (const bad of [
    { coin: "not-a-mint", sol: "1" }, { coin: SOL, sol: "1" }, { coin: COIN, sol: "" }, { coin: COIN, sol: "1e3" },
    { coin: COIN, sol: "-1" }, { coin: COIN, sol: "0" }, { coin: COIN, sol: "20000" }, { coin: COIN, sol: "1", days: "2" },
    { coin: COIN, sol: "1", days: "8" }, { coin: COIN, sol: "1", days: "5.5" }, { coin: COIN, sol: "1", pool: "x<script>" },
  ]) assert.ok(parseSeeItQuery(new URLSearchParams(bad)).error, JSON.stringify(bad));
});

test("pool pick and Meteora answers: coin/SOL only, linked pool first, else deepest; SOL-as-X candles inverted", () => {
  const P1 = "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y", P2 = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
  const row = (address, x, y, tvl) => ({ address, tvl, token_x: { address: x, price: x === SOL ? 150 : 0.001, symbol: "TST" }, token_y: { address: y, price: y === SOL ? 150 : 0.001, symbol: "TST" }, pool_config: { bin_step: 100, base_fee_pct: 1 } });
  const rows = [row(P1, COIN, SOL, 1000), row(P2, SOL, COIN, 5000), row(COIN, COIN, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 9e9)];
  assert.equal(pickPoolRow(COIN, rows).address, P2);
  assert.equal(pickPoolRow(COIN, rows, P1).address, P1);
  assert.equal(pickPoolRow(COIN, [rows[2]]), null);
  const f = poolFacts(rows[1], COIN);
  assert.equal(f.coinIsX, false); assert.equal(f.solUsd, 150); assert.ok(Math.abs(f.tvlSol - 5000 / 150) < 1e-9); assert.equal(f.lpFrac, 0.8);
  // LP share from the pool's 24h numbers, never above 90%
  assert.equal(poolFacts({ ...rows[1], fees: { "24h": 100 }, protocol_fees: { "24h": 1 } }, COIN).lpFrac, 0.9);
  assert.ok(Math.abs(poolFacts({ ...rows[1], fees: { "24h": 100 }, protocol_fees: { "24h": 20 } }, COIN).lpFrac - 0.8) < 1e-12);
  // each hour's USD volume at that hour's SOL price (a SOL/USDC pool), else today's
  const px = solUsdSeries({ token_x: { address: SOL }, token_y: { address: USDC } }, { data: [{ timestamp: T0, close: 200 }, { timestamp: T0 + 3600, close: 100 }] });
  assert.equal(px.get(T0), 200);
  assert.equal(solUsdSeries({ token_x: { address: USDC }, token_y: { address: SOL } }, { data: [{ timestamp: T0, close: 0.005 }] }).get(T0), 200);
  assert.equal(solUsdSeries({ token_x: { address: COIN }, token_y: { address: SOL } }, { data: [{ timestamp: T0, close: 1 }] }), null);
  const hc = parseCandles({ data: [{ timestamp: T0, open: 1, high: 1, low: 1, close: 1, volume: 400 }, { timestamp: T0 + 3600, open: 1, high: 1, low: 1, close: 1, volume: 400 }, { timestamp: T0 + 4 * 3600, open: 1, high: 1, low: 1, close: 1, volume: 400 }] }, { solUsd: 150, solUsdAt: px });
  assert.deepEqual(hc.map((x) => x.v), [2, 4, 400 / 150]);
  assert.equal(hc[2].hourlySol, undefined);
  assert.ok(poolFacts({ ...rows[0], token_y: { address: SOL } }, COIN).error); // no SOL price: refused, not guessed
  // Y per X = coin per SOL → SOL per coin is the inverse; high and low swap; volume USD → SOL
  const c = parseCandles({ data: [{ timestamp: T0, open: 1000, high: 1250, low: 800, close: 1000, volume: 300 }] }, { coinIsX: false, solUsd: 150 });
  assert.equal(c.length, 1);
  assert.ok(Math.abs(c[0].h - 1 / 800) < 1e-15 && Math.abs(c[0].l - 1 / 1250) < 1e-15 && Math.abs(c[0].v - 2) < 1e-12);
  assert.equal(parseCandles({ data: [{ timestamp: T0, open: 0, high: 1, low: 1, close: 1, volume: 1 }, { timestamp: "x" }] }).length, 0);
  // liquidity profile: SOL is X → coin-price order is reversed and valued in SOL
  assert.deepEqual(profileSol({ depthY: [10, 20, 30], price: 10 }, false), [3, 2, 1]);
  assert.deepEqual(profileSol({ depthY: [1, 2, 3] }, true), [1, 2, 3]);
  assert.equal(profileSol({ depthY: [0, 0, 0] }, true), null);
});

test("fee math matches a hand calculation", () => {
  // one move inside the active bin, 100 SOL traded, nobody else in the pool: our share is (all but) 100%
  const pool0 = { binStep: 100, baseFeePct: 1, tvlSol: 0, lpFrac: 0.95 }; // 95% asked: capped at 90%
  const p = 0.00001;
  const shape = { id: "spot-R10", kind: "spot", R: 10 };
  const pts = [{ t: T0, p, v: 0 }, { t: T0 + 1200, p, v: 100 }];
  const r1 = runStrategy(pts, { shape, keeper: false, pool: pool0, depositSol: 1 });
  assert.ok(Math.abs(r1.feesSol - 100 * 0.01 * 0.9) < 1e-6, String(r1.feesSol)); // 0.95 SOL
  assert.ok(Math.abs(r1.endValueSol - (1 + 0.9 - 0.006)) < 1e-6);
  // with other LPs: 5 SOL in every bin. Our active-bin SOL = deposit × the shape's weight at offset 0, re-spread over the
  // SOL side (offsets -10..0)
  const w = shapeWeights("spot", 10), side = w.slice(0, 11).reduce((a, b) => a + b, 0);
  const mine = (1 * w[10]) / side;
  const prof = new Array(141).fill(5);
  const r2 = runStrategy(pts, { shape, keeper: false, pool: { ...pool0, extProfile: prof }, depositSol: 1 });
  const hand = 100 * 0.01 * 0.9 * (mine / (mine + 5));
  assert.ok(Math.abs(r2.feesSol - hand) < 1e-9, `${r2.feesSol} vs ${hand}`);
  // fees can never be more than the pool's whole LP fee on that volume
  assert.ok(r2.feesSol <= 100 * 0.01 * 0.9);
});

test("impermanent loss: a SOL range price falls through ends in coin worth less than the SOL", () => {
  const shape = { id: "spot-R10", kind: "spot", R: 10 };
  const p0 = 0.00001;
  const pts = [{ t: T0, p: p0, v: 0 }, { t: T0 + 3600, p: p0 * 0.7, v: 0 }];
  const r = runStrategy(pts, { shape, keeper: false, pool: { ...POOL, tvlSol: 0 }, depositSol: 1 });
  assert.equal(r.feesSol, 0);
  assert.ok(r.positionSol < 1 && r.positionSol > 0.7, String(r.positionSol)); // bought on the way down, average above the end price
  assert.ok(r.vsHoldSol < 0);
});

test("keeper rules: re-morphs at least 30 min apart unless out of range 15 min, and at most 8 a day", () => {
  // a choppy, fast market: price leaves the shape over and over
  const c = market({ hours: 72, noise: 0.3, vol: 50 });
  const pts = pathOf(c, 100);
  const r = runStrategy(pts, { shape: { id: "curve-R10", kind: "curve", R: 10 }, keeper: true, pool: POOL, depositSol: 1 });
  assert.ok(r.remorphs > 0);
  assert.equal(r.events.length, r.remorphs);
  let prev = pts[0].t;
  for (const e of r.events) {
    // a drift re-morph waits 30 min since the last one; out of range may go sooner (after 15 min out)
    if (e.reason === "drift") assert.ok(e.t - prev >= 30 * 60, `drift re-morph ${(e.t - prev) / 60} min after the last`);
    else assert.ok(e.t - prev >= 15 * 60 || prev === pts[0].t, `out-of-range re-morph ${(e.t - prev) / 60} min after the last`);
    const day = r.events.filter((x) => x.t <= e.t && e.t - x.t < 86400).length;
    assert.ok(day <= 8, `${day} re-morphs within 24h`);
    prev = e.t;
  }
  const once = runStrategy(pts, { shape: { id: "curve-R10", kind: "curve", R: 10 }, keeper: false, pool: POOL, depositSol: 1 });
  assert.equal(once.remorphs, 0);
  assert.ok(Math.abs(r.costSol - (0.006 + 0.003 * r.remorphs)) < 1e-9);
});

test("walk-forward has no lookahead: changing the test days never changes the pick", () => {
  const base = market({ hours: 168, seed: 5 });
  const a = seeItReplay({ candles: base, pool: POOL, depositSol: 1, days: 7 });
  assert.equal(a.ok, true);
  assert.equal(a.tested.days, 3);
  assert.ok(a.picked.untilSec <= a.tested.fromSec); // every candle the pick saw ends before the first test candle
  // replace the last 3 days with a crash, then with a pump: the shape picked (and its training score) stay exactly the same
  const cut = base.length - 72;
  for (const drift of [-0.03, 0.04]) {
    const alt = [...base.slice(0, cut), ...market({ hours: 72, start: base[cut].o, drift, seed: 99, vol: 5000, from: base[cut].t })];
    const b = seeItReplay({ candles: alt, pool: POOL, depositSol: 1, days: 7 });
    assert.equal(b.ok, true);
    assert.equal(b.picked.id, a.picked.id);
    assert.equal(b.picked.trainVsHoldPct, a.picked.trainVsHoldPct);
    assert.notEqual(b.morph.endValueSol, a.morph.endValueSol); // the test result does change
  }
  // and the training days alone give the same pick as the full history
  const trainOnly = base.slice(0, cut);
  const cands = candidateShapes(100).map((shape) => ({ shape, r: runStrategy(pathOf(trainOnly, 100), { shape, keeper: true, pool: POOL, depositSol: 1 }) }));
  const best = cands.reduce((x, y) => (y.r.vsHoldSol > x.r.vsHoldSol ? y : x));
  assert.equal(best.shape.id, a.picked.id);
});

test("the verdict says plainly when Morph would not have beaten holding", () => {
  // calm, busy days to pick on, then a slow bleed with almost no trading in the test days
  const train = market({ hours: 96, noise: 0.04, vol: 400, seed: 3 });
  const testDays = market({ hours: 72, start: train[train.length - 1].c, drift: -0.012, noise: 0.01, vol: 0.5, seed: 4, from: train[train.length - 1].t + 3600 });
  const r = seeItReplay({ candles: [...train, ...testDays], pool: POOL, depositSol: 1, days: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.beatHold, false);
  assert.ok(r.morph.vsHoldSol <= 0);
  assert.match(r.verdict, /would not have beaten holding/);
  assert.doesNotMatch(r.verdict, /e-\d/);
  // and the other way: a busy, sideways market says it would have
  const busy = market({ hours: 168, noise: 0.03, vol: 3000, seed: 8 });
  const g = seeItReplay({ candles: busy, pool: POOL, depositSol: 1, days: 7 });
  assert.equal(g.ok, true);
  if (g.beatHold) assert.match(g.verdict, /would have beaten holding/);
  else assert.match(g.verdict, /would not have beaten holding/);
  // numbers and series are plain and complete
  assert.equal(g.series.length, g.coverage.testCandles);
  for (const k of ["feesSol", "endValueSol", "vsHoldSol", "vsHoldPct", "inRangePct", "remorphs"]) assert.ok(Number.isFinite(g.morph[k]), k);
  assert.ok(g.coverage.coveragePct === 100 && g.coverage.source.includes("Meteora"));
});

test("thin history: says so instead of guessing", () => {
  const r1 = seeItReplay({ candles: market({ hours: 30 }), pool: POOL, depositSol: 1, days: 7 });
  assert.equal(r1.ok, false); assert.equal(r1.reason, "thin");
  assert.match(r1.message, /^Not enough trade history to test fairly/);
  // sparse: a candle only every 3rd hour over 7 days
  const sparse = market({ hours: 168 }).filter((_, i) => i % 3 === 0);
  const r2 = seeItReplay({ candles: sparse, pool: POOL, depositSol: 1, days: 7 });
  assert.equal(r2.ok, false); assert.match(r2.message, /hours have any trades/);
  // nothing traded in the test days
  const dead = market({ hours: 168 }).map((c, i) => (i >= 96 ? { ...c, v: 0 } : c));
  assert.equal(seeItReplay({ candles: dead, pool: POOL, depositSol: 1, days: 7 }).ok, false);
  assert.equal(seeItReplay({ candles: [], pool: POOL, depositSol: 1 }).ok, false);
  assert.equal(seeItReplay({ candles: null, pool: POOL, depositSol: 1 }).ok, false);
});

test("runs fast enough for a 10 s function, and plain numbers only", () => {
  const t = performance.now();
  const r = seeItReplay({ candles: market({ hours: 168, noise: 0.1 }), pool: POOL, depositSol: 5, days: 7 });
  const ms = performance.now() - t;
  assert.equal(r.ok, true);
  assert.ok(ms < 1500, `${ms} ms`);
  assert.equal(plain(0.00000018), "0.00000018");
  assert.equal(plain(1234.5), "1,235");
  assert.doesNotMatch(JSON.stringify(r), /\de-\d/);
});

test("the /app card and the docs: wired in, calm wording, never blocks Deploy", () => {
  const html = readFileSync(new URL("../site/app.html", import.meta.url), "utf8");
  const card = readFileSync(new URL("../site/seeit-card.ts", import.meta.url), "utf8");
  const docs = readFileSync(new URL("../site/docs.html", import.meta.url), "utf8");
  assert.match(html, /id="seeit"/);
  assert.match(card, /\/api\/see-it\?coin=/);
  assert.doesNotMatch(card, /morphit"\)\.disabled|disabled = true.*morphit/); // information only
  assert.match(docs, /id="see-it"/);
  assert.match(docs, /replay, not a guarantee/i);
  assert.match(docs, /past days are not a promise/i);
  for (const t of [card, docs.slice(docs.indexOf('id="see-it"'), docs.indexOf('id="see-it"') + 4000)]) assert.doesNotMatch(t, /guaranteed profit|audited|\$MORPH/i);
});

test("GET /api/see-it: finds the coin/SOL pool on Meteora, refuses bad input, retries a failed liquidity read; no network, no keys out", async () => {
  const P = "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv";
  const seen = [], real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url); seen.push(u);
    if (u.includes("/pools?query=")) return new Response(JSON.stringify({ data: [
      { address: P, tvl: 45000, token_x: { address: COIN, symbol: "TST", price: 0.0015 }, token_y: { address: SOL, price: 150 }, pool_config: { bin_step: 100, base_fee_pct: 1 } }] }));
    const m = u.match(/\/pools\/(\w+)\/ohlcv\?timeframe=1h&start_time=(\d+)&end_time=(\d+)$/);
    if (m) {
      assert.ok(+m[3] - +m[2] <= 72 * 3600); // at most 72 hourly candles per request
      const data = market({ hours: (+m[3] - +m[2]) / 3600, from: +m[2], vol: 20000, seed: +m[2] % 1000 + 1 }).map((c) => ({ timestamp: c.t, open: c.o, high: c.h, low: c.l, close: c.c, volume: c.v }));
      return new Response(JSON.stringify({ data }));
    }
    return new Response("{}", { status: 500 }); // the RPC: the replay falls back to the pool's size for other LPs
  };
  try {
    const { default: h } = await import("../netlify/functions/see-it.mjs");
    // the RPC doesn't answer, so where the liquidity sits is unknown: a plain retry message, not cached anywhere
    const r = await h(new Request(`https://morph.test/api/see-it?coin=${COIN}&sol=1`));
    const j = await r.json();
    assert.equal(r.status, 503);
    assert.equal(j.error, LIQUIDITY_READ_FAILED);
    assert.equal(r.headers.get("netlify-cdn-cache-control"), null);
    assert.doesNotMatch(JSON.stringify(j), /api-key|api_key|helius|https?:\/\//i);
    const coinCandles = () => seen.filter((u) => u.includes(`/pools/${P}/ohlcv`)).length;
    const n1 = coinCandles();
    assert.ok(n1 <= 3);
    await h(new Request(`https://morph.test/api/see-it?coin=${COIN}&sol=2`));
    assert.equal(coinCandles(), 2 * n1); // nothing was remembered from the failed read
    const bad = await h(new Request("https://morph.test/api/see-it?coin=nope&sol=1"));
    assert.equal(bad.status, 400);
    const bad2 = await h(new Request(`https://morph.test/api/see-it?coin=${COIN}&sol=1e9`));
    assert.equal(bad2.status, 400);
  } finally { globalThis.fetch = real; }
});


test("other LPs stay centred on the current price (no lag in a trend)", () => {
  // other LPs: 5 SOL in the price bin only. Price drops 10 bins with no trading, then one more bin with 100 SOL traded.
  // Centred on the current active bin, the second move meets exactly those 5 SOL (a lagging centre would meet none).
  const prof = new Array(141).fill(0); prof[70] = 5;
  const pool1 = { binStep: 100, baseFeePct: 1, tvlSol: 5, lpFrac: 0.8, extProfile: prof };
  const shape = { id: "spot-R20", kind: "spot", R: 20 };
  const ln = Math.log(1.01), b0 = 1000, P = (k) => Math.exp((k + 0.5) * ln);
  const pts = [{ t: T0, p: P(b0), v: 0 }, { t: T0 + 1200, p: P(b0 - 10), v: 0 }, { t: T0 + 2400, p: P(b0 - 11), v: 100 }];
  const r = runStrategy(pts, { shape, keeper: false, pool: pool1, depositSol: 1 });
  const w = shapeWeights("spot", 20), side = w.slice(0, 21).reduce((a, b) => a + b, 0);
  const sol = (off) => (1 * w[20 + off]) / side; // SOL placed at offset `off` (≤ 0)
  const mine = sol(-10) + sol(-11); // bins b0-11..b0-10 still hold SOL when the second move starts
  const hand = 100 * 0.01 * 0.8 * (mine / (mine + 5));
  assert.ok(Math.abs(r.feesSol - hand) < 1e-9, `${r.feesSol} vs ${hand}`);
  // and twice the other LPs (the cautious run) earns less
  const r2 = runStrategy(pts, { shape, keeper: false, pool: { ...pool1, extScale: 2 }, depositSol: 1 });
  assert.ok(Math.abs(r2.feesSol - 100 * 0.01 * 0.8 * (mine / (mine + 10))) < 1e-9);
});

test("no reading of where the liquidity sits: no replay, never a guess", () => {
  const c = market({ hours: 168 });
  assert.equal(hasProfile(POOL), true);
  const empty = seeItReplay({ candles: c, pool: { ...POOL, extProfile: null, tvlSol: 0 }, depositSol: 1 });
  assert.equal(empty.ok, false); assert.equal(empty.message, NO_LIQUIDITY);
  const failed = seeItReplay({ candles: c, pool: { ...POOL, extProfile: null }, depositSol: 1 });
  assert.equal(failed.ok, false); assert.equal(failed.retry, true); assert.equal(failed.message, LIQUIDITY_READ_FAILED);
  assert.equal(seeItReplay({ candles: c, pool: { ...POOL, extProfile: new Array(141).fill(0) }, depositSol: 1 }).message, LIQUIDITY_READ_FAILED);
  // an hour that moved thousands of bins can't be replayed fairly
  const wild = market({ hours: 168 }); wild[150] = { ...wild[150], h: wild[150].l * 1e9 };
  const j = seeItReplay({ candles: wild, pool: POOL, depositSol: 1 });
  assert.equal(j.ok, false); assert.match(j.message, /^Can't test this fairly/);
});

test("cautious run: 'would have beaten holding' only when twice the other LPs still beats it; else too close to call", () => {
  const calls = new Set();
  for (let vol = 2; vol < 6000; vol *= 1.25) {
    const r = seeItReplay({ candles: market({ hours: 168, noise: 0.04, vol, seed: 21 }), pool: POOL, depositSol: 1 });
    assert.equal(r.ok, true);
    calls.add(r.call);
    if (r.call === "beat") { assert.ok(r.morph.vsHoldSol > 0 && r.cautious.vsHoldSol > 0); assert.equal(r.beatHold, true); assert.match(r.verdict, /would have beaten holding/); }
    if (r.call === "close") { assert.ok(r.morph.vsHoldSol > 0 && r.cautious.vsHoldSol <= 0); assert.equal(r.beatHold, false); assert.match(r.verdict, /^Too close to call on this data/); assert.doesNotMatch(r.verdict, /would have beaten/); }
    if (r.call === "behind") { assert.ok(r.morph.vsHoldSol <= 0); assert.match(r.verdict, /would not have beaten holding/); }
    assert.ok(r.cautious.vsHoldSol <= r.morph.vsHoldSol + 1e-9); // more competition never earns more
  }
  assert.ok(calls.has("close"), `calls seen: ${[...calls]}`);
});

test("creator fees: every line gets the same SOL, added hourly into the SOL bins below price; holding keeps it", () => {
  const shape = { id: "spot-R10", kind: "spot", R: 10 };
  const p = 0.00001, pool0 = { binStep: 100, baseFeePct: 1, tvlSol: 0, lpFrac: 0.9 };
  const pts = [{ t: T0, p, v: 0 }, { t: T0 + 1200, p, v: 100, close: true }];
  const base = runStrategy(pts, { shape, keeper: false, pool: pool0, depositSol: 1 });
  const once = runStrategy(pts, { shape, keeper: false, pool: pool0, depositSol: 1, cfRate: 0.003, series: true });
  assert.ok(Math.abs(once.cfInSol - 0.3) < 1e-12);
  // no move after it went in: worth exactly itself, so vs holding (which gets it too) is unchanged
  assert.ok(Math.abs(once.endValueSol - (base.endValueSol + 0.3)) < 1e-9);
  assert.ok(Math.abs(once.vsHoldSol - base.vsHoldSol) < 1e-9);
  assert.ok(Math.abs(once.series.at(-1).hold - 1.3) < 1e-12);
  const kept = runStrategy(pts, { shape, keeper: true, pool: pool0, depositSol: 1, cfRate: 0.003 });
  assert.ok(Math.abs(kept.endValueSol - once.endValueSol) < 1e-9);
  // in the SOL bins it buys coin if price then falls (the wall), for set-once the same way
  const fall = [...pts, { t: T0 + 2400, p: p * 0.9, v: 0 }];
  const a = runStrategy(fall, { shape, keeper: false, pool: pool0, depositSol: 1, cfRate: 0 });
  const b = runStrategy(fall, { shape, keeper: false, pool: pool0, depositSol: 1, cfRate: 0.003 });
  assert.ok(b.positionSol > a.positionSol && b.vsHoldSol < a.vsHoldSol, "the fee SOL bought coin on the way down");
  // cf=0 is exactly the old run
  assert.equal(runStrategy(pts, { shape, keeper: true, pool: pool0, depositSol: 1, cfRate: 0 }).endValueSol, runStrategy(pts, { shape, keeper: true, pool: pool0, depositSol: 1 }).endValueSol);
  assert.equal(parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "1", cf: "0.3" })).cfRate, 0.003);
  assert.ok(parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "1", cf: "2" })).error);
});

test("full chart: one fixed shape over the whole window, no pick; the default replay is untouched", () => {
  const c = market({ hours: 96, drift: -0.002 });
  const r = seeItReplay({ candles: c, pool: POOL, depositSol: 1, days: 7, full: true, cfRate: 0.003 });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.picked, { id: "solbid-20", label: r.picked.label, fixed: true });
  assert.equal(r.tested.from, r.coverage.from); // starts at the first candle
  assert.ok(r.series.length >= 90, String(r.series.length));
  assert.match(r.verdict, /over the whole .* replayed, with one fixed shape/i);
  const d = seeItReplay({ candles: c, pool: POOL, depositSol: 1, days: 7 });
  assert.ok(!d.picked.fixed && /which the pick never saw/.test(d.verdict));
  assert.equal(parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "1", full: "1" })).full, true);
  assert.equal("full" in parseSeeItQuery(new URLSearchParams({ coin: COIN, sol: "1" })), false);
});
