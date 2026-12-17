// Trading volume of the Meteora DLMM pools Morph's keepers run, read from Meteora's public data API, for
// /api/project-stats (netlify/lib/projectstats.mjs turns it into volume24hUsd / volume7dUsd).
//
// What it is: everyone's trading in those pools (all traders), not volume Morph caused and not what filled against
// Morph's positions. The stats label it "traded in pools Morph manages".
//
// Where the numbers come from (public, no key):
//   GET https://dlmm.datapi.meteora.ag/pools/<pool>
//       volume["24h"] (USD, rolling 24h), fees["24h"] (USD, LP fees paid by traders), tvl (USD), created_at (ms),
//       token_x / token_y { address, price (USD) }: the SOL side's price turns USD into SOL
//   GET https://dlmm.datapi.meteora.ag/pools/<pool>/ohlcv?timeframe=4h&start_time=<s>&end_time=<s>
//       { data: [{ timestamp (s, candle start), volume (USD), open, high, low, close }] }: 7 days of 4-hour candles
//       (1-hour candles over 7 days are refused by the API; 4h over 7 days is 42 candles)
//
// Cost: one Blobs read and one write per stats run (every pool lives in one blob), and per pool at most one look (the two
// requests above, in parallel) per ttlMs (10 minutes); a failed look is retried after failTtlMs (3 minutes). At most
// maxPools pools per run, concurrency 4, each request bounded by timeoutMs and the whole run by startedAt + deadlineMs.
// A failed look keeps the last good numbers for up to staleMs (1 hour, marked stale), else the pool is left out of
// the stats this run ("apiError"). Nothing here can fail the endpoint: every error is caught and reported.
//
// Every answer is treated as data: only finite, non-negative numbers are kept, and an answer for another pool address is
// refused ("wrongPool").
const SOL_MINT = "So11111111111111111111111111111111111111112";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const METEORA_DATA_API = "https://dlmm.datapi.meteora.ag";
export const POOL_VOLUME_STORE = "pool-volume";
export const POOL_VOLUME_KEY = "v1";
export const CANDLE_HOURS = 4;
// loadFailedLooks: when the cache can't be read, at most this many pools are looked at (nothing could be saved, so every
// run would look at every pool again); maxEntries: the most pools the cache blob keeps (pools nobody runs go first)
export const VOLUME_DEFAULTS = { ttlMs: 10 * MIN, failTtlMs: 3 * MIN, staleMs: HOUR, maxPools: 60, concurrency: 4, timeoutMs: 4_000, deadlineMs: 6_000, cacheTimeoutMs: 1_500, dropAfterMs: 2 * DAY, days: 7, loadFailedLooks: 2, maxEntries: 240 };

const nn = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) && n >= 0 ? n : null; };
const withTimeout = (p, ms) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); })]).finally(() => clearTimeout(t)); };

async function getJson(fetchFn, url, timeoutMs) {
  // the signal really ends a slow request (the race alone would leave its socket open after the function answers)
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs + 100) : undefined;
  const r = await withTimeout(Promise.resolve().then(() => fetchFn(url, { headers: { accept: "application/json" }, ...(signal ? { signal } : {}) })), timeoutMs);
  if (!r || !r.ok) throw new Error(`http ${r?.status ?? "?"}`);
  return r.json();
}

/**
 * Meteora's /pools/<pool> answer → { ok, vol24Usd, fees24Usd, tvlUsd, solUsd, createdAt, mints } or { ok: false, error }.
 * mints: the pool's two token mints, sorted (null if the answer doesn't give both): the stats only count a keeper's 2% pool
 * when it is the same pair as its main pool.
 */
export function parsePool(pool, j) {
  if (!j || typeof j !== "object") return { ok: false, error: "badAnswer" };
  if (j.address != null && j.address !== pool) return { ok: false, error: "wrongPool" };
  const vol = nn(j.volume?.["24h"]);
  if (vol == null) return { ok: false, error: "missingFields" };
  const sideSol = [j.token_x, j.token_y].find((t) => t && t.address === SOL_MINT);
  const solUsd = nn(sideSol?.price);
  const created = nn(j.created_at);
  const mx = j.token_x?.address, my = j.token_y?.address;
  const mints = typeof mx === "string" && typeof my === "string" && B58.test(mx) && B58.test(my) && mx !== my ? [mx, my].sort() : null;
  return { ok: true, vol24Usd: vol, fees24Usd: nn(j.fees?.["24h"]), tvlUsd: nn(j.tvl), solUsd: solUsd > 0 ? solUsd : null,
    createdAt: created > 0 ? (created < 1e12 ? created * 1000 : created) : null, mints };
}

/** Meteora's ohlcv answer → [[candle start in s, volume USD], …] (oldest first), or null if it has no candle list. */
export function parseCandles(j, sinceSec = 0) {
  if (!j || !Array.isArray(j.data)) return null;
  const out = [];
  for (const c of j.data) {
    const t = nn(c?.timestamp), v = nn(c?.volume);
    if (t == null || v == null || t < sinceSec) continue;
    out.push([Math.floor(t), v]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** One look at one pool: its info and its last `days` of 4h candles. Throws only on a pool-info failure. */
export async function lookPool(pool, { fetch: fetchFn = globalThis.fetch, now = Date.now(), timeoutMs = VOLUME_DEFAULTS.timeoutMs, days = VOLUME_DEFAULTS.days, api = METEORA_DATA_API } = {}) {
  const t1 = Math.floor(now / 1000), t0 = t1 - days * 86_400 - CANDLE_HOURS * 3600;
  const [info, candles] = await Promise.allSettled([
    getJson(fetchFn, `${api}/pools/${pool}`, timeoutMs),
    getJson(fetchFn, `${api}/pools/${pool}/ohlcv?timeframe=${CANDLE_HOURS}h&start_time=${t0}&end_time=${t1}`, timeoutMs),
  ]);
  if (info.status !== "fulfilled") return { ok: false, error: "apiError", detail: String(info.reason?.message ?? info.reason).slice(0, 80) };
  const p = parsePool(pool, info.value);
  if (!p.ok) return p;
  const c = candles.status === "fulfilled" ? parseCandles(candles.value, t0) : null;
  return { ...p, candles: c, candlesError: c ? null : candles.status === "fulfilled" ? "missingFields" : "apiError" };
}

/**
 * The volume numbers for `pools`, from the cache where fresh, else one look each (see the header).
 *   pools   pool addresses, most important first (the project's own first); at most maxPools are looked at
 *   cache   { load(): Promise<object|null>, save(object): Promise<void> }   (one blob holding every pool)
 *   fetch   the fetch to use (tests pass a mock)
 * Returns { volumes: { <pool>: entry }, summary: { pools, cached, looked, failed, stale, skipped, loadFailed } }.
 * entry: { ok: true, at, vol24Usd, fees24Usd, tvlUsd, solUsd, createdAt, candles, candlesAt, stale? } or { ok: false, at, error }.
 */
export async function poolVolumes({ pools = [], cache = null, fetch: fetchFn = globalThis.fetch, now = Date.now(), opts = {} } = {}) {
  const o = { ...VOLUME_DEFAULTS, ...opts };
  const list = [...new Set((pools || []).filter((p) => typeof p === "string" && B58.test(p)))].slice(0, o.maxPools);
  let entries = {}, loadFailed = false, dirty = false;
  try {
    const got = await withTimeout(Promise.resolve().then(() => cache?.load()), o.cacheTimeoutMs);
    // a blob of the wrong shape (an array would silently drop every key on save) is treated as empty
    if (got && typeof got === "object" && got.pools && typeof got.pools === "object" && !Array.isArray(got.pools)) entries = got.pools;
  } catch { loadFailed = true; }
  const summary = { pools: list.length, cached: 0, looked: 0, failed: 0, stale: 0, skipped: 0, loadFailed };
  let due = list.filter((p) => {
    const e = entries[p];
    if (!e || typeof e !== "object" || !(Number(e.at) > 0)) return true;
    if (e.ok !== true) return now - e.at >= o.failTtlMs;
    if (now - e.at < o.ttlMs) return false;
    return !(Number(e.errorAt) > 0 && now - e.errorAt < o.failTtlMs);
  });
  summary.cached = list.length - due.length;
  // nothing a look finds can be saved this run: look at the first few only (the project's own come first), so a Blobs
  // outage can't turn every request into a look at every pool
  if (loadFailed && due.length > o.loadFailedLooks) { summary.skipped += due.length - o.loadFailedLooks; due = due.slice(0, Math.max(0, o.loadFailedLooks)); }
  const deadline = (Number.isFinite(o.startedAt) ? o.startedAt : Date.now()) + o.deadlineMs;
  let closed = false;
  const apply = (pool, res) => {
    if (closed) return;
    dirty = true; summary.looked++;
    const prev = entries[pool];
    if (res.ok) {
      const keepCandles = !res.candles && prev?.ok && Array.isArray(prev.candles) && now - (Number(prev.candlesAt) || 0) < o.staleMs;
      entries[pool] = { ok: true, at: now, vol24Usd: res.vol24Usd, fees24Usd: res.fees24Usd, tvlUsd: res.tvlUsd, solUsd: res.solUsd, createdAt: res.createdAt, mints: res.mints || null,
        candles: res.candles || (keepCandles ? prev.candles : null), candlesAt: res.candles ? now : keepCandles ? prev.candlesAt : null,
        ...(res.candles ? {} : { candlesError: res.candlesError || "apiError" }) };
      return;
    }
    summary.failed++;
    if (prev?.ok === true && now - prev.at < o.staleMs) entries[pool] = { ...prev, errorAt: now, lastError: res.error };
    else entries[pool] = { ok: false, at: now, error: res.error || "apiError" };
  };
  const queue = due.slice();
  const worker = async () => {
    while (queue.length && !closed && Date.now() < deadline) {
      const pool = queue.shift();
      let res;
      try { res = await lookPool(pool, { fetch: fetchFn, now, timeoutMs: Math.max(250, Math.min(o.timeoutMs, deadline - Date.now())), days: o.days, api: o.api }); }
      catch (e) { res = { ok: false, error: "apiError", detail: String(e?.message ?? e).slice(0, 80) }; }
      apply(pool, res);
    }
  };
  if (queue.length) {
    let timer;
    const stop = new Promise((res) => { timer = setTimeout(res, Math.max(0, deadline - Date.now()) + 50); });
    await Promise.race([Promise.all(Array.from({ length: Math.min(o.concurrency, queue.length) }, worker)), stop]);
    clearTimeout(timer);
    closed = true;
    summary.skipped += queue.length;
  }
  // forget pools nobody runs any more
  for (const [p, e] of Object.entries(entries)) if (!list.includes(p) && !(now - (Number(e?.at) || 0) < o.dropAfterMs)) { delete entries[p]; dirty = true; }
  // and keep the blob bounded: past maxEntries, the oldest pools nobody runs now go first
  const extra = Object.keys(entries).length - Math.max(o.maxEntries, list.length);
  if (extra > 0) {
    const inList = new Set(list);
    for (const p of Object.keys(entries).filter((k) => !inList.has(k)).sort((a, b) => (Number(entries[a]?.at) || 0) - (Number(entries[b]?.at) || 0)).slice(0, extra)) delete entries[p];
    dirty = true;
  }
  if (dirty && cache && !loadFailed) await withTimeout(Promise.resolve().then(() => cache.save({ v: 1, at: now, pools: entries })), o.cacheTimeoutMs).catch(() => {});
  const volumes = {};
  for (const p of list) {
    const e = entries[p]; if (!e) continue;
    // numbers older than staleMs aren't served at all (a day's volume from hours ago would mislead)
    if (e.ok === true && now - e.at >= o.staleMs) { volumes[p] = { ok: false, at: e.at, error: "tooOld" }; continue; }
    const stale = e.ok === true && now - e.at >= o.ttlMs;
    if (stale) summary.stale++;
    volumes[p] = stale ? { ...e, stale: true } : e;
  }
  return { volumes, summary };
}
