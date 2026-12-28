// SOL-only wall with re-offer above cost ("B2", keeper-src/solbelow.mjs; settings policy.solBelow / policy.reoffer). Offline.
// Run: node --test test/keeper-solbelow.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { solBelowOpts, initLedger, emptyLedger, avgCost, isClean, absorb, offerPlan, commitOpen, commitFailed, walletCoin, park, reconcile,
  solOnlyLegs, sendLegs, wallOf, chaseOf, spentWall, say, solBelowReport, describeSolBelow } from "../keeper-src/solbelow.mjs";
import { remorphGate, remorphOpts } from "../keeper-src/remorph.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";
import { policyOpts } from "../keeper-src/policy.mjs";
import { floorWidth } from "../keeper-src/width.mjs";

const ON = solBelowOpts({ policy: { mode: "coin", solBelow: true, reoffer: true } });
const B1 = solBelowOpts({ policy: { mode: "coin", solBelow: true } });
const OFF = solBelowOpts({});
const shape = () => legsOf(initialGenome());

// What /api/rebalance (netlify/lib/rebalance.mjs, without mix) puts in each leg: coin (X) only at or above the active
// bin, SOL (Y) only at or below it, each side shared by the legs' value shares; a side no leg takes stays in the wallet.
function place(legs, X, Y) {
  const xs = legs.reduce((s, l) => s + (l.toOffset >= 0 ? l.xValueShare : 0), 0), ys = legs.reduce((s, l) => s + (l.fromOffset <= 0 ? l.yValueShare : 0), 0);
  return legs.map((l) => ({ ...l, amountX: l.toOffset < 0 || xs <= 0 ? 0 : (X * 0.995 * l.xValueShare) / xs, amountY: l.fromOffset > 0 || ys <= 0 ? 0 : (Y * 0.995 * l.yValueShare) / ys }))
    .filter((l) => l.amountX > 0 || l.amountY > 0)
    .map((l) => ({ fromBinId: 1000 + l.fromOffset, toBinId: 1000 + l.toOffset, amountX: l.amountX, amountY: l.amountY }));
}
const coinAbove = (opened) => opened.reduce((t, o) => t + o.amountX, 0);
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);

test("opt-in only: off by default, on with policy.solBelow, re-offer only with reoffer: true", () => {
  assert.deepEqual(OFF, { on: false, reoffer: false });
  assert.deepEqual(solBelowOpts({ policy: { mode: "coin" } }), { on: false, reoffer: false });
  assert.deepEqual(solBelowOpts({ policy: { mode: "coin", solBelow: "yes" } }), { on: false, reoffer: false }, "only true turns it on");
  assert.deepEqual(solBelowOpts({ policy: { mode: "coin", solBelow: true, reoffer: true, enabled: false } }), { on: false, reoffer: false });
  assert.deepEqual(solBelowOpts({ solBelow: true, reoffer: true }), { on: false, reoffer: false }, "only inside the policy block");
  assert.deepEqual(B1, { on: true, reoffer: false, chaseBins: 10, chasePct: 5 });
  assert.deepEqual(ON, { on: true, reoffer: true, chaseBins: 10, chasePct: 5 });
  // how far above the wall price must be before following it is forced (policy.chaseBins / chasePct), held to sane limits
  assert.deepEqual(solBelowOpts({ policy: { solBelow: true, chaseBins: 25, chasePct: 12.5 } }), { on: true, reoffer: false, chaseBins: 25, chasePct: 12.5 });
  assert.deepEqual(solBelowOpts({ policy: { solBelow: true, chaseBins: 0, chasePct: -3 } }), { on: true, reoffer: false, chaseBins: 2, chasePct: 0 });
  assert.deepEqual(solBelowOpts({ policy: { solBelow: true, chaseBins: "x", chasePct: null } }), { on: true, reoffer: false, chaseBins: 10, chasePct: 5 });
  // refused when the coin is SOL itself (token X must be the coin): off, with the reason for the startup line
  const sol = solBelowOpts({ coin: "So11111111111111111111111111111111111111112", policy: { solBelow: true, reoffer: true } });
  assert.equal(sol.on, false); assert.equal(sol.reoffer, false); assert.match(sol.refused, /SOL itself/);
  assert.equal(solBelowOpts({ coin: "So11111111111111111111111111111111111111112" }).refused, undefined, "off anyway: nothing to say");
  // the policy block it lives in still reads the same for Evolution 2
  const a = policyOpts({ policy: { mode: "coin" } }), b = policyOpts({ policy: { mode: "coin", solBelow: true, reoffer: true } });
  assert.deepEqual({ ...a, source: 0 }, { ...b, source: 0 });
});

test("no bought coin: the shape opened has zero coin above price, SOL only in the shape's lower half", () => {
  const legs = shape();
  const plan = offerPlan(emptyLedger(), { price: 1, reoffer: true, walletCoin: 50_000_000 });
  assert.equal(plan.offer, false);
  const sent = sendLegs(legs, ON, plan);
  assert.ok(sent.length > 0);
  for (const l of sent) { assert.equal(l.xValueShare, 0); assert.ok(l.toOffset <= 0, "nothing above price"); assert.ok(l.yValueShare > 0); }
  // same SOL distribution as the full shape's lower half
  const ySum = (ls) => ls.reduce((t, l) => t + (l.fromOffset <= 0 ? l.yValueShare : 0), 0);
  near(ySum(sent), ySum(legs));
  assert.equal(Math.min(...sent.map((l) => l.fromOffset)), Math.min(...legs.map((l) => l.fromOffset)));
  // even with coin in the wallet and withdrawn from the pool, the site would put none of it above price
  const opened = place(sent, 1_000_000, 10);
  assert.equal(coinAbove(opened), 0);
  near(opened.reduce((t, o) => t + o.amountY, 0), 10 * 0.995);
  const w = wallOf(opened, 1000);
  assert.equal(w.bins, Math.max(...legs.filter((l) => l.fromOffset <= 0).map((l) => Math.min(0, l.toOffset))) - Math.min(...legs.map((l) => l.fromOffset)) + 1);
  assert.match(say.wall(w), /^SOL-only wall: 9\.9500 SOL in \d+ bins below price\.$/);
  // minWidthBins holds on the full shape first; the wall is its lower half
  const fw = floorWidth(legs, 241);
  const wall = solOnlyLegs(fw.legs);
  assert.equal(Math.min(...wall.map((l) => l.fromOffset)), Math.min(...fw.legs.map((l) => l.fromOffset)));
  // a shape with nothing below price still gets a SOL wall (its upper half mirrored), never no legs
  const up = solOnlyLegs([{ fromOffset: 1, toOffset: 20, xValueShare: 1, yValueShare: 0 }]);
  assert.ok(up.length && up.every((l) => l.toOffset <= 0 && l.xValueShare === 0 && l.yValueShare > 0));
});

test("starting coin and market-maker coin are never offered: the transition parks the pool's coin, the dev bag stays put", () => {
  // first SOL-only re-morph: the pool still holds the two-sided shape's coin (not bought by the wall)
  let L = initLedger(undefined);
  const a = absorb(L, { amountX: 3_000_000, amountY: 5, feeX: 10_000, feeY: 0.01 }, { price: 0.000002 });
  assert.equal(a.measured, false); assert.equal(a.bought.coin, 0);
  assert.equal(a.L.coin, 0);
  assert.equal(isClean(a.L.snap), false);
  const p = offerPlan(a.L, { price: 1, reoffer: true, walletCoin: 100_000_000 });
  assert.equal(p.offer, false, "price far above anything: still nothing to offer");
  const opened = place(sendLegs(shape(), ON, p), 3_010_000, 5);
  assert.equal(coinAbove(opened), 0);
  L = commitOpen(a.L, opened, { withdrawn: true });
  assert.equal(L.parked, 3_010_000, "the starting coin (and its fee coin) is parked in the wallet");
  assert.equal(L.coin, 0);
  assert.ok(isClean(L.snap));
  // later: the wall bought 1,000 coin for 0.002 SOL; the wallet holds a 100M dev bag. Only the 1,000 is ever offered.
  const b = absorb(L, { amountX: 1000, amountY: L.snap.sol - 0.002 }, { price: 0.0000019 });
  assert.equal(b.bought.coin, 1000); near(b.bought.sol, 0.002);
  const q = offerPlan(b.L, { price: 0.000003, reoffer: true, walletCoin: 100_000_000 });
  assert.equal(q.offer, true);
  assert.equal(q.coin, 0, "nothing from the wallet: the bought coin is still in the pool");
  assert.equal(q.poolCoin, 1000);
  const back = commitOpen(b.L, place(sendLegs(shape(), ON, q), 1000, b.L.snap.sol), { withdrawn: true, offered: true });
  near(coinAbove([{ amountX: back.snap.coin }]), 995);
  // the 0.5% the open keeps back is bought coin in the wallet: offered next time, and never more than that
  const w = walletCoin(back);
  near(w.bought, 5); assert.equal(w.parked, 3_010_000);
  const r = offerPlan(back, { price: 0.000003, reoffer: true, walletCoin: 100_000_000 });
  near(r.coin, 5, 1e-6);
  // market-maker coin top-ups and dev-bag coin: the wallet's coin can only cap an offer, never add to it
  assert.equal(offerPlan(back, { price: 0.000003, reoffer: true, walletCoin: 2 }).coin, 2);
  assert.equal(offerPlan(emptyLedger(), { price: 9, reoffer: true, walletCoin: 1e12 }).offer, false);
});

test("bought coin goes back on offer only when price ≥ its average cost; B1 (reoffer off) never offers", () => {
  let L = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false });
  // the wall bought 1,000,000 coin for 1 SOL (avg 0.000001)
  const a = absorb(L, { amountX: 1_000_000, amountY: 9 }, { price: 0.0000009 });
  L = a.L;
  near(avgCost(L), 0.000001);
  const below = offerPlan(L, { price: 0.00000099, reoffer: true, walletCoin: 1e9 });
  assert.equal(below.offer, false); assert.equal(below.wait, true);
  assert.match(say.wait(below, 0.00000099), /^Re-offer waiting: price below cost \(0\.00000099 < 0\.000001 SOL\)\. Bought coin stays in the wallet\.$/);
  assert.equal(sendLegs(shape(), ON, below).some((l) => l.xValueShare > 0), false);
  const at = offerPlan(L, { price: 0.000001, reoffer: true, walletCoin: 1e9 });
  assert.equal(at.offer, true);
  const above = offerPlan(L, { price: 0.0000012, reoffer: true, walletCoin: 1e9 });
  assert.equal(above.offer, true);
  assert.match(say.offer(above, 0.0000012), /^Re-offer: price ≥ cost \(0\.0000012 ≥ 0\.000001 SOL\), offering 1,000,000 bought coin above price\.$/);
  // on offer: the full shape, so the bought coin sits above price
  const legs = sendLegs(shape(), ON, above);
  assert.deepEqual(legs, shape());
  assert.ok(coinAbove(place(legs, 1_000_000, 9)) > 0);
  // B1: held for good
  assert.equal(offerPlan(L, { price: 1, reoffer: B1.reoffer, walletCoin: 1e9 }).offer, false);
  // no price: no offer
  assert.equal(offerPlan(L, { price: 0, reoffer: true, walletCoin: 1e9 }).offer, false);
  assert.match(say.bought(a, L), /^Bought on dips: 1,000,000 coin for 1\.0000 SOL this time; holding 1,000,000 bought coin at avg 0\.000001 SOL\.$/);
});

test("average cost across several buys, a sale above price, and coin fees booked at their price", () => {
  let L = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false });
  // buy 1: 1,000 coin for 1 SOL
  let a = absorb(L, { amountX: 1000, amountY: 9 }, { price: 0.001 });
  near(a.L.coin, 1000); near(a.L.cost, 1); near(avgCost(a.L), 0.001);
  // price below cost: the 1,000 come out to the wallet; the wall reopens with the 9 SOL
  L = commitOpen(a.L, [{ amountX: 0, amountY: 9 }], { withdrawn: true, waited: true });
  assert.equal(L.waits, 1); near(walletCoin(L).bought, 1000);
  // buy 2: 1,000 coin for 0.5 SOL → 2,000 at 0.00075
  a = absorb(L, { amountX: 1000, amountY: 8.5 }, { price: 0.0005 });
  near(a.L.coin, 2000); near(a.L.cost, 1.5); near(avgCost(a.L), 0.00075);
  // buy 3 with 50 coin of LP fees at 0.0004: 2,050 coin, cost 1.52
  a = absorb(commitOpen(a.L, [{ amountX: 0, amountY: 8.5 }], { withdrawn: true }), { amountX: 0, amountY: 8.5, feeX: 50 }, { price: 0.0004 });
  near(a.L.coin, 2050); near(a.L.cost, 1.52); near(a.L.feeCoin, 50);
  // price back above: all 2,050 offered (2,000 from the wallet, the 50 fee coin is still in the pool)
  const p = offerPlan(a.L, { price: 0.0008, reoffer: true, walletCoin: 1e9 });
  assert.equal(p.offer, true); near(p.coin, 2000); near(p.poolCoin, 50);
  L = commitOpen(a.L, [{ amountX: 2000, amountY: 8.5 }], { withdrawn: true, offered: true });
  assert.equal(L.offers, 1); near(walletCoin(L).bought, 50);
  // 1,500 of it sells above price for 1.3 SOL: 550 left, cost at the same average
  const avg = avgCost(L);
  a = absorb(L, { amountX: 500, amountY: 9.8 }, { price: 0.0009 });
  near(a.sold.coin, 1500); near(a.sold.sol, 1.3);
  near(a.L.coin, 550); near(avgCost(a.L), avg); near(a.L.soldSol, 1.3);
  assert.match(say.sold(a, a.L), /^Bought coin sold above price: 1,500 coin for 1\.3000 SOL; 550\.00 left at avg 0\.000741/);
  // lifetime counters
  near(a.L.boughtCoin, 2000); near(a.L.boughtSol, 1.5);
  // with a fee split, only the fee coin that goes back into the pool joins the ledger
  const f = absorb(commitOpen(emptyLedger(), [{ amountX: 0, amountY: 1 }], { withdrawn: false }), { amountX: 0, amountY: 1, feeX: 100 }, { price: 0.001, feeKeep: 0.5 });
  near(f.L.coin, 50); near(f.L.cost, 0.05);
});

test("a damaged ledger reads as no bought coin: nothing offered, nothing throws", () => {
  const bad = ["garbage", 42, [1, 2], { coin: "x", cost: 1 }, { coin: -5, cost: 1 }, { coin: 100 }, { coin: 100, cost: NaN }, { coin: 100, cost: 1, snap: { sol: "a" } }, { coin: Infinity, cost: 1 }];
  for (const raw of bad) {
    const L = initLedger(raw);
    assert.equal(L.damaged, true, JSON.stringify(raw));
    assert.equal(L.coin, 0); assert.equal(L.cost, 0); assert.equal(L.snap, null);
    const p = offerPlan(L, { price: 1e9, reoffer: true, walletCoin: 1e12 });
    assert.equal(p.offer, false);
    assert.equal(offerPlan(raw, { price: 1e9, reoffer: true, walletCoin: 1e12 }).offer, false);
    // every step takes the damaged value as is
    assert.doesNotThrow(() => {
      const a = absorb(raw, { amountX: 5, amountY: 1, feeX: 1 }, { price: 1 });
      assert.equal(a.measured, false); assert.equal(a.L.coin, 0);
      commitOpen(raw, [{ amountX: 0, amountY: 1 }]); commitFailed(raw, { anyWithdrawn: true }); walletCoin(raw); park(raw, 5); reconcile(raw, 0);
      solBelowReport(raw, ON); avgCost(raw);
    });
  }
  // missing (a keeper that never ran it) is simply empty, not damaged; good values survive
  assert.equal(initLedger(undefined).damaged, undefined);
  assert.equal(initLedger(null).damaged, undefined);
  const good = { coin: 1000, cost: 1, boughtCoin: 1000, snap: { sol: 2, coin: 0, ledger: 0 }, parked: 7, offers: 2 };
  assert.deepEqual([initLedger(good).coin, initLedger(good).cost, initLedger(good).parked, initLedger(good).offers], [1000, 1, 7, 2]);
  // a JSON round trip (state.json) keeps it
  assert.deepEqual(initLedger(JSON.parse(JSON.stringify(commitOpen(good, [{ amountX: 0, amountY: 2 }])))).coin, 1000);
  // garbage amounts in a reading count as nothing
  const g = absorb(good, { amountX: "lots", amountY: null, feeX: -3 }, { price: "x" });
  assert.equal(g.bought.coin, 0); assert.equal(g.L.coin, 1000);
});

test("a re-morph that stopped: the snap goes stale (no measuring, no offer until an open lands in full), nothing counted twice", () => {
  const L = commitOpen({ coin: 1000, cost: 1, boughtCoin: 1000 }, [{ amountX: 1000, amountY: 5 }], { withdrawn: false });
  assert.ok(isClean(L.snap)); near(walletCoin(L).bought, 0);
  assert.deepEqual(commitFailed(L, { anyWithdrawn: false }).snap, { ...L.snap, stale: true }, "nothing withdrawn: the pool is as it was, but stale (a withdraw that 'failed' may have landed)");
  // the claim landed, the withdraws didn't: coin fees booked from the reading are still unclaimed in the pool, and are
  // never booked (or parked) a second time
  let F = absorb(L, { amountX: 1000, amountY: 5, feeX: 10 }, { price: 0.001 }).L;
  near(F.coin, 1010);
  F = commitFailed(F, { anyWithdrawn: false });
  const F2 = absorb(F, { amountX: 1000, amountY: 5, feeX: 12 }, { price: 0.001 });
  near(F2.L.coin, 1010); assert.equal(F2.L.parked, 0);
  const F3 = commitOpen(F2.L, [{ amountX: 0, amountY: 5 }]);
  near(F3.parked, 2, 1e-6); near(walletCoin(F3).total, 1012, 1e-6);
  const all = commitFailed(L, { anyWithdrawn: true, allWithdrawn: true, openedLanded: [] });
  assert.deepEqual(all.snap, { sol: 0, coin: 0, ledger: 0, stale: true }); near(walletCoin(all).bought, 1000);
  assert.equal(isClean(all.snap), false);
  const part = commitFailed(L, { anyWithdrawn: true, allWithdrawn: false });
  assert.equal(part.snap.stale, true); assert.equal(isClean(part.snap), false);
  assert.equal(offerPlan(part, { price: 1, reoffer: true, walletCoin: 1e9 }).offer, false);
  // a JSON round trip (state.json) keeps it stale
  assert.equal(initLedger(JSON.parse(JSON.stringify(part))).snap.stale, true);
  // the next reading isn't measured; the ledger coin still in the pool stays ledger coin (not parked as well); the next
  // SOL-only open makes it clean again
  const a = absorb(part, { amountX: 400, amountY: 3 }, { price: 1 });
  assert.equal(a.measured, false); assert.equal(a.L.coin, 1000);
  assert.equal(offerPlan(a.L, { price: 1, reoffer: true, walletCoin: 1e9 }).offer, false, "a stale reading is never offered from");
  const next = commitOpen(a.L, [{ amountX: 0, amountY: 3 }]);
  assert.ok(isClean(next.snap));
  assert.equal(next.parked, 0); assert.equal(walletCoin(next).total, 1000, "1,000 bought coin, counted once");
});

test("the wallet caps what's counted: parked coin goes first, then bought coin (with its cost)", () => {
  const L = { ...commitOpen({ coin: 1000, cost: 2, boughtCoin: 1000 }, [{ amountX: 0, amountY: 1 }], { withdrawn: false }), parked: 500 };
  assert.equal(reconcile(L, 5000).shrunk, null);
  const a = reconcile(L, 1200);
  assert.deepEqual(a.shrunk, { parked: 300, bought: 0 }); assert.equal(a.L.parked, 200); assert.equal(a.L.coin, 1000);
  const b = reconcile(L, 600);
  assert.deepEqual(b.shrunk, { parked: 500, bought: 400 }); assert.equal(b.L.coin, 600); near(b.L.cost, 1.2); near(avgCost(b.L), 0.002);
  assert.equal(reconcile(L, NaN).shrunk, null, "couldn't read the wallet: leave it");
});

test("default (solBelow off): the legs sent and the report are exactly as before for a fixed input", () => {
  const legs = shape();
  const frozen = JSON.stringify(legs);
  for (const plan of [null, { offer: false }, { offer: true }, offerPlan(emptyLedger(), { price: 1, reoffer: true })]) {
    const out = sendLegs(legs, OFF, plan);
    assert.equal(out, legs, "the very same array");
    assert.equal(JSON.stringify(out), frozen);
  }
  assert.equal(solBelowReport({ coin: 5, cost: 1 }, OFF), undefined);
  assert.equal(JSON.stringify({ a: 1, solBelow: solBelowReport(null, OFF) }), JSON.stringify({ a: 1 }), "no new key in the signed report");
  assert.equal(describeSolBelow(OFF), null);
  assert.match(describeSolBelow(ON), /coin the wall buys goes back on offer above price .* at or above its average cost/);
  assert.match(describeSolBelow(B1), /held in the wallet \(reoffer off\)/);
  const rep = solBelowReport(commitOpen({ coin: 1000, cost: 1, boughtCoin: 1000 }, [{ amountX: 0, amountY: 1 }], { withdrawn: false }), ON);
  assert.equal(rep.boughtCoin, 1000); assert.equal(rep.avgCostSol, 0.001); assert.equal(rep.walletBoughtCoin, 1000);
});

// keeper-src/entry.mjs wiring (not importable offline: it starts the keeper), read as source; comments stripped
const entrySrc = () => readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("keeper wiring: every solBelow step is gated by sbOpt.on, the legs go through sendLegs, the ledger is saved in state.json", () => {
  const src = entrySrc();
  assert.match(src, /const sbOpt = solBelowOpts\(cfg\);/);
  // no market-maker coin, no Fee Ladder, no move to the 2% pool, no mix mirroring while it's on
  assert.match(src, /const mmOn = \(MIX \? mm\.enabled === true : mm\.enabled !== false\) && !sbOpt\.on;/);
  assert.match(src, /\(ldOpt\.enabled \|\| rtOpt\.enabled\) && !sbOpt\.on\) \{/);
  assert.match(src, /\(state\.bpFails \|\| 0\) < 3 && !sbOpt\.on\) \{/);
  assert.match(src, /const MIX = \["sol", "token", "both"\]\.includes\(cfg\.mix\) && !sbOpt\.on \? cfg\.mix : null;/);
  // the main pool's legs: decided once, right before the batch is built
  assert.match(src, /mainLegs = sendLegs\(mainLegs, sbOpt, sbPlan\);/);
  const plan = src.indexOf("mainLegs = sendLegs("), build = src.indexOf('const ask = () => api("/api/rebalance"');
  assert.ok(plan > 0 && build > plan);
  // the ledger moves on only once the batch's first transaction has landed, and is saved (sbSet → saveState)
  assert.match(src, /if \(i === 0\) \{ countIn\(counts\); if \(sbOpt\.on\) sbAbsorb\(state\.mid\.sb\); \} holdSaves = false; saveState\(state\);/);
  assert.match(src, /const sbSet = \(L\) => \{ state = \{ \.\.\.state, solBelow: \{ \.\.\.L, at: Date\.now\(\) \} \}; saveState\(state\); \};/);
  // every line that uses the mode's functions sits behind sbOpt.on (or gets sbOpt, which is a no-op when off)
  const uses = src.split("\n").filter((l) => /\b(absorb|offerPlan|commitOpen|commitFailed|park|reconcile|solOnlyLegs|sbWalletCoin|sbSet|sbSay|sbAbsorb|sbCheck|initLedger)\(/.test(l) && !/^\s*import /.test(l));
  assert.ok(uses.length >= 10);
  for (const l of uses) assert.ok(/sbOpt\.on|const sbSet|const sbAbsorb|const sbCheck|const proj = absorb|sbPlan = offerPlan|const a = absorb|const c = reconcile|sbCheck\(bal\);|sbSet\(a\.L\)|sbSet\(c\.L\)|sbSet\(L\);|say\(sbSay|sbSet\(commitOpen|sbSet\(\{ \.\.\.commitOpen|sbSet\(park|sbSet\(commitFailed|initLedger\(state\.solBelow\)|put = solOnlyLegs\(put\)|const chk = offerPlan\(absorb|sbWalletCoin\(L\)\.total|sbSet\(\{ \.\.\.sbL0, snap: null \}\)|if \(landed === 0\) sbAbsorb\(\)/.test(l), l.trim());
  // the helpers bail out when it's off, and the ones inside blocks only run there
  assert.match(src, /const sbCheck = \(bal\) => \{\s*if \(!sbOpt\.on/);
  assert.match(src, /async function sbIdle\(pos, bal, L\) \{\s*if \(!sbOpt\.on\) return;/);
  assert.match(src, /if \(sbOpt\.on\) \{\s*put = sendLegs\(put, sbOpt, sbRe\);/);
  // Last Stand: exactly as before when off; with the wall on it never burns the bought coin waiting in the wallet
  assert.match(src, /const held = burnableCoin\(Number\(lsBal\?\.token\) \|\| 0, state\);/);
  assert.match(src, /const burnable = sbOpt\.on \? Math\.max\(0, held - sbWalletCoin\(state\.solBelow\)\.bought\) : held;/);
  assert.match(src, /sizeLS\(state\.ls, pos\.price, burnable, now, lsOpt\)/);
  // an offer is checked again at the price the batch was built at, before anything is signed
  const chk = src.indexOf("const chk = offerPlan(absorb(state.solBelow, r.before"), sign = src.indexOf("await sendSigned(await signTx(batch[i]))");
  assert.ok(chk > 0 && sign > chk);
  assert.match(src, /if \(sbOpt\.on && sbPlan\?\.offer\) \{/);
  // the report key only exists when it's on (solBelowReport returns undefined when off)
  assert.match(src, /solBelow: solBelowReport\(state\.solBelow, sbOpt\),/);
});

test("readings the wall can't explain are never booked: no zero-cost coin, no coin counted twice, no wallet coin offered", () => {
  // (a) a SOL-only open reported "not confirmed" that landed anyway, then the wall bought 4M coin for 4 SOL
  let L = absorb(commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false }), { amountX: 0, amountY: 10 }, { price: 0.000001 }).L;
  L = commitFailed(L, { anyWithdrawn: true, allWithdrawn: true, openedLanded: [{ amountX: 0, amountY: 5 }], openedMaybe: { amountX: 0, amountY: 5 } });
  let a = absorb(L, { amountX: 4_000_000, amountY: 6 }, { price: 0.0000009 });
  assert.equal(a.bought.coin, 0, "stale: not measured"); assert.equal(a.L.coin, 0);
  assert.equal(offerPlan(a.L, { price: 0.0000005, reoffer: true, walletCoin: 1e9 }).offer, false);
  L = commitOpen(a.L, [{ amountX: 0, amountY: 6 }]);
  assert.equal(L.parked, 4_000_000, "coin of unknown cost: parked (counted, never offered)");
  // (b) same, but the failed open was simply missed (clean snap, no failure seen): coin in with SOL also in is odd
  L = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 5 }], { withdrawn: false });
  a = absorb(L, { amountX: 4_000_000, amountY: 6 }, { price: 0.0000009 });
  assert.ok(a.odd); assert.equal(a.measured, false); assert.equal(a.L.coin, 0); assert.equal(a.bought.coin, 0);
  assert.equal(isClean(a.L.snap), false);
  assert.match(say.odd(a), /^SOL-only wall: this reading can't be explained by the wall/);
  // (c) the keeper stopped right after an offer batch landed (2,000 bought coin: 1,000 from the pool, 1,000 from the
  // wallet) and before it saved the new snap: the coin it finds is its own ledger coin, never "bought" again
  L = { ...emptyLedger(), coin: 2000, cost: 0.002, boughtCoin: 2000, snap: { sol: 10, coin: 1000, ledger: 1000 } };
  L = absorb(L, { amountX: 1000, amountY: 10 }, { price: 0.0000012 }).L;
  a = absorb(L, { amountX: 1995, amountY: 9.95 }, { price: 0.0000012 });
  assert.ok(a.odd); assert.equal(a.L.coin, 2000); near(a.L.cost, 0.002);
  L = commitOpen(a.L, [{ amountX: 0, amountY: 9.9 }]);
  near(walletCoin(L).bought, 2000); assert.equal(L.parked, 0, "nothing counted twice");
  assert.equal(offerPlan(L, { price: 0.0000012, reoffer: true, walletCoin: 1e9 }).coin, 2000, "never more than the 2,000 bought");
  // (d) offered coin that left the pool without fetching its cost (a withdraw the ledger didn't see): parked, not "sold"
  L = commitOpen({ coin: 1000, cost: 0.001, boughtCoin: 1000 }, [{ amountX: 1000, amountY: 5 }], { withdrawn: false });
  a = absorb(L, { amountX: 0, amountY: 4.975 }, { price: 0.0000011 });
  assert.ok(a.odd); assert.equal(a.sold.coin, 0); assert.equal(a.L.coin, 0); assert.equal(a.L.parked, 1000);
  assert.equal(walletCoin(commitOpen(a.L, [{ amountX: 0, amountY: 4.9 }])).total, 1000);
  // a real sale above cost still books as a sale
  a = absorb(L, { amountX: 0, amountY: 5.0012 }, { price: 0.0000013 });
  assert.equal(a.odd, null); near(a.sold.coin, 1000); near(a.sold.sol, 0.0012);
  // with the open's price in the snap: a buy dearer than the wall's top, or a sale above today's price, is odd too
  const P = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 5 }], { withdrawn: false, price: 0.000001 });
  assert.equal(P.snap.price, 0.000001);
  assert.equal(absorb(P, { amountX: 1000, amountY: 4.999 }, { price: 0.0000009 }).odd, null, "1,000 coin for 0.001 SOL: a real buy");
  assert.ok(absorb(P, { amountX: 1000, amountY: 4.9 }, { price: 0.0000009 }).odd, "1,000 coin for 0.1 SOL: not the wall");
  const Q = commitOpen({ coin: 1000, cost: 0.001, boughtCoin: 1000 }, [{ amountX: 1000, amountY: 5 }], { withdrawn: false, price: 0.000001 });
  assert.equal(absorb(Q, { amountX: 0, amountY: 5.0011 }, { price: 0.0000012 }).odd, null);
  assert.ok(absorb(Q, { amountX: 0, amountY: 5.5 }, { price: 0.0000012 }).odd, "0.5 SOL for 1,000 coin worth 0.0012: SOL that came from somewhere else");
  // a little SOL or coin lost to the open itself (Meteora's composition fee on the active bin) is not "odd"
  assert.equal(absorb(P, { amountX: 1000, amountY: 4.99 }, { price: 0.0000009 }).odd, null, "0.009 SOL more than the coin's worth: within 0.3% of the wall");
  const q2 = absorb(Q, { amountX: 998, amountY: 5 }, { price: 0.000001 });
  assert.equal(q2.odd, null); assert.equal(q2.L.parked, 0);
});

test("bought coin with no recorded cost is never offered", () => {
  const L = commitOpen({ coin: 1000, cost: 0, boughtCoin: 1000 }, [{ amountX: 0, amountY: 1 }], { withdrawn: false });
  const p = offerPlan(L, { price: 1, reoffer: true, walletCoin: 1e9 });
  assert.equal(p.offer, false); assert.equal(p.why, "no cost basis");
});

test("damaged ledger (nits): more coin than the wall ever bought plus coin fees, or absurd numbers", () => {
  // a saved ledger carries its counters: coin can only come from buys and coin fees
  const ok = { coin: 900, cost: 0.9, boughtCoin: 1000, feeCoin: 0, soldCoin: 100 };
  assert.equal(initLedger(ok).damaged, undefined); assert.equal(initLedger(ok).coin, 900);
  assert.equal(initLedger({ ...ok, coin: 1000, feeCoin: 0 }).damaged, undefined, "exactly what it bought");
  assert.equal(initLedger({ ...ok, coin: 1050, feeCoin: 60 }).damaged, undefined, "bought + coin fees");
  for (const raw of [{ ...ok, coin: 1001 }, { ...ok, coin: 5000, boughtCoin: 0 }, { ...ok, boughtCoin: "lots" }, { coin: 2e15, cost: 1 }, { coin: 10, cost: 5e9 }]) {
    const L = initLedger(raw);
    assert.equal(L.damaged, true, JSON.stringify(raw)); assert.equal(L.coin, 0); assert.equal(L.snap, null);
    assert.equal(offerPlan(raw, { price: 1e9, reoffer: true, walletCoin: 1e18 }).offer, false);
  }
  // every ledger the keeper writes passes: buys, a sale, coin fees, a reconcile, a JSON round trip
  let L = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false, price: 0.000001 });
  L = absorb(L, { amountX: 2_000_000, amountY: 8.1, feeX: 1000 }, { price: 0.0000009 }).L;
  L = commitOpen(L, [{ amountX: 2_001_000, amountY: 8 }], { withdrawn: true, price: 0.0000011 });
  L = absorb(L, { amountX: 1_000_000, amountY: 9.2 }, { price: 0.0000012 }).L;
  L = reconcile(commitOpen(L, [{ amountX: 0, amountY: 9.1 }]), 500_000).L;
  const back = initLedger(JSON.parse(JSON.stringify(L)));
  assert.equal(back.damaged, undefined); near(back.coin, L.coin);
});

test("B: price above the wall is an optional re-morph unless it is chaseBins AND chasePct above (defaults 10 bins, 5%)", () => {
  const wall = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false, price: 0.000001 });
  const at = (active, ref, o = ON, extra = {}) => chaseOf(o, { lo: -80, hi: 0, active, price: 0.000001 * 1.01 ** active, ref, anchorBin: 0, ledger: wall, ...extra });
  const ref = { bin: 0, price: 0.000001 }; // built at bin 0 (1% bins)
  assert.equal(chaseOf(OFF, { lo: -80, hi: 0, active: 30 }), null, "off: nothing");
  assert.equal(chaseOf(ON, { lo: undefined, hi: 0, active: 30 }), null, "no reading: nothing");
  // only for a pool that is a wall: before the first SOL-only open lands in full the usual rules apply
  assert.equal(chaseOf(ON, { lo: -80, hi: 0, active: 30, ledger: emptyLedger() }), null);
  assert.equal(chaseOf(ON, { lo: -80, hi: 0, active: 30, ledger: commitFailed(wall, { anyWithdrawn: true }) }), null);
  // in the wall (price fell into it): never a re-morph by itself
  for (const a of [0, -1, -40, -80]) { const c = at(a, ref); assert.equal(c.intoWall, true, String(a)); assert.equal(c.near || c.far, false); }
  assert.equal(at(-81, ref).intoWall, false, "below it: not in it");
  // 1 bin above: the active bin straddles the edge, nothing
  assert.deepEqual([at(1, ref).near, at(1, ref).far, at(1, ref).intoWall], [false, false, false]);
  // 2..9 bins: optional; 10+ bins (and 10.5% ≥ 5%): forced, as before
  for (const a of [2, 5, 9]) { const c = at(a, ref); assert.equal(c.near, true, String(a)); assert.equal(c.far, false); }
  const f = at(10, ref); assert.equal(f.far, true); assert.equal(f.near, false); near(f.pct, 1.01 ** 10 - 1, 1e-9);
  // a small bin step (0.1%): 10 bins is only 1%, so it waits for 5% (49 bins)
  const small = (active) => chaseOf(ON, { lo: -80, hi: 0, active, price: 0.000001 * 1.001 ** active, ref, anchorBin: 0, ledger: wall });
  assert.equal(small(10).far, false); assert.equal(small(10).near, true); near(small(10).pct, 1.001 ** 10 - 1, 1e-9);
  assert.equal(small(48).far, false); assert.equal(small(49).far, true);
  // configurable; without a reference price (an older state.json) only the bins count
  const wide = solBelowOpts({ policy: { solBelow: true, chaseBins: 30, chasePct: 20 } });
  assert.equal(at(25, ref, wide).far, false); assert.equal(at(30, ref, wide).far, true);
  assert.equal(at(18, ref, solBelowOpts({ policy: { solBelow: true, chaseBins: 3, chasePct: 20 } })).far, false, "18 bins but only 19.6%");
  assert.equal(at(19, ref, solBelowOpts({ policy: { solBelow: true, chaseBins: 3, chasePct: 20 } })).far, true, "19 bins: 20.8%");
  assert.equal(at(12, null).pct, null); assert.equal(at(12, null).far, true); assert.equal(at(9, null).near, true);
  // with bought coin on offer above the wall (B2, the full shape), the wall's top is the bin it was centred on: price
  // climbing through the offered coin is the usual in-range drift, price falling below that bin is the wall at work
  const full = chaseOf(ON, { lo: -80, hi: 40, active: 20, price: 1, ref, anchorBin: 0, ledger: wall });
  assert.deepEqual([full.intoWall, full.near, full.far], [false, false, false]);
  assert.equal(chaseOf(ON, { lo: -80, hi: 40, active: -5, price: 1, ref, anchorBin: 0, ledger: wall }).intoWall, true);
  // what that means at the gate: an optional chase must pay for itself (and the 30 min apart), the old out-of-range
  // path (far) goes after 15 min out without it; the daily cap holds for both
  const o = remorphOpts({}), now = Date.UTC(2026, 11, 10, 12);
  const st = { lastAt: now - 40 * 60_000, times: [] };
  assert.equal(remorphGate(st, { reason: "optional", outOfRange: false, minutesOut: 0, feesSinceLastSol: 0.001, estCostSol: 0.003, now }, o).ok, false);
  assert.equal(remorphGate(st, { reason: "optional", outOfRange: false, minutesOut: 0, feesSinceLastSol: 0.01, estCostSol: 0.003, now }, o).kind, "pays");
  assert.equal(remorphGate(st, { reason: "out-of-range", outOfRange: true, minutesOut: 15, feesSinceLastSol: 0, estCostSol: 0.003, now }, o).kind, "out-of-range");
  const full8 = { lastAt: now - 40 * 60_000, times: Array.from({ length: 8 }, (_, i) => [now - (i + 1) * 3_600_000, 0.003, 0.01, "drift"]) };
  assert.equal(remorphGate(full8, { reason: "optional", outOfRange: false, feesSinceLastSol: 1, estCostSol: 0.003, now }, o).kind, "cap");
  assert.match(say.near(at(5, ref), ON), /^SOL-only wall: price is 5 bins \(5\.1%\) above the wall, which sits below price by design\. Following it up is optional: only when the re-morph pays for itself, or once price is 10\+ bins and 5%\+ above the wall\.$/);
  assert.match(describeSolBelow(ON), /10\+ bins and 5%\+ above the wall \(policy\.chaseBins \/ chasePct\)/);
});

test("A: a dump all the way through the wall is held (no withdraw, no empty pool) while its coin is below cost", () => {
  // the wall: 10 SOL below price (bin 0, 1% bins); price dumps through all of it, so the pool holds only coin it bought
  const p0 = 0.000001;
  const wall = commitOpen(emptyLedger(), [{ amountX: 0, amountY: 10 }], { withdrawn: false, price: p0 });
  const spentReading = { amountX: 12_000_000, amountY: 0.0004, feeX: 0, feeY: 0 }; // ~10 SOL of coin bought between p0 and 0.45 p0
  const low = p0 * 1.01 ** -120;
  const proj = absorb(wall, spentReading, { price: low }).L;
  assert.ok(proj.coin > 11_000_000); near(avgCost(proj), (10 - 0.0004) / 12_000_000, 1e-9);
  const h = spentWall(wall, proj, { wallSol: spentReading.amountY, poolCoin: spentReading.amountX, price: low, reoffer: true });
  assert.equal(h.hold, true); assert.equal(h.why, "price below cost");
  assert.match(say.spent(h, low), /^SOL-only wall: spent \(price went through it; 0\.0004 SOL left, the rest is coin, bought at avg 0\.0000008333 SOL\)\. Holding: no withdraw or re-morph while price \(0\.00000030299\) is below that cost/);
  assert.doesNotMatch(say.spent(h, low), /e-\d/, "plain numbers");
  // B1 (reoffer off): the same, it can never be offered
  assert.equal(spentWall(wall, proj, { wallSol: 0.0004, poolCoin: 12_000_000, price: low, reoffer: false }).hold, true);
  // price back at or above cost with re-offer on: not held (the normal path may offer it)
  const hi = avgCost(proj) * 1.01;
  assert.equal(spentWall(wall, absorb(wall, spentReading, { price: hi }).L, { wallSol: 0.0004, poolCoin: 12_000_000, price: hi, reoffer: true }).hold, false);
  // the wall still has SOL (price only went part of the way in), or the pool has no coin at all: not held
  assert.equal(spentWall(wall, proj, { wallSol: 3, poolCoin: 7_000_000, price: low, reoffer: true }).hold, false);
  assert.equal(spentWall(wall, proj, { wallSol: 0, poolCoin: 0, price: low, reoffer: true }).hold, false);
  // "~no SOL" is 2% of what the wall opened (at least 0.01 SOL)
  assert.equal(spentWall(wall, proj, { wallSol: 0.19, poolCoin: 1, price: low, reoffer: true }).hold, true);
  assert.equal(spentWall(wall, proj, { wallSol: 0.21, poolCoin: 1, price: low, reoffer: true }).hold, false);
  // the switch-over (the pool still holds coin the wall didn't buy, snap unknown): held too, never emptied into the wallet
  const sw = spentWall(emptyLedger(), absorb(emptyLedger(), spentReading, { price: low }).L, { wallSol: 0.0004, poolCoin: 12_000_000, price: low, reoffer: true });
  assert.equal(sw.hold, true); assert.equal(sw.avg, null);
  assert.match(say.spent(sw, low), /the coin can't be offered \(no bought coin\)/);
  // the pool came out empty anyway (an older build, a stopped batch): putting it back uses the ledger with an empty,
  // clean pool, so the bought coin in the wallet goes back above price once price is at or above its cost
  const out = commitOpen(absorb(wall, spentReading, { price: low }).L, [], { withdrawn: true });
  assert.ok(isClean(out.snap)); near(walletCoin(out).bought, proj.coin, 1e-6);
  const below = offerPlan(out, { price: low, reoffer: true, walletCoin: 50_000_000 });
  assert.equal(below.offer, false); assert.equal(below.wait, true);
  const above = offerPlan(out, { price: hi, reoffer: true, walletCoin: 50_000_000 });
  assert.equal(above.offer, true); near(above.coin, Math.floor(proj.coin * 1e6) / 1e6, 1e-9); assert.equal(above.poolCoin, 0);
  assert.equal(offerPlan(out, { price: hi, reoffer: true, walletCoin: 5_000_000 }).coin, 5_000_000, "never more than the wallet holds");
  assert.equal(offerPlan(out, { price: hi, reoffer: false, walletCoin: 50_000_000 }).offer, false, "B1: held");
  // only the ledger's coin: the dev bag sitting next to it is never part of it
  const legs = sendLegs(shape(), ON, above);
  assert.ok(legs.some((l) => l.xValueShare > 0), "the full shape, coin above price");
  const after = commitOpen(out, [{ amountX: above.coin, amountY: 0.0004 }], { withdrawn: false, offered: true, price: hi });
  assert.ok(isClean(after.snap)); near(after.snap.ledger, above.coin, 1e-6); assert.equal(after.offers, 1);
});

test("keeper wiring for A and B: gated by sbOpt.on, mode off runs the very same expressions", () => {
  const src = entrySrc();
  // B: geometry; with the mode off sbG is null and geo is shapeGeometry's own object
  assert.match(src, /const geo0 = shapeGeometry\(s, pos\.activeBinId, state\.remorph\?\.anchor\);/);
  assert.match(src, /const sbG = sbOpt\.on \? chaseOf\(sbOpt, \{ lo: s\.lowerBinId, hi: s\.upperBinId, active: pos\.activeBinId, price: pos\.price, ref: state\.sbWall, anchorBin: geo0\.anchored \? state\.remorph\?\.anchor\?\.bin : null, ledger: state\.solBelow \}\) : null;/);
  assert.match(src, /const geo = sbG\?\.near \? \{ \.\.\.geo0, out: false \} : geo0;/);
  assert.match(src, /const inRange = !geo0\.out;/);
  assert.match(src, /outOfRange = !inRange && !sbG\?\.near;/);
  assert.match(src, /const driftedRaw = Math\.abs\(geo\.drift\) > trig \* geo\.half && !\(sbG\?\.intoWall \|\| sbG\?\.near\);/);
  // near: an optional due (not "must"), so the 6h optional gap, the fee guard, the payback gate and the batch's exact-cost
  // check all apply; the daily caps too
  assert.match(src, /const due = drifted \|\| .* \|\| !!ladderUp \|\| \(!!sbG\?\.near && !calmOn\) \|\| sbSwitch;/);
  // the switch-over: a one-off ("migrate": daily limits and failure back-off, no payback hold), only with the mode on and
  // only until the first SOL-only open has landed (state.sbWall); off, sbSwitch is false and every expression is as before
  assert.match(src, /const sbSwitch = !!sbOpt\.on && !state\.sbWall && !sbHold && \(s\.amountX \+ s\.feeX\) \* \(Number\(pos\.price\) \|\| 0\) >= 0\.01;/);
  assert.match(src, /const must = drifted \|\| outOfRange \|\| restoring \|\| migrate \|\| sbSwitch \|\| deposit;/);
  assert.match(src, /const rmReason = restoring \? "restore" : migrate \|\| sbSwitch \|\| deposit \? "migrate" : geo\.out \? "out-of-range" : drifted \? "drift" : "optional";/);
  assert.match(src, /if \(rmGate\.kind === "pays" && !llClaimed\) \{/);
  // where the wall was built (for the % distance), written only with the mode on
  assert.ok(src.split("\n").filter((l) => /sbWall: \{/.test(l)).every((l) => /^\s*state = \{ \.\.\.state, sbWall:/.test(l)));
  const sw = src.indexOf("sbWall: { bin: r.activeBinId"); assert.ok(sw > src.lastIndexOf("if (sbOpt.on) {", sw));
  // A: the spent wall is computed with the mode on only, and holds before any other branch
  assert.match(src, /const sbSpent = sbOpt\.on \? spentWall\(state\.solBelow, absorb\(state\.solBelow, s,/);
  // only a restore (the pool's own SOL coming back) breaks the hold: creator fees and idle wallet SOL wait
  assert.match(src, /const sbHold = sbSpent\?\.hold && !restoring \? sbSpent : null;/);
  assert.match(src, /if \(sbHold\) \{ if \(Date\.now\(\) - \(state\.sbHoldSaidAt \|\| 0\) > 30 \* 60_000\) \{ say\(sbSay\.spent\(sbHold, pos\.price\)\);.*\} \}\s*else if \(pumpWait && !restoring && !migrate\) say/);
  assert.ok(src.indexOf("const sbHold =") < src.indexOf("const sbSwitch =") && src.indexOf("const sbSwitch =") < src.indexOf("const due ="));
  // the hold sits after the Armor block (Truth Card) and the swarm report, so both keep updating while it holds
  assert.ok(src.indexOf("truthCard: truthCard(state.truth, { sol, coin, price: pos.price") < src.indexOf("if (sbHold) {"));
  // the 2% pool: once a SOL-only wall, never rebuilt while it holds coin it bought (mode on only)
  assert.match(src, /const bpSbHeld = sbOpt\.on && !!state\.bpSolOnly && /);
  assert.match(src, /const bpWant = !bpSbHeld && \(state\.bpReshape \|\| /);
  // a stopped batch with nothing reported landed still takes in its reading (the withdraw may have landed)
  assert.match(src, /else if \(sbOpt\.on && !m\.held && m\.sb\) \{\s*(\/\/[^\n]*\s*)*if \(sbOpt\.on && first\) sbAbsorb\(m\.sb\);\s*const w = m\.kinds/);
  // turned off after being on: the ledger's coin, snap and parked count are dropped (never offered on an old count)
  assert.match(src, /\} else if \(state\.solBelow \|\| state\.sbWall \|\| state\.bpSolOnly\) \{/);
  // redeploy: bought coin via offerPlan (empty, clean pool), Truth Card + report while it waits
  assert.match(src, /const sbL0 = sbOpt\.on \? commitOpen\(state\.solBelow, \[\], \{ withdrawn: true \}\) : null;/);
  assert.match(src, /coin = sbOpt\.on \? \(sbRe\.offer \? sbRe\.coin : 0\) : Math\.max\(0, Math\.min\(state\.coin \|\| 0, bal\.token\)\);/);
  assert.match(src, /if \(sbOpt\.on\) \{ if \(sbRe\.wait\) say\(sbSay\.wait\(sbRe, Number\(pos\?\.price\) \|\| 0\)\); await sbIdle\(pos, bal, sbL0\); \}/);
  // token X is SOL: refused before anything is signed
  const x = src.indexOf("if (sbOpt.on && r.leftover?.xIsSol === true) {"), sign = src.indexOf("await sendSigned(await signTx(batch[i]))");
  assert.ok(x > 0 && sign > x);
  assert.match(src, /else if \(sbOpt\.refused\) say\(/);
});

test("stale snap: ledger coin the pool no longer holds leaves the ledger when the pool's SOL went up (sold), stays (wallet) when it went down (withdrawn)", () => {
  // the wall bought 1,000 coin; the next batch stopped before its withdraw landed: the snap is the reading, stale
  const L = commitOpen(null, [{ amountX: 0, amountY: 5 }], { withdrawn: false, price: 0.001 });
  const read = absorb(L, { amountX: 1000, amountY: 4 }, { price: 0.001 }).L;
  near(read.coin, 1000, 1e-6); near(read.cost, 1, 1e-9);
  const st = commitFailed(read, { anyWithdrawn: false });
  assert.equal(isClean(st.snap), false); near(st.snap.ledger, 1000, 1e-6);
  // price climbed through 400 of it before the next batch: SOL in the pool went up, so that coin was sold, not withdrawn
  const sold = absorb(st, { amountX: 600, amountY: 4.4 }, { price: 0.0011 });
  assert.equal(sold.measured, false); near(sold.L.coin, 600, 1e-6); near(sold.L.snap.ledger, 600, 1e-6);
  near(sold.L.cost, 0.6, 1e-9);
  // the next SOL-only open: 600 bought coin in the wallet, not 1,000 (never offering 400 of the dev bag in its place)
  const o = commitOpen(sold.L, [{ amountX: 0, amountY: 4.4 }]);
  near(walletCoin(o).bought, 600, 1e-6); assert.equal(o.parked, 0);
  const plan = offerPlan(o, { price: 1, reoffer: true, walletCoin: 50_000_000 });
  assert.equal(plan.offer, true); near(plan.coin, 600, 1e-6);
  // a withdraw that landed (some of the batch): coin and SOL both left the pool; the coin stays the ledger's, in the wallet
  const part = commitFailed(read, { anyWithdrawn: true, allWithdrawn: false });
  const w = absorb(part, { amountX: 600, amountY: 2.4 }, { price: 0.001 });
  near(w.L.coin, 1000, 1e-6); near(w.L.snap.ledger, 600, 1e-6); near(walletCoin(w.L).bought, 400, 1e-6);
  // switch-over (no snap): nothing to compare, nothing changes
  const fresh = absorb(initLedger(null), { amountX: 5000, amountY: 1 }, { price: 0.001 });
  assert.equal(fresh.L.coin, 0); assert.equal(fresh.L.snap.ledger, 0);
});

test("putting the liquidity back into an empty pool: if only some opens land, the bought coin they put in is never counted twice", () => {
  // 1,000 bought coin in the wallet, pool empty (sbL0); the redeploy offers it (price above cost) with 2 SOL
  const L0 = commitOpen({ coin: 1000, cost: 1, boughtCoin: 1000 }, [], { withdrawn: true });
  const planned = commitFailed(L0, { anyWithdrawn: true, allWithdrawn: true, openedLanded: [], openedMaybe: { amountX: 995, amountY: 1.99 } });
  assert.equal(isClean(planned.snap), false); near(planned.snap.ledger, 995, 1e-9); assert.equal(planned.parked, 0);
  // half of it landed (500 coin, 1 SOL in the pool), then an open failed
  const next = absorb(planned, { amountX: 500, amountY: 1 }, { price: 0.002 });
  near(next.L.coin, 1000, 1e-9); near(next.L.snap.ledger, 500, 1e-9);
  // the next SOL-only re-morph pulls those 500 out: ledger coin, not parked
  const after = commitOpen(next.L, [{ amountX: 0, amountY: 1 }]);
  assert.equal(after.parked, 0); near(walletCoin(after).total, 1000, 1e-9);
  // none landed: the pool is still empty; the next try counts the 1,000 in the wallet once
  const again = commitOpen(planned, [], { withdrawn: true });
  assert.equal(again.parked, 0); near(walletCoin(again).bought, 1000, 1e-9);
});
