// Evolution 2 in the live keeper (keeper-src/policy.mjs). Offline.
// Run: node --test test/keeper-policy.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { policyOpts, policyStep, policyRemorphed, policyReport, readGenes, decodeRisk, policyRegime, describePolicy, SAFE_GENES } from "../keeper-src/policy.mjs";

const pump = { name: "pump", last: { movePct: 20 } }, dump = { name: "dump", last: { movePct: -20 } }, quiet = { name: "quiet", last: { movePct: 0 } }, chop = { name: "chop", last: { movePct: 1 } };

test("older keepers (no mix, no policy): off, nothing changes", () => {
  const o = policyOpts({});
  assert.equal(o.on, false);
  const r = policyStep(null, { regime: pump, price: 1 }, o);
  assert.deepEqual([r.widthMult, r.triggerMult, r.pauseTopUps, r.coinTarget, r.exit], [1, 1, false, null, false]);
  assert.equal(policyReport(r.st, o), null);
  assert.match(describePolicy(o), /off/);
});

test("safe defaults: coin mode, no coin, never exits; pump wider and slower, dump/quiet pause top-ups", () => {
  const o = policyOpts({ mix: "sol" });
  assert.equal(o.on, true); assert.equal(o.mode, "coin");
  assert.equal(o.genes.coinCap, 0); assert.equal(o.genes.exitDrawdown, 0); assert.equal(o.genes.trendTilt, 0); assert.equal(o.genes.pumpWidth, 1.5); assert.equal(o.genes.pumpSlow, 0.5); assert.equal(o.genes.quietMove, "stay");
  const p = policyStep(null, { regime: pump, price: 1 }, o);
  assert.equal(p.widthMult, 1.5); assert.equal(p.triggerMult, 2); assert.equal(p.pauseTopUps, false); assert.equal(p.coinTarget, null); assert.equal(p.exit, false);
  assert.equal(policyStep(null, { regime: dump, price: 1 }, o).pauseTopUps, true);
  assert.equal(policyStep(null, { regime: quiet, price: 1 }, o).pauseTopUps, true);
  const c = policyStep(null, { regime: chop, price: 1 }, o);
  assert.deepEqual([c.widthMult, c.triggerMult, c.pauseTopUps], [1, 1, false]);
  assert.equal(policyStep(null, { regime: chop, price: 1, econ: { solOnly: true } }, o).pauseTopUps, true, "economics SOL-only pauses top-ups");
});

test("coin mode never exits or targets a coin share, whatever the genes say", () => {
  const o = policyOpts({ mix: "both", coinCap: 1, policy: { mode: "coin", genes: { exitDrawdown: 0.2, quietMove: "out", coinCap: 0.9 }, allowExit: true } });
  let st = policyStep(null, { regime: chop, price: 10 }, o).st;
  const r = policyStep(st, { regime: quiet, price: 5 }, o);
  assert.equal(r.exit, false); assert.equal(r.exitWanted, false); assert.equal(r.coinTarget, null);
  assert.equal(policyReport(r.st, o).exits.note, "coin mode never exits");
});

test("lp mode: coin cap = min(settings coinCap, gene); mix wins; exits report-only unless allowExit", () => {
  const genes = { coinCap: 0.6, trendTilt: 0, pumpCoinCap: 0.3, exitDrawdown: 0.3, quietMove: "sol" };
  const o0 = policyOpts({ mix: "both", policy: { mode: "lp", genes } }); // settings coinCap missing → 0
  assert.equal(policyStep(null, { regime: chop, coinShare: 0.5, price: 1 }, o0).coinTarget, 0);
  const o = policyOpts({ mix: "both", coinCap: 0.4, policy: { mode: "lp", genes } });
  assert.equal(o.genes.coinCap, 0.4);
  assert.equal(policyStep(null, { regime: chop, coinShare: 0.5, price: 1 }, o).coinTarget, 0.4);
  assert.equal(policyStep(null, { regime: pump, coinShare: 0.5, price: 1 }, o).coinTarget, 0.3);
  assert.equal(policyStep(null, { regime: quiet, coinShare: 0.5, price: 1 }, o).coinTarget, 0, "dead market + quietMove sol = no coin");
  assert.equal(policyStep(null, { regime: chop, coinShare: 0.5, price: 1, mix: "sol" }, o).coinTarget, 0, "SOL-only mix");
  assert.equal(policyStep(null, { regime: chop, coinShare: 0.5, price: 1, mix: "token" }, o).coinTarget, null, "tokens mix: keep what's held");
  // drawdown past the gene: wanted, not acted on (allowExit off)
  let st = policyStep(null, { regime: chop, coinShare: 0.3, price: 10 }, o).st;
  const r = policyStep(st, { regime: chop, coinShare: 0.3, price: 6.5 }, o);
  assert.equal(r.exitWanted, true); assert.equal(r.exit, false); assert.match(r.exitWhy, /35% below its peak/);
  const oa = policyOpts({ mix: "both", coinCap: 0.4, policy: { mode: "lp", genes, allowExit: true } });
  st = policyStep(null, { regime: chop, price: 10 }, oa).st;
  const ra = policyStep(st, { regime: chop, price: 6.5 }, oa);
  assert.equal(ra.exit, true);
  const rep = policyReport(ra.st, oa);
  assert.equal(rep.exits.acted, false); assert.match(rep.exits.note, /report-only/);
});

test("trend tilt leans the coin share with the last hour's move", () => {
  const o = policyOpts({ mix: "both", coinCap: 1, policy: { mode: "lp", genes: { coinCap: 1, trendTilt: 1 } } });
  const up = policyStep(null, { regime: { name: "trend up", last: { movePct: 16.18 } }, coinShare: 0.4, price: 1 }, o).coinTarget;
  const down = policyStep(null, { regime: { name: "trend down", last: { movePct: -13.93 } }, coinShare: 0.4, price: 1 }, o).coinTarget;
  assert.ok(up > 0.75 && up <= 0.8, `${up}`); assert.ok(down < 0.05, `${down}`);
});

test("dump de-risk countdown shrinks the cap per re-morph and resets after the dump", () => {
  const o = policyOpts({ mix: "both", coinCap: 1, policy: { mode: "lp", genes: { coinCap: 1, deriskSpeed: 4 } } });
  let r = policyStep(null, { regime: dump, coinShare: 0.5, price: 1 }, o);
  assert.equal(r.st.deriskLeft, 4); assert.equal(r.coinTarget, 0.375);
  let st = policyRemorphed(r.st); assert.equal(st.deriskLeft, 3);
  r = policyStep(st, { regime: dump, coinShare: 0.5, price: 1 }, o); assert.equal(r.coinTarget, 0.333);
  r = policyStep(r.st, { regime: chop, coinShare: 0.5, price: 1 }, o); assert.equal(r.st.deriskLeft, 0);
});

test("genes: decoded objects, raw 11 / 26 gene arrays, clamping, bad input = safe defaults", () => {
  assert.deepEqual(readGenes(null), SAFE_GENES);
  assert.deepEqual(readGenes([1, 2, 3]), SAFE_GENES);
  const c = readGenes({ pumpWidth: 9, pumpSlow: 2, coinCap: -1, quietMove: "nope", exitDrawdown: 0.02 });
  assert.equal(c.pumpWidth, 3); assert.equal(c.pumpSlow, 0.9); assert.equal(c.coinCap, 0); assert.equal(c.quietMove, "stay"); assert.equal(c.exitDrawdown, 0);
  // the evolved coin-mode genome from results/evolution2/coin.json decodes like src/core/policy.ts decodePolicy
  const ev = JSON.parse(readFileSync(new URL("../results/evolution2/coin.json", import.meta.url), "utf8")).evolved;
  const d = decodeRisk(ev.genes);
  for (const k of ["coinCap", "trendTilt", "pumpWidth", "pumpSlow", "pumpCoinCap", "exitDrawdown"]) assert.ok(Math.abs(d[k] - ev.risk[k]) < 0.002, `${k} ${d[k]} vs ${ev.risk[k]}`);
  assert.equal(d.quietMove, ev.risk.quietMove); assert.equal(d.deriskSpeed, ev.risk.deriskSpeed); assert.equal(d.exitTo, ev.risk.exitTo);
  assert.equal(readGenes(ev.genes).pumpWidth, d.pumpWidth);
  assert.equal(policyRegime("trend up"), "trendUp"); assert.equal(policyRegime("x"), null);
});

test("evolved genes in coin mode still never exit and only change width / frequency", () => {
  const ev = JSON.parse(readFileSync(new URL("../results/evolution2/coin.json", import.meta.url), "utf8")).evolved;
  const o = policyOpts({ mix: "both", coinCap: 0.5, policy: { mode: "coin", genes: ev.genes, source: "evolution2/coin" } });
  const r = policyStep(null, { regime: pump, coinShare: 0.5, price: 1 }, o);
  assert.ok(r.widthMult > 1.9 && r.widthMult < 2); assert.ok(r.triggerMult > 1.1 && r.triggerMult < 1.2);
  assert.equal(r.coinTarget, null); assert.equal(r.exit, false);
  const rep = policyReport(r.st, o);
  assert.equal(rep.mode, "coin"); assert.equal(rep.source, "evolution2/coin"); assert.equal(rep.regime, "pump");
});

// keeper-src/entry.mjs wiring (not importable offline: it starts the keeper), read as source; comments stripped
const entrySrc = () => readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("the keeper sends /api/rebalance only the mix: never coinTarget, allowSell or maxSwapPct (it can't sign a swap)", () => {
  const src = entrySrc();
  assert.match(src, /const mixArgs = \(\) => \(MIX \? \{ mix: MIX \} : \{\}\);/);
  assert.doesNotMatch(src, /\b(coinTarget|allowSell|maxSwapPct|allowSwap)\s*:/, "no swap inputs built anywhere");
  const calls = src.match(/api\("\/api\/rebalance",[\s\S]*?\}\);/g) || [];
  assert.equal(calls.length, 3);
  for (const call of calls) assert.match(call, /\.\.\.mixArgs\(\) \}\);$/);
  // settings that carry them get one line at startup
  assert.match(src, /\["coinTarget", "allowSell", "maxSwapPct"\]\.filter\(\(k\) => cfg\[k\] != null\)/);
  assert.match(src, /ignored: the keeper never swaps\./);
});

test("redeploy mirrors legs for a held side only with a deposit mix (older keepers unchanged)", () => {
  const src = entrySrc();
  assert.match(src, /const lgs = MIX \? legsForHeld\(state\.legs, coin > 0, sol > 0\.001\) : state\.legs;/);
  assert.equal((src.match(/legsForHeld\(/g) || []).length, 1);
});

test("a Backstop batch counts toward the daily limit only if something was actually sent", () => {
  const src = entrySrc();
  assert.match(src, /if \(r\.results\?\.\[0\]\?\.ok\) \{ FEES_PAID \+= txCostSol\(b64\); SENT\+\+; \}/);
  const body = src.slice(src.indexOf("const bpSendCounted"), src.indexOf("const backstopLegs"));
  assert.match(body, /s0 = SENT/);
  assert.match(body, /finally \{\s*if \(SENT > s0\) \{[^}]*recordRemorph\(/);
});

test("Range Rescue goes through the gate as \"rescue\" when the daily limit blocks an out-of-range position", () => {
  const src = entrySrc();
  assert.match(src, /gateWithRescue\(state\.remorph, rmArgs, rmOpt, \{ today, cap, outOfRange, rescueAllowed: outOfRange && rescueAllowed\(state\.range, aOpt\) \}\)/);
  assert.match(src, /rmArgs\.reason = rg\.args\.reason;/);
  // the rescue is counted only once something was actually sent (after the exact-cost second look and the sends)
  const g2 = src.indexOf("const g2 = remorphGate("), send = src.indexOf("let ok = true; const fees0 = FEES_PAID, sent0 = SENT;"), rec = src.indexOf("recordRescue(state.range)");
  assert.ok(g2 > 0 && send > g2 && rec > send, `${g2} < ${send} < ${rec}`);
  assert.equal((src.match(/recordRescue\(state\.range\)/g) || []).length, 1);
  assert.match(src, /if \(sentAny && rescue\) \{ state = \{ \.\.\.state, range: recordRescue\(state\.range\) \}/);
  assert.doesNotMatch(src, /const rescue = today >= cap && outOfRange/, "the old check that waited for the keeper's own cap is gone");
});

test("a failed main re-morph uses a daily slot only if something was sent, and always backs off", () => {
  const src = entrySrc();
  assert.match(src, /const sentAny = SENT > sent0;\s*if \(sentAny\) done\.push\(Date\.now\(\)\);/);
  assert.equal((src.match(/done\.push\(Date\.now\(\)\)/g) || []).length, 3, "main (only when sent) + the two Backstop batches (after they succeed)");
  assert.match(src, /if \(sentAny\) state = \{ \.\.\.state, remorph: \{ \.\.\.recordRemorph\(state\.remorph, \{[^}]*failed: true \}, rmOpt\), anchor: null \} \};/);
  assert.match(src, /state = \{ \.\.\.state, remorph: recordFailed\(state\.remorph, Date\.now\(\)\) \};/);
});

test("trend up: pumpWidth wider with an explicit policy block; mix-only keepers and trend down unchanged", () => {
  const up = { name: "trend up", last: { movePct: 6 } }, down = { name: "trend down", last: { movePct: -6 } };
  const coin = JSON.parse(readFileSync(new URL("../site/policy/coin.json", import.meta.url), "utf8"));
  const o = policyOpts({ policy: { mode: "coin", genes: coin.genes, source: "evolution2/coin" } });
  assert.equal(o.on, true); assert.equal(o.trendWidth, true);
  const r = policyStep(null, { regime: up, price: 1 }, o);
  assert.equal(r.widthMult, Math.round(coin.genes.pumpWidth * 1000) / 1000);
  assert.equal(r.triggerMult, 1, "a trend keeps the normal re-morph frequency (only a pump slows it)");
  assert.match(r.why.join("; "), /trend up: shape .*× wider/);
  assert.deepEqual([policyStep(null, { regime: down, price: 1 }, o).widthMult, policyStep(null, { regime: down, price: 1 }, o).triggerMult], [1, 1], "no dump-width gene: trend down as before");
  // the pump itself is unchanged
  const p = policyStep(null, { regime: pump, price: 1 }, o);
  assert.equal(p.widthMult, Math.round(coin.genes.pumpWidth * 1000) / 1000); assert.ok(p.triggerMult > 1);
  // a keeper with only a deposit mix (no policy block) runs exactly as before in a trend
  const mixOnly = policyOpts({ mix: "sol" });
  assert.equal(mixOnly.on, true); assert.equal(mixOnly.trendWidth, false);
  assert.equal(policyStep(null, { regime: up, price: 1 }, mixOnly).widthMult, 1);
  // off with policy.trendWidth: false; and nothing at all for keepers with neither
  assert.equal(policyStep(null, { regime: up, price: 1 }, policyOpts({ policy: { genes: coin.genes, trendWidth: false } })).widthMult, 1);
  assert.equal(policyStep(null, { regime: up, price: 1 }, policyOpts({})).widthMult, 1);
  assert.match(describePolicy(o), /Trend up: .*× wider/);
  assert.doesNotMatch(describePolicy(mixOnly), /Trend up/);
  assert.equal(policyReport(r.st, o).widthMult, r.widthMult);
});
