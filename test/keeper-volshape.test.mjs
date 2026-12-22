// Volatility shape (keeper-src/volshape.mjs, settings swarm.volShape): how wild the market is sets the width, and the Swarm's
// split stays on the outer bands while it evolves. The last tests run the real keeper against a mock site.
import test from "node:test";
import assert from "node:assert/strict";
import { dayVol, gridCloses, widthFor, holdSplit, bornSplit, fetchVol, freshVol, volDue, volLegs, ladderFactor, volShapeOn } from "../keeper-src/volshape.mjs";
import { evolve, initialGenome, legsOf } from "../keeper-src/swarm.mjs";
import { ladderTarget, ladderOpts } from "../keeper-src/ladder.mjs";
import { review, JARVIS_DEFAULTS as JARVIS } from "../keeper-src/jarvis.mjs";
import { runKeeper } from "./keeper-mock.mjs";

const swing = (pct, n = 25) => Array.from({ length: n }, (_, i) => 0.001 * (i % 2 ? 1 + pct : 1));
const sum = (w) => w.scalper + w.flank + w.backstop;

test("off unless swarm.volShape is exactly true", () => {
  assert.equal(volShapeOn({ swarm: { volShape: true } }), true);
  for (const c of [null, {}, { swarm: {} }, { swarm: { volShape: "true" } }, { swarm: { volShape: 1 } }]) assert.equal(volShapeOn(c), false);
});

test("daily volatility: 1% every half hour is about 7% a day; too little history or junk is no reading", () => {
  assert.ok(Math.abs(dayVol(swing(0.01)) - 0.0689) < 0.001);
  assert.equal(dayVol(Array(25).fill(1)), 0);
  assert.equal(dayVol(swing(0.01, 12)), null); assert.equal(dayVol(null), null); assert.equal(dayVol(["x", NaN]), null);
});

test("half hours without a trade keep the price before them", () => {
  const now = 1_800_000 * 1000, g = gridCloses([{ timestamp: now - 20 * 3600, close: 1 }, { timestamp: now - 3600, close: 2 }], now);
  assert.equal(g.length, 25); assert.equal(g[0], 1); assert.deepEqual(g.slice(-3), [2, 2, 2]);
  assert.deepEqual(gridCloses([], now), []); assert.deepEqual(gridCloses([{ timestamp: now, close: null }], now), []);
});

test("width: narrow when calm, wide when wild, never outside 0.56 to 1.5, only wider next to a 2% pool", () => {
  assert.equal(widthFor(0), 0.56); assert.equal(widthFor(0.1), 0.56); assert.equal(widthFor(0.4), 1.5); assert.equal(widthFor(9), 1.5);
  let last = 0; for (let v = 0; v < 1; v += 0.01) { const k = widthFor(v); assert.ok(k >= last); last = k; assert.ok(widthFor(v, { separate: true }) >= 1); }
  for (const v of [null, undefined, NaN, -1, "0.2", Infinity]) assert.equal(widthFor(v), null);
});

test("split: always adds to 1, the Scalper at most 25%, the Backstop at least 30%", () => {
  for (let s = 0; s <= 20; s++) for (let f = 0; f + s <= 20; f++) {
    const w = { scalper: s / 20, flank: f / 20, backstop: (20 - s - f) / 20 };
    const a = holdSplit(w); assert.ok(Math.abs(sum(a) - 1) < 1e-9 && a.scalper <= 0.25 && a.backstop >= 0.3 - 1e-9 && a.flank >= 0, JSON.stringify([w, a]));
    assert.deepEqual(holdSplit(a), a, "held once, it stays put");
    const b = holdSplit(w, { separate: true }); assert.ok(Math.abs(sum(b) - 1) < 1e-9 && b.flank >= 0 && b.scalper <= 0.25 * (b.scalper + b.flank) + 0.001, JSON.stringify([w, b]));
    assert.ok(Math.abs(b.backstop - w.backstop) < 0.001, "the 2% pool's share is left alone");
  }
  assert.deepEqual(holdSplit({ scalper: 0.12, flank: 0.4, backstop: 0.48 }), { scalper: 0.12, flank: 0.4, backstop: 0.48 }, "in range: untouched");
  for (const j of [null, {}, { scalper: NaN, flank: 1, backstop: 0 }, { scalper: 0, flank: 0, backstop: 0 }]) assert.ok(Math.abs(sum(holdSplit(j)) - 1) < 1e-9);
  assert.equal(bornSplit({ separate: true, backstop: 0.114 }).backstop, 0.114);
});

test("the Swarm still evolves inside the range", () => {
  const g = initialGenome(); g.weights = bornSplit(); const seen = new Set();
  for (let i = 0; i < 30; i++) {
    g.startedAt = 0; g.fees = { scalper: 0.02, flank: i % 3 ? 0.05 : 0.001, backstop: 0.03 }; g.loss = { scalper: 0, flank: 0, backstop: 0 }; g.vh = null;
    evolve(g, 60, () => 0.7); g.weights = holdSplit(g.weights); seen.add(JSON.stringify([g.weights, g.widths]));
    assert.ok(g.weights.scalper <= 0.25 && g.weights.backstop >= 0.3 - 1e-9);
  }
  assert.ok(seen.size > 5, "it keeps moving"); assert.equal(g.generation, 31);
});

test("a failed or stale reading is none", async () => {
  assert.equal(await fetchVol("p", { fetchFn: async () => ({ ok: false }) }), null);
  assert.equal(await fetchVol("p", { fetchFn: async () => { throw new Error("x"); } }), null);
  assert.equal(await fetchVol("p", { fetchFn: async () => ({ ok: true, json: async () => ({}) }) }), null);
  const now = Date.now(); assert.equal(freshVol({ at: now - 60_000, vol: 0.2 }, now), 0.2);
  for (const s of [null, {}, { at: now - 4 * 3_600_000, vol: 0.2 }, { at: now, vol: "0.2" }, { at: now + 1e6, vol: 0.2 }]) assert.equal(freshVol(s, now), null);
});

test("scaling: every Swarm gets wide enough, no share is lost, and the site's limits hold", () => {
  let n = 0;
  for (let c = 5; c <= 40; c += 5) for (let f = 10; f <= 60; f += 10) for (let b = 10; b <= 60; b += 10) {
    if (c + f + b > 120) continue;
    const legs = legsOf({ widths: { scalper: c, flank: f, backstop: b }, weights: { scalper: 0.2, flank: 0.3, backstop: 0.5 } }), R = c + f + b;
    for (const k of [0.56, 0.8, 1, 1.2, 1.5]) {
      const r = volLegs(legs, k), at = JSON.stringify([c, f, b, k, r.k]); n++;
      assert.ok(r.legs.length <= 8 && r.legs.every((l) => l.toOffset >= l.fromOffset && l.toOffset - l.fromOffset < 69 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200), at);
      for (let i = 1; i < r.legs.length; i++) assert.equal(r.legs[i].fromOffset, r.legs[i - 1].toOffset + 1, "no gap: " + at);
      for (const s of ["xValueShare", "yValueShare"]) for (const id of ["scalper", "flank", "backstop"]) {
        const t = (a) => a.filter((l) => l.agent === id).reduce((q, l) => q + l[s], 0); assert.ok(Math.abs(t(legs) - t(r.legs)) < 1e-9, at);
      }
      for (const l of r.legs) { if (l.toOffset < 0) assert.equal(l.xValueShare, 0, at); if (l.fromOffset > 0) assert.equal(l.yValueShare, 0, at); }
      if (k <= 1) assert.ok(Math.abs(r.k - k) < 0.011, at); else assert.ok(r.k >= Math.min(k, Math.max(1.4, 120 / R)) - 0.021 || r.legs.length >= 7, at);
    }
  }
  assert.ok(n > 500); const l = legsOf(initialGenome()); assert.equal(volLegs(l, 1).legs, l); assert.deepEqual(volLegs(null, 1.5), { legs: null, k: 1 });
});

test("the Fee Ladder still sees a calm market as calm", () => {
  assert.equal(ladderFactor(0.05), 0.8); assert.equal(ladderFactor(0.9), 1.4); assert.equal(ladderFactor(null), null);
  assert.equal(ladderTarget(0.25, ladderFactor(0.05), ladderOpts({})).rung, "calm");
});

test("when to read again: 30 minutes, 5 after a failure, at once when the time makes no sense", () => {
  const now = Date.now(), m = 60_000;
  assert.equal(volDue(undefined, now), true); assert.equal(volDue({ at: now - 10 * m, vol: 0.1 }, now), false); assert.equal(volDue({ at: now - 31 * m, vol: 0.1 }, now), true);
  assert.equal(volDue({ failedAt: now - m }, now), false); assert.equal(volDue({ failedAt: now - 6 * m }, now), true);
  for (const at of ["x", NaN, null, now + 1e9]) assert.equal(volDue({ at, vol: 0.1 }, now), true);
  assert.equal(volDue({ failedAt: now + 1e9 }, now), true);
});

test("Jarvis never brings back the split from before the switch", () => {
  const e = (generation, v) => ({ generation, endedAt: generation * 3_600_000, fees: { scalper: v, flank: v, backstop: v }, vsHold: { scalper: v, flank: v, backstop: v }, widthsBefore: { scalper: 16, flank: 32, backstop: 32 }, weightsBefore: { scalper: 0.4, flank: 0.35, backstop: 0.25 } });
  const g = () => ({ ...initialGenome(), weights: bornSplit(), history: [...[1, 2, 3, 4, 5, 6].map((i) => e(i, 1)), ...[7, 8, 9].map((i) => e(i, 0.1))] });
  assert.equal(review(g(), null).acts[0]?.kind, "rollback");
  const a = g(); assert.ok(!review(a, null, { ...JARVIS, sinceGen: 7 }).acts.some((x) => x.kind === "rollback")); assert.deepEqual(a.weights, bornSplit());
});

const wide = { sol: 2, positions: [{ lo: 20, hi: 60, x: 0, y: 1 }], active: 100, ms: 6000 }; // price left the shape: a re-morph is due
const on = { swarm: { enabled: true, volShape: true }, economics: { enabled: false } };
const reach = (b) => Math.max(...b.legs.map((l) => Math.abs(l.toOffset)));

test("the keeper opens narrow in a calm market and wide in a wild one, once, and as is", async () => {
  const [calm, wild] = await Promise.all([runKeeper({ ...wide, settings: on, candles: swing(0.004, 40) }), runKeeper({ ...wide, settings: on, candles: swing(0.09, 40) })]);
  for (const [r, half] of [[calm, 45], [wild, 120]]) {
    assert.ok(r.rebalance.length >= 1, r.log.slice(-1500)); const b = r.rebalance[0];
    assert.equal(b.noScale, true); assert.ok(Math.abs(reach(b) - half) <= 2, `${reach(b)} vs ${half}`);
    assert.ok(b.legs.every((l) => l.toOffset - l.fromOffset < 70));
    const g = r.state.swarm.weights; assert.ok(g.scalper <= 0.25 && g.backstop >= 0.3, JSON.stringify(g));
    assert.equal(r.rebalance.length, 1, "one re-morph, not one every round"); assert.match(r.log, /Volatility shape: on/);
  }
});

test("candles can't be read: the site scales the shape as before", async () => {
  const r = await runKeeper({ ...wide, settings: on });
  assert.ok(r.rebalance.length >= 1, r.log.slice(-1500)); assert.ok(!r.rebalance[0].noScale); assert.equal(reach(r.rebalance[0]), 80);
});

test("off: the Swarm's split, width and requests are the ones it always had", async () => {
  const r = await runKeeper({ ...wide, settings: { ...on, swarm: { enabled: true } }, candles: swing(0.09, 40) });
  assert.ok(r.rebalance.length >= 1, r.log.slice(-1500)); const b = r.rebalance[0];
  assert.ok(!b.noScale); assert.equal(reach(b), 80); assert.deepEqual(b.legs.map(({ agent, ...l }) => l), legsOf(initialGenome()).map(({ agent, ...l }) => l));
  assert.equal(r.state.volShape, undefined); assert.doesNotMatch(r.log, /Volatility shape/);
});

test("a put-back opens at the width the market calls for", async () => {
  const legs = legsOf(initialGenome());
  const r = await runKeeper({ sol: 2, token: 0, positions: [], state: { legs, sol: 1, coin: 0, swarm: initialGenome() }, settings: on, candles: swing(0.004, 40), ms: 4000 });
  assert.ok(r.build.length >= 1, r.log.slice(-1500)); assert.ok(Math.abs(Math.min(...r.build[0].legs.map((l) => l.fromOffset)) + 45) <= 1, JSON.stringify(r.build[0].legs));
});

test("with the 2% pool in a calm market: one re-morph, and the Fee Ladder leaves it alone", async () => {
  const run = (volShape) => runKeeper({ sol: 2, active: 100, ms: 9000, positions: [{ lo: 20, hi: 60, x: 0, y: 1 }], bp: [{ lo: 40, hi: 160, x: 0, y: 0.176 }], candles: swing(0.004, 40), factor: 0.8,
    settings: ({ bp }) => ({ ...on, swarm: { enabled: true, volShape }, backstopPool: { enabled: true, pool: bp }, feeLadder: { enabled: true } }),
    state: ({ bp }) => ({ bpMigrated: true, bpPool: bp, bpCenter: 100, lastVolFactor: 0.8 }) });
  const [off, vs] = await Promise.all([run(false), run(true)]), main = (r) => r.rebalance.filter((b) => b.noScale !== true || b.legs.some((l) => l.agent === "scalper"));
  assert.ok(main(off).length >= 1, off.log.slice(-1500)); assert.equal(main(vs).length, main(off).length, vs.log.slice(-2500));
  assert.equal(vs.state.ladderNow?.t.rung, "calm");
});

const wideSwarm = () => ({ ...initialGenome(), widths: { scalper: 33, flank: 55, backstop: 30 }, weights: bornSplit() });

test("a wide Swarm in a wild market with little SOL in the wallet: opens less wide instead of getting stuck", async () => {
  const r = await runKeeper({ sol: 0.26, positions: [{ lo: 20, hi: 60, x: 0, y: 1 }, { lo: 61, hi: 80, x: 500, y: 0 }], ms: 9000, settings: on, candles: swing(0.09, 40), state: { swarm: wideSwarm(), volShape: { on: true } } });
  assert.deepEqual(r.rebalance.map((b) => b.opens), [8, 5], "8 positions don't fit the wallet, the next try asks for 5"); assert.ok(!r.sent.some((x) => /failed/.test(x)), r.sent.join());
  assert.equal(r.w.pos.length, 5); assert.equal(Math.min(...r.w.pos.map((p) => p.lo)), 100 - 118); assert.ok(r.w.pos.reduce((t, p) => t + p.y, 0) > 0.9, "the liquidity is back in");
});

test("a put-back never needs more positions than the shape had, and stays modest while asleep", async () => {
  const legs = legsOf(wideSwarm()), run = (more) => runKeeper({ sol: 1.35, positions: [], ms: 4000, settings: on, candles: swing(0.09, 40), state: { legs, sol: 1, coin: 0, swarm: wideSwarm(), volShape: { on: true }, ...more } });
  const [a, b] = await Promise.all([run({}), run({ quiet: { on: true, sleep: true } })]);
  assert.ok(a.build.length >= 1 && a.build[0].legs.length <= legs.length, a.log.slice(-1500));
  assert.ok(a.build[0].legs.reduce((t, l) => t + l.amountY, 0) > 0.98, "all of it goes back");
  assert.ok(Math.max(...b.build[0].legs.map((l) => Math.abs(l.fromOffset))) <= 118, JSON.stringify(b.build[0].legs));
});

test("Launch Armor on top of a wide shape stays inside the site's 200 bins", async () => {
  const r = await runKeeper({ ...wide, settings: { ...on, launchArmor: { enabled: true, hours: 24 } }, candles: swing(0.09, 40), state: { swarm: { ...wideSwarm(), widths: { scalper: 34, flank: 27, backstop: 54 } }, volShape: { on: true }, poolCreatedAt: Date.now() - 9 * 3_600_000 } });
  assert.ok(r.rebalance.length >= 1, r.log.slice(-2000)); assert.ok(r.rebalance.every((b) => reach(b) <= 200));
});
