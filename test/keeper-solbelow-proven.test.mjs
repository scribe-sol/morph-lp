// SOL-only wall (keeper-src/solbelow.mjs): coin offered from the wallet is only ever coin proven to be the wall's bought
// coin, never the dev's own coin, even after a batch stopped part-way and price then sold part of the pool. Offline.
// Run: node --test test/keeper-solbelow-proven.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { solBelowOpts, initLedger, emptyLedger, absorb, offerPlan, commitOpen, commitFailed, walletCoin, reconcile, proveWallet, strictWallet,
  sendLegs, solBelowReport } from "../keeper-src/solbelow.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(b)), `${a} ≈ ${b}`);
const DEV_BAG = 50_000_000; // the dev's own coin in the same wallet: never bought by the wall

// the wall bought 1,000 coin for 1 SOL (avg 0.001); it sits in the pool (1,000 coin + 4 SOL), nothing in the wallet yet
function boughtInPool() {
  const L = commitOpen(null, [{ amountX: 0, amountY: 5 }], { withdrawn: false, price: 0.001 });
  const read = absorb(L, { amountX: 1000, amountY: 4 }, { price: 0.001 });
  assert.equal(read.measured, true); near(read.L.coin, 1000); assert.equal(read.L.wal, 0);
  return read.L;
}

test("stopped batch + partial sell: the re-offer never includes the dev's coin (reviewer's case)", () => {
  const read = boughtInPool();
  // next re-morph: its first withdraw lands (400 coin + 1.6 SOL out to the wallet), the second one fails
  const stopped = commitFailed(read, { anyWithdrawn: true, allWithdrawn: false });
  assert.equal(stopped.wal, 0, "coin a partial batch took out isn't proven in the wallet");
  // then price climbs through 200 of the 600 coin still in the pool: its SOL goes 2.4 → 2.62, still under the snap's 4 SOL
  // (the withdrawn SOL hides the sale), so the reading can't tell those 200 were sold
  const reading = { amountX: 400, amountY: 2.62 };

  // (1) no wallet re-read at all: nothing the partial batch took out is proven
  {
    const a = absorb(stopped, reading, { price: 0.0011 });
    assert.equal(a.measured, false);
    near(a.L.coin, 1000, 1e-9); // the ledger still counts the 200 that were really sold (it can't tell)
    const L = commitOpen(a.L, [{ amountX: 0, amountY: 2.62 }], { withdrawn: true }); // the next batch lands in full
    near(walletCoin(L).bought, 1000, 1e-9);
    near(L.wal, 400, 1e-9); // only the 400 this landed batch took out of the pool is proven
    const p = offerPlan(L, { price: 0.0012, reoffer: true, walletCoin: DEV_BAG + 800 });
    assert.equal(p.offer, true);
    assert.ok(p.coin <= 400 + 1e-9, `offered ${p.coin}: never more than proven`);
    // the old count would have offered 1,000: 200 of them the dev's own coin
    assert.ok(p.coin < walletCoin(L).bought);
  }

  // (2) the keeper re-reads the wallet after the stopped batch (+400 coin) and after the next full batch (+400 coin)
  {
    const pend = proveWallet(stopped, { delta: 400, prevWal: read.wal, other: 0, full: false });
    assert.equal(pend.wal, 0); near(pend.walPend, 400);
    const a = absorb(pend, reading, { price: 0.0011 });
    near(a.L.wal, 400, 1e-9); // the 600 gone from the pool: only the 400 seen arriving is proven
    assert.equal(a.L.walPend, 0, "a pending proof is used once");
    const L0 = commitOpen(a.L, [{ amountX: 0, amountY: 2.62 }], { withdrawn: true });
    const L = proveWallet(L0, { delta: 400, prevWal: a.L.wal, other: 0, full: true });
    near(L.wal, 800, 1e-9);
    const p = offerPlan(L, { price: 0.0012, reoffer: true, walletCoin: DEV_BAG + 800 });
    assert.equal(p.offer, true); near(p.coin, 800, 1e-6);
    assert.ok(p.coin <= 800, "the 800 really bought and in the wallet; the dev bag never makes up the 200 that were sold");
    // and the legs: the full shape only because of an offer of proven coin
    assert.ok(sendLegs(legsOf(initialGenome()), solBelowOpts({ policy: { solBelow: true, reoffer: true } }), p).some((l) => l.xValueShare > 0));
  }
});

test("offer is capped at min(proven bought coin, wallet coin less parked)", () => {
  const read = boughtInPool();
  const L = commitOpen(read, [{ amountX: 0, amountY: 4 }], { withdrawn: true }); // all 1,000 out, proven
  near(L.wal, 1000);
  near(offerPlan(L, { price: 0.002, reoffer: true, walletCoin: DEV_BAG }).coin, 1000);
  near(offerPlan(L, { price: 0.002, reoffer: true, walletCoin: 300 }).coin, 300, 1e-9); // the wallet (less parked) caps it
  // a re-read showing less coin than the ledger expects (some never arrived) lowers what is proven
  const less = proveWallet(L, { delta: 700, prevWal: 0, other: 0, full: true });
  near(less.wal, 700); near(offerPlan(less, { price: 0.002, reoffer: true, walletCoin: DEV_BAG }).coin, 700);
  // coin that could have come out of the pool without being the wall's (other) is never proven
  near(proveWallet(L, { delta: 1000, prevWal: 0, other: 500, full: true }).wal, 500);
  // a re-read showing more coin (the dev bought some meanwhile) never raises it past the ledger's own count
  near(proveWallet(L, { delta: 5_000_000, prevWal: 0, other: 0, full: true }).wal, 1000);
  // couldn't read the wallet: left as it is
  near(proveWallet(L, { delta: NaN, prevWal: 0, full: true }).wal, 1000);
  // the wallet holds less than counted: the proven part shrinks with it
  const r = reconcile({ ...L, parked: 0 }, 600);
  near(r.L.wal, 600);
  // sold coin (a confirmed reading): the proven wallet part never exceeds the ledger's wallet part
  assert.ok(initLedger({ ...L, wal: 5000 }).wal <= 1000);
});

test("putting liquidity back into an empty pool: what a stopped batch may have left counts only once proven", () => {
  // 1,000 bought coin proven in the wallet; the put-back offers 995 of it and its open stops ("not confirmed")
  const L0 = commitOpen(commitOpen(boughtInPool(), [{ amountX: 0, amountY: 4 }], { withdrawn: true }), [], { withdrawn: true });
  near(L0.wal, 1000);
  const planned = commitFailed(L0, { anyWithdrawn: true, allWithdrawn: true, openedLanded: [], openedMaybe: { amountX: 995, amountY: 1.99 } });
  near(planned.wal, 5, 1e-9); // the 995 may be in the pool now
  // pool still empty next round, no re-read: the 995 isn't proven back
  near(commitOpen(planned, [], { withdrawn: true }).wal, 5, 1e-9);
  // the re-read after the failure showed nothing left the wallet: the 995 is proven back
  const pend = proveWallet(planned, { delta: 0, prevWal: L0.wal, other: 0, full: false });
  near(pend.walPend, 995, 1e-9);
  near(commitOpen(pend, [], { withdrawn: true }).wal, 1000, 1e-9);
  // half of it landed (wallet −500): only the 500 still in the wallet is proven, once the reading shows the rest is gone
  const half = proveWallet(planned, { delta: -500, prevWal: L0.wal, other: 0, full: false });
  near(half.walPend, 495, 1e-9);
  const a = absorb(half, { amountX: 500, amountY: 1 }, { price: 0.002 });
  near(a.L.wal, 500, 1e-9);
});

test("a ledger saved before proven coin was tracked: its wallet coin isn't offered until proven", () => {
  const legacy = { coin: 1000, cost: 1, boughtCoin: 1000, snap: { sol: 4, coin: 0, ledger: 0 } };
  const { L, unproven } = strictWallet(legacy);
  assert.equal(unproven, 1000); assert.equal(L.wal, 0); near(L.coin, 1000);
  assert.equal(offerPlan(L, { price: 0.002, reoffer: true, walletCoin: DEV_BAG }).coin, 0);
  // a ledger that already tracks it, a fresh one and a damaged one are left as they are
  assert.equal(strictWallet({ ...legacy, wal: 600 }).unproven, 0); near(strictWallet({ ...legacy, wal: 600 }).L.wal, 600);
  assert.equal(strictWallet(undefined).unproven, 0);
  assert.equal(strictWallet("garbage").L.damaged, true);
  // the report shows the proven part (mode on only)
  assert.equal(solBelowReport(L, solBelowOpts({ policy: { solBelow: true } })).provenWalletCoin, 0);
  assert.equal(solBelowReport(L, solBelowOpts({})), undefined);
  assert.deepEqual(Object.keys(emptyLedger()).includes("wal"), false);
});

// keeper-src/entry.mjs wiring, read as source (comments stripped)
const entrySrc = () => readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

test("keeper wiring: the wallet is re-read after every main batch and after a stopped put-back, mode on only", () => {
  const src = entrySrc();
  const lines = src.split("\n").filter((l) => /proveWallet\(|strictWallet\(|sbRead =|sbOther =|sbAfter =/.test(l) && !/^\s*import /.test(l));
  assert.ok(lines.length >= 6);
  // every new step is behind sbOpt.on (or inside a block that is)
  assert.match(src, /const sbRead = sbOpt\.on \? absorb\(state\.solBelow, r\.before,/);
  assert.match(src, /const sbOther = sbRead \?/);
  assert.match(src, /if \(sbOpt\.on\) \{\s*const \{ L, unproven \} = strictWallet\(state\.solBelow\);/);
  assert.match(src, /if \(sbOpt\.on\) \{ const a2 = await api\(`\/api\/balance[^\n]*sbSet\(proveWallet\(state\.solBelow, \{ delta: sbTok\(a2\) - sbTok\(bal\), prevWal: sbL0\.wal, other: 0, full: false \}\)\); \}/);
  // the put-back's build and check are inside the same try: a build that fails after the plan was saved re-reads the wallet too
  assert.match(src, /try \{\s*const build = async \(\) => \{\s*const b = await api\("\/api\/build", \{ pool: cfg\.pool, user: me/);
  // full batch: after commitOpen; stopped batch: after commitFailed
  const ok = src.indexOf("if (sbOpt.on) sbSet(proveWallet(state.solBelow, { delta: sbTok(sbAfter) - sbTok(before), prevWal: sbRead.wal, other: sbOther, full: true }));");
  const okOpen = src.lastIndexOf("sbSet(commitOpen(state.solBelow, r.opened", ok);
  assert.ok(ok > 0 && okOpen > 0 && ok - okOpen < 600);
  const bad = src.indexOf("if (sbOpt.on) sbSet(proveWallet(state.solBelow, { delta: sbTok(after) - sbTok(before), prevWal: sbRead.wal, other: sbOther, full: false }));");
  assert.ok(bad > src.indexOf("sbSet(commitFailed(state.solBelow, { anyWithdrawn: w.some("));
  // the offer still goes through offerPlan with the wallet less parked coin (unchanged expressions)
  assert.match(src, /sbPlan = offerPlan\(proj, \{ price: pos\.price, reoffer: sbOpt\.reoffer, walletCoin: before \? Math\.max\(0, ownCoin\(Number\(before\.token\) \|\| 0, state\) - proj\.parked\) : 0 \}\);/);
});
