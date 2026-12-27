// How good is the Hive at Beat the Hive? Each match: 24 hours of a real coin. The Hive picks, from its line-up, the shape that
// did best on the days before; the player picks something. Same coin, same SOL, same re-morph rules, judged only on the 24 hours.
import { readdirSync, readFileSync } from "node:fs";
import { pathOf, runStrategy } from "../../netlify/lib/seeit.mjs";
const dir = new URL("../../data/candles/", import.meta.url), H = 3600, D = 86400, KINDS = ["spot", "curve", "bidAsk", "solWall"], RS = [5, 10, 20, 34, 50, 69, 95, 120];
const all = KINDS.flatMap((kind) => RS.map((R) => ({ kind, R }))), games = [];
for (const f of readdirSync(dir)) {
  const j = JSON.parse(readFileSync(new URL(f, dir))); if (!j.candles) continue;
  const m = new Map(); let prev = null;
  for (const [t, c, h, l, v] of j.candles) { const o = prev ?? c, k = Math.floor(t / H) * H, b = m.get(k); prev = c; if (!b) m.set(k, { t: k, o, h: Math.max(h, o), l: Math.min(l, o), c, v }); else { b.h = Math.max(b.h, h); b.l = Math.min(b.l, l); b.c = c; b.v += v; } }
  const cs = [...m.values()].sort((a, b) => a.t - b.t), g = Array.from({ length: 141 }, (_, i) => Math.exp(-(((i - 70) / 25) ** 2) / 2)), s = g.reduce((a, b) => a + b, 0);
  const pool = { binStep: j.binStep, baseFeePct: j.poolConfig.base_fee_pct, lpFrac: 1 - (j.poolConfig.protocol_fee_pct || 10) / 100, extProfile: g.map((x) => (x / s) * j.tvlUsd) }, dep = 60; // 1 SOL in USD, like volume and liquidity here
  const run = (c, sh) => (c.length >= 12 ? runStrategy(pathOf(c, pool.binStep), { shape: sh, pool, depositSol: dep, remorphCostSol: 0.18 }).vsHoldPct : NaN);
  for (let t = cs[0].t + 7 * D; t + D <= cs.at(-1).t; t += D) {
    const day = cs.filter((x) => x.t >= t && x.t < t + D); if (day.length < 12) continue;
    const y = all.map((x) => run(day, x)); if (!y.every(Number.isFinite)) continue;
    const back = (d) => { const c = cs.filter((x) => x.t >= t - d * D && x.t < t); return all.map((x) => run(c, x)); };
    games.push({ sym: j.symbol, t, y, b2: back(2), b6: back(6) });
  }
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length, best = (a, ok = () => true) => a.reduce((b, v, i) => (ok(i) && Number.isFinite(v) && (b < 0 || v > a[b]) ? i : b), -1);
const steady = all.map((_, i) => { const w = {}; for (const g of games) { const m = mean(g.y), k = g.sym; (w[k] ??= []).push(g.y[i] - m); } return w; });
const allTime = (g) => all.map((_, i) => mean(Object.entries(steady[i]).filter(([s]) => s !== g.sym).map(([, v]) => mean(v)))); // other coins only
const picks = { "best of last 2 days": (g) => best(g.b2), "best of last 6 days": (g) => best(g.b6), "best on other coins": (g) => best(allTime(g)), "spot only, last 6": (g) => best(g.b6, (i) => all[i].kind === "spot") };
console.log("matches", games.length, "coins", new Set(games.map((g) => g.sym)).size);
for (const [n, f] of Object.entries(picks)) { let win = 0, draw = 0, tot = 0, edge = [], vsBest = 0; const used = {};
  for (const g of games) { const h = f(g), v = g.y[h]; used[all[h].kind + all[h].R] = (used[all[h].kind + all[h].R] || 0) + 1; for (const y of g.y) { tot++; if (Math.abs(y - v) < 0.01) draw++; else if (y > v) win++; } edge.push(v - mean(g.y)); if (g.y[h] >= Math.max(...g.y) - 0.01) vsBest++; }
  console.log(n.padEnd(22), "a random player beats it", (100 * win / tot).toFixed(1) + "%, draws", (100 * draw / tot).toFixed(1) + "%; hive is the very best shape in", (100 * vsBest / games.length).toFixed(0) + "%; ahead of the average pick by", mean(edge).toFixed(2), "pts; uses", Object.entries(used).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x.join(" ")).join(", ")); }
console.log("best single shape to always play vs last-6 hive:"); const h6 = games.map((g) => g.y[best(g.b6)]);
console.log(all.map((s, i) => [s.kind + s.R, games.filter((g, k) => g.y[i] > h6[k] + 0.01).length / games.length]).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([a, b]) => `${a} ${(100 * b).toFixed(0)}%`).join(", "));
