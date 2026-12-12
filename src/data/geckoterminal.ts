import { Candles } from "../core/market.js";

/**
 * Pull real market activity for any Solana pool from GeckoTerminal's public API
 * (no key needed, ~30 req/min). Morph evolves shapes against these candles.
 *
 *   pool: any pool address GeckoTerminal indexes (Meteora DLMM, Raydium, Orca…)
 *   timeframe: "minute" | "hour" | "day", aggregate: 1/5/15 (minute) etc.
 */
const BASE = "https://api.geckoterminal.com/api/v2/networks/solana";

export async function fetchCandles(pool: string, opts: { timeframe?: string; aggregate?: number; pages?: number } = {}): Promise<Candles> {
  const timeframe = opts.timeframe ?? "minute";
  const aggregate = opts.aggregate ?? 5;
  const pages = opts.pages ?? 3; // 1000 candles per page
  const headers = { accept: "application/json" };

  const poolRes = await fetch(`${BASE}/pools/${pool}`, { headers });
  if (!poolRes.ok) throw new Error(`GeckoTerminal pool lookup failed: ${poolRes.status}`);
  const poolJson: any = await poolRes.json();
  const reserveUsd = Number(poolJson?.data?.attributes?.reserve_in_usd ?? 0);

  const rows: number[][] = [];
  let before: number | undefined;
  for (let i = 0; i < pages; i++) {
    const q = new URLSearchParams({ aggregate: String(aggregate), limit: "1000", currency: "usd" });
    if (before) q.set("before_timestamp", String(before));
    const r = await fetch(`${BASE}/pools/${pool}/ohlcv/${timeframe}?${q}`, { headers });
    if (!r.ok) throw new Error(`GeckoTerminal OHLCV failed: ${r.status}`);
    const j: any = await r.json();
    const list: number[][] = j?.data?.attributes?.ohlcv_list ?? [];
    if (!list.length) break;
    rows.push(...list); // [ts, open, high, low, close, volumeUsd], newest first
    before = list[list.length - 1][0];
    await new Promise((res) => setTimeout(res, 2100)); // stay under rate limit
  }
  rows.sort((a, b) => a[0] - b[0]);
  return { close: rows.map((r) => r[4]), volumeUsd: rows.map((r) => r[5]), reserveUsd };
}

/** Load candles from a CSV with columns: timestamp,close,volume_usd  (+ pass reserveUsd) */
export function parseCsv(text: string, reserveUsd: number): Candles {
  const lines = text.trim().split(/\r?\n/).filter((l) => !/^[a-z]/i.test(l));
  const close: number[] = [], volumeUsd: number[] = [];
  for (const l of lines) {
    const [, c, v] = l.split(",").map(Number);
    if (Number.isFinite(c) && c > 0) { close.push(c); volumeUsd.push(Number.isFinite(v) ? v : 0); }
  }
  return { close, volumeUsd, reserveUsd };
}
