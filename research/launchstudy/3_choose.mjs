// Choose settings on the OLDER half of coins only. Score, fixed before looking: average per coin of the four cells
// (24 h / until 72 h after graduation) x (low / high volume), 0 for a coin the rule never starts on.
import { writeFileSync } from "node:fs";
import { results } from "./pool.mjs"; import { mean, quant } from "./lib.mjs";
const pc = (x) => (100 * x).toFixed(1).padStart(6) + "%", J = (r) => mean(r.r);
const DEF = { width: 1, fee: 0.01, armor: { w: 1.5, h: 6 } };
const name = (r) => `wait ${r.wait || 0}m${r.calm ? ` calm<${r.calm * 100}%` : ""}${r.drop ? ` maxDrop ${r.drop * 100}%` : ""}`;
const cn = (c) => `width x${c.width} fee ${c.fee * 100}% armor ${c.armor ? `x${c.armor.w} ${c.armor.h}h` : "off"}`;
const row = (n, R) => { const s = R.filter((r) => r.started), a = R.map(J), b = s.map(J); return { n, score: mean(a), started: s.length, of: R.length, per: mean(b), med: b.length ? quant(b, 0.5) : NaN, ahead: mean(b.map((x) => +(x > 0))), cells: [0, 1, 2, 3].map((k) => mean(s.map((r) => r.r[k]))) }; };
const show = (r) => console.log(`${pc(r.score)} | ${String(r.started).padStart(3)}/${r.of} | started: mean ${pc(r.per)} median ${pc(r.med)} ahead ${pc(r.ahead)} | 24h low/high ${pc(r.cells[0])}${pc(r.cells[1])} 72h ${pc(r.cells[2])}${pc(r.cells[3])} | ${r.n}`);
const rules = [];
for (const wait of [0, 5, 15, 30, 60, 180, 360, 720]) for (const calm of [0, 0.15, 0.3, 0.6]) for (const drop of [0, 0.3, 0.5, 0.7]) if (!(calm && wait < 60)) rules.push({ wait, calm, drop });
const A = (await results(rules.map((rule) => ({ rule, cfg: DEF })), "old")).map((R, i) => ({ ...row(name(rules[i]), R), rule: rules[i] }));
console.log("A. start rule, default shape. score | started | ..."); 
A.filter((r) => !r.rule.calm && !r.rule.drop).forEach(show);
console.log("-- best 12 by score, rules that start on 10%+ of coins"); A.filter((r) => r.started >= 0.1 * r.of).sort((a, b) => b.score - a.score).slice(0, 12).forEach(show);
console.log("-- best 12 by result per started coin, same filter"); A.filter((r) => r.started >= 0.1 * r.of).sort((a, b) => b.per - a.per).slice(0, 12).forEach(show);
const want = process.argv[2] ? [JSON.parse(process.argv[2])] : [{ wait: 0 }, A.filter((r) => r.started >= 0.1 * r.of).sort((a, b) => b.score - a.score)[0].rule];
const cf = []; for (const width of [0.56, 0.75, 1, 1.5, 2]) for (const fee of [0.01, 0.02, 0.03, 0.05]) for (const armor of [null, { w: 1.5, h: 6 }, { w: 2, h: 6 }, { w: 1.5, h: 24 }]) cf.push({ width, fee, armor });
for (const rule of want) {
  const B = (await results(cf.map((cfg) => ({ rule, cfg })), "old")).map((R, i) => ({ ...row(cn(cf[i]), R), cfg: cf[i] }));
  console.log(`\nB. shape and fee, start rule: ${name(rule)}`); B.sort((a, b) => b.score - a.score).slice(0, 10).forEach(show);
  console.log("-- one at a time (others default)"); B.filter((r) => ["width", "fee", "armor"].filter((k) => JSON.stringify(r.cfg[k]) !== JSON.stringify(DEF[k])).length <= 1).forEach(show);
}
