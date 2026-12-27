// The real keeper code, new pool by new pool: every coin starts as a brand new Swarm, its widths mutate through
// memory.mjs pickWidth, and each day's shape is scored vs holding. Same coins, same dice, with and without the Hive.
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
const src = readFileSync(new URL("./study.mjs", import.meta.url), "utf8"), head = src.slice(0, src.indexOf("const KS = "));
const body = `
const { initMemory, pickWidth } = await import("../../keeper-src/memory.mjs"); const { hiveRate, cleanCurve } = await import("../../keeper-src/hive.mjs"); const { lessonsFrom, curveOf } = await import("../../netlify/lib/hive.mjs");
const DAYS = 8, PER_DAY = Number(process.argv[4] || 24), SHAPES = 4, SEEDS = 6; const byC = new Map(coins.map((c) => [c.sym, c])), cache = new Map();
const score = (r, R) => { const k = r.sym + r.t + "/" + R; if (cache.has(k)) return cache.get(k); const c = byC.get(r.sym), dep = c.tvl * 0.02;
  const pts = r.pts ||= pathOf(c.cs.filter((x) => x.t >= r.t && x.t < r.end), c.pool.binStep);
  const v = runStrategy(pts, { shape: { kind: "spot", R }, pool: c.pool, depositSol: dep, remorphCostSol: dep * 0.0001 }).vsHoldPct; cache.set(k, v); return v; };
const all = coins.map((c) => [c.sym, lessonsFrom(c.cs, { ...c.pool, tvlSol: c.tvl })]), curves = new Map();
const curve = (r) => { const k = r.sym + r.t; if (!curves.has(k)) curves.set(k, cleanCurve(curveOf(Object.fromEntries(all.filter(([s]) => s !== r.sym).map(([s, l]) => [s, { mint: s, lessons: l.filter((x) => x[0] + 86400 <= r.t) }]))))); return curves.get(k); };
const rec = [];
for (const c of coins) { const mine = rows.filter((r) => r.sym === c.sym);
  for (let i = 0; i < mine.length; i += 4) { const life = mine.slice(i, i + DAYS); if (life.length < DAYS || life[0].t < startT) continue;
    const res = {}; for (const mode of ["base", "alone", "hive"]) { let tot = 0; for (let sd = 1; sd <= SEEDS; sd++) { let x = sd * 7919 + i * 31 + 1; const rnd = () => (x = (x * 16807) % 2147483647) / 2147483647;
      const m = initMemory(), w = { scalper: 16, flank: 32, backstop: 32 };
      for (const r of life) { const tr = { hourlyVolPct: (r.sd / Math.sqrt(24)) * 100, binStep: c.pool.binStep };
        if (mode !== "base") for (let g = 0; g < PER_DAY; g++) { const a = ["scalper", "flank", "backstop"][Math.floor(rnd() * 3)]; w[a] = pickWidth(m, a, w[a], rnd, mode === "hive" ? hiveRate(curve(r), a, w, tr) : null).width; const over = w.scalper + w.flank + w.backstop - 120; if (over > 0) w[a] -= over; }
        const v = score(r, w.scalper + w.flank + w.backstop); tot += v; for (let q = 0; q < SHAPES; q++) m.shapes.push({ widths: { ...w }, minutes: 360, holdScore: v / 100 / 24 }); } }
      res[mode] = tot / SEEDS / DAYS; }
    rec.push({ sym: c.sym, t: life[0].t, ...res }); } }
let sd = 7; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
console.log("new pools", rec.length, "on", new Set(rec.map((r) => r.sym)).size, "coins, first", DAYS, "days,", PER_DAY, "generations a day, other LPs x" + EXT, "| never changes", mean(rec.map((r) => r.base)).toFixed(3), "alone", mean(rec.map((r) => r.alone)).toFixed(3), "with hive", mean(rec.map((r) => r.hive)).toFixed(3), "% per day vs holding");
for (const b of ["alone", "base"]) { const g = {}; for (const r of rec) (g[r.sym] ??= []).push(r.hive - r[b]); const cc = Object.values(g), d = cc.flat(); const bs = Array.from({ length: 2000 }, () => { const x = []; for (let i = 0; i < cc.length; i++) x.push(...cc[Math.floor(rnd() * cc.length)]); return mean(x); });
  console.log("  hive -", b, mean(d).toFixed(3), "(" + q(bs, 0.05).toFixed(3) + " to " + q(bs, 0.95).toFixed(3) + "), better on", cc.filter((v) => mean(v) > 0).length + "/" + cc.length, "coins,", Math.round((100 * d.filter((v) => v > 0).length) / d.length) + "% of pools"); }
`;
const p = new URL("./.chain-tmp.mjs", import.meta.url); writeFileSync(p, head + body);
try { await import(p.href); } finally { unlinkSync(p); }
