// The rule that ships: the Hive only leans the shape the keeper would use anyway (here the default 80 bins each side), at most
// ±cap, in 5% steps, towards the width it rates best; its say fades as the pool gets its own shapes (own / (own + 2)).
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./study.mjs", import.meta.url), "utf8");
const head = src.slice(0, src.indexOf("const KS = ")).replace(/new URL\("\.\.\/\.\.\/data/, 'new URL("../../data');
const body = `
const CAPS = [0.2, 0.35, 0.5], EDGE = 0.05;
const curveAt = (s, m) => { const x = Math.log(m); const L = MULTS.map(Math.log); if (x <= L[0]) return s[0]; for (let i = 1; i < L.length; i++) if (x <= L[i]) return s[i - 1] + ((s[i] - s[i - 1]) * (x - L[i - 1])) / (L[i] - L[i - 1]); return s.at(-1); };
const byT = new Map(coins.map((c) => [c.sym, c]));
const rec = [];
for (const r of rows) {
  if (r.t < startT) continue;
  const other = rows.filter((o) => o.end <= r.t && o.sym !== r.sym); if (new Set(other.map((o) => o.sym)).size < 5) continue;
  const s = sums(other, r, false).s, c = byT.get(r.sym), dep = c.tvl * 0.02;
  const pts = pathOf(c.cs.filter((x) => x.t >= r.t && x.t < r.end), c.pool.binStep);
  const run = (R) => runStrategy(pts, { shape: { kind: "spot", R }, pool: c.pool, depositSol: dep, remorphCostSol: dep * 0.0001 }).vsHoldPct;
  const o = { sym: r.sym, t: r.t, base: r.def };
  for (const cap of CAPS) { let best = 1, bv = curveAt(s, (80 * c.ln) / r.sd) + EDGE; for (let k = 1 - cap; k <= 1 + cap + 1e-9; k += 0.05) { const v = curveAt(s, (80 * k * c.ln) / r.sd); if (v > bv) { bv = v; best = k; } } o["k" + cap] = best; o["c" + cap] = best === 1 ? r.def : run(Math.round(80 * best)); }
  rec.push(o);
}
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
console.log("window", WH / H, "h, other LPs x" + EXT, "judged", rec.length, "base", mean(rec.map((r) => r.base)).toFixed(3));
for (const cap of CAPS) { const g = new Map(); for (const r of rec) { if (!g.has(r.t)) g.set(r.t, []); g.get(r.t).push(r["c" + cap] - r.base); } const days = [...g.values()], d = days.flat();
  const bs = Array.from({ length: 2000 }, () => { const x = []; for (let i = 0; i < days.length; i++) x.push(...days[Math.floor(rnd() * days.length)]); return mean(x); });
  const m = {}; for (const r of rec) (m[r.sym] ??= []).push(r["c" + cap] - r.base); const cc = Object.values(m).map(mean), ch = rec.filter((r) => r["k" + cap] !== 1);
  console.log("cap", cap, "gain", mean(d).toFixed(3), "(" + q(bs, 0.05).toFixed(3) + " to " + q(bs, 0.95).toFixed(3) + ")", cc.filter((x) => x > 0).length + "/" + cc.length + " coins; leaned in " + ch.length + ", wider " + ch.filter((r) => r["k" + cap] > 1).length + ", better in " + Math.round((100 * ch.filter((r) => r["c" + cap] > r.base).length) / (ch.length || 1)) + "%, worst single " + Math.min(...d).toFixed(2)); }
`;
import { writeFileSync, unlinkSync } from "node:fs";
const p = new URL("./.ship-tmp.mjs", import.meta.url); writeFileSync(p, head + body);
try { await import(p.href); } finally { unlinkSync(p); }
