// GET /api/see-it?coin=<mint>[&pool=<pool>]&sol=<amount>[&days=3..7][&cf=<creator fee % of trading, 0–1>][&full=1: the whole chart, one fixed shape]
// "See it on your coin": how Morph would have done on this coin's real trading over the last few days, tested fairly
// (the shape is picked on the earlier days and judged only on the later days it never saw), next to holding the SOL and
// a set-once range. Read-only: no wallet, no transactions, no keys. The replay itself is netlify/lib/seeit.mjs.
//
// Data (public, no key): Meteora's data API for the pool (the same search /app's profit check uses: the linked pool if it
// is this coin's coin/SOL pool, else the deepest) and its 1-hour candles, plus a SOL/USDC Meteora pool's 1-hour candles to
// turn each hour's USD volume into SOL at that hour's price. The pool's liquidity around price is read on-chain through the
// site's RPC (loadPool); if that read fails there's no replay ("try again in a minute", not cached), never a guess.
// Every outside read has its own timeout; the whole answer stays well under Netlify's 10 s. Answers are cached on the CDN
// for 10 minutes per coin/pool/sol/days (stale answers can be served up to 30 minutes more while it refreshes), and the
// pool data per warm instance for 10 minutes, so other amounts reuse it.
import { handleCached, HttpError, loadPool } from "../lib/dlmm.mjs";
import { meteoraSearchUrl, METEORA_API } from "../lib/livefind.mjs";
import { parseSeeItQuery, pickPoolRow, poolFacts, parseCandles, profileSol, seeItReplay, solUsdSeries } from "../lib/seeit.mjs";

const T = 3500, HOUR = 3600, WINDOW_H = 72; // Meteora answers 72 hourly candles per request (as /api/autotune uses)
const getJson = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(T) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
const within = (ms, f) => Promise.race([Promise.resolve().then(f), new Promise((res) => setTimeout(() => res(null), ms))]).catch(() => null);

const memo = new Map(); // `${coin}:${pool}:${days}` → { at, data }
const MEMO_MS = 10 * 60_000;

// SOL's hourly USD price from a SOL/USDC Meteora DLMM pool (checked to really be SOL/USDC; the next one is tried if not).
// One map per warm instance for 10 minutes, shared by every coin.
export const SOL_USDC_POOLS = ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y"];
let solPx = { at: 0, map: null };
async function solUsdMap(windows) {
  if (solPx.map && Date.now() - solPx.at < MEMO_MS) return solPx.map;
  const tries = await Promise.all(SOL_USDC_POOLS.map(async (p) => {
    const [info, ...parts] = await Promise.all([getJson(`${METEORA_API}/pools/${p}`).catch(() => null),
      ...windows.map(([a, b]) => getJson(`${METEORA_API}/pools/${p}/ohlcv?timeframe=1h&start_time=${a}&end_time=${b}`).catch(() => null))]);
    return solUsdSeries(info, { data: parts.flatMap((x) => (Array.isArray(x?.data) ? x.data : [])) });
  }));
  const map = tries.find(Boolean) || null;
  if (map) solPx = { at: Date.now(), map };
  return map;
}

export async function loadData({ coin, pool: want, days }) {
  const key = `${coin}:${want || ""}:${days}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.data;
  // the linked pool and the search at the same time (one round trip, so the answer stays inside the time limit)
  const [linked, ans] = await Promise.all([
    want ? getJson(`${METEORA_API}/pools/${want}`).then((j) => pickPoolRow(coin, [j], want)).catch(() => null) : null,
    getJson(meteoraSearchUrl(coin)).catch(() => null),
  ]);
  let row = linked;
  if (!row) {
    if (!ans) throw new HttpError(502, "Couldn't reach Meteora's data service. Try again in a minute.");
    row = pickPoolRow(coin, Array.isArray(ans?.data) ? ans.data : [], want);
  }
  if (!row) throw new HttpError(404, "No Meteora coin/SOL pool for this coin yet, so there's nothing to replay.");
  const facts = poolFacts(row, coin);
  if (facts.error) throw new HttpError(502, facts.error);
  const t1 = Math.floor(Date.now() / 1000 / HOUR) * HOUR, t0 = t1 - days * 24 * HOUR;
  const windows = [];
  for (let e = t1; e > t0; e -= WINDOW_H * HOUR) windows.push([Math.max(t0, e - WINDOW_H * HOUR), e]);
  const [parts, prof, solMap] = await Promise.all([
    Promise.all(windows.map(([a, b]) => getJson(`${METEORA_API}/pools/${facts.pool}/ohlcv?timeframe=1h&start_time=${a}&end_time=${b}`).catch(() => null))),
    // other LPs' real liquidity around price (the same read as /api/pool); skipped if the RPC is slow
    within(T, async () => {
      const { dlmm } = await loadPool(facts.pool);
      const active = await dlmm.getActiveBin();
      const { bins } = await dlmm.getBinsAroundActiveBin(70, 70);
      const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
      const depthY = new Array(141).fill(0);
      for (const b of bins) {
        const o = b.binId - active.binId; if (o < -70 || o > 70) continue;
        depthY[o + 70] = (Number(b.xAmount.toString()) / 10 ** decX) * Number(b.pricePerToken) + Number(b.yAmount.toString()) / 10 ** decY;
      }
      return profileSol({ depthY, price: Number(active.pricePerToken) }, facts.coinIsX);
    }),
    within(T + 500, () => solUsdMap(windows)),
  ]);
  const failed = parts.filter((p) => !p).length;
  const candles = parseCandles({ data: parts.flatMap((p) => (Array.isArray(p?.data) ? p.data : [])) }, { coinIsX: facts.coinIsX, solUsd: facts.solUsd, solUsdAt: solMap })
    .filter((c) => c.t >= t0 && c.t < t1);
  const data = { facts: { ...facts, extProfile: prof || null }, candles, windowEnd: t1, failedRequests: failed };
  // kept only when every read worked (a failed liquidity read must be retried, not remembered)
  if (!failed && prof) { memo.set(key, { at: Date.now(), data }); if (memo.size > 64) memo.delete(memo.keys().next().value); }
  return data;
}

const cached = handleCached(600, async (req) => {
  const started = Date.now();
  const q = parseSeeItQuery(new URL(req.url).searchParams);
  if (q.error) throw new HttpError(400, q.error);
  const { facts, candles, windowEnd, failedRequests } = await loadData(q);
  const res = seeItReplay({ candles, pool: facts, depositSol: q.sol, days: q.days, nowSec: windowEnd, cfRate: q.cfRate, full: q.full });
  // a failed liquidity read is worth retrying in a minute: an error, so the CDN doesn't keep it
  if (!res.ok && res.retry) throw new HttpError(503, res.message);
  return {
    coin: q.coin, pool: facts.pool, symbol: facts.symbol || null, at: Date.now(),
    ...res,
    ...(res.ok ? {} : { coverage: res.coverage }),
    ...(failedRequests ? { partialData: `${failedRequests} of Meteora's candle requests didn't answer; the replay used what came back.` } : {}),
    ms: Date.now() - started,
  };
});

// cached per coin / pool / sol / days / cf only (other query parameters don't make a new replay)
export default async (req) => {
  const r = await cached(req);
  if (r.status === 200) r.headers.set("netlify-vary", "query=coin|pool|sol|days|cf|full");
  return r;
};

export const config = { path: "/api/see-it" };
