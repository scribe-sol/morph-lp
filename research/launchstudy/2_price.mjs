// What price does after graduation (all sampled coins; descriptive only).
import { load, quant, mean } from "./lib.mjs";
const pc = (x) => (100 * x).toFixed(0).padStart(5) + "%";
const { coins, skipped } = load(process.argv[2] || "c5"), M = process.argv[2] === "c1" ? 60 : 300;
console.log(`${coins.length} coins, skipped ${JSON.stringify(skipped)}, ${new Date(coins[0].t * 1e3).toISOString()} to ${new Date(coins.at(-1).t * 1e3).toISOString()}`);
const at = (c, T) => { let p = c.bars[0][1]; for (const x of c.bars) { if (x[0] + M > T) break; p = x[4]; } return p; };
console.log("minutes | price vs pool's opening price: p25 median p75 | vs first trade: median | share down >50% | worst fall still to come within 24 h, median | swing in next hour, median | volume next hour SOL, median");
for (const m of M === 60 ? [0, 1, 2, 3, 5, 10, 15, 30, 60, 180, 360, 720] : [0, 5, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320]) {
  const r = [], g = [], f = [], sw = [], v = [];
  for (const c of coins) {
    const T = Math.ceil((c.t + m * 60) / M) * M, p = m ? at(c, T) : c.bars[0][1]; r.push(p / c.pg - 1); g.push(p / c.bars[0][1] - 1);
    let lo = p; for (const x of c.bars) if (x[0] >= T && x[0] < T + 86400) lo = Math.min(lo, x[4]); f.push(lo / p - 1);
    const h = c.bars.filter((x) => x[0] >= T && x[0] < T + 3600); sw.push(h.length ? Math.max(p, ...h.map((x) => x[2])) / Math.min(p, ...h.map((x) => x[3])) - 1 : 0); v.push(h.reduce((s, x) => s + x[5], 0));
  }
  console.log(String(m).padStart(5), "|", pc(quant(r, 0.25)), pc(quant(r, 0.5)), pc(quant(r, 0.75)), "|", pc(quant(g, 0.5)), "|", pc(mean(r.map((x) => +(x < -0.5)))), "|", m <= 2880 ? pc(quant(f, 0.5)) : "", "|", pc(quant(sw, 0.5)), "|", quant(v, 0.5).toFixed(1));
}
