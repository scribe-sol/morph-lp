// The Hive's first lessons, from the saved candles: node research/hive/seed.mjs → netlify/lib/hive-seed.json
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { lessonsFrom, curveOf } from "../../netlify/lib/hive.mjs";
const dir = new URL("../../data/candles/", import.meta.url), H = 3600, out = {};
for (const f of readdirSync(dir)) {
  const j = JSON.parse(readFileSync(new URL(f, dir))); if (!j.candles) continue;
  const m = new Map(); let prev = null;
  for (const [t, c, h, l, v] of j.candles) { const o = prev ?? c, k = Math.floor(t / H) * H, b = m.get(k); prev = c; // saved as [time, close, high, low, USD volume]
    if (!b) m.set(k, { t: k, o, h: Math.max(h, o), l: Math.min(l, o), c, v }); else { b.h = Math.max(b.h, h); b.l = Math.min(b.l, l); b.c = c; b.v += v; } }
  const g = Array.from({ length: 141 }, (_, i) => Math.exp(-(((i - 70) / 25) ** 2) / 2)), s = g.reduce((a, b) => a + b, 0); // volume and liquidity both in USD, so shares are right
  const pool = { binStep: j.binStep, baseFeePct: j.poolConfig.base_fee_pct, lpFrac: 1 - (j.poolConfig.protocol_fee_pct || 10) / 100, tvlSol: j.tvlUsd, extProfile: g.map((x) => (x / s) * j.tvlUsd) };
  const lessons = lessonsFrom([...m.values()].sort((a, b) => a.t - b.t), pool);
  if (lessons.length) out[j.pool] = { symbol: j.symbol, mint: j.mint, lessons, ...(j.symbol === "MORPH" ? { morph: true } : {}) };
}
writeFileSync(new URL("../../netlify/lib/hive-seed.json", import.meta.url), JSON.stringify(out));
console.log(JSON.stringify(out).length, "bytes", curveOf(out));
