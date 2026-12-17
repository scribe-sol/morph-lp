// /api/rebalance honours the deposit mix (package A): netlify/lib/mix.mjs legsForHeld + buildRebalance's mix/coinTarget/
// maxSwapPct/allowSell. Offline: a mock pool answers like the Meteora SDK, nothing touches the chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import BN from "bn.js";
import { Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { legsForHeld, MAX_LEGS, MAX_LEG_BINS, MAX_OFFSET } from "../netlify/lib/mix.mjs";
import { buildRebalance } from "../netlify/lib/rebalance.mjs";

const PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const SOL = new PublicKey("So11111111111111111111111111111111111111112");
const key = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n * 31 + 1) % 256)).publicKey;
const BLOCKHASH = key(99).toBase58();

// Deterministic pool: fixed keys and blockhash, so serialized transactions can be compared byte for byte.
// solIsX: the SOL-as-X layout (SOL above price, coin below).
function mockPool({ activeId = 1000, price = "0.001", decX = 6, decY = 9, solIsX = false, vol = 0, maxVol = 0, positions = [], impact = 0.5, swapFails = false } = {}) {
  const pair = key(1), coin = key(2);
  const raw = (ix) => new TransactionInstruction({ programId: PROGRAM, data: Buffer.from(JSON.stringify(ix)), keys: [{ pubkey: pair, isSigner: false, isWritable: true }] });
  const dlmm = {
    pubkey: pair, program: { programId: PROGRAM },
    tokenX: { publicKey: solIsX ? SOL : coin, mint: { decimals: decX } },
    tokenY: { publicKey: solIsX ? coin : SOL, mint: { decimals: decY } },
    lbPair: { reserveX: key(3), reserveY: key(4), binStep: 100, vParameters: { volatilityAccumulator: vol }, parameters: { maxVolatilityAccumulator: maxVol } },
    async refetchStates() {},
    async getPositionsByUserAndLbPair() { return { activeBin: { binId: activeId, pricePerToken: price }, userPositions: positions }; },
    async removeLiquidity({ position }) { return [new Transaction().add(raw({ w: position.toBase58() }))]; },
    async closePosition({ position }) { return new Transaction().add(raw({ c: position.publicKey.toBase58() })); },
    async getBinArrayForSwap() { return []; },
    swapQuote(inUnits, swapForY) {
      if (swapFails) throw new Error("no liquidity");
      const p = Number(price), inUi = Number(inUnits.toString()) / 10 ** (swapForY ? decX : decY);
      const outUi = (swapForY ? inUi * p : inUi / p) * 0.99;
      return { consumedInAmount: inUnits, minOutAmount: new BN(Math.floor(outUi * 10 ** (swapForY ? decY : decX)).toString()), priceImpact: impact, binArraysPubkey: [] };
    },
    async swap({ inToken, inAmount, minOutAmount }) { return new Transaction().add(raw({ s: inToken.toBase58(), i: inAmount.toString(), o: minOutAmount.toString() })); },
    async initializePositionAndAddLiquidityByStrategy({ positionPubKey, totalXAmount, totalYAmount, strategy }) {
      return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        raw({ o: positionPubKey.toBase58(), x: totalXAmount.toString(), y: totalYAmount.toString(), lo: strategy.minBinId, hi: strategy.maxBinId }));
    },
  };
  return dlmm;
}
// reserves: pool size in UI units (ownShare = our liquidity / pool)
const mockConn = (reserve = 1_000_000) => ({
  async getRecentPrioritizationFees() { return []; },
  async getLatestBlockhash() { return { blockhash: BLOCKHASH, lastValidBlockHeight: 99 }; },
  async simulateTransaction() { return { value: { err: null, unitsConsumed: 120_000 } }; },
  async getTokenAccountBalance() { return { value: { uiAmount: reserve } }; },
});
const pos = (n, lo, hi, x, y, fx = "0", fy = "0") => ({ publicKey: key(10 + n), positionData: { lowerBinId: lo, upperBinId: hi, totalXAmount: x, totalYAmount: y, feeX: fx, feeY: fy } });
const posKeys = Array.from({ length: 8 }, (_, i) => key(40 + i));
const owner = key(5);

const TWO = [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
const SOLBID = [{ fromOffset: -60, toOffset: -31, xValueShare: 0, yValueShare: 0.4 }, { fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.6 }];
const TOKASK = [{ fromOffset: 1, toOffset: 30, xValueShare: 0.6, yValueShare: 0 }, { fromOffset: 31, toOffset: 60, xValueShare: 0.4, yValueShare: 0 }];

// 1 000 coin (6 dp) and 1 SOL (9 dp) at 0.001 SOL per coin = 1 SOL + 1 SOL
const HELD = [pos(0, 960, 1019, "1000000000", "1000000000")];

// The no-mix fixtures. Digests were recorded from the rebalance.mjs that shipped before the mix work (kept in this
// test so any change to the default path shows up): without `mix` the new code must give exactly the same bytes.
export const FIXTURES = {
  twoSided: { pool: { positions: HELD }, args: { legs: TWO, noScale: true } },
  oneSidedStrands: { pool: { positions: HELD }, args: { legs: SOLBID, noScale: true } },
  allowSwapBuys: { pool: { positions: [pos(0, 960, 1019, "100000000", "1900000000")] }, args: { legs: TWO, noScale: true, allowSwap: true } },
  allowSwapOwnPool: { pool: { positions: [pos(0, 960, 1019, "100000000", "1900000000")] }, conn: 1, args: { legs: TWO, noScale: true, allowSwap: true } },
  scaledFeesHold: { pool: { vol: 30000, maxVol: 100000, positions: [pos(0, 960, 989, "0", "800000000", "0", "5000000"), pos(1, 990, 1019, "900000000", "0", "3000000", "0")] },
    args: { legs: TWO, feeKeep: 0.3, holdBack: 0.2, addX: 50, addY: 0.1, centerBinId: 1002, keep: 0.99 } },
  solIsX: { pool: { solIsX: true, decX: 9, decY: 6, price: "1000", positions: [pos(0, 960, 1019, "1000000000", "1000000000")] }, args: { legs: TOKASK, noScale: true, allowSwap: true } },
  emptyPosition: { pool: { positions: [pos(0, 960, 1019, "0", "0"), ...HELD.map((p) => ({ ...p, publicKey: key(20) }))] }, args: { legs: TWO, noScale: true } },
};
const GOLDEN = {
  twoSided: "3aadc31d7489bb56",
  oneSidedStrands: "935e9a2f2f4f0b2f",
  allowSwapBuys: "3b3831fc7c79f3f2",
  allowSwapOwnPool: "9bcb07aa27b10395",
  scaledFeesHold: "49063a4823dabaed",
  solIsX: "54e92953dbc9d8b0",
  emptyPosition: "2be563bdb5a5aac0",
};

export async function run(build, fx, extra = {}) {
  const dlmm = mockPool(fx.pool), conn = mockConn(fx.conn ?? 1_000_000);
  return build({ conn, dlmm, owner, slippagePct: 2.5, positionKeys: posKeys, ...fx.args, ...extra });
}
export function digest(r) {
  // leftover (what the reopen leaves in the wallet) was added later, purely as information: it changes no transaction,
  // so it's left out of the recorded digests (test/dust.test.mjs checks it)
  r = Object.fromEntries(Object.entries(r).filter(([k]) => k !== "leftover"));
  const { txs, ...rest } = r;
  const body = JSON.stringify({ keys: Object.keys(r), rest, txs: txs.map((t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")) });
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}
export async function digests(build) {
  const out = {};
  for (const [name, fx] of Object.entries(FIXTURES)) out[name] = digest(await run(build, fx));
  return out;
}

// ---- legsForHeld (pure) ----

const shape = (legs) => {
  assert.ok(legs.length <= MAX_LEGS, `≤ ${MAX_LEGS} legs (got ${legs.length})`);
  for (const l of legs) {
    assert.ok(Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset, "integer, ordered");
    assert.ok(l.toOffset - l.fromOffset + 1 <= MAX_LEG_BINS, `≤ ${MAX_LEG_BINS} bins (${l.fromOffset}..${l.toOffset})`);
    assert.ok(Math.abs(l.fromOffset) <= MAX_OFFSET && Math.abs(l.toOffset) <= MAX_OFFSET, "within ±200");
    assert.ok(l.xValueShare >= 0 && l.yValueShare >= 0);
  }
  return legs;
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test("legsForHeld: one-sided SOL legs + held coin → mirrored coin legs above price", () => {
  const out = shape(legsForHeld(SOLBID, true, true));
  const ask = out.filter((l) => l.xValueShare > 0);
  assert.deepEqual(ask.map((l) => [l.fromOffset, l.toOffset]), [[1, 30], [31, 60]]);
  assert.ok(ask.every((l) => l.mirrored === true && l.yValueShare === 0 && l.fromOffset > 0));
  close(ask[0].xValueShare, 0.6); close(ask[1].xValueShare, 0.4); // the bin nearest price gets the bigger share, as the bid wall did
  assert.deepEqual(out.filter((l) => !l.mirrored), SOLBID, "original legs untouched");
});

test("legsForHeld: one-sided coin legs + held SOL → mirrored SOL legs below price", () => {
  const out = shape(legsForHeld(TOKASK, false, true));
  assert.deepEqual(out.filter((l) => l.mirrored).map((l) => [l.fromOffset, l.toOffset, l.yValueShare]), [[-60, -31, 0.4], [-30, -1, 0.6]]);
});

test("legsForHeld: unchanged when both held sides are covered, or nothing extra is held", () => {
  assert.equal(legsForHeld(TWO, true, true), TWO);
  assert.equal(legsForHeld(SOLBID, false, true), SOLBID);
  assert.equal(legsForHeld(TOKASK, true, false), TOKASK);
  assert.equal(legsForHeld(SOLBID, false, false), SOLBID);
  assert.deepEqual(legsForHeld([], true, true), []);
});

test("legsForHeld: 8 wide one-sided legs → ≤ 8 legs, ≤ 69 bins each, within ±200, shares kept", () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ fromOffset: -200 + i * 25, toOffset: -176 + i * 25, xValueShare: 0, yValueShare: (i + 1) / 36 }));
  const out = shape(legsForHeld(eight, true, true));
  close(out.reduce((s, l) => s + l.yValueShare, 0), 1);
  close(out.reduce((s, l) => s + l.xValueShare, 0), 1);
  assert.ok(out.some((l) => l.xValueShare > 0 && l.fromOffset >= 1));
  // 70-bin legs (the API allows them) and odd gaps still fit
  const wide = [{ fromOffset: -200, toOffset: -131, xValueShare: 0, yValueShare: 1 }, { fromOffset: -130, toOffset: -61, xValueShare: 0, yValueShare: 1 }, { fromOffset: -60, toOffset: -1, xValueShare: 0, yValueShare: 1 }];
  const w = shape(legsForHeld(wide, true, true));
  close(w.reduce((s, l) => s + l.xValueShare, 0), 3);
  for (let n = 1; n <= 8; n++) {
    const legs = Array.from({ length: n }, (_, i) => ({ fromOffset: -9 * (i + 1) - i * 11, toOffset: -9 * i - i * 11 - 1, xValueShare: 0, yValueShare: 1 }));
    shape(legsForHeld(legs, true, true));
  }
});

test("legsForHeld: a leg on price itself is mirrored off it (offset 0 stays with the original)", () => {
  const out = shape(legsForHeld([{ fromOffset: -10, toOffset: 0, xValueShare: 0, yValueShare: 1 }], true, true));
  assert.deepEqual(out.map((l) => [l.fromOffset, l.toOffset]), [[-10, 0], [1, 10]]);
});

// ---- buildRebalance ----

const openedX = (r) => r.opened.reduce((s, o) => s + o.amountX, 0);
const openedY = (r) => r.opened.reduce((s, o) => s + o.amountY, 0);

test("no mix: outputs are byte-identical to the pre-mix rebalance (golden digests)", async () => {
  assert.deepEqual(await digests(buildRebalance), GOLDEN);
});

test("no mix: the new swap options are ignored without mix (same bytes as without them)", async () => {
  for (const [name, fx] of Object.entries(FIXTURES)) {
    const r = await run(buildRebalance, fx, { coinTarget: 0.9, maxSwapPct: 50, allowSell: true });
    assert.equal(digest(r), GOLDEN[name], name);
    assert.ok(!("mix" in r) && !("heldLegs" in r), name);
  }
});

test("mix: one-sided SOL shape + held coin → the coin is reopened above price, nothing stranded", async () => {
  const old = await run(buildRebalance, FIXTURES.oneSidedStrands);
  assert.equal(openedX(old), 0, "the old path strands the coin");
  const r = await run(buildRebalance, FIXTURES.oneSidedStrands, { mix: "sol" });
  assert.equal(r.mix, "sol");
  assert.equal(r.swap, null, "no swap without opt-in");
  assert.ok(openedX(r) > 1000 * 0.99, `coin reopened (${openedX(r)})`);
  assert.ok(openedY(r) > 0.99);
  assert.ok(r.opened.filter((o) => o.amountX > 0).every((o) => o.fromBinId > r.activeBinId), "coin only above price");
  assert.ok(r.opened.filter((o) => o.amountY > 0).every((o) => o.toBinId < r.activeBinId), "SOL only below price");
  shape(r.heldLegs);
  assert.equal(r.heldLegs.length, r.opened.length);
  assert.ok(r.heldLegs.some((l) => l.mirrored));
});

test("mix: SOL-as-X pool, coin shape + held SOL → SOL mirrored to its side (above price there)", async () => {
  const fx = { pool: { solIsX: true, decX: 9, decY: 6, price: "1000", positions: [pos(0, 960, 1019, "1000000000", "1000000000")] },
    args: { legs: [{ fromOffset: -60, toOffset: -1, xValueShare: 0, yValueShare: 1 }], noScale: true } };
  const r = await run(buildRebalance, fx, { mix: "token" });
  assert.ok(openedX(r) > 0.99 && openedY(r) > 990, "both SOL (X) and coin (Y) reopened");
  assert.equal(r.swap, null);
});

test("mix: no swap without opt-in, even far from the shape's mix", async () => {
  for (const mix of ["sol", "token", "both"]) {
    const r = await run(buildRebalance, FIXTURES.allowSwapBuys, { allowSwap: false, mix });
    assert.equal(r.swap, null, mix);
    assert.ok(!r.kinds.includes("swap"), mix);
  }
});

test("mix: coinTarget buys toward it, capped at maxSwapPct of value", async () => {
  // 0.1 SOL of coin + 1.9 SOL = 2 SOL; coin share 5%
  const fx = { ...FIXTURES.allowSwapBuys, args: { ...FIXTURES.allowSwapBuys.args, allowSwap: false } };
  const r = await run(buildRebalance, fx, { mix: "both", coinTarget: 0.5, maxSwapPct: 10 });
  assert.equal(r.swap.reason, "coinTarget");
  assert.equal(r.swap.direction, "Y→X", "SOL in, coin out");
  close(r.swap.in, 0.2); // 10% of 2 SOL, not the 0.9 SOL the target alone would ask for
  const small = await run(buildRebalance, fx, { mix: "both", coinTarget: 0.1, maxSwapPct: 50 });
  close(small.swap.in, 0.1); // (10% − 5%) × 2 SOL: only up to the target
  const hard = await run(buildRebalance, fx, { mix: "both", coinTarget: 1, maxSwapPct: 90 });
  close(hard.swap.in, 1); // never more than 50% of value
  const already = await run(buildRebalance, fx, { mix: "both", coinTarget: 0.05 });
  assert.equal(already.swap, null, "at the target: nothing to buy");
  const coinIsY = await run(buildRebalance, { pool: { solIsX: true, decX: 9, decY: 6, price: "1000", positions: [pos(0, 960, 1019, "1900000000", "100000000")] }, args: { legs: TWO, noScale: true } }, { mix: "both", coinTarget: 0.5, maxSwapPct: 10 });
  assert.equal(coinIsY.swap.direction, "X→Y", "SOL-as-X pool: SOL (X) in, coin (Y) out");
  close(coinIsY.swap.in, 0.2);
});

test("mix: coinTarget never sells, and allowSell false (default) never sells", async () => {
  // 1.9 SOL of coin + 0.1 SOL: coin share 95%
  const fx = { pool: { positions: [pos(0, 960, 1019, "1900000000", "100000000")] }, args: { legs: TWO, noScale: true } };
  for (const extra of [{ coinTarget: 0 }, { coinTarget: 0.2, allowSell: false }, { allowSell: false }, { coinTarget: 0.5, maxSwapPct: 50 }, { allowSell: "true" }]) {
    const r = await run(buildRebalance, fx, { mix: "both", ...extra });
    assert.equal(r.swap, null, JSON.stringify(extra));
  }
  // allowSell: true sells toward coinTarget, capped
  const s = await run(buildRebalance, fx, { mix: "both", coinTarget: 0.5, allowSell: true, maxSwapPct: 25 });
  assert.equal(s.swap.reason, "allowSell");
  assert.equal(s.swap.direction, "X→Y");
  close(s.swap.in * 0.001, 0.5); // 25% of 2 SOL, in coin
  // allowSell without coinTarget sells toward the shape's own mix (TWO wants 50/50 → 0.9 SOL of coin), still capped at 50%
  const t = await run(buildRebalance, fx, { mix: "both", allowSell: true });
  close(t.swap.in * 0.001, 0.9);
});

test("mix: price-impact and own-share guards still apply", async () => {
  const fx = { ...FIXTURES.allowSwapBuys, args: { ...FIXTURES.allowSwapBuys.args, allowSwap: false } };
  assert.equal((await run(buildRebalance, { ...fx, pool: { ...fx.pool, impact: 7 } }, { mix: "both", coinTarget: 0.5 })).swap, null, "impact ≥ 5%");
  assert.equal((await run(buildRebalance, { ...fx, conn: 1 }, { mix: "both", coinTarget: 0.5 })).swap, null, "mostly our own liquidity");
  assert.equal((await run(buildRebalance, { ...fx, pool: { ...fx.pool, swapFails: true } }, { mix: "both", coinTarget: 0.5 })).swap, null, "nothing to swap against");
});

test("mix: allowSwap keeps its old behaviour and says so", async () => {
  const old = await run(buildRebalance, FIXTURES.allowSwapBuys);
  const r = await run(buildRebalance, FIXTURES.allowSwapBuys, { mix: "both" });
  assert.equal(r.swap.reason, "allowSwap");
  const { reason, ...same } = r.swap;
  assert.deepEqual(same, old.swap);
});

test("/api/rebalance: mix fields are validated before anything is read from the chain", async () => {
  const { default: handler } = await import("../netlify/functions/rebalance.mjs");
  const call = async (extra) => {
    const res = await handler(new Request("http://x/api/rebalance", { method: "POST", body: JSON.stringify({ pool: key(1).toBase58(), owner: owner.toBase58(), legs: TWO, ...extra }) }));
    return { status: res.status, error: (await res.json()).error };
  };
  const bad = [
    [{ mix: "SOL" }, /mix must be one of sol, token, both/],
    [{ mix: 1 }, /mix must be/],
    [{ coinTarget: 0.2 }, /need mix/],
    [{ allowSell: true }, /need mix/],
    [{ maxSwapPct: 10 }, /need mix/],
    [{ mix: "both", coinTarget: 1.5 }, /coinTarget must be/],
    [{ mix: "both", coinTarget: "0.5" }, /coinTarget must be/],
    [{ mix: "both", coinTarget: -0.1 }, /coinTarget must be/],
    [{ mix: "both", maxSwapPct: 51 }, /maxSwapPct must be a number from 0 to 50/],
    [{ mix: "both", maxSwapPct: "10" }, /maxSwapPct must be/],
    [{ mix: "both", allowSell: "true" }, /allowSell must be true or false/],
    [{ mix: "both", allowSell: 1 }, /allowSell must be/],
  ];
  for (const [extra, msg] of bad) {
    const r = await call(extra);
    assert.equal(r.status, 400, JSON.stringify(extra));
    assert.match(r.error, msg, JSON.stringify(extra));
  }
});
