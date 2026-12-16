// node --test test/keeper-economics.test.mjs
// Pool economics in the keeper (keeper-src/econ.mjs): what a fresh poolEconomics() reading changes on the next re-morph.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { econOpts, econInputs, econDecision, econActive, econWidthLegs, econReport } from "../keeper-src/econ.mjs";
import { poolEconomics } from "../netlify/lib/economics.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const noSci = (s) => assert.doesNotMatch(s, /\d[eE][-+]?\d/, `scientific notation in: ${s}`);
const econ = (o) => ({ verdict: "pays", regime: "chop", positionType: "default", widthFactor: 1, netDayPct: 1.2345, ...o });

test("settings: on by default every 6h, can be turned off, hours clamped", () => {
  assert.deepEqual(econOpts({}), { enabled: true, everyHours: 6 });
  assert.equal(econOpts({ economics: { enabled: false } }).enabled, false);
  assert.equal(econOpts({ economicsEveryHours: 3 }).everyHours, 3);
  assert.equal(econOpts({ economicsEveryHours: 0.1 }).everyHours, 1);
  assert.equal(econOpts({ economicsEveryHours: 500 }).everyHours, 48);
  assert.equal(econOpts({ economicsEveryHours: "x" }).everyHours, 6);
});

test("widthFactor: applied on a move of more than 10%, held otherwise (no flapping)", () => {
  const a = econDecision(null, econ({ widthFactor: 1.4 }));
  assert.equal(a.widthFactor, 1.4); assert.ok(a.changed); assert.match(a.log, /1\.40x the usual width \(was 1\.00x\)/);
  const b = econDecision(a, econ({ widthFactor: 1.5 })); // +7%: kept
  assert.equal(b.widthFactor, 1.4); assert.equal(b.changed, false); assert.match(b.log, /Nothing changed/);
  const c = econDecision(b, econ({ widthFactor: 1.0 })); // -29%: applied
  assert.equal(c.widthFactor, 1);
  assert.equal(econDecision(null, econ({ widthFactor: 1.09 })).widthFactor, 1);
  assert.equal(econDecision(null, econ({ widthFactor: 0.8 })).widthFactor, 0.8);
});

test("widthFactor is clamped to 0.5..2 and bad values mean no change", () => {
  assert.equal(econDecision(null, econ({ widthFactor: 9 })).widthFactor, 2);
  assert.equal(econDecision(null, econ({ widthFactor: 0.1 })).widthFactor, 0.5);
  assert.equal(econDecision(null, econ({ widthFactor: NaN })).widthFactor, 1);
  assert.equal(econDecision(null, null).widthFactor, 1);
});

test("sol-bid-ask: SOL side only; back to two-sided when it ends", () => {
  const a = econDecision(null, econ({ positionType: "sol-bid-ask", regime: "trend-up", widthFactor: 0.7 }));
  assert.equal(a.solOnly, true); assert.equal(a.sitOut, false); assert.equal(a.widthFactor, 0.7);
  assert.match(a.log, /SOL side only/);
  const b = econDecision(a, econ({ positionType: "two-sided-narrow", widthFactor: 0.7 }));
  assert.equal(b.solOnly, false); assert.match(b.log, /back to a two-sided shape/);
});

test("sit-out: warns to consider withdrawing, never withdraws, pauses idle-SOL top-ups, width untouched", () => {
  const prev = { widthFactor: 1.4, positionType: "default" };
  const d = econDecision(prev, econ({ verdict: "no-fees", regime: "dead", positionType: "sit-out", widthFactor: 0.6, netDayPct: 0.01 }));
  assert.equal(d.sitOut, true); assert.equal(d.solOnly, false);
  assert.equal(d.widthFactor, 1.4);
  assert.match(d.log, /^Pool economics: this pool isn't paying right now \(dead pool, hardly any trading, about 0\.01% a day net of impermanent loss\)\. Consider withdrawing\./);
  assert.match(d.log, /won't withdraw on its own/);
  assert.match(d.log, /idle SOL top-ups paused/);
  const back = econDecision(d, econ({ positionType: "default" }));
  assert.equal(back.sitOut, false); assert.match(back.log, /idle SOL top-ups back on/);
  const dump = econDecision(null, econ({ verdict: "no-fees", regime: "dump", positionType: "sit-out", netDayPct: null }));
  assert.match(dump.log, /price is dumping, % per day unknown/);
});

test("default: no change; plain numbers in the line", () => {
  const d = econDecision(null, econ({ netDayPct: 0.00000018 }));
  assert.equal(d.solOnly, false); assert.equal(d.sitOut, false); assert.equal(d.widthFactor, 1); assert.equal(d.changed, false);
  assert.match(d.log, /^Pool economics: this pool pays \(about 0\.00% a day net of impermanent loss, chop\)\. Nothing changed\.$/);
  noSci(d.log);
});

test("locked keys: a locked width stays at 1x, a locked position type stays default", () => {
  const d = econDecision(null, econ({ widthFactor: 1.8, positionType: "sit-out" }), { locked: ["widthFactor", "positionType"] });
  assert.equal(d.widthFactor, 1); assert.equal(d.sitOut, false); assert.equal(d.positionType, "default");
  const e = econDecision(null, econ({ widthFactor: 1.8 }), { locked: new Set(["trigger"]) });
  assert.equal(e.widthFactor, 1.8);
});

test("a decision expires: off in settings, or older than 24h (or 3 re-reads)", () => {
  const now = Date.now(), e = { at: now - 3_600_000, widthFactor: 1.5 };
  assert.equal(econActive(e, { enabled: true, everyHours: 6 }, now), e);
  assert.equal(econActive(e, { enabled: false, everyHours: 6 }, now), null);
  assert.equal(econActive({ ...e, at: now - 25 * 3_600_000 }, { enabled: true, everyHours: 6 }, now), null);
  assert.ok(econActive({ ...e, at: now - 30 * 3_600_000 }, { enabled: true, everyHours: 12 }, now));
  assert.equal(econActive(null, { enabled: true, everyHours: 6 }, now), null);
});

const span = (legs) => [Math.min(...legs.map((l) => l.fromOffset)), Math.max(...legs.map((l) => l.toOffset))];
const contiguous = (legs) => legs.every((l, i) => i === 0 || l.fromOffset === legs[i - 1].toOffset + 1);
const shares = (legs) => [legs.reduce((t, l) => t + l.xValueShare, 0), legs.reduce((t, l) => t + l.yValueShare, 0)];

test("width scaling: Swarm legs scale, stay contiguous, keep every leg and its shares", () => {
  const legs = legsOf(initialGenome()); // 80-bin half-width
  const w = econWidthLegs(legs, 1.4);
  assert.equal(w.legs.length, legs.length); assert.ok(contiguous(w.legs));
  const [lo, hi] = span(w.legs);
  assert.ok(hi <= 120 && lo >= -120, `${lo}..${hi}`);
  assert.ok(w.legs.every((l) => l.toOffset - l.fromOffset < 69 + 1));
  assert.deepEqual(shares(w.legs), shares(legs));
  const t = econWidthLegs(legs, 0.5);
  assert.equal(t.k, 0.5); assert.equal(t.legs.length, legs.length); assert.ok(contiguous(t.legs));
  assert.equal(span(t.legs)[1], 40);
});

test("width scaling is held to the limits: 69 bins a leg, 120 bins from price, 5 bins either side", () => {
  const big = [{ fromOffset: -100, toOffset: -51, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: -50, toOffset: 50, xValueShare: 0.5, yValueShare: 0.5 }];
  big[1].toOffset = 18; big.push({ fromOffset: 19, toOffset: 100, xValueShare: 0.5, yValueShare: 0 });
  big[2].toOffset = 68; big.push({ fromOffset: 69, toOffset: 100, xValueShare: 0, yValueShare: 0 });
  const w = econWidthLegs(big, 2);
  assert.ok(w.k <= 1.2 + 1e-9 && w.k >= 1, `k ${w.k}`);
  assert.ok(span(w.legs)[1] <= 120 && span(w.legs)[0] >= -120);
  assert.ok(w.legs.every((l) => l.toOffset - l.fromOffset + 1 <= 69));
  // already past 120 bins: never pushed further, never shrunk by the cap
  const wide = [{ fromOffset: -150, toOffset: -82, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: -81, toOffset: -13, xValueShare: 0, yValueShare: 0.3 }, { fromOffset: -12, toOffset: 12, xValueShare: 0.5, yValueShare: 0.2 }, { fromOffset: 13, toOffset: 81, xValueShare: 0.3, yValueShare: 0 }, { fromOffset: 82, toOffset: 150, xValueShare: 0.2, yValueShare: 0 }];
  assert.equal(econWidthLegs(wide, 1.5).k, 1);
  // narrow: never under 5 bins either side
  const tiny = [{ fromOffset: -8, toOffset: 8, xValueShare: 1, yValueShare: 1 }];
  const n = econWidthLegs(tiny, 0.5);
  assert.ok(span(n.legs)[1] >= 5, JSON.stringify(n));
  assert.deepEqual(econWidthLegs(tiny, 1), { legs: tiny, k: 1 });
  assert.deepEqual(econWidthLegs([], 1.5), { legs: [], k: 1 });
});

test("width scaling never drops a leg (a 1-bin leg would round away): steps back toward 1", () => {
  const legs = [{ fromOffset: -10, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 0, xValueShare: 0.1, yValueShare: 0.1 }, { fromOffset: 1, toOffset: 10, xValueShare: 0.9, yValueShare: 0 }];
  const w = econWidthLegs(legs, 0.6);
  assert.equal(w.legs.length, 3);
  assert.ok(w.legs.every((l) => l.toOffset >= l.fromOffset));
});

test("inputs from Meteora's pool info, hourly candles and the keeper's position (SOL as token Y)", () => {
  const now = 1_800_000_000_000;
  const info = { address: "pool", tvl: 50_000, volume: { "24h": 80_000 }, pool_config: { bin_step: 100, base_fee_pct: 1 }, created_at: now - 72 * 3_600_000,
    token_x: { address: "Coin1111111111111111111111111111111111111111", price: 0.001 }, token_y: { address: SOL, price: 150 } };
  const candles = Array.from({ length: 30 }, (_, i) => ({ timestamp: 1000 + i * 3600, close: 0.00001 * (1 + 0.01 * (i % 3)) * (i >= 24 ? 1.2 : 1) }));
  const summary = { amountX: 100_000, amountY: 2, feeX: 0, feeY: 0.1, lowerBinId: -30, upperBinId: 30, halfWidth: 30 };
  const inp = econInputs({ info, candles, summary, price: 0.00001, now });
  assert.equal(inp.vol24Usd, 80_000); assert.equal(inp.poolLiqUsd, 50_000); assert.equal(inp.feePct, 1); assert.equal(inp.binStepBps, 100);
  assert.equal(inp.solUsd, 150); assert.ok(Math.abs(inp.solIn - 3.1) < 1e-9, `${inp.solIn}`);
  assert.equal(inp.widthBins, 61); assert.equal(inp.ageHours, 72);
  assert.ok(inp.hourlyVolPct > 0); assert.ok(inp.change24Pct != null); assert.ok(inp.change6Pct != null);
  const r = poolEconomics(inp);
  assert.ok(["pays", "thin", "no-fees"].includes(r.verdict));
  assert.ok(r.yourLiqUsd > 0);
});

test("inputs when SOL is token X: position value and price direction flip", () => {
  const info = { address: "pool", tvl: 1000, volume: { "24h": 100 }, pool_config: { bin_step: 80, base_fee_pct: 2 }, token_x: { address: SOL, price: 140 }, token_y: { address: "Coin", price: 0 } };
  const summary = { amountX: 1, amountY: 50_000, feeX: 0, feeY: 0, halfWidth: 20 };
  const candles = Array.from({ length: 8 }, (_, i) => ({ timestamp: i, close: 100_000 * (i === 7 ? 0.5 : 1) })); // coin per SOL halves → coin doubled
  const inp = econInputs({ info, candles, summary, price: 100_000 });
  assert.equal(inp.solUsd, 140); assert.ok(Math.abs(inp.solIn - 1.5) < 1e-9); assert.equal(inp.widthBins, 41);
  assert.ok(Math.abs(inp.change6Pct - 100) < 1e-9, `${inp.change6Pct}`);
  assert.equal(inp.ageHours, null);
});

test("missing data never throws, and a dead pool comes out as sit-out", () => {
  const inp = econInputs({ info: {}, candles: null, summary: null, price: 0 });
  const d = econDecision(null, poolEconomics(inp));
  assert.equal(d.sitOut, false); assert.equal(d.widthFactor, 1); noSci(d.log);
  const dead = poolEconomics({ vol24Usd: 100, poolLiqUsd: 50_000, feePct: 1, solIn: 1, solUsd: 150 });
  const s = econDecision(null, dead);
  assert.equal(s.sitOut, true); assert.match(s.log, /Consider withdrawing/);
});

test("dashboard report: short, plain, and says when the last read failed", () => {
  const d = econDecision(null, econ({ positionType: "sit-out", regime: "dump", verdict: "no-fees" }));
  const r = econReport({ ...d, at: 5, reasons: ["a", "b"], failedAt: 9, why: "HTTP 500" });
  assert.equal(r.sitOut, true); assert.equal(r.positionType, "sit-out"); assert.match(r.line, /Consider withdrawing/);
  assert.equal(r.why, "HTTP 500"); assert.deepEqual(r.reasons, ["a", "b"]);
  assert.equal(econReport(null), null);
});

test("the keeper wires it in: re-read on a timer, sol-only skips coin top-ups, sit-out skips sweeps, width on re-morph", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.match(src, /econDecision\(prevEc, ec, \{ locked: autoLocked \}\)/);
  assert.match(src, /laOpt\.pauseMarketMaker\) && !ecNow\?\.solOnly\)/);
  assert.match(src, /!restoring && !ecNow\?\.sitOut && cfg\.walletSolReserve != null/);
  assert.match(src, /econWidthLegs\(mainLegs, ecNow\.widthFactor\)/);
  assert.match(src, /economics: ecOpt\.enabled \? econReport\(state\.econ\)/);
  // it adds no transaction of its own: no new api route, and nothing signs outside the existing paths
  const econSrc = readFileSync(new URL("../keeper-src/econ.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(econSrc, /fetch\(|signTx|sendSigned|\bapi\(/);
});
