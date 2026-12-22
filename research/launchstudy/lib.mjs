import { readdirSync, readFileSync, existsSync } from "node:fs";
import { run } from "./sim.mjs";
const H = new URL("./cache/", import.meta.url);
/** Every sampled coin that has candles, oldest graduation first. Dead ones stay in. until = when the data was fetched. */
export function load(dir = "c5") {
  const out = [], skipped = { noCandles: 0 };
  for (const f of readdirSync(new URL(dir, H)).filter((x) => x.endsWith(".json"))) {
    const j = JSON.parse(readFileSync(new URL(`${dir}/${f}`, H), "utf8"));
    const c = (j.candles || []).filter((x) => x.slice(1, 5).every((v) => Number.isFinite(v) && v > 0) && x[0] >= j.t - 300);
    if (!c.length || c[0][0] > j.t + 3600) { skipped.noCandles++; continue; }
    out.push({ pool: j.pool, t: j.t, q0: j.quoteAmt, pg: j.quoteAmt / j.baseAmt, bars: c });
  }
  out.sort((a, b) => a.t - b.t); return { coins: out, skipped };
}
const priceAt = (b, T) => { let p = null; for (const x of b) { if (x[0] + 300 > T) break; p = x[4]; } return p; };
/** When (and at what price) a start rule opens the pool, from what was known then. null = never starts. */
export function startOf(c, r) {
  const b = c.bars, t0 = Math.floor(c.t / 300) * 300;
  if (!r.wait && !r.calm && !r.drop) return { at: b[0][0], p: b[0][1] };
  for (let T = Math.ceil((c.t + Math.max(r.wait || 0, r.calm ? 60 : 0) * 60) / 300) * 300; T <= c.t + 24 * 3600; T += 300) {
    const p = priceAt(b, T) ?? b[0][1];
    if (r.drop && p < c.pg * (1 - r.drop)) return null;
    if (r.calm) {
      let hi = p, lo = p; for (const x of b) if (x[0] >= T - 3600 && x[0] + 300 <= T) { hi = Math.max(hi, x[2]); lo = Math.min(lo, x[3]); }
      if (hi / lo - 1 > r.calm) { if (T >= c.t + 12 * 3600) return null; continue; } // not calm within 12 h: never
    }
    return { at: T, p };
  }
  return null;
}
export const LOW = 0, HIGH = 0.5;
/** Results for one coin: [24 h low volume, 24 h high, 72 h low, 72 h high]; zeros when it never starts. */
export function cells(c, rule, cfg, o = {}) {
  const s = startOf(c, rule); if (!s) return { started: false, r: [0, 0, 0, 0], sold: [0, 0, 0, 0] };
  const env = { dep: o.dep || 5, q0: c.q0, pg: c.pg, wick: o.wick }, R = [];
  for (const end of [s.at + 86400, c.t + 72 * 3600]) for (const route of [LOW, o.high ?? HIGH]) R.push(run(c.bars, s.at, end, s.p, cfg, { ...env, route }));
  return { started: true, at: s.at, r: R.map((x) => x.ret), sold: R.map((x) => x.sold), fees: R.map((x) => x.fees), coin: R.map((x) => x.coin), reb: R.map((x) => x.reb) };
}
export const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
export const quant = (a, q) => { const s = [...a].sort((x, y) => x - y); const i = q * (s.length - 1), l = Math.floor(i); return s[l] + (s[Math.min(l + 1, s.length - 1)] - s[l]) * (i - l); };
export function boot(a, n = 4000, seed = 1) { const m = []; let z = seed; const rnd = () => ((z = (z * 1664525 + 1013904223) % 4294967296) / 4294967296); for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < a.length; j++) s += a[Math.floor(rnd() * a.length)]; m.push(s / a.length); } return [quant(m, 0.05), quant(m, 0.95)]; }
