// The chosen settings on the NEWER half (never used for choosing). Run once, after 3_choose.
import { writeFileSync } from "node:fs";
import { results, half } from "./pool.mjs"; import { mean, quant, boot } from "./lib.mjs";
const pick = JSON.parse(process.argv[2]); // {rule, cfg}
const BASE = { rule: { wait: 0 }, cfg: { width: 1, fee: 0.01, armor: { w: 1.5, h: 6 } } };
const J = (r) => mean(r.r), Js = (r) => mean(r.sold), pc = (x) => (Number.isFinite(x) ? (100 * x).toFixed(1) + "%" : "n/a").padStart(7);
const stat = (R) => { const all = R.map(J), s = R.filter((r) => r.started), a = s.map(J); return { started: s.length, of: R.length, perCoinAll: mean(all), rangeAll: boot(all), ...(a.length ? { perStarted: mean(a), rangeStarted: boot(a), median: quant(a, 0.5), ahead: mean(a.map((x) => +(x > 0))), worst10: mean([...a].sort((x, y) => x - y).slice(0, Math.max(1, Math.round(a.length / 10)))), lostOverHalf: mean(a.map((x) => +(x < -0.5))), avgLostShare: mean(a.map((x) => Math.max(0, -x))), cells: [0, 1, 2, 3].map((k) => mean(s.map((r) => r.r[k]))), soldAtEnd: mean(s.map(Js)), coinAtEnd: mean(s.map((r) => mean(r.coin))) } : {}) }; };
const line = (n, s) => console.log(`${n.padEnd(46)} started ${s.started}/${s.of} | all coins ${pc(s.perCoinAll)} [${s.rangeAll.map(pc)}] | started ${pc(s.perStarted)} [${(s.rangeStarted || []).map(pc)}] median ${pc(s.median)} ahead ${pc(s.ahead)} worst10% ${pc(s.worst10)} lost>50% ${pc(s.lostOverHalf)} | 24h lo/hi ${pc(s.cells?.[0])}${pc(s.cells?.[1])} 72h ${pc(s.cells?.[2])}${pc(s.cells?.[3])} | sold ${pc(s.soldAtEnd)}`);
const V = [["start at once, default widths", BASE], ["chosen", pick], ["chosen start rule, default shape and fee", { rule: pick.rule, cfg: BASE.cfg }], ["start at once, chosen shape and fee", { rule: BASE.rule, cfg: pick.cfg }],
  ["chosen, deposit 2 SOL", { ...pick, opt: { dep: 2 } }], ["chosen, deposit 20 SOL", { ...pick, opt: { dep: 20 } }], ["chosen, no candle wicks", { ...pick, opt: { wick: false } }], ["chosen, high volume = all of PumpSwap's", { ...pick, opt: { high: 1 } }],
  ["at once default, high volume = all", { ...BASE, opt: { high: 1 } }], ...(pick.also || []).map((x) => [x.name, x])];
const out = {};
for (const h of ["old", "new"]) { const c = half(h), d = (x) => new Date(x.t * 1e3).toISOString().slice(0, 16); console.log(`\n${h === "old" ? "OLDER half (used for choosing)" : "NEWER half (held out)"}: ${c.length} coins, ${d(c[0])} to ${d(c.at(-1))}`);
  const R = await results(V.map((v) => v[1]), h); out[h] = Object.fromEntries(V.map((v, i) => { const s = stat(R[i]); line(v[0], s); return [v[0], s]; }));
  const diff = R[1].map((r, i) => J(r) - J(R[0][i])); console.log(`chosen minus at-once, per coin: ${pc(mean(diff))} [${boot(diff).map(pc)}]`); out[h].diff = { mean: mean(diff), range: boot(diff) }; }
writeFileSync(new URL("./judge-out.json", import.meta.url), JSON.stringify(out, null, 1));
