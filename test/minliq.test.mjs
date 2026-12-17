// Meteora DLMM 0.13.1 (Dec 23 2026): MINIMUM_LIQUIDITY 1e6 -> 2^64 shares per position per bin. Coin dust too thin for
// it must stay in the wallet instead of failing the open (netlify/lib/minliq.mjs). Also pins the Meteora instructions
// Guardian and the keepers depend on, so an SDK/IDL bump that changes them fails here. Offline: mock pool, no chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { Keypair, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { xSideBelowMinimum, ySideBelowMinimum, activeBinSlippage, MIN_X_BIN_VALUE_RAW_Y, MIN_Y_BIN_RAW } from "../netlify/lib/minliq.mjs";
import { buildRebalance } from "../netlify/lib/rebalance.mjs";
import { buildDeposit } from "../netlify/lib/deposit.mjs";
import { DLMM_OK } from "../guardian-src/policy.mjs";

const PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const SOL = new PublicKey("So11111111111111111111111111111111111111112");
const key = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i * 5 + n * 29 + 3) % 256)).publicKey;

test("helper: the program floor is one raw unit of Y per bin; the X side under the margin is flagged", () => {
  // coin 6 dp, SOL 9 dp, 0.00000003 SOL per coin (a ~$5k cap coin): one raw coin = 0.00003 lamports
  const base = { decX: 6, decY: 9, price: "0.00000003", lo: 1000, hi: 1029, activeId: 1000 };
  // 0.05 coin over 30 bins: ~0.05 lamports per bin -> under 2^64 shares -> would fail
  assert.equal(xSideBelowMinimum({ ...base, amountX: 0.05 }), true);
  // 10 000 coin over 30 bins: ~10 lamports per bin -> fine
  assert.equal(xSideBelowMinimum({ ...base, amountX: 10_000 }), false);
  // just over / under the margin
  const at = (MIN_X_BIN_VALUE_RAW_Y * 30) / (0.00000003 * 1e3) / 1e6; // coin (UI) that is exactly the margin over 30 bins (4 coin)
  assert.equal(xSideBelowMinimum({ ...base, amountX: at * 1.01 }), false);
  assert.equal(xSideBelowMinimum({ ...base, amountX: at * 0.99 }), true);
  // no X, a leg below price, or no price: never flagged (nothing changes)
  assert.equal(xSideBelowMinimum({ ...base, amountX: 0 }), false);
  assert.equal(xSideBelowMinimum({ ...base, amountX: 0.05, lo: 900, hi: 999 }), false);
  assert.equal(xSideBelowMinimum({ ...base, amountX: 0.05, price: undefined }), false);
  // only the bins at/above the active bin count: a leg 990..1001 puts X into 2 bins
  assert.equal(xSideBelowMinimum({ ...base, amountX: 0.3, lo: 990, hi: 1001 }), false); // 0.3 coin / 2 bins = 4.5 lamports
  // SOL as X (coin is Y): 1 lamport of SOL at 1000 coin/SOL (6 dp coin) is 1 raw coin per bin... under the margin of 4
  assert.equal(xSideBelowMinimum({ amountX: 1e-9, decX: 9, decY: 6, price: "1000", lo: 1, hi: 1, activeId: 0 }), true);
  assert.equal(xSideBelowMinimum({ amountX: 0.001, decX: 9, decY: 6, price: "1000", lo: 1, hi: 30, activeId: 0 }), false);
});

test("helper: the Y side is flagged when Spot would put under the margin in each bin (1 lamport into a traded bin fails)", () => {
  const base = { decX: 6, decY: 9, lo: 970, hi: 999, activeId: 1000 }; // 30 bins below price
  assert.equal(ySideBelowMinimum({ ...base, amountY: 45e-9 }), true); // 45 lamports / 30 bins = 1 a bin
  assert.equal(ySideBelowMinimum({ ...base, amountY: MIN_Y_BIN_RAW * 30 * 1e-9 }), false); // exactly the margin
  assert.equal(ySideBelowMinimum({ ...base, amountY: 0.001 }), false);
  assert.equal(ySideBelowMinimum({ ...base, amountY: 0 }), false);
  assert.equal(ySideBelowMinimum({ ...base, amountY: 45e-9, lo: 1001, hi: 1030 }), false); // leg above price: no Y
  // a leg straddling price: Y bins are lo..active; the active bin rising slipBins spreads it over more
  assert.equal(ySideBelowMinimum({ ...base, amountY: 130e-9, lo: 970, hi: 1029, activeId: 1000 }), false); // 130 / 31 bins
  assert.equal(ySideBelowMinimum({ ...base, amountY: 130e-9, lo: 970, hi: 1029, activeId: 1000, slipBins: 3 }), true); // 130 / 34
});

test("helper: slippage, the active bin falling before the open lands spreads X lower and wider", () => {
  // bin step 25, a leg from 20 bins below price up to the active bin: as read, X goes into 1 bin; 10 bins lower it is 11
  const at = { decX: 2, decY: 9, binStep: 25, lo: -3640, hi: -3620, activeId: -3620 };
  const price = (1.0025 ** -3620) / 10 ** 7; // UI price of the active bin
  const amountX = 751.13; // 75 113 raw: ~9 lamports of value
  assert.equal(xSideBelowMinimum({ ...at, price, amountX }), false);
  assert.equal(xSideBelowMinimum({ ...at, price, amountX, slipBins: 10 }), true);
  // the SDK's own active-bin slippage: ceil(slippage% / (binStep / 100)), 3 without a slippage, 0 without a bin step
  assert.equal(activeBinSlippage(2.5, 100), 3);
  assert.equal(activeBinSlippage(1, 100), 1);
  assert.equal(activeBinSlippage(2.5, 25), 10);
  assert.equal(activeBinSlippage(undefined, 80), 3);
  assert.equal(activeBinSlippage(2.5, undefined), 0);
});

// mock pool shaped like the Meteora SDK (same as test/rebalance-mix.test.mjs)
function mockPool({ activeId = 1000, price = "0.00000003", decX = 6, decY = 9, positions = [] } = {}) {
  const pair = key(1), coin = key(2);
  const raw = (ix, signer = null) => new TransactionInstruction({ programId: PROGRAM, data: Buffer.from(JSON.stringify(ix)),
    keys: [{ pubkey: pair, isSigner: false, isWritable: true }, ...(signer ? [{ pubkey: signer, isSigner: true, isWritable: true }] : [])] });
  return {
    pubkey: pair, program: { programId: PROGRAM, methods: {} },
    tokenX: { publicKey: coin, mint: { decimals: decX } },
    tokenY: { publicKey: SOL, mint: { decimals: decY } },
    lbPair: { reserveX: key(3), reserveY: key(4), binStep: 100, vParameters: { volatilityAccumulator: 0 }, parameters: { maxVolatilityAccumulator: 0 } },
    async refetchStates() {},
    async getActiveBin() { return { binId: activeId, pricePerToken: price }; },
    async getPositionsByUserAndLbPair() { return { activeBin: { binId: activeId, pricePerToken: price }, userPositions: positions }; },
    async removeLiquidity({ position }) { return [new Transaction().add(raw({ w: position.toBase58() }))]; },
    async closePosition({ position }) { return new Transaction().add(raw({ c: position.publicKey.toBase58() })); },
    async getBinArrayForSwap() { return []; },
    async initializePositionAndAddLiquidityByStrategy({ positionPubKey, totalXAmount, totalYAmount, strategy }) {
      return new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        raw({ o: positionPubKey.toBase58(), x: totalXAmount.toString(), y: totalYAmount.toString(), lo: strategy.minBinId, hi: strategy.maxBinId }, positionPubKey));
    },
  };
}
const conn = {
  async getRecentPrioritizationFees() { return []; },
  async getLatestBlockhash() { return { blockhash: key(99).toBase58(), lastValidBlockHeight: 99 }; },
  async simulateTransaction() { return { value: { err: null, unitsConsumed: 120_000 } }; },
  async getTokenAccountBalance() { return { value: { uiAmount: 1_000_000 } }; },
};
const pos = (n, lo, hi, x, y) => ({ publicKey: key(10 + n), positionData: { lowerBinId: lo, upperBinId: hi, totalXAmount: x, totalYAmount: y, feeX: "0", feeY: "0" } });
const TWO = [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
const opens = (r) => r.txs.filter((_, i) => r.kinds[i] === "open").map((t) => JSON.parse(t.instructions.at(-1).data.toString()));

test("re-morph after a pump: coin dust is not deposited (it would fail on 0.13.1), it is counted as leftover", async () => {
  // the position is almost all SOL, with 0.05 coin left in the partly-crossed bin
  const dlmm = mockPool({ positions: [pos(0, 970, 1029, "50000", "2000000000")] });
  const r = await buildRebalance({ conn, dlmm, owner: key(5), legs: TWO, noScale: true });
  const o = opens(r);
  assert.equal(o.length, 1, "only the SOL leg opens");
  assert.equal(o[0].x, "0");
  assert.ok(BigInt(o[0].y) > 0n);
  assert.ok(BigInt(r.leftover.x) > 0n, "the coin dust stays in the wallet as leftover");
  assert.equal(r.opened.length, 1);
});

test("re-morph after a dump: SOL dust is not deposited (1 lamport a bin fails on 0.13.1), it is counted as leftover", async () => {
  // the position is almost all coin, with 45 lamports left in the partly-crossed bin
  const dlmm = mockPool({ positions: [pos(0, 970, 1029, "20000000000", "45")] });
  const r = await buildRebalance({ conn, dlmm, owner: key(5), legs: TWO, noScale: true });
  const o = opens(r);
  assert.equal(o.length, 1, "only the coin leg opens");
  assert.equal(o[0].y, "0");
  assert.ok(BigInt(o[0].x) > 0n);
  assert.ok(BigInt(r.leftover.y) > 0n, "the SOL dust stays in the wallet as leftover");
});

test("re-morph with a real coin side is unchanged", async () => {
  const dlmm = mockPool({ positions: [pos(0, 970, 1029, "20000000000", "2000000000")] }); // 20 000 coin
  const r = await buildRebalance({ conn, dlmm, owner: key(5), legs: TWO, noScale: true });
  const o = opens(r);
  assert.equal(o.length, 2);
  assert.ok(o.some((x) => BigInt(x.x) > 0n));
});

test("deposit: a coin leg too thin for the per-bin minimum is dropped, the SOL leg still opens", async () => {
  const dlmm = mockPool();
  const legs = [
    { fromOffset: -30, toOffset: -1, amountX: 0, amountY: 1 },
    { fromOffset: 0, toOffset: 29, amountX: 0.05, amountY: 0 },
  ];
  const r = await buildDeposit({ conn, dlmm, user: key(5), legs, slippage: 1 });
  assert.equal(r.txs.length, 1);
  assert.deepEqual(r.legIndex, [0]);
  const ok = await buildDeposit({ conn, dlmm, user: key(5), legs: [legs[0], { ...legs[1], amountX: 10_000 }], slippage: 1 });
  assert.deepEqual(ok.legIndex, [0, 1]);
});

test("the Meteora instructions Guardian and the keepers use are in the installed IDL, with Morph's discriminators", () => {
  const byName = Object.fromEntries(dlmmPkg.IDL.instructions.map((i) => [i.name, i]));
  const disc = (n) => Buffer.from(byName[n]?.discriminator ?? []).toString("hex");
  // Guardian: the operator withdraw path (SDK removeLiquidity -> remove_liquidity_by_range2) and the operator hand-over
  assert.equal(disc("remove_liquidity_by_range2"), "cc02c391359191cd");
  assert.equal(disc("update_position_operator"), "cab8678fb4bf74d9");
  assert.deepEqual(byName.update_position_operator.accounts.map((a) => a.name), ["position", "owner", "event_authority", "program"]);
  assert.deepEqual(byName.remove_liquidity_by_range2.accounts.map((a) => a.name),
    ["position", "lb_pair", "bin_array_bitmap_extension", "user_token_x", "user_token_y", "reserve_x", "reserve_y", "token_x_mint", "token_y_mint", "sender", "token_x_program", "token_y_program", "memo_program", "event_authority", "program"]);
  // Turnkey keeper policy names (parsed by instruction name from the uploaded IDL)
  for (const n of DLMM_OK) assert.ok(byName[n], `${n} is in the IDL`);
  // the SDK's own floor matches what minliq.mjs assumes, when the SDK exposes it (1.9.16+)
  const c = dlmmPkg.IDL.constants.find((k) => k.name === "MINIMUM_LIQUIDITY");
  assert.ok(c && ["1000000", "18446744073709551616"].includes(String(c.value)), `MINIMUM_LIQUIDITY ${c?.value}`);
  if (dlmmPkg.MINIMUM_LIQUIDITY) assert.equal(dlmmPkg.MINIMUM_LIQUIDITY.toString(), new BN(1).shln(64).toString());
});
