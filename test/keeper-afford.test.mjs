// Not enough SOL for the opens: a re-morph must not withdraw what it can't put back (keeper-src/afford.mjs), a side worth
// under 1% opens no position, failed put-backs back off, and a SOL wall below price isn't reported as a problem.
// The last tests run the real keeper (keeper-src/entry.mjs, bundled) against a mock site; nothing goes to a real chain.
import test from "node:test";
import assert from "node:assert/strict";
import { affordOpens, skipTinySide, fewerLegs, fitPutBack, putBackLeft, putBackFailed, putBackWaits, shortHolds } from "../keeper-src/afford.mjs";
import { wallAbove, shapeGeometry } from "../keeper-src/remorph.mjs";
import { runKeeper, RENT } from "./keeper-mock.mjs";

const X = (from, to, x = 1) => ({ fromOffset: from, toOffset: to, xValueShare: x, yValueShare: 0 });
const Y = (from, to, y = 1) => ({ fromOffset: from, toOffset: to, xValueShare: 0, yValueShare: y });

test("the audit's table: 2 coin-only positions replaced by 5", () => {
  const at = (wallet, more = {}) => affordOpens({ wallet, closes: 2, opens: 5, feesSol: 0.001, ...more });
  assert.deepEqual([0.02, 0.05, 0.12, 0.2].map((w) => at(w).ok), [false, false, false, true]);
  assert.equal(at(0.02).add, 0.16); assert.equal(at(0.02).fits, 2); assert.equal(at(0.12).fits, 3);
  assert.equal(at(0.2, { binArrays: 1 }).ok, false, "a new bin array's rent counts too");
  // what it says to add is enough
  for (const w of [0, 0.02, 0.05, 0.12]) assert.equal(at(w + at(w).add).ok, true);
});

test("same number of positions, or a wallet with a normal reserve: never held", () => {
  assert.equal(affordOpens({ wallet: 0.02, solIn: 3, solOut: 2.985, closes: 5, opens: 5, feesSol: 0.002 }).ok, true);
  assert.equal(affordOpens({ wallet: 1, solIn: 3, solOut: 2.985, closes: 1, opens: 8, binArrays: 4, feesSol: 0.01 }).ok, true);
  assert.equal(affordOpens({ wallet: NaN, opens: 1 }).ok, false, "an unread wallet is never enough");
});

test("a side under 1% opens nothing; an empty or real side changes nothing", () => {
  const legs = [Y(-60, -21), Y(-20, -1), { fromOffset: 0, toOffset: 10, xValueShare: 1, yValueShare: 0.1 }, X(11, 60)];
  assert.deepEqual(skipTinySide(legs, 2, 0.0001), [legs[2], legs[3]]);
  assert.deepEqual(skipTinySide(legs, 0.0001, 2), legs.slice(0, 3));
  for (const [x, y] of [[1, 1], [0, 1], [1, 0], [0.02, 1], [0, 0]]) assert.equal(skipTinySide(legs, x, y), legs);
  const only = [Y(-10, -1)]; assert.equal(skipTinySide(only, 5, 0.001), only, "never an empty shape");
});

test("fewer positions keep the range and the shares, and stay within a position's 69 bins", () => {
  const legs = [Y(-60, -1), X(1, 10, 0.5), X(11, 30, 0.3), X(31, 60, 0.2)];
  const one = fewerLegs(legs, 1, { x: true, y: false });
  assert.deepEqual(one, [X(1, 60, 1)]);
  assert.equal(fewerLegs(legs, 1, { x: true, y: false, factor: 1.4 }).length, 2, "the site may widen it 1.4x");
  assert.equal(fewerLegs([X(1, 60), X(61, 120)], 1).length, 2, "too wide for one position: left as it is");
});

test("putting back: all of it, else fewer positions, else less SOL, else nothing and how much to add", () => {
  const legs = [Y(-60, -31), Y(-30, -11), Y(-10, -1)];
  assert.equal(fitPutBack(legs, { sol: 1, coin: 0, wallet: 1.2 }).legs, legs);
  const f = fitPutBack(legs, { sol: 1, coin: 0, wallet: 1.12 }); assert.equal(f.legs.length, 2); assert.equal(f.sol, 1);
  const l = fitPutBack(legs, { sol: 1, coin: 0, wallet: 1 }); assert.equal(l.legs.length, 1); assert.ok(l.sol > 0.93 && l.sol < 0.94);
  const n = fitPutBack([X(1, 60)], { sol: 0, coin: 5, wallet: 0.03 }); assert.equal(n.add, 0.04);
});

test("a put-back that stopped partway: only what didn't open and the wallet still holds; waits end", () => {
  const r = { landed: 0, plan: [{ sol: 0.597, coin: 0, at: "a" }, { sol: 0.398, coin: 0, at: "b" }], put: { sol: 1, coin: 0 }, wallet: { sol: 1.3, token: 100 } };
  assert.ok(Math.abs(putBackLeft(r, { sol: 1.3 - 0.597 - RENT, token: 100 }, ["a"]).sol - 0.4) < 1e-4);
  assert.equal(putBackLeft(r, { sol: 0.2, token: 100 }, ["a", "b"]), null, "both opened: nothing left, whatever the answers said");
  assert.ok(putBackLeft(r, { sol: 0.3, token: 100 }, ["a"]).sol < 0.06, "never more than the wallet can still hold of it");
  const c = { plan: [{ sol: 0, coin: 4e6 }, { sol: 0, coin: 5e6 }], put: { sol: 0, coin: 9.05e6 }, wallet: { sol: 1, token: 1e7 } };
  assert.ok(putBackLeft(c, { sol: 0.9, token: 0 }, ["a"]).coin > 5e6, "a token balance that reads 0 is a failed read: the planned amount");
  // two positions opened by hand meanwhile: not the plan's; without addresses, at most one more than was seen landing
  assert.ok(Math.abs(putBackLeft({ ...r, landed: 1 }, { sol: 1.3 - 0.597 - RENT, token: 100 }, ["a", "x", "y"]).sol - 0.4) < 1e-4);
  const old = { landed: 0, plan: [1, 1, 1].map((sol) => ({ sol, coin: 0 })), put: { sol: 3.02, coin: 0 }, wallet: { sol: 5, token: 0 } };
  assert.ok(Math.abs(putBackLeft(old, { sol: 5 - 1 - RENT, token: 0 }, ["x", "y", "z"]).sol - 2.01) < 0.02);
  let st = null; const waits = [];
  for (let i = 0; i < 6; i++) { st = putBackFailed(st, 0); waits.push(st.until / 60_000); }
  assert.deepEqual(waits, [1, 2, 4, 8, 15, 15]);
  assert.equal(putBackWaits(st, 0), true); assert.equal(putBackWaits(st, 16 * 60_000), false);
  assert.equal(putBackWaits(st, -3_600_000), false, "further ahead than any wait: the clock was changed");
  const h = { wallet: 0.1, at: 0.5 }; assert.equal(shortHolds(h, { sol: 0.1 }, 1), true); assert.equal(shortHolds(h, { sol: 0.2 }, 1), false); assert.equal(shortHolds(h, null, 31 * 60_000), false);
});

test("price above a SOL-only shape is a wall waiting, not a shape price left with coin in it", () => {
  const geo = (active) => shapeGeometry({ lowerBinId: 0, upperBinId: 50 }, active, { bin: 51, lo: 0, hi: 50, gap: 1 });
  const sol = { amountX: 0, amountY: 2 };
  assert.equal(wallAbove(sol, geo(54), 0.001), true);
  assert.equal(wallAbove(sol, geo(51), 0.001), false, "not out");
  assert.equal(wallAbove(sol, geo(-5), 0.001), false, "price fell through it");
  assert.equal(wallAbove({ amountX: 1000, amountY: 2 }, geo(54), 0.001), false, "holds coin");
});

// ---- the real keeper against a mock site with a real ledger (test/keeper-mock.mjs) ----
const times = (log, re) => (log.match(re) || []).length;
const coinOnly = [{ lo: 120, hi: 150, x: 2500, y: 0 }, { lo: 151, hi: 180, x: 2500, y: 0 }];

test("real keeper, 2 coin-only positions to 5: short wallets send nothing and say it once; 0.20 SOL re-morphs", async () => {
  for (const sol of [0.02, 0.05, 0.12]) {
    const r = await runKeeper({ sol, positions: coinOnly, opens: 5, ms: 7000 });
    assert.deepEqual(r.sent, [], `${sol}: nothing sent\n${r.log}`);
    assert.ok(r.rebalance.length >= 1, r.log); assert.equal(r.pool.n, 2);
    assert.equal(times(r.log, /Add about 0\.\d\d SOL to your wallet/g), 1, r.log);
  }
  const ok = await runKeeper({ sol: 0.2, positions: coinOnly, opens: 5 });
  assert.deepEqual(ok.sent.slice(0, 7), ["withdraw", "withdraw", "open", "open", "open", "open", "open"], ok.log);
  assert.doesNotMatch(ok.log, /Add about/);
});

test("real keeper: when fewer positions fit, it re-morphs into those instead of waiting", async () => {
  const r = await runKeeper({ sol: 0.03, positions: coinOnly, settings: { baseHalfWidth: 40 }, ms: 4000 });
  assert.equal(r.rebalance[0].legs.length, 5); assert.equal(r.rebalance[0].opens, 3);
  assert.deepEqual(r.sent.slice(0, 4), ["withdraw", "withdraw", "open", "open"], r.log); assert.equal(r.pool.n, 2);
  assert.match(r.log, /trying fewer positions next round/);
});

const five = (x, y, c) => [[-80, -49, 0, 0.4], [-48, -17, 0, 0.4], [-16, 16, 0.2, 0.2], [17, 48, 0.4, 0], [49, 80, 0.4, 0]].map(([a, b, cx, cy]) => ({ lo: c + a, hi: c + b, x: x * cx, y: y * cy }));
test("real keeper: a re-morph stopped after its withdraws goes back in even when slightly short: a little less SOL, not a wait", async () => {
  for (const sol of [0.12, 0.2]) {
    // the 2nd open is refused once: 1 position is open, about 12 SOL and 2M coin wait in the wallet, 4 more rents are due
    const r = await runKeeper({ sol, price: 1e-6, positions: five(2e6, 20, -60), factor: 1.05, state: { lastVolFactor: 1.25, remorph: {} }, settings: { baseHalfWidth: 80 }, send: (k, i) => (i === 6 ? "reject" : null), ms: 8000 });
    assert.equal(r.pool.n, 5, r.log); assert.ok(r.pool.sol > 19.9 && r.pool.coin > 1.98e6, JSON.stringify(r.pool));
    assert.equal(r.state.restore, null); assert.doesNotMatch(r.log, /Add about/);
    assert.ok(r.w.sol + r.pool.sol + 5 * RENT > 20 + sol + 5 * RENT - 0.001, "nothing lost but fees");
  }
});

test("real keeper: funds that can't go back wait on their own; ordinary re-morphs go on, and nothing is forgotten", async () => {
  // the coin going back would need 5 positions; the SOL-only re-morph that price forces only replaces the one it closes
  const r = await runKeeper({ sol: 0.01, token: 2e6, price: 1e-6, positions: [{ lo: 0, hi: 60, x: 0, y: 1 }], state: { restore: { sol: 0, coin: 2e6 }, baseVersion: 2, baseLegs: [Y(-60, -1), X(1, 60, 0.3), X(61, 120, 0.3), X(121, 180, 0.4)] }, ms: 8000 });
  assert.match(r.log, /safe in your wallet but can't go back into the pool yet/); assert.doesNotMatch(r.log, /nothing was withdrawn/);
  assert.equal(times(r.log, /Add about/g), 1, r.log);
  assert.ok(r.sent.includes("open"), r.log); assert.equal(r.pool.n, 1); assert.ok(r.pool.sol > 0.98);
  assert.deepEqual([r.state.restore.coin, r.w.token], [2e6, 2e6], "still remembered, still in the wallet");
});

test("real keeper: an empty pool is put back within what the wallet can pay, and a failed try backs off", async () => {
  const legs = [Y(-60, -31, 0.4), Y(-30, -11, 0.3), Y(-10, -1, 0.3)];
  const r = await runKeeper({ sol: 1.05, state: { legs, sol: 1, coin: 0 }, send: (k, i) => (i === 0 ? "reject" : null), ms: 6000 });
  assert.match(r.log, /tries again in 1 min/); assert.equal(r.build[0].legs.length, 1);
  assert.deepEqual(r.sent, ["open failed", "open"], r.log); assert.ok(r.pool.sol > 0.96 && r.w.sol > 0.005, JSON.stringify(r.pool));
  const none = await runKeeper({ sol: 0.09, token: 5000, state: { legs: [X(1, 60), X(61, 120)], sol: 0, coin: 5000 } });
  assert.deepEqual(none.sent, []); assert.equal(times(none.log, /Add about/g), 1);
});

test("real keeper: a put-back whose open landed but wasn't answered, or that crashed partway, puts back exactly the rest", async () => {
  const legs = [Y(-60, -31, 0.4), Y(-30, -11, 0.3), Y(-10, -1, 0.3)];
  for (const how of ["502", "crash", "reject"]) for (const at of [0, 1]) {
    // 5 SOL in the wallet, 3 of them the pool's: neither forgotten nor taken from the other 2
    const r = await runKeeper({ sol: 5, state: { legs, sol: 3, coin: 0 }, send: (k, i) => (i === at ? how : null), ms: 9000 });
    assert.ok(r.pool.sol > 2.95 && r.pool.sol < 3.001, `${how} at open ${at + 1}: ${r.pool.sol} SOL in the pool\n${r.log}`);
    assert.ok(Math.abs(r.w.sol + r.pool.sol + r.pool.n * RENT - 5) < 0.002);
    assert.ok(!r.state.restore?.sol, JSON.stringify(r.state.restore));
    // the Truth Card's first reading counts each SOL once: in the pool or waiting, never both
    const card = Number(/tracking from now\. ([\d.]+) SOL/.exec(r.log)?.[1]); assert.ok(card > 2.94 && card < 3.01, `${how} ${at}: the card starts at ${card}`);
  }
  // two positions opened by hand while the 2nd open is refused: the plan's other two still go in
  const hand = await runKeeper({ sol: 5, state: { legs, sol: 3, coin: 0 }, send: (k, i, w) => { if (i !== 1) return null; w.pos.push({ lo: 0, hi: 9, x: 0, y: 0.1, address: "hand1" }, { lo: 10, hi: 19, x: 0, y: 0.1, address: "hand2" }); return "reject"; }, ms: 9000 });
  assert.ok(hand.pool.sol > 3.13 && hand.pool.sol < 3.21, `${hand.pool.sol}\n${hand.log}`);
});

test("real keeper: money a new re-morph pulled goes back at once, not after an older back-off", async () => {
  // an old put-back failed 5 times and waits 15 min; then a forced re-morph stops after its withdraw
  const state = { restore: { sol: 0.2, coin: 0 }, putBack: { fails: 5, until: Date.now() + 14 * 60_000 }, baseVersion: 2, baseLegs: [Y(-60, -31, 0.5), Y(-30, -1, 0.5)] };
  const r = await runKeeper({ sol: 1, positions: [{ lo: 0, hi: 30, x: 0, y: 1 }, { lo: 31, hi: 60, x: 0, y: 1 }], state, send: (k, i) => (i === 3 ? "reject" : null), ms: 6000 });
  assert.ok(r.sent.indexOf("open failed") > 0, r.log);
  assert.ok(r.pool.sol > 2.15 && r.pool.n === 2, `${JSON.stringify(r.pool)}\n${r.log}`); assert.equal(r.state.restore, null);
});

test("real keeper: an empty restore note is dropped, so idle SOL is swept again", async () => {
  const state = { restore: { sol: 0, coin: 0, why: "ladder" }, baseVersion: 2, baseLegs: [Y(-60, -31, 0.5), Y(-30, -1, 0.5)] };
  const r = await runKeeper({ sol: 3, positions: [{ lo: 40, hi: 69, x: 0, y: 1 }, { lo: 70, hi: 100, x: 0, y: 1 }], state, settings: { walletSolReserve: 1, optionalRemorphHours: 0, remorph: { outMinutes: 0, minMinutes: 0, payback: 0 } }, ms: 4000 });
  assert.equal(r.state.restore, null); assert.ok(r.pool.sol > 3.9, `${JSON.stringify(r.pool)}\n${r.log}`);
});

test("real keeper: a coin balance that reads 0 is tried again; five in a row and the coin counts as gone, said once", async () => {
  const base = { sol: 1, price: 1e-6, positions: [{ lo: 70, hi: 100, x: 0, y: 1 }, { lo: 101, hi: 130, x: 1e6, y: 0 }], state: { restore: { sol: 0, coin: 2e6 }, baseVersion: 2, baseLegs: [Y(-30, 0), X(1, 30)] }, ms: 8000 };
  const r = await runKeeper({ ...base, token: 2e6, reads: (t, n) => (n < 3 ? 0 : t) });
  assert.ok(r.pool.coin > 2.9e6, `${JSON.stringify(r.pool)}\n${r.log}`); assert.equal(r.state.restore, null); assert.doesNotMatch(r.log, /is gone/);
  // reads the site says it couldn't make never count toward "gone", however many
  const down = await runKeeper({ ...base, token: 2e6, reads: (t, n) => (n < 8 ? null : t), ms: 15000 });
  assert.ok(down.pool.coin > 2.9e6, `${JSON.stringify(down.pool)}\n${down.log}`); assert.equal(down.state.restore, null); assert.doesNotMatch(down.log, /is gone/);
  const gone = await runKeeper({ ...base, token: 0 });
  assert.equal(times(gone.log, /2,000,000 coin waiting to go back into the pool is gone/g), 1, gone.log); assert.equal(gone.state.restore, null); assert.equal(gone.pool.coin, 1e6);
});

test("real keeper: the owner's settings (SOL-only wall, 1.0 SOL reserve, creator fees \"add\" at 80%): follows price up, nothing held", async () => {
  // creator fees above the add's threshold, and no reachable RPC: the add backs off, the wall itself goes on as always
  const settings = ({ port }) => ({ walletSolReserve: 1, creatorFeesToPool: true, creatorFeesPct: 80, topUpAtSol: 0.05, rpc: `http://127.0.0.1:${port}/rpc`, policy: { mode: "coin", solBelow: true, reoffer: true, creatorFeeMode: "add" } });
  const r = await runKeeper({ sol: 1.05, waiting: 0.1, positions: [[-40, 7], [8, 30], [31, 40]].map(([lo, hi]) => ({ lo, hi, x: 0, y: 1 })), state: { sbWall: { bin: 41, price: 0.0005 } }, settings, ms: 6000 });
  assert.match(r.log, /Creator fees into the wall .* on\./); assert.match(r.log, /80% of what's claimed goes into the pool/);
  assert.equal(r.sent[0], "claim"); assert.ok(r.sent.includes("withdraw") && r.sent.includes("open"), r.log); assert.ok(!r.sent.some((k) => /failed/.test(k)));
  assert.equal(r.pool.coin, 0); assert.ok(Math.abs(r.pool.sol - (3 + 0.1 * 0.98 * 0.8) * 0.995) < 0.02, JSON.stringify(r.pool));
  assert.ok(Math.abs(r.state.cfKept - (0.1 - 0.0784)) < 1e-6, `the 20% (and the margin) stays the owner's: ${r.state.cfKept}\n${r.log}`);
  assert.doesNotMatch(r.log, /Add about|fewer positions|less goes in/); assert.ok(!r.state.solShort && !r.state.restoreHold && !r.state.restore);
});

test("real keeper: price just above a SOL wall says it's working and when it moves, not an alarm each minute", async () => {
  const r = await runKeeper({ sol: 1, positions: [{ lo: 40, hi: 97, x: 0, y: 2 }], settings: { remorph: { outMinutes: 15 } }, state: { lastRemorphAt: Date.now(), remorph: { lastAt: Date.now(), anchor: { bin: 98, lo: 40, hi: 97, gap: 1 } } } });
  assert.equal(times(r.log, /Working normally: price is 3 bins above your SOL.*in about 15 min/g), 1, r.log);
  assert.doesNotMatch(r.log, /Out of range|Range Rescue is|Re-morph skipped/);
  assert.deepEqual(r.sent, []);
});
