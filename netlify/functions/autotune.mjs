// GET /api/autotune?pool=<DLMM pool>  → Jarvis's Auto settings for this coin: the keeper's settings, the Guardian's
// rule and one plain reason per choice. Read from Meteora's own pool data and hourly candles. Cached 10 minutes.
import { handleCached, HttpError } from "../lib/dlmm.mjs";
import { autotune } from "../../keeper-src/autotune.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const API = "https://dlmm.datapi.meteora.ag";

export async function poolStats(pool) {
  const t1 = Math.floor(Date.now() / 1000), t0 = t1 - 72 * 3600;
  const [info, candles] = await Promise.all([
    fetch(`${API}/pools/${pool}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch(`${API}/pools/${pool}/ohlcv?timeframe=1h&start_time=${t0}&end_time=${t1}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  if (!info?.address) throw new HttpError(404, "Meteora doesn't know this pool (yet)");
  const SOL = "So11111111111111111111111111111111111111112";
  // candle prices are Y per X; when SOL is X the coin's price is the inverse, which flips the direction of moves
  const coinIsY = info.token_x?.address === SOL;
  const hourly = (candles?.data || []).filter((d) => d.close > 0).sort((a, b) => a.timestamp - b.timestamp).map((d) => (coinIsY ? 1 / d.close : d.close));
  return {
    hourly, liqUsd: Number(info.tvl) || 0, vol24Usd: Number(info.volume?.["24h"]) || 0,
    ageHours: info.created_at ? (Date.now() - Number(info.created_at)) / 3_600_000 : null,
    symbol: coinIsY ? info.token_y?.symbol : info.token_x?.symbol,
  };
}

export default handleCached(600, async (req) => {
  const pool = new URL(req.url).searchParams.get("pool") || "";
  if (!B58.test(pool)) throw new HttpError(400, "bad pool");
  const st = await poolStats(pool);
  return { pool, symbol: st.symbol || null, at: Date.now(), ...autotune(st) };
});

export const config = { path: "/api/autotune" };
