// A keeper closed or crashed in the middle of moving liquidity finds the money again (keeper-src/midbatch.mjs).
// The real keeper against a mock site with a real ledger (test/keeper-mock.mjs), killed at every transaction in turn.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runKeeper } from "./keeper-mock.mjs";
import { cameOut, readable, seenLanded, settles, startBatch, withdrawn } from "../keeper-src/midbatch.mjs";

const Y = (a, b, w = 0.5) => ({ fromOffset: a, toOffset: b, xValueShare: 0, yValueShare: w }), X = (a, b, w = 0.5) => ({ fromOffset: a, toOffset: b, xValueShare: w, yValueShare: 0 });
const base = { baseVersion: 2, baseLegs: [Y(-60, -31, 0.4), Y(-30, -1, 0.6), X(1, 60, 1)] };
// 4 SOL + 3M coin in 2 positions, price out of range: one re-morph is 2 withdraws + 3 opens. The wallet's own 3 SOL and 5M coin stay the owner's.
const start = { sol: 3, token: 5e6, price: 1e-6, positions: [{ lo: 20, hi: 50, x: 0, y: 4 }, { lo: 51, hi: 80, x: 3e6, y: 0 }], state: { ...base }, ms: 9000 };
const all = (list) => Promise.all(list.map((f) => f()));
// (rent: positions more than before; their refundable deposit comes out of what is moved to the 2% pool, or comes back into it)
const whole = (r, what, sol = 4, coin = 3e6, rent = 0) => {
  assert.ok(r.pool.sol > sol * 0.985 - 0.005 - rent * 0.0575 && r.pool.sol < sol + 0.13 + rent * 0.0575, `${what}: ${r.pool.sol} SOL in the pool, not ${sol}\n${r.log}`);
  assert.ok(r.pool.coin > coin * 0.985 && r.pool.coin <= coin * 1.001, `${what}: ${r.pool.coin} coin in the pool, not ${coin}\n${r.log}`);
  assert.doesNotMatch(r.log, /Problem:.*(undefined|not a function|not defined|null)/, what);
  assert.ok(!r.state.mid && !r.state.restore, `${what}: settled ${JSON.stringify([r.state.mid, r.state.restore])}`);
};

for (const how of ["crash", "die"]) test(`a re-morph cut off at any transaction (${how === "crash" ? "it landed" : "it was never sent"}): all of the pool's money goes back, none of the owner's`, async () => {
  await all([0, 1, 2, 3, 4].map((at) => async () => {
    const r = await runKeeper({ ...start, send: (k, i) => (i === at ? how : null) });
    whole(r, `${how} at transaction ${at + 1}`);
    const card = Number(r.state.truthCard?.valueSol);
    if (Number.isFinite(card)) assert.ok(card > 6.8 && card < 7.15, `the card counts each SOL once: ${card}`);
  }));
});

test("the owner's money that arrives or leaves while the keeper is off is never taken, and doesn't hide the pool's", async () => {
  await all([
    async () => { const r = await runKeeper({ ...start, send: (k, i) => (i === 1 ? "crash" : null), downtime: 120, onDown: (w) => { w.sol += 20; w.token += 50e6; } }); whole(r, "20 SOL + 50M coin sent in"); assert.ok(r.w.sol > 22.5 && r.w.token > 54.9e6, `${r.w.sol} ${r.w.token}`); },
    async () => { const r = await runKeeper({ ...start, send: (k, i) => (i === 1 ? "crash" : null), downtime: 120, onDown: (w) => { w.sol -= 6; } }); assert.ok(r.pool.sol > 0.5 && r.w.sol > 0 && !r.state.mid && !r.state.restore, `6 SOL taken out: what's left goes in\n${r.log}`); },
    // two opens landed before it was cut off: only the third's share goes back
    async () => { const r = await runKeeper({ ...start, send: (k, i) => (i === 3 ? "crash" : null), downtime: 120, onDown: (w) => { w.sol += 20; w.token += 50e6; } }); whole(r, "cut off with two opens in"); },
    // cut off before a withdraw landed: what is still in the pool can't be in the wallet
    ...[["die", 0], ["crash", 0], ["die", 1]].map(([how, at]) => async () => { const r = await runKeeper({ ...start, send: (k, i) => (i === at ? how : null), downtime: 120, onDown: (w) => { w.sol += 20; w.token += 50e6; } }); whole(r, `${how} at ${at + 1}, 20 SOL + 50M coin sent in`); if (how === "die" && at === 0) assert.ok(r.pool.sol < 4.01 && r.pool.coin <= 3e6 + 1, `${r.pool.sol} ${r.pool.coin}`); }),
    // the same with a creator-fee claim first that never went out: the fees are counted once, when they are really claimed
    async () => { const truth = { startAt: Date.now() - 1e6, startPrice: 1e-6, baseSol: 4, baseCoin: 3e6, addedSol: 0, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0, networkFeesSol: 0, holdBasis: "mix", hbSol: 4, hbCoin: 3e6 };
      const r = await runKeeper({ ...start, waiting: 0.5, settings: { creatorFeesToPool: true, topUpAtSol: 0.05 }, state: { ...base, truth }, send: (k, i) => (i === 0 ? "die" : null), downtime: 120, onDown: (w) => { w.sol += 20; w.token += 50e6; } });
      assert.ok(r.pool.sol > 4.4 && r.pool.sol < 4.5 && Math.abs(r.state.truth.creatorFeesSol - 0.49) < 0.002, `${r.pool.sol} ${r.state.truth.creatorFeesSol}\n${r.log}`); },
  ]);
});

test("a transaction whose answer was lost and lands later is waited for: nothing goes in twice, nothing is forgotten", async () => {
  await all(["late", "502", "failed", "reject"].flatMap((how) => [0, 1, 2, 4].map((at) => async () => {
    const r = await runKeeper({ ...start, send: (k, i) => (i === at ? how : null), ms: 13000 });
    if (how === "failed" && at === 0 || how === "reject" && at === 0) { assert.ok(r.w.sol > 2.8 && r.w.token >= 5e6 - 1, r.log); assert.ok(!r.state.mid); return; } // (nothing moved; it backs off)
    whole(r, `${how} at ${at + 1}`);
  })));
});

test("a wallet whose coin side can't be read before the batch: nothing is sent until it can be", async () => {
  await all([async () => whole(await runKeeper({ ...start, reads: (t, n) => (n < 4 ? null : t) }), "unread at first"),
    async () => { const r = await runKeeper({ ...start, reads: (t, n) => (n === 0 ? null : t), send: (k, i) => (i === 0 ? "failed" : null) }); assert.ok(r.w.token >= 5e6 - 1 && !r.state.restore && !r.state.mid, r.log); }]);
});

test("fee split: the owner's and the treasury's part of the LP fees never goes into the pool, and what's owed is booked once", async () => {
  // 0.4 SOL of LP fees, half back in
  const positions = [{ lo: 20, hi: 50, x: 0, y: 4, fy: 0.4 }, { lo: 51, hi: 80, x: 3e6, y: 0 }], settings = { feeSplit: { pool: 0.5, owner: 0.4, treasury: 0.1, treasuryWallet: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX" } };
  await all([[null, 0], ...["crash", "die"].flatMap((how) => [0, 1, 2, 4].map((at) => [how, at]))].map(([how, at]) => async () => {
    const r = await runKeeper({ ...start, positions, settings, send: (k, i) => (i === at ? how : null), ms: 11000 }), what = `${how} at ${at + 1}`;
    assert.ok(r.pool.sol > 4.2 * 0.985 - 0.005 && r.pool.sol < 4.2 + 0.1, `${what}: ${r.pool.sol} SOL in the pool, not 4.2\n${r.log}`);
    assert.ok(Math.abs(r.state.split.owedSol - 0.04) < 1e-6 && Math.abs(r.state.split.toOwner - 0.16) < 1e-6, `${what}: ${JSON.stringify(r.state.split)}\n${r.log}`);
  }));
});

test("creator fees claimed by a cut-off re-morph go into the pool and count as put in on the Truth Card", async () => {
  const settings = { creatorFeesToPool: true, topUpAtSol: 0.05 }, truth = { startAt: Date.now() - 1e6, startPrice: 1e-6, baseSol: 4, baseCoin: 3e6, addedSol: 0, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: 0, compounds: 0, compoundedSol: 0, networkFeesSol: 0, holdBasis: "mix", hbSol: 4, hbCoin: 3e6 };
  await all(["crash", "die"].flatMap((how) => [0, 2, 4].map((at) => async () => {
    const r = await runKeeper({ ...start, waiting: 0.5, settings, state: { ...base, truth }, send: (k, i) => (i === at ? how : null) });
    whole(r, `${how} at ${at + 1}`, 4.49);
    assert.ok(Math.abs(r.state.truth.creatorFeesSol - 0.49) < 0.002, `${how} at ${at + 1}: ${r.state.truth.creatorFeesSol} of creator fees counted\n${r.log}`);
    assert.equal(r.state.truth.addedSol, 0);
  })));
});

test("a stopped step while the wallet can't be read: noted, and put back once it can be", async () => {
  // reads: 1 before the batch, then none for a while
  const r = await runKeeper({ ...start, send: (k, i) => (i === 2 ? "reject" : null), reads: (t, n) => (n >= 1 && n < 5 ? null : t), ms: 12000 });
  assert.match(r.log, /can't be read right now/); whole(r, "unreadable wallet");
});

test("a put-back that is itself cut off is not put in twice", async () => {
  const state = { ...base, restore: { sol: 1, coin: 1e6 } }; // 1 SOL + 1M of the wallet's are the pool's
  await all([0, 1, 2, 3, 4].map((at) => async () => whole(await runKeeper({ ...start, state, send: (k, i) => (i === at ? "crash" : null) }), `cut off at ${at + 1}`, 5, 4e6)));
});

test("SOL-only wall: the coin that came out stays in the wallet, counted, and the SOL goes back", async () => {
  const settings = { policy: { mode: "coin", solBelow: true, reoffer: true } };
  await all(["crash", "die"].flatMap((how) => [0, 1, 2, 3].map((at) => async () => {
    const r = await runKeeper({ ...start, settings, send: (k, i) => (i === at ? how : null) });
    assert.ok(r.pool.sol > 3.93 && r.pool.sol < 4.13, `${how} at ${at + 1}: ${r.pool.sol}\n${r.log}`); assert.equal(r.pool.coin, 0); assert.ok(!r.state.mid && !r.state.restore);
    const L = r.state.solBelow; assert.ok(Math.abs(L.coin + L.parked - 3e6) < 1e4, `${how} at ${at + 1}: ${JSON.stringify(L)}`);
  })));
});

// the 2% pool: 1 SOL + 1M coin there, its bands 40 bins behind price
const two = ({ bp }) => ({ backstopPool: { enabled: true, pool: bp }, swarm: { enabled: true, jarvis: false }, feeLadder: { enabled: false }, optionalRemorphHours: 0, remorph: { outMinutes: 0, minMinutes: 0, payback: 0 }, pumpGuard: false });
const bpStart = { ...start, positions: [{ lo: 70, hi: 100, x: 0, y: 4 }, { lo: 101, hi: 130, x: 3e6, y: 0 }], bp: [{ lo: 0, hi: 60, x: 1e6, y: 1 }], settings: two, state: { ...base, bpMigrated: true, bpCenter: 60 } };
test("the 2% pool: a re-centre cut off or refused partway loses nothing", async () => {
  await all([["crash", 0], ["crash", 1], ["crash", 2], ["die", 1], ["reject", 1], ["reject", 2], [null, 0]].map(([how, at]) => async () => {
    const r = await runKeeper({ ...bpStart, send: (k, i) => (i === at ? how : null) });
    assert.match(r.log, /Re-centring the Backstop pool/); whole(r, `${how} at ${at + 1}`, 5, 4e6);
  }));
  // refused, and the wallet can't be read right after: nothing else moves money until it can be
  const u = await runKeeper({ ...bpStart, positions: start.positions, send: (k, i) => (i === 1 ? "failed" : null), reads: (t, n) => (n === 1 ? null : t), ms: 12000 });
  whole(u, "wallet unread after a refusal", 5, 4e6);
});

const ladder = (a) => ({ ...two(a), feeLadder: { enabled: true, everyMinutes: 60 } });
test("Fee Ladder: a move into or out of the 2% pool that is cut off or refused partway loses nothing and takes nothing", async () => {
  // up: the 2% pool is empty; the re-morph (2 withdraws, some opens) holds part back, then it is opened there
  const up = (how, at) => async () => {
    const r = await runKeeper({ ...bpStart, bp: [], positions: start.positions, settings: ladder, send: (k, i) => (i === at ? how : null), ms: 12000 });
    assert.match(r.log, /Adding [\d.]+ SOL .* to the 2% pool/); whole(r, `up, ${how} at ${at + 1}`, 4, 3e6, 1);
  };
  // down: most of it sits in the 2% pool
  const down = (how, at) => async () => {
    const r = await runKeeper({ ...bpStart, positions: [{ lo: 70, hi: 100, x: 0, y: 1 }, { lo: 101, hi: 130, x: 5e5, y: 0 }], bp: [{ lo: 40, hi: 160, x: 3e6, y: 4 }], state: { ...bpStart.state, bpCenter: 100 }, settings: ladder, send: (k, i) => (i === at ? how : null), ms: 12000 });
    assert.match(r.log, /back to the main pool/); whole(r, `down, ${how} at ${at + 1}`, 5, 3.5e6);
  };
  // the owner sends money in while the keeper is off, cut off while the 2% pool is being opened
  await all([4, 5, 6, 7].map((at) => async () => whole(await runKeeper({ ...bpStart, bp: [], positions: start.positions, settings: ladder, send: (k, i) => (i === at ? "crash" : null), downtime: 120, onDown: (w) => { w.sol += 20; w.token += 50e6; }, ms: 13000 }), `up, a deposit at ${at + 1}`, 4, 3e6, 1)));
  await all([up(null, 0), ...[1, 3, 4, 5, 6, 7].map((n) => up("crash", n)), up("reject", 5), up("reject", 6), up("late", 5), up("late", 6), up("failed", 6)]);
  await all([down(null, 0), down("crash", 0), down("crash", 1), down("crash", 2), down("die", 1), down("reject", 1), down("reject", 2)]);
});

test("the Backstop's first move into its own pool, cut off at any point: nothing lost, and what is in there is followed", async () => {
  await all([[null, 0], ...[0, 1, 2, 3, 4, 5, 6].map((n) => ["crash", n]), ["reject", 5], ["late", 5]].map(([how, at]) => async () => {
    const r = await runKeeper({ ...start, bp: [], settings: two, state: { ...base }, send: (k, i) => (i === at ? how : null), ms: 13000 });
    whole(r, `move, ${how} at ${at + 1}`, 4, 3e6, 1); if (r.bp.n) assert.ok(r.state.bpMigrated, `${how} at ${at + 1}: positions in the 2% pool are followed`);
  }));
});

test("settling that fails halfway changes nothing and keeps the note; a damaged note never stops the keeper", async () => {
  const edit = (f) => (w, d) => { const p = join(d, "state.json"), s = JSON.parse(readFileSync(p, "utf8")); f(s); writeFileSync(p, JSON.stringify(s)); };
  await all([
    async () => { const r = await runKeeper({ ...start, settings: { feeSplit: { pool: 0.5, owner: 0.5 } }, send: (k, i) => (i === 1 ? "crash" : null), onDown: edit((s) => { s.truth = "damaged"; }) }); assert.match(r.log, /Problem:/); assert.equal(r.state.mid?.kinds?.length, 5); assert.ok(!r.state.restore); },
    async () => { const r = await runKeeper({ ...start, state: { ...base, mid: { said: true } } }); assert.match(r.log, /damaged/); whole(r, "damaged note"); },
  ]);
});

test("killed while saving: a half-written file never costs the keeper its memory", async () => {
  const f = (d, x) => join(d, `state.json${x}`), half = (d, x, from) => writeFileSync(f(d, x), readFileSync(f(d, from), "utf8").slice(0, 200));
  await all([
    async () => whole(await runKeeper({ ...start, send: (k, i) => (i === 1 ? "crash" : null), onDown: (w, d) => half(d, ".new", "") }), "the new file is half written"),
    async () => whole(await runKeeper({ ...start, send: (k, i) => (i === 1 ? "crash" : null), onDown: (w, d) => { copyFileSync(f(d, ""), f(d, ".new")); half(d, "", ".new"); } }), "the old file is half written"),
  ]);
});

const M = (o = {}) => ({ ...startBatch({ pool: "main", before: { sol: 3, token: 5e6 }, was: [{ address: "a", amountX: 0, amountY: 4, feeX: 0, feeY: 0 }, { address: "b", amountX: 3e6, amountY: 0, feeX: 0, feeY: 0 }], kinds: ["withdraw", "withdraw", "open", "open"], opened: [{ position: "x", amountX: 0, amountY: 4 }, { position: "y", amountX: 3e6, amountY: 0 }], out: { sol: 4, coin: 3e6 }, sent: null, back: null, price: 1e-6 }, 0), ...o });
test("what came out: the wallet's gain, within what the batch can have left there", () => {
  const got = (m, sol, token) => cameOut(m, { sol, token });
  assert.deepEqual(got(M(), 3, 5e6), { sol: 0, coin: 0, feesIn: 0 }, "nothing sent");
  assert.deepEqual([got(M({ landed: 2 }), 7, 8e6).sol, got(M({ landed: 2 }), 7, 8e6).coin], [4, 3e6]);
  const big = got(M({ landed: 2 }), 107, 108e6); assert.ok(big.sol < 4.14 && big.coin < 3.02e6, "a deposit meanwhile isn't the pool's");
  const o1 = got(M({ landed: 3 }), 103, 108e6); assert.ok(o1.sol < 0.1 && o1.coin < 3.02e6, "the SOL open is in");
  // a trade right before the withdraw turned 2 SOL into 2M coin
  assert.deepEqual([got(M({ landed: 2 }), 5, 10e6).sol, got(M({ landed: 2 }), 5, 10e6).coin], [2, 5e6]);
  // part of a put-back is in: only the rest goes back
  const back = M({ landed: 3, sent: { sol: 5, coin: 0 }, back: { sol: 5, coin: 0 }, opened: [{ position: "x", amountX: 0, amountY: 8 }, { position: "y", amountX: 3e6, amountY: 1 }] });
  assert.ok(Math.abs(got(back, 3 + 4 - 8, 8e6).sol - 1) < 1e-9);
});
test("a transaction the keeper never saw land counts once the pool shows it; nothing is settled while one can still land", () => {
  assert.equal(seenLanded(M(), ["b"]).landed, 1); assert.equal(seenLanded(M(), ["a", "b"]).landed, 0);
  assert.equal(seenLanded(M({ landed: 2 }), ["x"]).landed, 3); assert.equal(seenLanded(M({ landed: 2 }), []).landed, 2);
  assert.equal(settles(M({ landed: 2 }), 60_000), false); assert.equal(settles(M({ landed: 2 }), 91_000), true);
  assert.equal(settles(M({ landed: 4 }), 1), true);
  assert.equal(readable({ sol: 1, token: 0, tokenUnread: true }), false); assert.equal(readable({ sol: 0, token: 0 }), true);
});
test("only what left the pool can be in the wallet", () => {
  const A = { address: "a", amountX: 0, amountY: 4, feeX: 0, feeY: 0 }, B = { address: "b", amountX: 3e6, amountY: 0, feeX: 0, feeY: 0 }, out = (m, there) => withdrawn(m, there).out;
  assert.deepEqual(out(M(), [A, B]), { sol: 0, coin: 0 }); assert.deepEqual(out(M(), [B]), { sol: 4, coin: 0 }); assert.deepEqual(out(M({ landed: 2 }), []), { sol: 4, coin: 3e6 });
  assert.deepEqual(out(M(), [{ ...A, amountX: 2.1e6, amountY: 2 }, B]), { sol: 0, coin: 0 }, "a trade isn't a withdraw");
  assert.deepEqual(out(M(), [{ ...A, amountY: 1 }, B]), { sol: 3, coin: 0 }, "partly emptied");
  assert.deepEqual(out(M({ landed: 1 }), [A, B]), { sol: 4, coin: 0 }, "it was seen landing: a late reading doesn't hide it");
});
test("several withdraws for one position: only what is really gone counts, with its own fees", () => {
  const p = (address) => ({ address, amountX: 0, amountY: 2, feeX: 0, feeY: 0.2 }), m = { ...startBatch({ pool: "main", before: { sol: 3, token: 0 }, was: [p("a"), p("b")], kinds: ["withdraw", "withdraw", "withdraw", "withdraw", "open"], opened: [], out: { sol: 4.4, coin: 0 }, feeKeep: 0.5, price: 1 }, 0) };
  const a = withdrawn({ ...m, landed: 2 }, [p("b")]); assert.ok(Math.abs(a.out.sol - 2.2) < 1e-9 && Math.abs(a.keep.sol - 0.1) < 1e-9 && a.gone === 1);
  const all4 = withdrawn({ ...m, landed: 4 }, [p("b")]); assert.equal(all4.out.sol, 4.4); assert.equal(all4.gone, 2);
});
