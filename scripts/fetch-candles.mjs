// Pulls 30-minute candles for the backtest coins from Meteora's public data API and writes data/candles/<SYMBOL>.json.
// Run by .github/workflows/candles.yml (the data lands in the repo, so every backtest result can be checked against it).
// Prices are in SOL per coin whichever side of the pool SOL is on. Volume is in USD, as Meteora reports it.
import { mkdirSync, writeFileSync } from "node:fs";

const API = "https://dlmm.datapi.meteora.ag";
const SOL = "So11111111111111111111111111111111111111112";
const DAYS = Number(process.env.DAYS || 45), STEP_H = 36;
// role: "train" coins are what the evolution learns from; "test" coins are never shown to it and only used to judge it.
const POOLS = [
  ["train", "JUP", "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg"],
  ["train", "HYPE", "6oQ9wVex4mKZti2GsGCfD8FWTMMC9PLQkztRU5cd6MK8"],
  ["train", "BP", "7o3bfXjeDL6Wzuwk1VR8nvEwSJTA2hHJhBgUA95nFDDa"],
  ["train", "STONK", "zxTpi4BtaWX3mgdAPoezkMD1hxx8CdeCfrqXMWvSCLX"],
  ["train", "PUMP", "HbjYfcWZBjCBYTJpZkLGxqArVmZVu3mQcRudb6Wg1sVh"],
  ["train", "ORE", "3Mt1bpU3fnSXyPEm66HKKXyQTpLWrwYziPLqwTqK4ZT7"],
  ["train", "MET", "GYqytuXSiX3GaPuCkLMY4jeRR3mAtyAuQqhD32d45g5y"],
  ["train", "CARDS", "DLZhgwhLVCQWucBVSmY7QwKgcDCQaVvNwQ3DnAoatYzy"],
  ["test", "ZEC", "ForWDAgkpGS5CnvDN8YBuEcDFtKtuhiu7CDm4bpn15TZ"],
  ["test", "XMR", "BFKBQT4yFZPtzyttHQayNmjDJYduvFaPXuytMgnaqexV"],
  ["test", "SPCX", "3h9GhSUzozu2eRQ9MCLCeHWYshywm4mqbzPtz2h1zGMF"],
  ["test", "ONyc", "5khV9XKkMHD9Qzmg1Gz9Cy4qSkk9zhNnxUXGcSNQGars"],
  ["test", "TTWO", "7qZPiJ2Lvwh9DV9gUBH2EwConBE3RUrAvGRjpN8vTjtT"],
  ["test", "Punch", "HNPsPeDXAPN5keviUiJjzpGfATPNZb5PKpxtg1ex6kLp"],
  ["test", "CTM", "JCLQiP7t1uxHiZHPotpUoVvPFFE48UxpkXHsVJJJvUrJ"],
  ["test", "DOGE", "4n9rkpKkPUGFquBh6UXqNYbaCNyBcFq9VwNbutwGX5d6"],
  ["test", "USELESS", "8ztFxjFPfVUtEf4SLSapcFj8GW2dxyUA9no2bLPq7H7V"],
  ["test", "ZCAT", "GuPbekwP9MqB23CghhiMQZTaigPdUJooovo1neCErhM8"],
  ["test", "PEPE", "HDojZeCdUee8nczxsc9MeiMKVF961HqEFeKEvHw74xVR"],
  ["test", "ANSEM", "6e7V9eegCHw997T72MxgwwJipZ6GJyZF8NvjkzT1rvpN"],
  ["test", "MASK", "D1rDVEp78cvBctREKZmpLdRnPNe3Ufmgq6ZjMYye9kmq"],
  ["ref", "MORPH", "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    if (r.ok) return r.json();
    if (r.status === 429 || r.status >= 500) { await sleep(1500 * (i + 1)); continue; }
    throw new Error(`${r.status} ${url}`);
  }
  throw new Error(`gave up on ${url}`);
}

mkdirSync("data/candles", { recursive: true });
const index = [];
const now = Math.floor(Date.now() / 1000 / 1800) * 1800;
for (const [role, sym, pool] of POOLS) {
  try {
    const info = await get(`${API}/pools/${pool}`);
    const solIsX = info.token_x?.address === SOL;
    const coin = solIsX ? info.token_y : info.token_x;
    const rows = new Map();
    for (let end = now; end > now - DAYS * 86400; end -= STEP_H * 3600) {
      const j = await get(`${API}/pools/${pool}/ohlcv?timeframe=30m&start_time=${end - STEP_H * 3600}&end_time=${end}`);
      for (const c of j.data || []) rows.set(c.timestamp, c);
      await sleep(250);
    }
    const inv = (v) => (solIsX ? 1 / Number(v) : Number(v));
    const candles = [...rows.values()].sort((a, b) => a.timestamp - b.timestamp)
      .filter((c) => Number(c.close) > 0 && Number(c.high) > 0 && Number(c.low) > 0)
      // [time, close, high, low, volumeUsd] in SOL per coin; when SOL is token X, high and low swap places
      .map((c) => [c.timestamp, inv(c.close), solIsX ? inv(c.low) : inv(c.high), solIsX ? inv(c.high) : inv(c.low), Number(c.volume) || 0]);
    const out = { role, symbol: sym, pool, mint: coin?.address, solIsX, binStep: info.pool_config?.bin_step ?? null, poolConfig: info.pool_config ?? null,
      tvlUsd: Number(info.tvl) || 0, volume24hUsd: Number(info.volume?.["24h"]) || 0, fetchedAt: new Date().toISOString(), timeframe: "30m", candles };
    writeFileSync(`data/candles/${sym}.json`, JSON.stringify(out));
    index.push({ role, symbol: sym, pool, candles: candles.length, from: candles[0]?.[0] ?? null, to: candles.at(-1)?.[0] ?? null, tvlUsd: out.tvlUsd });
    console.log(`${sym}: ${candles.length} candles`);
  } catch (e) { console.log(`${sym}: failed (${e.message})`); index.push({ role, symbol: sym, pool, error: e.message }); }
}
writeFileSync("data/candles/index.json", JSON.stringify({ fetchedAt: new Date().toISOString(), days: DAYS, timeframe: "30m", coins: index }, null, 1));
