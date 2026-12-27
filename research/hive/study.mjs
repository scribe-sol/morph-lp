// Does a pool do better by learning from OTHER coins? 22 real coins, 45 days of 30-minute candles (data/candles).
// At each step a pool may only use windows that had already ended, on other coins (hive) or on itself (alone).
import { readdirSync, readFileSync } from "node:fs";
import { pathOf, runStrategy, SEEIT } from "../../netlify/lib/seeit.mjs";
const dir = new URL("../../data/candles/", import.meta.url), H = 3600, WH = Number(process.argv[2] || 48) * H, LOOK = 48 * H;
const EXT = Number(process.argv[3] || 1);
export const MULTS = [0.15, 0.25, 0.4, 0.6, 0.9, 1.35, 2, 3]; // half-width ÷ the coin's own daily volatility
const coins = [];
for (const f of readdirSync(dir)) {
  const j = JSON.parse(readFileSync(new URL(f, dir))); if (!j.candles) continue;
  const m = new Map();
  let prev = null;
  for (const [t, c, h, l, v] of j.candles) { const o = prev ?? c; prev = c; const k = Math.floor(t / H) * H, b = m.get(k); if (!b) m.set(k, { t: k, o, h: Math.max(h, o), l: Math.min(l, o), c, v }); else { b.h = Math.max(b.h, h); b.l = Math.min(b.l, l); b.c = c; b.v += v; } }
  const cs = [...m.values()].filter((c) => c.l > 0 && c.h >= c.l).sort((a, b) => a.t - b.t);
  const ln = Math.log(1 + j.binStep / 1e4);
  const prof = new Array(141).fill(0).map((_, i) => (j.tvlUsd || 1000) * Math.exp(-(((i - 70) / 25) ** 2) / 2)); { const s = prof.reduce((a, b) => a + b, 0); prof.forEach((v, i) => (prof[i] = (v / s) * j.tvlUsd)); }
  coins.push({ sym: j.symbol, cs, ln, pool: { binStep: j.binStep, baseFeePct: j.poolConfig.base_fee_pct, lpFrac: 1 - (j.poolConfig.protocol_fee_pct || 10) / 100, extProfile: prof, extScale: EXT }, tvl: j.tvlUsd });
}
const vol = (cs) => { let s = 0, n = 0; for (let i = 1; i < cs.length; i++) { const x = Math.log(cs[i].c / cs[i - 1].c); s += x * x; n++; } return n ? Math.sqrt((s / n) * 24) : 0; };
const rows = []; // one per coin and window: conditions before it, and what every width did in it
for (const c of coins) {
  const T0 = Math.ceil((c.cs[0].t + LOOK) / WH) * WH, T1 = c.cs.at(-1).t;
  for (let t = T0; t + WH <= T1; t += WH) {
    const before = c.cs.filter((x) => x.t >= t - LOOK && x.t < t), win = c.cs.filter((x) => x.t >= t && x.t < t + WH);
    if (before.length < 24 || win.length < WH / H / 2) continue;
    const sd = vol(before); if (!(sd > 0.003)) continue;
    const trend = Math.log(before.at(-1).c / before[0].o) / sd, pts = pathOf(win, c.pool.binStep);
    if (pts.some((p) => !(p.p > 0))) continue;
    const dep = c.tvl * 0.02;
    const run = (R) => runStrategy(pts, { shape: { kind: "spot", R }, pool: c.pool, depositSol: dep, remorphCostSol: dep * 0.0001 }).vsHoldPct;
    const Rs = MULTS.map((m) => Math.max(3, Math.min(120, Math.round((m * sd) / c.ln))));
    rows.push({ sym: c.sym, t, end: t + WH, sd, trend, turn: before.reduce((a, x) => a + x.v, 0) / c.tvl / 2, fee: c.pool.baseFeePct, y: Rs.map(run), def: run(80) });
  }
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const q = (a, p) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
const near = (a, b, s) => Math.exp(-(((a - b) / s) ** 2));
// how well each width did against the other widths in the SAME window (a crash hurts every width; only the difference teaches)
const adv = (r) => { const m = mean(r.y); return r.y.map((v) => Math.max(-10, Math.min(10, v - m)) / Math.max(0.2, r.sd * 10)); };
const pick = (list, r, sameConditions) => {
  const s = MULTS.map(() => 0); let W = 0;
  for (const o of list) { const w = sameConditions ? near(Math.log(o.sd), Math.log(r.sd), 0.7) * near(Math.log(o.turn + 0.01), Math.log(r.turn + 0.01), 1.2) * near(o.trend, r.trend, 1.5) : 1; const a = adv(o); W += w; a.forEach((v, i) => (s[i] += w * v)); }
  return W > 3 ? s.indexOf(Math.max(...s)) : null;
};
const ts = [...new Set(rows.map((r) => r.t))].sort(), startT = ts[Math.floor(ts.length / 3)];
// score of every width from a list of windows: recent ones count a little more, each coin counts once (so a coin with many
// windows can't drown the rest)
const sums = (list, r, same) => { const s = MULTS.map(() => 0); let W = 0; const n = {}; if (same !== "own") for (const o of list) n[o.sym] = (n[o.sym] || 0) + 1;
  for (const o of list) { const w = (n[o.sym] ? 1 / n[o.sym] : 1) * (same === true ? near(Math.log(o.sd), Math.log(r.sd), 0.7) * near(Math.log(o.turn + 0.01), Math.log(r.turn + 0.01), 1.2) : 1); const a = adv(o); W += w; a.forEach((v, i) => (s[i] += w * v)); }
  return { s: s.map((v) => (W ? v / W : 0)), W }; };
const KS = [0, 1, 2, 4, 8], HIST = [0, 1, 2, 3, 5, 99];
const out = [];
for (const r of rows) {
  if (r.t < startT) continue;
  const past = rows.filter((o) => o.end <= r.t), other = past.filter((o) => o.sym !== r.sym), ownAll = past.filter((o) => o.sym === r.sym);
  if (new Set(other.map((o) => o.sym)).size < 5) continue;
  const h = sums(other, r, false).s, rec = { sym: r.sym, t: r.t, def: r.def };
  for (const n of HIST) {
    const own = n ? ownAll.slice(-n) : [], o = sums(own, r, "own");
    rec[`alone${n}`] = own.length ? r.y[o.s.indexOf(Math.max(...o.s))] : r.def;
    for (const K of KS) { if (!K) continue; const v = MULTS.map((_, i) => (o.s[i] * own.length + h[i] * K) / (own.length + K)); rec[`mix${n}K${K}`] = r.y[v.indexOf(Math.max(...v))]; }
  }
  out.push(rec);
}
const tj = [...new Set(out.map((r) => r.t))].sort(), cut = tj[Math.floor(tj.length / 2)];
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const cmp = (list, k, b) => { const g = new Map(); for (const r of list) { if (!g.has(r.t)) g.set(r.t, []); g.get(r.t).push(r[k] - r[b]); } const days = [...g.values()], d = days.flat();
  const bs = Array.from({ length: 2000 }, () => { const x = []; for (let i = 0; i < days.length; i++) x.push(...days[Math.floor(rnd() * days.length)]); return mean(x); });
  const m = {}; for (const r of list) (m[r.sym] ??= []).push(r[k] - r[b]); const c = Object.values(m).map(mean);
  return `${mean(d).toFixed(3)} (${q(bs, 0.05).toFixed(3)} to ${q(bs, 0.95).toFixed(3)}) ${c.filter((x) => x > 0).length}/${c.length} coins`; };
const A = out.filter((r) => r.t < cut), B = out.filter((r) => r.t >= cut);
console.log(`window ${WH / H}h, other LPs x${EXT}: earlier ${A.length}, later ${B.length}`);
console.log("EARLIER half, mean result by K:", KS.slice(1).map((K) => `K${K}:` + HIST.map((n) => mean(A.map((r) => r[`mix${n}K${K}`])).toFixed(2)).join("/")).join("  "));
const K = KS.slice(1).map((k) => [k, mean(HIST.map((n) => mean(A.map((r) => r[`mix${n}K${k}`]))))]).sort((a, b) => b[1] - a[1])[0][0];
console.log(`picked K=${K}. LATER half (never used to pick):  default ${mean(B.map((r) => r.def)).toFixed(3)}`);
for (const n of HIST) console.log(`own history ${n === 99 ? "all" : n}: alone ${mean(B.map((r) => r[`alone${n}`])).toFixed(3)}, hive+own ${mean(B.map((r) => r[`mix${n}K${K}`])).toFixed(3)} | vs alone ${cmp(B, `mix${n}K${K}`, `alone${n}`)} | vs default ${cmp(B, `mix${n}K${K}`, "def")}`);
