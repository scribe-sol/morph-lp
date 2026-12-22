// Re-morph dust: what a reopen leaves in the wallet (netlify/lib/rebalance.mjs `keep`, a hair under 100%) is returned as
// `leftover`, counted on the Truth Card, put back on the next re-morph as pool money (never new money), capped by what the
// wallet really holds, and never burned by Last Stand. Offline: a mock pool answers like the Meteora SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import BN from "bn.js";
import { Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { buildRebalance } from "../netlify/lib/rebalance.mjs";
import { dustOf, leftoverSide, clampLeftover, leftoverCap, buildLeftover, addDust, subDust, reconcileDust, dustRedeposit, gasFloor, sweepableSol, ownCoin, inWallet, remorphFunds } from "../keeper-src/dust.mjs";
import { burnableCoin, sizeLS, initLS, lsDefaults } from "../keeper-src/laststand.mjs";
import { initTruth, truthAdd, truthCard } from "../keeper-src/armor.mjs";

const PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const SOL = new PublicKey("So11111111111111111111111111111111111111112");
const key = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n * 31 + 1) % 256)).publicKey;

function mockPool({ activeId = 1000, price = "0.001", decX = 6, decY = 9, solIsX = false, positions = [] } = {}) {
  const pair = key(1), coin = key(2);
  const raw = (ix) => new TransactionInstruction({ programId: PROGRAM, data: Buffer.from(JSON.stringify(ix)), keys: [{ pubkey: pair, isSigner: false, isWritable: true }] });
  return {
    pubkey: pair, program: { programId: PROGRAM },
    tokenX: { publicKey: solIsX ? SOL : coin, mint: { decimals: decX } },
    tokenY: { publicKey: solIsX ? coin : SOL, mint: { decimals: decY } },
    lbPair: { reserveX: key(3), reserveY: key(4), binStep: 100, vParameters: { volatilityAccumulator: 0 }, parameters: { maxVolatilityAccumulator: 0 } },
    async refetchStates() {},
    async getPositionsByUserAndLbPair() { return { activeBin: { binId: activeId, pricePerToken: price }, userPositions: positions }; },
    async removeLiquidity({ position }) { return [new Transaction().add(raw({ w: position.toBase58() }))]; },
    async closePosition({ position }) { return new Transaction().add(raw({ c: position.publicKey.toBase58() })); },
    async getBinArrayForSwap() { return []; },
    swapQuote() { throw new Error("no swap in these tests"); },
    async initializePositionAndAddLiquidityByStrategy({ positionPubKey, totalXAmount, totalYAmount, strategy }) {
      return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        raw({ o: positionPubKey.toBase58(), x: totalXAmount.toString(), y: totalYAmount.toString(), lo: strategy.minBinId, hi: strategy.maxBinId }));
    },
  };
}
const conn = {
  async getRecentPrioritizationFees() { return []; },
  async getLatestBlockhash() { return { blockhash: key(99).toBase58(), lastValidBlockHeight: 99 }; },
  async simulateTransaction() { return { value: { err: null, unitsConsumed: 120_000 } }; },
  async getTokenAccountBalance() { return { value: { uiAmount: 1_000_000 } }; },
};
const pos = (n, lo, hi, x, y, fx = "0", fy = "0") => ({ publicKey: key(10 + n), positionData: { lowerBinId: lo, upperBinId: hi, totalXAmount: x, totalYAmount: y, feeX: fx, feeY: fy } });
const owner = key(5);
const TWO = [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
const SOLBID = [{ fromOffset: -60, toOffset: -31, xValueShare: 0, yValueShare: 0.4 }, { fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.6 }];
// 1 000 coin (6 dp) and 1 SOL (9 dp)
const HELD = [pos(0, 960, 1019, "1000000000", "1000000000")];
const posKeys = Array.from({ length: 8 }, (_, i) => key(40 + i)); // given position keys: nothing signs here (as the browser path)
const build = (pool, args) => buildRebalance({ conn, dlmm: mockPool(pool), owner, slippagePct: 2.5, noScale: true, positionKeys: posKeys, ...args });
// raw units each open asks for, read back from the mock's open instruction
const openedRaw = (r) => r.txs.filter((_, i) => r.kinds[i] === "open").map((t) => JSON.parse(Buffer.from(t.instructions[t.instructions.length - 1].data).toString()))
  .reduce((a, o) => ({ x: a.x + BigInt(o.x), y: a.y + BigInt(o.y) }), { x: 0n, y: 0n });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

// ---- buildRebalance: leftover ----

test("leftover: the 0.5% the reopen keeps back, in raw units, with what went in adding up to the whole", async () => {
  const r = await build({ positions: HELD }, { legs: TWO });
  const o = openedRaw(r);
  assert.equal(r.leftover.decX, 6); assert.equal(r.leftover.decY, 9); assert.equal(r.leftover.xIsSol, false);
  assert.equal(typeof r.leftover.x, "string"); assert.equal(typeof r.leftover.y, "string");
  // opened + leftover = everything withdrawn (to the unit, give or take one for float rounding)
  assert.ok(BigInt(r.leftover.x) + o.x <= 1_000_000_000n && BigInt(r.leftover.x) + o.x >= 999_999_999n);
  assert.ok(BigInt(r.leftover.y) + o.y <= 1_000_000_000n && BigInt(r.leftover.y) + o.y >= 999_999_999n);
  const side = leftoverSide(r.leftover);
  near(side.coin, 5, 2e-6); near(side.sol, 0.005, 2e-9); // 0.5% of 1 000 coin and of 1 SOL
});

test("leftover: the default keep is unchanged (the safety margin stays), a higher keep leaves less", async () => {
  const a = await build({ positions: HELD }, { legs: TWO });
  const b = await build({ positions: HELD }, { legs: TWO, keep: 0.999 });
  assert.ok(BigInt(b.leftover.y) < BigInt(a.leftover.y));
  assert.ok(openedRaw(a).y < 1_000_000_000n, "the reopen still asks for less than everything");
});

test("leftover: a side with no leg to take it (no mix) is all leftover", async () => {
  const r = await build({ positions: HELD }, { legs: SOLBID });
  assert.equal(r.leftover.x, "1000000000"); // the coin has nowhere to go: all of it stays in the wallet
  near(leftoverSide(r.leftover).sol, 0.005, 2e-9);
});

test("leftover: holdBack's share and kept fees are not leftover; added funds are", async () => {
  const p = [pos(0, 960, 1019, "1000000000", "1000000000", "0", "100000000")]; // + 0.1 SOL of fees
  const r = await build({ positions: p }, { legs: TWO, holdBack: 0.2, feeKeep: 0.5, addY: 0.5 });
  // Y = 1 + 0.1 − 0.05 kept + 0.5 added = 1.55; 80% goes to the reopen's share, 0.5% of that is leftover
  near(leftoverSide(r.leftover).sol, 1.55 * 0.8 * 0.005, 2e-9);
  near(leftoverSide(r.leftover).coin, 1000 * 0.8 * 0.005, 2e-6);
});

test("leftover: SOL as X maps to the right side", async () => {
  const r = await build({ solIsX: true, decX: 9, decY: 6, price: "1000", positions: [pos(0, 960, 1019, "1000000000", "1000000000")] },
    { legs: [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }] });
  assert.equal(r.leftover.xIsSol, true);
  const s = leftoverSide(r.leftover);
  near(s.sol, 0.005, 2e-9); near(s.coin, 5, 2e-6);
});

test("leftoverSide / buildLeftover: missing or broken input is zero, never negative", () => {
  assert.deepEqual(leftoverSide(undefined), { sol: 0, coin: 0 });
  assert.deepEqual(leftoverSide({ x: "abc", y: "1", decX: 6, decY: 9 }), { sol: 0, coin: 0 });
  assert.deepEqual(leftoverSide({ x: "1", y: "1" }), { sol: 0, coin: 0 });
  // decimals outside 0..18 are a broken answer: a negative one would multiply the amount up
  assert.deepEqual(leftoverSide({ x: "5", y: "5", decX: -9, decY: 9 }), { sol: 0, coin: 0 });
  assert.deepEqual(leftoverSide({ x: "5", y: "5", decX: 6, decY: 40 }), { sol: 0, coin: 0 });
  const b = buildLeftover(1, 1000, [{ amountX: 995, amountY: 0 }, { amountX: 0, amountY: 0.995 }]);
  near(b.sol, 0.005); near(b.coin, 5);
  assert.deepEqual(buildLeftover(1, 0, [{ amountX: 0, amountY: 2 }]), { sol: 0, coin: 0 });
});

// ---- the server's leftover is untrusted ----

test("leftover from the server is clamped to what the batch withdrew and sent, and to what the wallet really gained", () => {
  const pool = { amountX: 1000, amountY: 1, feeX: 10, feeY: 0.01 };
  // an honest 0.5% passes untouched
  const honest = clampLeftover({ sol: 0.00505, coin: 5.05 }, leftoverCap(pool, { sol: 0, coin: 0 }));
  assert.equal(honest.clamped, false); near(honest.sol, 0.00505); near(honest.coin, 5.05);
  // a broken or hostile answer ("the whole wallet is leftover") is cut to the batch's own size
  const big = clampLeftover({ sol: 500, coin: 1e12 }, leftoverCap(pool, { sol: 0.2, coin: 0 }));
  assert.equal(big.clamped, true);
  assert.ok(big.sol <= (1.01 + 0.2) * 1.02 + 0.001 + 1e-9 && big.coin <= 1010 * 1.02 + 1 + 1e-9);
  // with the wallet read before and after: never more than it gained plus what the batch took from it
  const w = leftoverCap(pool, { sol: 0.2, coin: 0 }, { sol: 3, token: 0 }, { sol: 2.81, token: 5 }, 0.004);
  near(w.sol, 2.81 - 3 + 0.2 + 0.004 + 0.001); near(w.coin, 6);
  const lo = clampLeftover({ sol: 1, coin: 1000 }, w);
  near(lo.sol, 0.015); near(lo.coin, 6);
  // the wallet lost more than the batch explains: nothing counted (never pulls from other funds later)
  assert.equal(clampLeftover({ sol: 0.005, coin: 0 }, leftoverCap(pool, { sol: 0 }, { sol: 3, token: 0 }, { sol: 2.5, token: 0 }, 0.004)).sol, 0);
  // creator fees claimed into the batch count toward the first bound only
  assert.ok(leftoverCap({ amountY: 0 }, { sol: 0 }, null, null, 0, 1).sol > 1);
  // no cap given: nothing counted
  assert.deepEqual(clampLeftover({ sol: 1, coin: 1 }, null), { sol: 0, coin: 0, clamped: true });
});

// ---- Truth Card: dust counted in value ----

test("dust is counted in value: a re-morph that leaves 0.5% in the wallet doesn't show as a loss", () => {
  const price = 0.001, t = initTruth(null, { sol: 1, coin: 1000, price, feesTotal: 0, now: 1 });
  const before = truthCard(t, { sol: 1, coin: 1000, price, feesTotal: 0, now: 2 });
  // after the re-morph: 99.5% in the pool, 0.5% in the wallet as dust
  const st = { dust: addDust(null, { sol: 0.005, coin: 5 }) };
  const w = inWallet(st);
  const after = truthCard(t, { sol: 0.995 + w.sol, coin: 995 + w.coin, price, feesTotal: 0, now: 3, dust: dustOf(st) });
  near(after.valueSol, before.valueSol, 1e-4); near(after.vsHoldSol, before.vsHoldSol, 1e-4);
  assert.equal(after.dustSol, 0.005); assert.equal(after.dustCoin, 5);
  // without counting it (the old behaviour) the card showed a 0.5% loss
  const old = truthCard(t, { sol: 0.995, coin: 995, price, feesTotal: 0, now: 3 });
  near(old.vsHoldSol, -0.01, 1e-4);
});

test("inWallet: restore and dust are both counted, once each", () => {
  assert.deepEqual(inWallet({}), { sol: 0, coin: 0 });
  const w = inWallet({ restore: { sol: 0.3, coin: 100 }, dust: { sol: 0.02, coin: 7 } });
  near(w.sol, 0.32); near(w.coin, 107);
});

test("Truth Card breakdown: dust, market-maker coin, creator fees, and burns kept apart from the gap", () => {
  const price = 0.001, t = initTruth(null, { sol: 1, coin: 1000, price, feesTotal: 0, now: 1 });
  truthAdd(t, { sol: 0, coin: 200, creatorFees: 0.05, price });
  const args = { sol: 1.05, coin: 1200, price, feesTotal: 0, now: 2, dust: { sol: 0.001, coin: 3 } };
  const a = truthCard(t, args), b = truthCard(t, { ...args, burned: { coin: 5000, sol: 5 } });
  assert.equal(a.mmCoin, 200); assert.equal(a.cfSol, 0.05); assert.equal(a.dustSol, 0.001); assert.equal(a.dustCoin, 3);
  assert.deepEqual(a.burnedFromWallet, { coin: 0, sol: 0 });
  assert.deepEqual(b.burnedFromWallet, { coin: 5000, sol: 5 });
  assert.equal(b.vsHoldSol, a.vsHoldSol, "burns never move the gap"); assert.equal(b.valueSol, a.valueSol);
});

// ---- dust going back is not new money ----

test("dust redeposit is not new money: not put in, not against the budget, not a market-maker top-up", () => {
  const f = remorphFunds({ addSol: 0, addCoin: 0, dustIn: { sol: 0.04, coin: 20 } });
  near(f.sendSol, 0.04); near(f.sendCoin, 20);
  assert.equal(f.putInSol, 0); assert.equal(f.putInCoin, 0); assert.equal(f.isMM, false);
  // with a real sweep and a real top-up, only those are new money
  const g = remorphFunds({ addSol: 0.5, addCoin: 100_000, sweep: true, dustIn: { sol: 0.04, coin: 20 } });
  near(g.sendSol, 0.54); near(g.sendCoin, 100_020);
  near(g.putInSol, 0.5); assert.equal(g.putInCoin, 100_000); assert.equal(g.isMM, true);
  // LaunchLab creator fees aren't "put in" either (they count as creator fees), restores aren't
  near(remorphFunds({ addSol: 0.7, sweep: true, llClaimed: 0.2 }).putInSol, 0.5);
  assert.equal(remorphFunds({ addSol: 1, addCoin: 50_000, restoring: true }).putInCoin, 0);
  // so the card's hold and "put in" don't move when dust goes back
  const t = initTruth(null, { sol: 1, coin: 1000, price: 0.001, feesTotal: 0, now: 1 });
  truthAdd(t, { sol: f.putInSol, coin: f.putInCoin, price: 0.001 });
  assert.equal(t.addedSol, 0); assert.equal(t.addedCoin, 0);
});

test("sweep and market-maker top-ups never treat dust as the wallet's own", () => {
  assert.equal(sweepableSol(1.5, 0.2, { sol: 0.3 }), 1);
  assert.equal(sweepableSol(1.5, 0.2, null), 1.3);
  assert.equal(ownCoin(1_000_000, { dust: { coin: 50_000 }, restore: { coin: 200_000 } }), 750_000);
  assert.equal(ownCoin(10, { dust: { coin: 50 } }), 0);
});

test("dust bookkeeping: add, settle what went back, never negative", () => {
  let d = addDust(null, { sol: 0.005, coin: 5 }, 1);
  d = addDust(d, { sol: 0.004, coin: 4 }, 2);
  near(d.sol, 0.009); near(d.coin, 9);
  d = addDust(subDust(d, { sol: 0.009, coin: 9 }), { sol: 0.005, coin: 0 });
  near(d.sol, 0.005); assert.equal(d.coin, 0);
  assert.deepEqual(dustOf({ dust: subDust({ sol: 0.001, coin: 1 }, { sol: 1, coin: 1 }) }), { sol: 0, coin: 0 });
  assert.deepEqual(dustOf({ dust: { sol: -1, coin: "x" } }), { sol: 0, coin: 0 });
});

// ---- capped by the real wallet ----

test("dust is shrunk to what the wallet really holds (spent or burned), after what restore claims", () => {
  const d = { sol: 0.5, coin: 10_000 };
  assert.equal(reconcileDust(d, { sol: 3, token: 50_000 }).shrunk, null, "enough in the wallet: untouched");
  const c = reconcileDust(d, { sol: 0.2, token: 4_000 }, null, 9);
  assert.deepEqual(c.dust, { sol: 0.2, coin: 4_000, at: 9 }); near(c.shrunk.sol, 0.3); near(c.shrunk.coin, 6_000);
  // restore's coin is the same wallet: dust only gets what's left after it
  const e = reconcileDust(d, { sol: 3, token: 12_000 }, { sol: 0, coin: 9_000 });
  assert.equal(e.dust.coin, 3_000);
  // couldn't read the wallet: nothing assumed either way
  assert.deepEqual(reconcileDust(d, null), { dust: d, shrunk: null });
});

test("dust redeposit is capped by the wallet balance and what this re-morph already takes", () => {
  const d = { sol: 0.4, coin: 10_000 };
  assert.deepEqual(dustRedeposit(d, { sol: 5, token: 1e9 }), { sol: 0.4, coin: 10_000 });
  assert.deepEqual(dustRedeposit(d, { sol: 5, token: 3_000 }), { sol: 0.4, coin: 3_000 }, "coin capped by the wallet");
  assert.equal(dustRedeposit(d, { sol: 5, token: 15_000 }, { addingCoin: 12_000 }).coin, 3_000, "after the coin this re-morph adds");
  assert.deepEqual(dustRedeposit(d, null), { sol: 0, coin: 0 }, "no balance read: nothing goes back");
});

// ---- reserve respected ----

test("dust redeposit keeps the gas floor, walletSolReserve and rent for new positions", () => {
  const d = { sol: 0.4, coin: 0 };
  assert.equal(gasFloor({}), 0.13);
  assert.equal(gasFloor({ walletSolReserve: 0.5 }), 0.55);
  near(dustRedeposit(d, { sol: 0.33, token: 0 }, { floorSol: gasFloor({}) }).sol, 0.2);
  near(dustRedeposit(d, { sol: 0.33, token: 0 }, { floorSol: gasFloor({}), rentSol: 0.0715 }).sol, 0.1285);
  near(dustRedeposit(d, { sol: 0.6, token: 0 }, { floorSol: gasFloor({ walletSolReserve: 0.5 }) }).sol, 0.05, 2e-6);
  assert.ok(dustRedeposit(d, { sol: 0.6, token: 0 }, { floorSol: gasFloor({ walletSolReserve: 0.5 }) }).sol <= 0.05, "never past the reserve");
  assert.equal(dustRedeposit(d, { sol: 1, token: 0 }, { floorSol: 0.13, addingSol: 0.9 }).sol, 0, "a sweep already takes the room");
  near(dustRedeposit(d, { sol: 1, token: 0 }, { floorSol: 0.13, addingSol: 0.8 }).sol, 0.07, 2e-6);
  assert.equal(dustRedeposit(d, { sol: 0.1, token: 0 }, { floorSol: 0.13 }).sol, 0, "below the floor: waits (still counted)");
  assert.equal(dustRedeposit({ sol: 0.0004, coin: 0 }, { sol: 5, token: 0 }).sol, 0, "too small to bother");
});

// ---- Last Stand ----

test("Last Stand never burns dust (or a stopped re-morph's coin)", () => {
  const st = { dust: { sol: 0, coin: 400_000 }, restore: { sol: 0, coin: 100_000 } };
  assert.equal(burnableCoin(1_000_000, st), 500_000);
  assert.equal(burnableCoin(300_000, st), 0);
  assert.equal(burnableCoin(1_000_000, {}), 1_000_000);
  // sizing: maxWalletPct of the burnable coin, not of the wallet
  const o = { ...lsDefaults, maxWalletPct: 10 };
  const ls = { ...initLS(null), bank: 100 };
  assert.equal(sizeLS(ls, 0.001, burnableCoin(1_000_000, st), Date.now(), o).coin, 50_000);
  assert.equal(sizeLS(ls, 0.001, burnableCoin(500_000, { dust: { coin: 500_000 } }), Date.now(), o).coin, 0);
});

// ---- keeper-src/entry.mjs wiring (not importable offline: it starts the keeper), read as source; comments stripped ----

test("keeper: the server's leftover always goes through clampLeftover, and dust going in is taken off before anything is sent", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  assert.doesNotMatch(src, /keepDust\(leftoverSide\(/, "no unclamped server leftover");
  assert.equal((src.match(/leftoverSide\(r2?\.leftover\)/g) || []).length, 2);
  assert.equal((src.match(/clampLeftover\(/g) || []).length, 2);
  const take = src.indexOf("dust: subDust(state.dust, dustIn)"), send = src.indexOf("let ok = true; const fees0 = FEES_PAID, sent0 = SENT;");
  // (saved in the same write as the batch's note, and given back only when no open was tried)
  assert.ok(take > 0 && send > take && src.slice(take, send).includes("if (!saveState(state)) { state = booking;"), `${take} < ${send}`);
  assert.ok(src.includes("if (!triedOpen(m) && (m.dustIn?.sol > 0 || m.dustIn?.coin > 0)) state = { ...state, dust: addDust(state.dust, m.dustIn) };"));
  assert.equal((src.match(/subDust\(/g) || []).length, 1, "dust that went in is taken off once");
  // a new Truth Card doesn't inherit fees or rent paid before it started
  assert.match(src, /truth: initTruth\([^\n]*\}\) \}; FEES_PAID = 0;/);
});
