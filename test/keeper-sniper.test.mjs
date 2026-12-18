// Sniper (roadmap Phase 8 "Atlas"; keeper-src/sniper.mjs): the pure planner and its bought-coin ledger. Offline.
// Run: node --test test/keeper-sniper.test.mjs
import test from "node:test";
import bs58 from "bs58";
import assert from "node:assert/strict";
import { sniperOpts, initSniper, emptySniper as emptyRaw, planSniper, absorbOrders, commitPlace, commitCancel, readOrders, sellableCoin, committedSol,
  coinOnAsks, solInBids, unproven, avgCost, binPrice, orderRentSol, sniperPnl, sniperReport, describeSniper, cancelReceipt, reconcileSniper, MAX_BINS_PER_ORDER } from "../keeper-src/sniper.mjs";

const ON = sniperOpts({ sniper: { enabled: true } });
const OFF = sniperOpts({});
const T = 1_800_000_000_000;
const H = 3_600_000;
const BAG = 1_000_000; // the owner's own coin in the wallet
const POOL = "Pool1111111111111111111111111111111111111111";
const emptySniper = (floor) => emptyRaw(floor, POOL);
const mkt = (over = {}) => ({ now: T, pool: POOL, activeBin: 1000, price: 0.001, binStep: 100, high: 0.001, low: 0.0009, regime: "chop", walletSol: 5, walletCoin: BAG, read: true, ...over });
const fresh = () => initSniper(null, { walletCoin: BAG, pool: POOL });
const gone = (...ids) => ({ gone: new Set(ids) });
const receipt = (coinIn, solIn = 0) => ({ coinIn, solIn });
const places = (p, side) => p.actions.filter((a) => a.type === "place" && (!side || a.side === side));
const cancels = (p) => p.actions.filter((a) => a.type === "cancel");
const sum = (a) => a.bins.reduce((t, b) => t + b.amount, 0);
const deepFreeze = (o) => { if (o && typeof o === "object") { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
const order = (over = {}) => ({ side: "bid", rung: 0, bins: [946, 947, 948], deposit: 0.03, ref: 0.001, at: T - H, status: "open", booked: { filled: 0, swapped: 0, feeX: 0, feeY: 0 }, miss: 0, ...over });
// a ledger holding `coin` bought coin at `avg` SOL per coin, `wal` of it proven in the wallet
const holding = (coin, avg, wal = coin, extra = {}) => ({ ...emptySniper(BAG), coin, cost: coin * avg, wal, boughtCoin: coin, boughtSol: coin * avg, ...extra });

// a seeded PRNG for the fuzz tests
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

// ------------------------------------------------------------------------------------------------------------------
test("opt-in only, clamped, refused for SOL as the coin and next to the solBelow wall", () => {
  assert.deepEqual(OFF, { on: false });
  assert.deepEqual(sniperOpts({ sniper: { enabled: "true" } }), { on: false }, "only true turns it on");
  assert.deepEqual(sniperOpts({ sniper: [] }), { on: false });
  assert.deepEqual(sniperOpts({ sniper: { enabled: false, budgetSol: 3 } }), { on: false });
  assert.equal(sniperOpts({ coin: "So11111111111111111111111111111111111111112", sniper: { enabled: true } }).on, false);
  assert.match(sniperOpts({ policy: { solBelow: true }, sniper: { enabled: true } }).refused, /solBelow/);
  assert.equal(sniperOpts({ policy: { solBelow: true, enabled: false }, sniper: { enabled: true } }).on, true, "a switched-off policy block doesn't count");
  assert.equal(ON.on, true);
  assert.equal(ON.budgetSol, 0.25);
  assert.deepEqual(ON.dipPcts, [5, 10, 20]);
  assert.ok(Math.abs(ON.dipWeights.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(ON.dipWeights[2] > ON.dipWeights[0], "deeper rungs get more by default");
  const o = sniperOpts({ sniper: { enabled: true, budgetSol: -4, reserveSol: 0, minProfitPct: 0, binsPerRung: 99, maxOpenOrders: 50, dipPcts: [200, 3, 3], tpPcts: "x" } });
  assert.equal(o.budgetSol, 0); assert.equal(o.reserveSol, 0.01); assert.equal(o.minProfitPct, 1);
  assert.equal(o.binsPerRung, 10); assert.equal(o.maxOpenOrders, 12);
  assert.deepEqual(o.dipPcts, [3, 90], "deduped, sorted, clamped");
  assert.deepEqual(o.tpPcts, [10, 25, 50]);
  assert.match(describeSniper(OFF), /off/); assert.match(describeSniper(ON), /never the owner's coin/);
});

test("mode off: no actions, nothing touched, even with orders open", () => {
  const led = deepFreeze({ ...holding(500, 0.001), orders: { A: order(), B: order({ side: "ask", bins: [1020, 1021], deposit: 100 }) } });
  for (const m of [mkt(), mkt({ read: false }), null, undefined]) {
    const p = planSniper(led, m, OFF);
    assert.deepEqual(p, { actions: [], why: [], off: true });
  }
  assert.deepEqual(planSniper(null, mkt(), OFF), { actions: [], why: [], off: true });
  assert.deepEqual(planSniper(led, mkt(), undefined), { actions: [], why: [], off: true });
  assert.equal(sniperReport(led, OFF), null);
});

test("planSniper never mutates the ledger it's given", () => {
  const led = deepFreeze({ ...holding(500, 0.0008), orders: { A: order({ booked: { filled: 0.03, swapped: 31, feeX: 0, feeY: 0 } }) } });
  assert.doesNotThrow(() => planSniper(led, mkt(), ON));
  assert.doesNotThrow(() => planSniper(deepFreeze(holding(500, 0.0008)), mkt(), ON));
});

test("a fresh Sniper only places dip orders: SOL, below price, within the budget; the owner's coin is never offered", () => {
  const p = planSniper(fresh(), mkt(), ON);
  assert.equal(places(p, "ask").length, 0, "no bought coin → no take-profit, whatever the wallet holds");
  const bids = places(p, "bid");
  assert.equal(bids.length, 3);
  for (const b of bids) {
    assert.ok(b.bins.every((x) => x.id <= 1000 - ON.gapBins), "strictly below the active bin, past the gap");
    assert.ok(b.bins.length === ON.binsPerRung);
    assert.ok(sum(b) >= ON.minOrderSol);
    assert.ok(b.priceHi <= 0.001 * (1 - ON.dipPcts[b.rung] / 100) * 1.0000001, "at or under the rung's price");
  }
  assert.ok(bids.reduce((t, b) => t + sum(b), 0) <= ON.budgetSol + 1e-12);
  // deeper rung, deeper bins
  assert.ok(bids[2].bins[0].id < bids[1].bins[0].id && bids[1].bins[0].id < bids[0].bins[0].id);
});

test("never sell the owner's coin: no bought coin, unproven coin, no baseline, or a wallet at its baseline → no take-profit", () => {
  const m = mkt({ price: 0.002, activeBin: 1070 }); // well above any cost
  // nothing bought, a huge wallet
  assert.equal(places(planSniper(fresh(), mkt({ walletCoin: 1e12 }), ON), "ask").length, 0);
  // bought coin not proven to be in the wallet (wal 0)
  assert.equal(places(planSniper(holding(500, 0.001, 0), m, ON), "ask").length, 0);
  // no owner baseline on record
  const noFloor = { ...holding(500, 0.001), ownerFloor: null };
  const p = planSniper(noFloor, m, ON);
  assert.equal(places(p, "ask").length, 0); assert.ok(p.why.some((w) => /baseline/.test(w)));
  // the wallet holds less than baseline + proven coin (the owner moved coin, the LP took some): capped to what's above it
  const capped = planSniper(holding(500, 0.001), { ...m, walletCoin: BAG + 30 }, ON);
  const asks = places(capped, "ask");
  assert.ok(asks.reduce((t, a) => t + sum(a), 0) <= 30 + 1e-9, "never takes the wallet under the owner's baseline");
  // at or under the baseline: nothing
  assert.equal(places(planSniper(holding(500, 0.001), { ...m, walletCoin: BAG }, ON), "ask").length, 0);
  assert.equal(places(planSniper(holding(500, 0.001), { ...m, walletCoin: BAG - 1 }, ON), "ask").length, 0);
  // coin already on offer counts against the bought coin
  const onOffer = { ...holding(500, 0.001, 100), orders: { X: order({ side: "ask", bins: [1100, 1101], deposit: 400, ref: 0.002 }) } };
  assert.ok(sellableCoin(initSniper(onOffer), BAG + 1e6) <= 100 + 1e-9);
});

test("take-profits: only proven bought coin, above the active bin, never under average cost + minProfitPct", () => {
  const avg = 0.0008;
  for (const [price, bin] of [[0.001, 1000], [0.0006, 971], [0.0025, 1092]]) {
    const L = holding(1000, avg);
    const p = planSniper(L, mkt({ price, activeBin: bin, walletCoin: BAG + 1000, high: price, low: price * 0.9 }), ON);
    const asks = places(p, "ask");
    assert.ok(asks.length > 0, `asks at price ${price}`);
    const total = asks.reduce((t, a) => t + sum(a), 0);
    assert.ok(total <= 1000 + 1e-9);
    for (const a of asks) {
      assert.ok(a.bins.every((x) => x.id >= bin + ON.gapBins), "above the active bin");
      assert.ok(a.priceLo >= avg * (1 + ON.minProfitPct / 100) * (1 - 1e-12), `ask at ${a.priceLo} under the cost floor`);
      assert.ok(a.priceLo >= avg * (1 + ON.tpPcts[a.rung] / 100) * (1 - 1e-9), "at or above its rung");
    }
  }
});

test("caps: budget, reserve, minimum sizes, max open orders, ≤ 50 bins", () => {
  // budget fully committed by coin already held (its cost counts)
  const full = holding(250, 0.001, 0);
  assert.equal(places(planSniper(full, mkt(), ON), "bid").length, 0);
  // reserve: a wallet with only the reserve (and rent) left places nothing
  assert.equal(places(planSniper(fresh(), mkt({ walletSol: 0.06 }), ON), "bid").length, 0);
  // the wallet's free SOL caps the dip orders below the budget
  const thin = planSniper(fresh(), mkt({ walletSol: 0.15 }), ON);
  const spent = places(thin, "bid").reduce((t, b) => t + sum(b) + orderRentSol(b.bins.length), 0);
  assert.ok(spent <= 0.15 - ON.reserveSol + 1e-9, `spent ${spent}`);
  // min sizes: a tiny budget places nothing too small
  const tiny = sniperOpts({ sniper: { enabled: true, budgetSol: 0.015 } });
  for (const b of places(planSniper(fresh(), mkt(), tiny), "bid")) assert.ok(sum(b) >= tiny.minOrderSol);
  // max open orders
  const six = { ...emptySniper(BAG), orders: Object.fromEntries([...Array(6)].map((_, k) => [`O${k}`, order({ rung: 9, bins: [900 - k * 5], deposit: 0.01 })])) };
  const p = planSniper(six, mkt(), ON);
  assert.equal(places(p).length, 0); assert.ok(p.why.some((w) => /maxOpenOrders/.test(w)));
  // two open leaves room for four at most
  const two = sniperOpts({ sniper: { enabled: true, maxOpenOrders: 2 } });
  assert.ok(places(planSniper(fresh(), mkt(), two)).length <= 2);
  // bins per order never above Meteora's 50
  const wide = sniperOpts({ sniper: { enabled: true, binsPerRung: 1000 } });
  for (const a of places(planSniper(fresh(), mkt(), wide))) assert.ok(a.bins.length <= MAX_BINS_PER_ORDER);
});

test("a lowered budget cancels unfilled dip orders, deepest first, and nothing is placed in the same check", () => {
  const L = { ...emptySniper(BAG), orders: { shallow: order({ rung: 0, bins: [993, 994, 995], deposit: 0.1 }), deep: order({ rung: 2, bins: [975, 976, 977], deposit: 0.1 }) } };
  const o = sniperOpts({ sniper: { enabled: true, budgetSol: 0.12 } });
  const p = planSniper(L, mkt(), o);
  assert.deepEqual(cancels(p).map((a) => a.id), ["deep"]);
  assert.ok(cancels(p)[0].safety);
  assert.equal(places(p).length, 0);
});

test("cancel rules: filled, re-draw on a move up (cooldown-bound), age, under-cost take-profits, suspect, wind-down", () => {
  const filledBid = { ...holding(30, 0.001, 0), orders: { F: order({ booked: { filled: 0.03, swapped: 30, feeX: 0, feeY: 0 } }) } };
  assert.deepEqual(cancels(planSniper(filledBid, mkt(), ON)).map((a) => a.why.slice(0, 16)), ["dip order filled"]);

  const up = { ...emptySniper(BAG), orders: { U: order({ ref: 0.001 }) } };
  assert.equal(cancels(planSniper(up, mkt({ price: 0.00109, activeBin: 1009, high: 0.00109 }), ON)).length, 1, "9% up: re-drawn");
  assert.equal(cancels(planSniper(up, mkt({ price: 0.00105, activeBin: 1005, high: 0.00105 }), ON)).length, 0, "5% up: kept");
  assert.equal(cancels(planSniper({ ...up, lastRedrawAt: T - 60_000 }, mkt({ price: 0.00109, activeBin: 1009 }), ON)).length, 0, "cooldown");

  const old = { ...emptySniper(BAG), orders: { O: order({ at: T - 25 * H }) } };
  assert.equal(cancels(planSniper(old, mkt(), ON)).length, 1);
  const oldPartly = { ...holding(10, 0.00095, 0), orders: { O: order({ at: T - 25 * H, booked: { filled: 0.0095, swapped: 10, feeX: 0, feeY: 0 } }) } };
  assert.equal(cancels(planSniper(oldPartly, mkt(), ON)).length, 0, "a part-filled dip order isn't re-drawn for age");

  // a take-profit under cost (more coin was bought higher since)
  const under = { ...holding(1000, 0.001, 0), orders: { A: order({ side: "ask", bins: [1002, 1003], deposit: 500, ref: 0.001 }) } };
  const pu = planSniper(under, mkt(), ON);
  assert.equal(cancels(pu).length, 1); assert.ok(cancels(pu)[0].safety);
  const filledAsk = { ...holding(1000, 0.0008, 0), orders: { A: order({ side: "ask", bins: [1010], deposit: 500, booked: { filled: 500, swapped: 0.55, feeX: 0, feeY: 0 } }) } };
  assert.match(cancels(planSniper(filledAsk, mkt(), ON))[0].why, /take-profit filled/);

  const sus = { ...emptySniper(BAG), orders: { S: order({ suspect: true }) } };
  assert.match(cancels(planSniper(sus, mkt(), ON))[0].why, /didn't add up/);

  const wd = sniperOpts({ sniper: { enabled: true, windDown: true } });
  const many = { ...holding(1000, 0.0008), orders: { A: order(), B: order({ side: "ask", bins: [1030], deposit: 10 }) } };
  const pw = planSniper(many, mkt({ walletCoin: BAG + 1000 }), wd);
  assert.deepEqual(cancels(pw).map((a) => a.id).sort(), ["A", "B"]);
  assert.equal(places(pw).length, 0);
  assert.equal(planSniper(fresh(), mkt(), wd).actions.length, 0, "wind-down with nothing open places nothing");

  // pending and cancelling orders wait for the next reading
  const waiting = { ...emptySniper(BAG), orders: { P: order({ status: "pending", booked: { filled: 0.03, swapped: 30, feeX: 0, feeY: 0 } }), C: order({ status: "cancelling", bins: [930] }) } };
  assert.equal(cancels(planSniper({ ...waiting, coin: 30, cost: 0.03, boughtCoin: 30, boughtSol: 0.03 }, mkt(), ON)).length, 0);
});

test("falling knife, new lows and dumps pause new dip orders (existing ones stay)", () => {
  assert.equal(places(planSniper(fresh(), mkt({ price: 0.00035, activeBin: 894, high: 0.001, low: 0.0003 }), ON), "bid").length, 0, "65% under the high");
  assert.equal(places(planSniper(fresh(), mkt({ low: 0.00102 }), ON), "bid").length, 0, "a new low");
  assert.equal(places(planSniper(fresh(), mkt({ regime: "dump" }), ON), "bid").length, 0);
  assert.equal(places(planSniper(fresh(), mkt({ regime: { name: "dump" } }), ON), "bid").length, 0);
  assert.equal(places(planSniper(fresh(), mkt({ regime: "dump" }), sniperOpts({ sniper: { enabled: true, buyInDump: true } })), "bid").length, 3);
});

test("cooldown between placements", () => {
  const L = { ...fresh(), lastPlaceAt: T - 10 * 60_000 };
  const p = planSniper(L, mkt(), ON);
  assert.equal(p.actions.length, 0); assert.match(p.why[0], /cooldown/);
  assert.equal(places(planSniper({ ...fresh(), lastPlaceAt: T - 31 * 60_000 }, mkt(), ON)).length, 3);
});

test("no trustworthy reading or a damaged ledger: nothing at all", () => {
  for (const m of [mkt({ read: false }), mkt({ price: 0 }), mkt({ activeBin: 1.5 }), mkt({ binStep: 0 }), mkt({ walletSol: -1 }), mkt({ walletCoin: NaN }), null]) {
    const p = planSniper(fresh(), m, ON);
    assert.equal(p.actions.length, 0); assert.ok(p.paused);
  }
  for (const raw of ["x", [], { coin: -1 }, { coin: 5, cost: 0, boughtCoin: 5 }, { coin: 50, cost: 1, boughtCoin: 10 }, { coin: 5, cost: 1, wal: 9, boughtCoin: 5 },
    { orders: { a: { side: "sell", bins: [1], deposit: 1, status: "open" } } }, { orders: { a: order({ bins: [5, 4] }) } }, { orders: { a: order({ booked: { filled: 9 } }) } },
    { orders: [] }, { ownerFloor: -3 }, { pool: 7 }, { orders: { a: order() } } /* orders with no pool */, { stuck: -1 }]) {
    const L = initSniper(raw);
    assert.equal(L.damaged, true, JSON.stringify(raw));
    assert.equal(L.coin, 0); assert.equal(L.wal, 0);
    const p = planSniper(raw, mkt({ walletCoin: 1e12 }), ON);
    assert.equal(p.actions.length, 0); assert.match(p.why[0], /damaged/);
  }
  // damaged stays damaged when saved and read back, and commits / readings don't revive it
  const dead = initSniper({ coin: -1 });
  assert.equal(initSniper(JSON.parse(JSON.stringify(dead))).damaged, true);
  assert.equal(initSniper(commitPlace(dead, { type: "place", side: "bid", bins: [{ id: 1, amount: 1 }] }, { id: "q" })).damaged, true);
  assert.equal(initSniper(absorbOrders(dead, [], mkt()).L).damaged, true);
  assert.equal(initSniper(reconcileSniper(dead, { id: "r1", releaseStuckSol: true })).damaged, true);
});

// ------------------------------------------------------------------------------------------------------------------
test("fuzz: every plan keeps every invariant", () => {
  const rand = rng(42);
  let asksSeen = 0, bidsSeen = 0, cancelsSeen = 0;
  for (let n = 0; n < 3000; n++) {
    const o = sniperOpts({ sniper: { enabled: true, budgetSol: rand() * 2, reserveSol: rand() * 0.2, minProfitPct: 1 + rand() * 10, binsPerRung: 1 + Math.floor(rand() * 8),
      gapBins: 1 + Math.floor(rand() * 4), maxOpenOrders: 1 + Math.floor(rand() * 8), windDown: rand() < 0.05, buyInDump: rand() < 0.5 } });
    const price = 10 ** (-6 + rand() * 5), binStep = [1, 5, 10, 25, 80, 100, 200][Math.floor(rand() * 7)];
    const activeBin = Math.floor(rand() * 4000) - 2000;
    const m = { now: T, pool: POOL, activeBin, price, binStep, high: price * (1 + rand()), low: price * (0.5 + rand() * 0.6), regime: ["chop", "dump", "pump", "trend up"][Math.floor(rand() * 4)],
      walletSol: rand() * 3, walletCoin: BAG * rand() * 2, read: true };
    const coin = rand() < 0.3 ? 0 : rand() * 1e5, avg = price * (0.3 + rand() * 2);
    const L = { ...emptySniper(rand() < 0.1 ? null : BAG * rand()), coin, cost: coin * avg, wal: coin * rand(), boughtCoin: coin * 1.2, boughtSol: coin * avg * 1.2,
      lastPlaceAt: rand() < 0.2 ? T - 60_000 : 0, orders: {} };
    const k = Math.floor(rand() * 4);
    for (let i = 0; i < k; i++) {
      const side = rand() < 0.5 ? "bid" : "ask", w = 1 + Math.floor(rand() * 3);
      const from = side === "bid" ? activeBin - 3 - i * 10 - w : activeBin + 3 + i * 10;
      const dep = side === "bid" ? 0.02 + rand() * 0.2 : Math.min(coin * 0.2, 1000) + 1;
      L.orders[`o${i}`] = order({ side, rung: i, bins: [...Array(w)].map((_, j) => from + j), deposit: dep, ref: price * (0.9 + rand() * 0.3), at: T - rand() * 48 * H,
        status: ["open", "open", "pending", "cancelling"][Math.floor(rand() * 4)], booked: { filled: rand() < 0.3 ? dep * rand() : 0, swapped: 0, feeX: 0, feeY: 0 } });
    }
    const led = initSniper(L);
    if (led.damaged) continue;
    const p = planSniper(L, m, o);
    const pl = places(p), cn = cancels(p);
    if (cn.length) assert.equal(pl.length, 0, "cancels and placements never share a check");
    if (o.windDown) assert.equal(pl.length, 0);
    assert.ok(Object.keys(led.orders).length + pl.length <= Math.max(o.maxOpenOrders, Object.keys(led.orders).length), "max open orders");
    const used = new Set(Object.values(led.orders).flatMap((x) => x.bins));
    let askTotal = 0, bidTotal = 0, rent = 0;
    for (const a of pl) {
      assert.ok(a.bins.length >= 1 && a.bins.length <= MAX_BINS_PER_ORDER);
      for (let j = 0; j < a.bins.length; j++) {
        assert.ok(a.bins[j].amount > 0);
        if (j) assert.ok(a.bins[j].id > a.bins[j - 1].id, "increasing");
        assert.ok(!used.has(a.bins[j].id), "no bin shared with another Sniper order"); used.add(a.bins[j].id);
        assert.ok(Math.abs(a.bins[j].id - activeBin) <= o.maxDepthBins + o.binsPerRung);
      }
      rent += orderRentSol(a.bins.length);
      if (a.side === "ask") {
        asksSeen++;
        askTotal += sum(a);
        assert.ok(a.bins[0].id > activeBin, "ask above the active bin");
        assert.ok(binPrice(m, a.bins[0].id) >= avgCost(led) * (1 + o.minProfitPct / 100) * (1 - 1e-9), "ask never under cost + minProfit");
      } else {
        bidsSeen++;
        bidTotal += sum(a);
        assert.ok(a.bins[a.bins.length - 1].id < activeBin, "bid below the active bin");
        assert.ok(sum(a) >= o.minOrderSol - 1e-9);
      }
    }
    // THE invariant: take-profits never exceed proven bought coin above the owner's baseline
    assert.ok(askTotal <= sellableCoin(led, m.walletCoin) + 1e-9, `asks ${askTotal} > sellable ${sellableCoin(led, m.walletCoin)}`);
    if (led.ownerFloor == null || led.coin === 0) assert.equal(askTotal, 0);
    // budget and reserve
    if (bidTotal > 0) {
      assert.ok(committedSol(led) + bidTotal <= o.budgetSol + 1e-9, "budget");
      assert.ok(bidTotal + rent <= m.walletSol - o.reserveSol + 1e-9, "reserve");
    }
    cancelsSeen += cn.length;
    for (const c of cn) assert.ok(led.orders[c.id] && led.orders[c.id].status === "open", "only settled orders are cancelled");
  }
  assert.ok(asksSeen > 50 && bidsSeen > 200 && cancelsSeen > 50, `coverage: asks ${asksSeen}, bids ${bidsSeen}, cancels ${cancelsSeen}`);
});

// ------------------------------------------------------------------------------------------------------------------
// readings and commits
const reading = (id, x, t) => ({ id, bins: x.bins.map((bin, k) => ({ bin, ask: x.side === "ask", deposit: x.deposit / x.bins.length,
  filled: (t.filled || 0) / x.bins.length, swapped: (t.swapped || 0) / x.bins.length, feeX: (t.feeX || 0) / x.bins.length, feeY: (t.feeY || 0) / x.bins.length })) });

test("absorb: fills are booked once, in coin and SOL; foreign orders are never counted", () => {
  const m = mkt();
  let L = commitPlace(fresh(), { type: "place", side: "bid", rung: 0, bins: [{ id: 946, amount: 0.01 }, { id: 947, amount: 0.01 }, { id: 948, amount: 0.01 }], ref: 0.001 }, { id: "B", confirmed: true, now: T });
  assert.equal(L.orders.B.status, "open"); assert.equal(solInBids(L), 0.03); assert.equal(L.lastPlaceAt, T);
  const px = binPrice(m, 947);
  const r1 = absorbOrders(L, [reading("B", L.orders.B, { filled: 0.02, swapped: 0.02 / px })], m);
  assert.deepEqual(r1.foreign, []);
  L = r1.L;
  assert.ok(Math.abs(L.coin - 0.02 / px) < 1e-6); assert.ok(Math.abs(L.cost - 0.02) < 1e-9);
  assert.equal(L.wal, 0, "coin inside an order isn't in the wallet");
  // the same reading again books nothing
  const again = absorbOrders(L, [reading("B", L.orders.B, { filled: 0.02, swapped: 0.02 / px })], m);
  assert.equal(again.L.coin, L.coin);
  // someone else's order (or the owner's own, placed by hand) on the same pool: ignored
  const f = absorbOrders(L, [reading("B", L.orders.B, { filled: 0.02, swapped: 0.02 / px }), { id: "OWNER", bins: [{ bin: 1010, ask: true, deposit: 5e5, filled: 5e5, swapped: 500, feeX: 0, feeY: 0 }] }], m);
  assert.deepEqual(f.foreign, ["OWNER"]); assert.equal(f.L.coin, L.coin); assert.equal(f.L.orders.OWNER, undefined);
  // coin fees join the ledger at today's price; SOL fees are counted
  const fe = absorbOrders(L, [reading("B", L.orders.B, { filled: 0.02, swapped: 0.02 / px, feeX: 3, feeY: 0.001 })], m).L;
  assert.ok(Math.abs(fe.coin - L.coin - 3) < 1e-6); assert.ok(Math.abs(fe.cost - L.cost - 3 * 0.001) < 1e-12); assert.ok(Math.abs(fe.feeSol - 0.001) < 1e-12);
});

test("absorb: readings that go backwards, overfill, or fill at an impossible price are not booked (order marked suspect)", () => {
  const m = mkt();
  const base = { ...holding(10, 0.00095, 0), orders: { B: order({ booked: { filled: 0.0095, swapped: 10, feeX: 0, feeY: 0 } }) } };
  const L0 = initSniper(base);
  const bad = [
    { filled: 0.005, swapped: 5 }, // backwards
    { filled: 0.05, swapped: 60 }, // more than deposited
    { filled: 0.02, swapped: 1 }, // 0.0105 SOL for 1 coin: far above the order's bins
    { filled: 0.02, swapped: 10 }, // more SOL spent for no more coin
  ];
  for (const t of bad) {
    const r = absorbOrders(base, [reading("B", L0.orders.B, t)], m).L;
    assert.equal(r.orders.B.suspect, true, JSON.stringify(t));
    assert.equal(r.coin, 10); assert.equal(r.cost, L0.cost);
  }
  // wrong side or wrong bins
  const flipped = reading("B", { ...L0.orders.B, side: "ask" }, { filled: 0.0095, swapped: 10 });
  assert.equal(absorbOrders(base, [flipped], m).L.orders.B.suspect, true);
  // the chain floored the deposit to the coin's decimals: accepted, and the ledger takes the chain's figure
  const floored = { ...reading("B", L0.orders.B, { filled: 0.0095, swapped: 10 }) };
  floored.bins = floored.bins.map((b) => ({ ...b, deposit: Math.floor(b.deposit * 1e6) / 1e6 - 1e-6 }));
  const ok = absorbOrders(base, [floored], m).L;
  assert.equal(ok.orders.B.suspect, undefined); assert.ok(ok.orders.B.deposit < 0.03);
  // a null reading changes nothing
  assert.deepEqual(absorbOrders(base, null, m).L, initSniper(base));
});

test("absorb: an order is dropped only when a direct fetch shows it gone; its proceeds then stay unproven", () => {
  const base = { ...holding(30, 0.001, 0), orders: { B: order({ booked: { filled: 0.03, swapped: 30, feeX: 0, feeY: 0 } }) } };
  // missing from the reading, not shown gone: kept, miss counted, nothing new placed
  const kept = absorbOrders(base, [], mkt()).L;
  assert.ok(kept.orders.B); assert.equal(kept.orders.B.miss, 1);
  const pk = planSniper({ ...kept, lastPlaceAt: 0 }, mkt(), ON);
  assert.equal(pk.actions.length, 0); assert.match(pk.why[0], /not in the last reading/);
  // shown gone
  const r = absorbOrders(base, [], mkt(), gone("B")).L;
  assert.equal(r.orders.B, undefined);
  assert.equal(r.coin, 30); assert.equal(r.wal, 0); assert.equal(unproven(r), 30);
  assert.equal(places(planSniper(r, mkt({ price: 0.002, activeBin: 1070, walletCoin: BAG + 30 }), ON), "ask").length, 0);
  // an unfilled dip order shown gone without a receipt: its SOL stays counted (stuck)
  const open = { ...emptySniper(BAG), orders: { D: order({ deposit: 0.2 }) } };
  const g = absorbOrders(open, [], mkt(), gone("D")).L;
  assert.equal(g.stuck, 0.2); assert.ok(Math.abs(committedSol(g) - 0.2) < 1e-12);
  // a pending place shown gone: dropped (it put nothing in) only once its last valid block height has passed
  const pend = { ...emptySniper(BAG), orders: { N: order({ status: "pending", lvbh: 500 }) } };
  assert.ok(absorbOrders(pend, [], mkt(), { ...gone("N"), blockHeight: 500 }).L.orders.N, "it can still land");
  assert.ok(absorbOrders(pend, [], mkt(), gone("N")).L.orders.N, "no block height: kept");
  const P = absorbOrders(pend, [], mkt(), { ...gone("N"), blockHeight: 501 }).L;
  assert.equal(P.orders.N, undefined); assert.equal(P.stuck, 0);
  assert.ok(absorbOrders({ ...emptySniper(BAG), orders: { N: order({ status: "pending" }) } }, [], mkt(), { ...gone("N"), blockHeight: 1e9 }).L.orders.N, "no lvbh: never dropped");
  // an order placed at a known slot: a gone fetch from an older slot doesn't count
  const slotted = { ...emptySniper(BAG), orders: { S: order({ slot: 1000 }) } };
  assert.ok(absorbOrders(slotted, [], mkt(), { ...gone("S"), goneSlot: 999 }).L.orders.S);
  assert.ok(absorbOrders(slotted, [], mkt(), gone("S")).L.orders.S);
  assert.equal(absorbOrders(slotted, [], mkt(), { ...gone("S"), goneSlot: 1000 }).L.orders.S, undefined);
});

test("commitCancel: coin is proven only by the cancel transaction's own receipt", () => {
  const base = { ...holding(30, 0.001, 0), orders: { B: order({ booked: { filled: 0.03, swapped: 30, feeX: 0, feeY: 0 } }) } };
  assert.equal(commitCancel(base, "B", { confirmed: true }).wal, 0, "no receipt: nothing proven");
  assert.equal(commitCancel(base, "B", { confirmed: true, coinIn: 30 }).wal, 0, "a wallet before/after reading is not a receipt");
  assert.equal(commitCancel(base, "B", { confirmed: true, receipt: receipt(30) }).wal, 30);
  const un = commitCancel(base, "B", { confirmed: false, receipt: receipt(30) });
  assert.equal(un.orders.B.status, "cancelling"); assert.equal(un.wal, 0);
  // a take-profit returning less coin than booked sold the rest after the last reading, for the extra SOL in the receipt
  const ask = { ...holding(100, 0.0008, 0), orders: { A: order({ side: "ask", bins: [1010], deposit: 100, ref: 0.001 }) } };
  const c = commitCancel(ask, "A", { confirmed: true, receipt: receipt(60, 0.044) });
  assert.equal(c.wal, 60); assert.ok(Math.abs(c.coin - 60) < 1e-9); assert.ok(Math.abs(c.soldCoin - 40) < 1e-9); assert.ok(Math.abs(c.soldSol - 0.044) < 1e-12);
  // commitPlace of a take-profit takes its coin out of the proven wallet coin at once, confirmed or not
  const w = commitPlace(holding(100, 0.0008, 100), { type: "place", side: "ask", rung: 0, bins: [{ id: 1020, amount: 40 }], ref: 0.001, floor: 0.0009 }, { id: "Z", confirmed: false });
  const lv = commitPlace(fresh(), { type: "place", side: "bid", rung: 0, bins: [{ id: 900, amount: 0.1 }], ref: 0.001 }, { id: "V", lastValidBlockHeight: 777, slot: 55 });
  assert.equal(lv.orders.V.lvbh, 777); assert.equal(initSniper(lv).orders.V.slot, 55);
  assert.equal(w.wal, 60); assert.equal(w.orders.Z.status, "pending"); assert.equal(coinOnAsks(w), 40); assert.equal(w.orders.Z.floor, 0.0009);
  // commitPlace keeps what was really sent (floored), never more than planned
  const s = commitPlace(fresh(), { type: "place", side: "bid", rung: 0, bins: [{ id: 900, amount: 0.1 }], ref: 0.001 }, { id: "S", sent: 0.0999999 });
  assert.equal(s.orders.S.deposit, 0.0999999);
  const s2 = commitPlace(fresh(), { type: "place", side: "bid", rung: 0, bins: [{ id: 900, amount: 0.1 }], ref: 0.001 }, { id: "S", sent: 7 });
  assert.equal(s2.orders.S.deposit, 0.1);
});

test("readOrders maps the SDK's parsed limit orders (bid: SOL in, coin out; ask: coin in, SOL out)", () => {
  const parsed = [{ publicKey: { toBase58: () => "ORD" }, limitOrderData: { limitOrderBinData: [
    { binId: 950, isAskSide: false, depositAmountX: "0", depositAmountY: "0.01", filledAmountX: "0", filledAmountY: "0.004", swappedAmountX: "4.2", swappedAmountY: "0", feeAmountX: "0.01", feeAmountY: "0" },
    { binId: 1050, isAskSide: true, depositAmountX: "100", depositAmountY: "0", filledAmountX: "50", filledAmountY: "0", swappedAmountX: "0", swappedAmountY: "0.08", feeAmountX: "0", feeAmountY: "0.0001" },
  ] } }];
  assert.deepEqual(readOrders(parsed), [{ id: "ORD", bins: [
    { bin: 950, ask: false, deposit: 0.01, filled: 0.004, swapped: 4.2, feeX: 0.01, feeY: 0 },
    { bin: 1050, ask: true, deposit: 100, filled: 50, swapped: 0.08, feeX: 0, feeY: 0.0001 }] }]);
  assert.equal(readOrders(null), null);
  assert.deepEqual(readOrders([{ publicKey: "X" }]), [{ id: "X", bad: true }]);
});

// ------------------------------------------------------------------------------------------------------------------
// A whole run against a toy chain: price falls, then pumps. Orders fill when price crosses their bins. The keeper loop is
// read → absorb → plan → act → commit, with wallet re-reads around each cancel.
function simulate(path, o = ON, { ownerCoin = BAG, sol = 3, binStep = 100, p0 = 0.001, ownerMoves = {} } = {}) {
  const priceOf = (bin) => p0 * (1 + binStep / 1e4) ** (bin - 1000);
  const chain = { orders: {}, sol, coin: ownerCoin, n: 0 };
  let L = initSniper(null, { walletCoin: ownerCoin, pool: POOL });
  let high = p0, low = p0, minWallet = Infinity, bought = 0, sold = 0;
  for (let t = 0; t < path.length; t++) {
    const active = path[t];
    if (ownerMoves[t]) chain.coin += ownerMoves[t];
    // fills: a bid fills when price trades down to its bin, an ask when price trades up to it
    for (const x of Object.values(chain.orders)) for (const b of x.bins) {
      if (b.filled >= b.deposit) continue;
      if (!b.ask && active <= b.bin) { b.filled = b.deposit; b.swapped = b.deposit / priceOf(b.bin); bought += b.swapped; }
      if (b.ask && active >= b.bin) { b.filled = b.deposit; b.swapped = b.deposit * priceOf(b.bin); sold += b.deposit; }
    }
    const m = { now: T + t * 40 * 60_000, pool: POOL, activeBin: active, price: priceOf(active), binStep, high, low, regime: "chop", walletSol: chain.sol, walletCoin: chain.coin, read: true };
    const readings = Object.entries(chain.orders).map(([id, x]) => ({ id, bins: x.bins.map((b) => ({ ...b, feeX: 0, feeY: 0 })) }));
    L = absorbOrders(L, readings, m, { gone: new Set(Object.keys(L.orders).filter((id) => !chain.orders[id])) }).L;
    const plan = planSniper(L, m, o);
    for (const a of plan.actions) {
      if (a.type === "cancel") {
        // the cancel transaction's own receipt: what this order returned, nothing else
        const x = chain.orders[a.id], rc = { coinIn: 0, solIn: 0 };
        for (const b of x.bins) {
          if (b.ask) { rc.coinIn += b.deposit - b.filled; rc.solIn += b.swapped; } else { rc.solIn += b.deposit - b.filled; rc.coinIn += b.swapped; }
        }
        chain.coin += rc.coinIn; chain.sol += rc.solIn;
        delete chain.orders[a.id];
        L = commitCancel(L, a.id, { confirmed: true, receipt: rc, market: m, now: m.now, price: m.price });
      } else {
        const id = `o${chain.n++}`;
        const tot = sum(a);
        if (a.side === "ask") { assert.ok(chain.coin - tot >= ownerCoin - 1e-6, "an ask would take the wallet under the owner's coin"); chain.coin -= tot; } else { assert.ok(chain.sol - tot >= o.reserveSol - 1e-9); chain.sol -= tot; }
        chain.orders[id] = { bins: a.bins.map((b) => ({ bin: b.id, ask: a.side === "ask", deposit: b.amount, filled: 0, swapped: 0 })) };
        L = commitPlace(L, a, { id, confirmed: true, now: m.now });
      }
    }
    assert.ok(!initSniper(L).damaged, `ledger damaged at t=${t}`);
    assert.ok(committedSol(L) <= o.budgetSol + 1e-9, `budget at t=${t}`);
    assert.ok(sold <= bought + 1e-6, `sold ${sold} more coin than it bought ${bought} at t=${t}`);
    minWallet = Math.min(minWallet, chain.coin);
    high = Math.max(high * 0.995, m.price); low = Math.min(low * 1.005, m.price);
  }
  return { L, chain, bought, sold, minWallet, price: priceOf(path[path.length - 1]) };
}

test("a dip then a pump: buys on the way down, sells only that coin on the way up, the owner's coin untouched", () => {
  const path = [];
  for (let b = 1000; b >= 970; b -= 1) path.push(b); // −26%
  for (let k = 0; k < 6; k++) path.push(970);
  for (let b = 970; b <= 1060; b += 2) path.push(b); // then a pump
  for (let k = 0; k < 10; k++) path.push(1060);
  const r = simulate(path);
  assert.ok(r.bought > 0, "the dip ladder bought");
  assert.ok(r.sold > 0, "take-profits sold");
  assert.ok(r.sold <= r.bought + 1e-6);
  assert.ok(r.minWallet >= BAG - 1e-6, "the wallet's coin never went under the owner's bag");
  assert.ok(sniperPnl(r.L, r.price) > 0, `pnl ${sniperPnl(r.L, r.price)}`);
  const rep = sniperReport(r.L, ON, r.price);
  assert.equal(rep.damaged, false); assert.ok(rep.soldSol > 0);
});

test("a straight pump with no dip: the Sniper never sells anything", () => {
  const path = [];
  for (let b = 1000; b <= 1200; b += 2) path.push(b);
  const r = simulate(path);
  assert.equal(r.bought, 0); assert.equal(r.sold, 0);
  assert.ok(r.minWallet >= BAG);
});

test("random walks: never sells more than it bought, never dips into the owner's coin, never over budget", () => {
  const rand = rng(7);
  let traded = 0;
  for (let run = 0; run < 25; run++) {
    const path = [1000];
    for (let t = 0; t < 150; t++) path.push(path[path.length - 1] + Math.round((rand() - 0.5) * 8));
    // the owner moves coin in and out of the wallet now and then (sells part of the bag, adds some back)
    const ownerMoves = { 40: -BAG * 0.1, 90: BAG * 0.05 };
    const o = sniperOpts({ sniper: { enabled: true, budgetSol: 0.1 + rand(), cooldownMin: 30, refreshPct: 4 + rand() * 10 } });
    const r = simulate(path, o, { ownerMoves });
    assert.ok(r.sold <= r.bought + 1e-6);
    if (r.sold > 0) traded++;
  }
  assert.ok(traded >= 5, `only ${traded} runs sold anything`);
});

// ------------------------------------------------------------------------------------------------------------------
// Regression tests from the independent review (A1–A4 and follow-ups): each asserts the SAFE outcome.
const rd = (id, x, f = {}) => ({ id, bins: x.bins.map((b) => ({ bin: b, ask: x.side === "ask", deposit: x.deposit / x.bins.length, filled: (f.filled ?? 0) / x.bins.length, swapped: (f.swapped ?? 0) / x.bins.length, feeX: 0, feeY: 0 })) });

test("A1: a lagging / incomplete reading never drops live orders or frees their budget", () => {
  let L = fresh();
  const bids = places(planSniper(L, mkt(), ON), "bid");
  bids.forEach((a, i) => { L = commitPlace(L, a, { id: "B" + i, confirmed: true, now: T }); });
  const before = committedSol(L);
  L = absorbOrders(L, [], mkt()).L; // the RPC returned nothing
  assert.equal(Object.keys(L.orders).length, bids.length, "kept");
  assert.ok(Math.abs(committedSol(L) - before) < 1e-12, "still committed");
  const p2 = planSniper(L, mkt({ now: T + 2 * H }), ON);
  assert.equal(places(p2).length, 0, "nothing placed while orders are unaccounted for");
  // the next full reading shows them again: back to normal, and the budget is still fully counted
  L = absorbOrders(L, Object.entries(L.orders).map(([id, x]) => rd(id, x)), mkt()).L;
  assert.ok(Object.values(L.orders).every((x) => x.miss === 0));
  const p3 = planSniper(L, mkt({ now: T + 2 * H }), ON);
  const again = places(p3, "bid").reduce((t, a) => t + a.total, 0);
  assert.ok(committedSol(L) + again <= ON.budgetSol + 1e-9);
});

test("A2: coin arriving in the wallet around a cancel (the LP, the owner) never becomes offerable", () => {
  let L = { ...emptySniper(BAG), coin: 1000, cost: 1, wal: 1000, boughtCoin: 1000, boughtSol: 1 };
  const m = mkt({ walletCoin: BAG + 1000, price: 0.001 });
  const asks = places(planSniper(L, m, ON), "ask");
  assert.ok(asks.length);
  let wallet = BAG + 1000;
  asks.forEach((a, i) => { L = commitPlace(L, a, { id: "A" + i, confirmed: true, now: T, sent: a.total }); wallet -= a.total; });
  const a0 = L.orders.A0;
  // A0 fully filled after the last reading: its cancel transaction returns 0 coin. Meanwhile unrelated coin arrives.
  wallet += a0.deposit;
  // a wallet before/after reading would say coinIn = deposit: ignored
  const viaWallet = commitCancel(L, "A0", { confirmed: true, coinIn: a0.deposit, now: T + H });
  assert.ok(sellableCoin(viaWallet, wallet) <= 1e-9, "wallet reads prove nothing");
  // the receipt of the cancel transaction itself: 0 coin back, the SOL of the sale
  const viaReceipt = commitCancel(L, "A0", { confirmed: true, receipt: receipt(0, a0.deposit * 0.0011), now: T + H });
  assert.ok(sellableCoin(viaReceipt, wallet) <= 1e-9, "the owner's coin is never offered");
  assert.ok(Math.abs(viaReceipt.soldCoin - a0.deposit) < 1e-6, "the late fill is booked as sold");
});

test("A3: dip fills after the last reading stay counted (receipt books them; no receipt leaves the SOL stuck)", () => {
  const L = { ...emptySniper(BAG), orders: { B: order({ deposit: 0.2, at: T - 30 * H }) } };
  assert.ok(Math.abs(committedSol(L) - 0.2) < 1e-9);
  // no receipt (only a wallet reading): the SOL stays counted
  const blind = commitCancel(L, "B", { confirmed: true, coinIn: 210, now: T });
  assert.ok(Math.abs(committedSol(blind) - 0.2) < 1e-9, "spent SOL can't leave the budget");
  assert.equal(blind.wal, 0);
  // the receipt: 0 SOL back and 210 coin: bought for 0.2 SOL, proven in the wallet
  const rc = commitCancel(L, "B", { confirmed: true, receipt: receipt(210, 0), market: mkt(), now: T });
  assert.ok(Math.abs(rc.cost - 0.2) < 1e-9 && Math.abs(rc.coin - 210) < 1e-9 && rc.wal === 210);
  assert.ok(Math.abs(committedSol(rc) - 0.2) < 1e-9);
  // half filled after the reading: 0.1 back, 105 coin
  const half = commitCancel(L, "B", { confirmed: true, receipt: receipt(105, 0.1), market: mkt(), now: T });
  assert.ok(Math.abs(half.cost - 0.1) < 1e-9 && Math.abs(half.boughtSol - 0.1) < 1e-9 && half.wal === 105);
});

test("A4: a replayed older reading after a confirmed place keeps the order", () => {
  let L = fresh();
  L = commitPlace(L, planSniper(L, mkt(), ON).actions[0], { id: "X", confirmed: true, now: T });
  const old = absorbOrders(L, [], mkt()).L;
  assert.ok(old.orders.X); assert.equal(old.orders.X.miss, 1);
});

test("absorbOrders without price / bins / pool, or for another pool, treats the reading as unread", () => {
  const base = { ...emptySniper(BAG), orders: { B: order() } };
  const L0 = initSniper(base);
  const filled = [rd("B", L0.orders.B, { filled: 0.03, swapped: 1e9 })]; // an absurd fill
  for (const m of [{}, { pool: POOL }, mkt({ price: 0 }), mkt({ binStep: undefined }), mkt({ activeBin: null }), mkt({ pool: "Other111111111111111111111111111111111111111" })]) {
    const r = absorbOrders(base, filled, m);
    assert.equal(r.unread, true);
    assert.equal(r.L.coin, 0); assert.equal(r.L.orders.B.miss, 0);
  }
  // with a price, that fill is marked suspect, not booked
  assert.equal(absorbOrders(base, filled, mkt()).L.orders.B.suspect, true);
});

test("one pool per ledger: a plan for another pool, or a ledger with no pool, does nothing", () => {
  const p = planSniper(fresh(), mkt({ pool: "Other111111111111111111111111111111111111111" }), ON);
  assert.equal(p.actions.length, 0); assert.match(p.why[0], /another pool/);
  assert.equal(planSniper(initSniper(null, { walletCoin: BAG }), mkt(), ON).actions.length, 0);
  assert.equal(planSniper(fresh(), mkt({ pool: undefined }), ON).actions.length, 0);
});

test("take-profit actions carry their cost floor; take-profit cancels ask for a re-read", () => {
  const L = holding(1000, 0.0008);
  const asks = places(planSniper(L, mkt({ walletCoin: BAG + 1000 }), ON), "ask");
  for (const a of asks) assert.ok(Math.abs(a.floor - 0.0008 * 1.03) < 1e-12);
  const filledAsk = { ...holding(1000, 0.0008, 0), orders: { A: order({ side: "ask", bins: [1010], deposit: 500, booked: { filled: 500, swapped: 0.55, feeX: 0, feeY: 0 } }) } };
  assert.equal(cancels(planSniper(filledAsk, mkt(), ON))[0].reread, true);
});

const RW = "Wal11111111111111111111111111111111111111111", RO = "Ord11111111111111111111111111111111111111111", RWS = "Wso11111111111111111111111111111111111111111";
const RCOIN = "Coin1111111111111111111111111111111111111111", RATA = "Ata11111111111111111111111111111111111111111", DLMMP = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const cancelIx = (orderIdx = 2) => ({ programIdIndex: 4, accounts: [5, 5, 5, 5, 5, 5, orderIdx, 1, 3, 0], data: bs58.encode(Buffer.from("849c841f4328e861" + "01000000" + "b2030000" + "00000000", "hex")) });
const rtx = (over = {}) => ({ accountKeys: [RW, RATA, RO, RWS, DLMMP, "Pair111111111111111111111111111111111111111"], instructions: [cancelIx()], ...over,
  meta: { err: null, fee: 5000,
    preBalances: [1_000_000_000, 2_039_280, 2_400_000, 0, 1, 1], postBalances: [1_000_000_000 - 5000 + 2_400_000 + 150_000_000, 2_039_280, 0, 0, 1, 1],
    preTokenBalances: [{ accountIndex: 1, mint: RCOIN, owner: RW, uiTokenAmount: { amount: "5000000" } }],
    postTokenBalances: [{ accountIndex: 1, mint: RCOIN, owner: RW, uiTokenAmount: { amount: "215000000" } }, { accountIndex: 3, mint: RCOIN, owner: "Someone1111111111111111111111111111111111111", uiTokenAmount: { amount: "999" } }], ...over.meta } });
const ropts = { wallet: RW, coinMint: RCOIN, coinDecimals: 6, order: RO, wsolAccount: RWS };

test("cancelReceipt reads only the cancel transaction's own balances, and only from that cancel", () => {
  assert.deepEqual(cancelReceipt(rtx(), ropts), { coinIn: 210, solIn: 0.15 });
  assert.equal(cancelReceipt(rtx({ meta: { err: { x: 1 } } }), ropts), null, "failed tx");
  const out = rtx(); out.meta.postTokenBalances[0].uiTokenAmount.amount = "1";
  assert.equal(cancelReceipt(out, ropts), null, "coin leaving the wallet: not a cancel");
  assert.equal(cancelReceipt(rtx(), { ...ropts, order: "Nope" }), null);
  // provenance: paid by this wallet, exactly one cancel_limit_order, for this order
  assert.equal(cancelReceipt(rtx({ accountKeys: [RATA, RW, RO, RWS, DLMMP, "P"] }), ropts), null, "another fee payer");
  assert.equal(cancelReceipt(rtx({ instructions: [] }), ropts), null, "no cancel");
  assert.equal(cancelReceipt(rtx({ instructions: [cancelIx(), cancelIx()] }), ropts), null, "two cancels");
  assert.equal(cancelReceipt(rtx({ instructions: [cancelIx(5)] }), ropts), null, "a cancel of another order");
  assert.equal(cancelReceipt(rtx({ instructions: [{ ...cancelIx(), data: Buffer.from("6cb021ba92e501c5", "hex") }] }), ropts), null, "not a cancel");
  // the wrapped-SOL account is required
  assert.equal(cancelReceipt(rtx(), { ...ropts, wsolAccount: undefined }), null);
});

test("review 2: a pre-existing wrapped-SOL balance unwrapped by the cancel is not counted as returned", () => {
  // the wrapped-SOL account held 3 SOL (from the LP) before; the cancel returns 0.2 SOL into it, then closes it to the wallet
  const tx = { accountKeys: [RW, RO, RWS, DLMMP], instructions: [{ programIdIndex: 3, accounts: [0, 0, 0, 0, 0, 0, 1], data: Buffer.from("849c841f4328e86100000000", "hex") }],
    meta: { err: null, fee: 5000, preBalances: [1e9, 3e6, 3e9 + 2039280, 1], postBalances: [1e9 + 3.2e9 + 2039280 + 3e6 - 5000, 0, 0, 1], preTokenBalances: [], postTokenBalances: [] } };
  assert.equal(cancelReceipt(tx, { ...ropts, wsolAccount: undefined }), null, "no wrapped-SOL account given: no receipt");
  const r = cancelReceipt(tx, ropts);
  assert.ok(Math.abs(r.solIn - 0.2) < 1e-9, `solIn ${r.solIn}`);
});

test("review 2: coin a receipt shows beyond what the order could buy is never booked or proven; it never costs less than its bins", () => {
  // 0.07 SOL unfilled, all of it back: nothing spent → a huge coinIn is not the Sniper's
  const L = { ...emptySniper(BAG), coin: 30, cost: 0.03, boughtCoin: 30, boughtSol: 0.03, orders: { B: order({ bins: [946], deposit: 0.1, booked: { filled: 0.03, swapped: 30, feeX: 0, feeY: 0 } }) } };
  const X = commitCancel(L, "B", { confirmed: true, receipt: receipt(1e6, 0.07), market: mkt(), now: T, price: 0.001 });
  assert.equal(X.coin, 30); assert.equal(X.wal, 30); assert.ok(!initSniper(X).damaged);
  // 0.07 spent at bin 946 (about 0.000584 SOL per coin): at most about 123 extra coin accepted, costing the 0.07
  const Y = commitCancel(L, "B", { confirmed: true, receipt: receipt(1e6, 0), market: mkt(), now: T, price: 0.001 });
  const lo = binPrice(mkt(), 946);
  assert.ok(Y.coin - 30 <= (0.07 / lo) * 1.03 + 1e-6 && Y.coin - 30 > 100, `coin ${Y.coin}`);
  assert.ok(Math.abs(Y.cost - 0.1) < 1e-9);
  assert.ok(Y.wal <= Y.coin + 1e-9 && Y.wal < 1e6);
  // no market to price the bins: nothing beyond what was booked is accepted; the spent SOL stays counted (stuck)
  const Z = commitCancel(L, "B", { confirmed: true, receipt: receipt(1e6, 0), now: T });
  assert.equal(Z.coin, 30); assert.ok(Math.abs(Z.stuck - 0.07) < 1e-9); assert.ok(Math.abs(committedSol(Z) - 0.1) < 1e-9);
  // a take-profit never earns coin: coin above what was unsold is not counted or proven
  const A = { ...holding(100, 0.0008, 0), orders: { T1: order({ side: "ask", bins: [1010], deposit: 100 }) } };
  const Q = commitCancel(A, "T1", { confirmed: true, receipt: receipt(5000, 0), market: mkt(), now: T, price: 0 });
  assert.equal(Q.coin, 100); assert.equal(Q.wal, 100); assert.ok(Math.abs(Q.cost - 0.08) < 1e-9, "average cost unchanged");
});

test("reconcile: owner-triggered only, once per id, never past what the wallet holds", () => {
  const L = { ...holding(100, 0.001, 0), stuck: 0.2 };
  assert.equal(sniperOpts({ sniper: { enabled: true } }).reconcile, undefined, "nothing unless the owner asks");
  const o = sniperOpts({ sniper: { enabled: true, reconcile: { id: "r1", releaseStuckSol: true, proveCoin: 500 } } });
  const r = reconcileSniper(L, o.reconcile, { walletCoin: BAG + 40 });
  assert.equal(r.stuck, 0);
  assert.equal(r.wal, 40, "capped at the wallet's coin above the baseline");
  assert.deepEqual(r.reconciled, ["r1"]);
  assert.deepEqual(reconcileSniper(r, { id: "r1", proveCoin: 500 }, { walletCoin: BAG + 1e6 }), initSniper(r), "same id: applied once");
  // a → b → a: "a" is never applied twice
  const ab = reconcileSniper(r, { id: "r2" }, { walletCoin: BAG + 40 });
  const aba = reconcileSniper({ ...ab, stuck: 0.3 }, { id: "r1", releaseStuckSol: true }, { walletCoin: BAG + 1e6 });
  assert.equal(aba.stuck, 0.3); assert.deepEqual(aba.reconciled, ["r1", "r2"]);
  assert.deepEqual(initSniper({ ...emptySniper(BAG), reconciled: "old" }).reconciled, ["old"], "a single saved id still counts");
  const f = reconcileSniper(L, { id: "r2", forgetUnproven: true });
  assert.equal(f.coin, 0); assert.equal(f.cost, 0);
});
