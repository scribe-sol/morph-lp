// Does candle size matter? Same coins, same 15 h window, opened at once: 5-minute vs 1-minute candles.
import { load, mean } from "./lib.mjs"; import { run } from "./sim.mjs";
const a = load("c5").coins, b = new Map(load("c1").coins.map((c) => [c.pool, c])), d = [];
const cfg = { width: 1, fee: 0.01, armor: { w: 1.5, h: 6 } };
for (const c of a) { const m = b.get(c.pool); if (!m) continue; const s = c.bars[0][0], p = c.bars[0][1], go = (x, route, wick) => run(x.bars, s, c.t + 15 * 3600, p, cfg, { dep: 5, q0: c.q0, pg: c.pg, route, wick }).ret * 100;
  d.push([go(c, 0), go(m, 0), go(c, 0.5), go(m, 0.5)]); }
console.log(`${d.length} coins; mean result %: 5-min low ${mean(d.map((x) => x[0])).toFixed(1)}, 1-min low ${mean(d.map((x) => x[1])).toFixed(1)}, 5-min high ${mean(d.map((x) => x[2])).toFixed(1)}, 1-min high ${mean(d.map((x) => x[3])).toFixed(1)}`);
console.log(d.map((r) => r.map((x) => x.toFixed(0)).join("/")).join("  "));
