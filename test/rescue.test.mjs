// /rescue: which positions need help, the legs a Move sends, what transactions cost, and how the page is wired. Offline.
// node --test test/rescue.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { newAccounts } from "../netlify/lib/dlmm.mjs";
import { lockedOf, transferTax } from "../netlify/functions/mine.mjs";
import { coveredBins, costOf, diagnose, feesWorth, moveLegs, solValue, storageOnce, RENT, SOL_MINT, MAX_POSITIONS } from "../site/rescue-core.mjs";

const COIN = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const pos = (lo, hi, x = 0, y = 0, o = {}) => ({ address: `${lo}:${hi}`, lowerBinId: lo, upperBinId: hi, amountX: x, amountY: y, feeX: 0, feeY: 0, ...o });
const pool = (at, positions, o = {}) => ({ mintX: COIN, mintY: SOL_MINT, price: 0.5, activeBinId: at, positions, ...o });

test("legs: any width stays inside the API's limits, contiguous, centred, and all of both sides is placed", () => {
  for (const n of [1, 2, 3, 68, 69, 70, 71, 138, 139, 200, 400, 401, 402, 1400]) {
    const legs = moveLegs(n), want = Math.min(401, n);
    assert.ok(legs.length <= 8);
    legs.forEach((l, i) => {
      assert.ok(Number.isInteger(l.fromOffset) && l.toOffset >= l.fromOffset && l.toOffset - l.fromOffset < 69 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200, `${n}`);
      if (i) assert.equal(l.fromOffset, legs[i - 1].toOffset + 1);
      if (l.toOffset < 0) assert.equal(l.xValueShare, 0); // coin only at or above the price
      if (l.fromOffset > 0) assert.equal(l.yValueShare, 0);
    });
    const lo = legs[0].fromOffset, hi = legs.at(-1).toOffset;
    assert.equal(hi - lo + 1, want); assert.ok(Math.abs(lo + hi) <= 1);
    for (const k of ["xValueShare", "yValueShare"]) assert.ok(Math.abs(legs.reduce((t, l) => t + l[k], 0) - 1) < 1e-9, `${n} ${k}`);
  }
  for (const bad of [0, NaN, undefined, -5]) assert.deepEqual(moveLegs(bad).map((l) => [l.fromOffset, l.toOffset]), [[0, 0]]);
});

test("width: overlaps count once, gaps don't count", () => {
  assert.equal(coveredBins([pos(0, 9), pos(5, 14)]), 15); assert.equal(coveredBins([pos(20, 29), pos(0, 9)]), 20); assert.equal(coveredBins([pos(0, 9), pos(2, 3)]), 10); assert.equal(coveredBins([]), 0);
});

test("diagnose: a shape in several positions is one shape; a healthy position is never a target", () => {
  assert.equal(diagnose(pool(50, [pos(0, 40, 0, 1), pos(41, 60, 1, 1), pos(61, 100, 1, 0)])).state, "ok");
  assert.equal(diagnose(pool(50, [pos(0, 45, 0, 1), pos(56, 100, 1, 0)])).state, "ok", "the gap a shape can have at the price");
  const d = diagnose(pool(50, [pos(20, 80, 1, 1), pos(200, 268, 4, 0, { feeY: 0.1 })]));
  assert.equal(d.state, "out"); assert.deepEqual(d.targets.map((p) => p.address), ["200:268"]); assert.deepEqual([d.x, d.y, d.feeY, d.bins, d.only, d.solOut, d.fell], [4, 0, 0.1, 69, "x", 2, true]);
  assert.equal(diagnose(pool(300, [pos(200, 268, 0, 3)])).fell, false);
  assert.equal(diagnose(pool(103, [pos(100, 168, 5, 0.1)])).state, "near"); assert.equal(diagnose(pool(100, [pos(100, 168, 5, 0)])).state, "ok", "just placed: waiting, not leaving");
  const many = diagnose(pool(0, Array.from({ length: 25 }, (_, i) => pos(100 + i, 100 + i, 1))));
  assert.deepEqual([many.targets.length, many.more, many.solOut], [MAX_POSITIONS, 5, 12.5]);
});

test("diagnose: SOL as X: the pool's price rising is the coin dropping; a pool with no SOL has no SOL value", () => {
  const flip = { mintX: SOL_MINT, mintY: COIN, price: 4 };
  assert.equal(diagnose(pool(300, [pos(200, 268, 0, 8)], flip)).fell, true); assert.equal(solValue(flip, 1, 8), 3);
  assert.equal(diagnose(pool(300, [pos(200, 268, 0, 8)], { mintY: COIN })).solOut, null);
});

test("cost: read from the transactions; the same new storage or account counts once", () => {
  const me = Keypair.generate().publicKey, key = () => Keypair.generate().publicKey, arr = key(), ata = key();
  const DLMM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const k = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
  const bin = (a) => new TransactionInstruction({ programId: DLMM, keys: [k(key()), k(a), k(me, true), k(SystemProgram.programId)], data: Buffer.from("235613b94ed44bd300000000", "hex") });
  const acc = (a, mint) => new TransactionInstruction({ programId: ATA, keys: [k(me, true), k(a), k(me), k(mint)], data: Buffer.from([1]) });
  const tx = (...ixs) => { const t = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }), ...ixs); t.feePayer = me; t.recentBlockhash = key().toBase58(); return Transaction.from(t.serialize({ requireAllSignatures: false, verifySignatures: false })); };
  const c = costOf([tx(bin(arr), acc(ata, new PublicKey(COIN)), acc(key(), new PublicKey(SOL_MINT))), tx(bin(arr), bin(key()), acc(ata, new PublicKey(COIN)))]);
  assert.ok(Math.abs(c.network - 2 * 0.000805) < 1e-12); assert.equal(c.storage, 2 * RENT.binArray); assert.equal(c.accounts, RENT.account); assert.ok(Math.abs(c.gone - c.network - c.storage - c.accounts) < 1e-12);
});

test("diagnose: locked liquidity is never a target; fees paid elsewhere or a coin with a transfer fee: no move", () => {
  const some = diagnose(pool(0, [pos(100, 110, 1, 0, { locked: true }), pos(150, 160, 2)])), all = diagnose(pool(0, [pos(100, 110, 1, 0, { locked: true })]));
  assert.deepEqual([some.targets.map((p) => p.address), some.x, some.locked, some.stuck, some.more, some.solOut], [["150:160"], 2, 1, false, 0, 1.5]);
  assert.deepEqual([all.state, all.x, all.stuck], ["out", 1, true]);
  assert.equal(some.noMove, null); assert.equal(diagnose(pool(0, [pos(100, 110, 1, 0, { feesAway: true })])).noMove, "fees"); assert.equal(diagnose(pool(0, [pos(100, 110, 1)], { taxX: 5, taxY: 0 })).noMove, "tax");
});

test("fees worth collecting: 0.002 SOL, or 1% of what's in a pool with no SOL", () => {
  const f = (o) => feesWorth({ price: 2, amountX: 50, amountY: 100, feeX: 0, feeY: 0, feesSol: null, ...o });
  assert.deepEqual([f({}), f({ feeX: 0.5 }), f({ feeX: 1, feeY: 1 }), f({ feesSol: 0.001, feeX: 9 }), f({ feesSol: 0.002 })], [false, false, true, false, true]);
});

test("mine: which positions are locked (by time or by slot), and what a coin takes per transfer", async () => {
  const past = 5n, soon = BigInt(Math.floor(Date.now() / 1000) + 3600), keys = [0n, past, soon, 90n, 200n].map((v) => ({ v, publicKey: Keypair.generate().publicKey }));
  const info = (byTime, ps) => ({ lbPair: { activationType: byTime ? 1 : 0 }, lbPairPositionsData: ps }), at = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return { data: b }; };
  const conn = { getSlot: async () => 100, getMultipleAccountsInfo: async (l, o) => { assert.deepEqual(o.dataSlice, { offset: 7992, length: 8 }); return l.map((k) => at(keys.find((x) => x.publicKey.equals(k)).v)); } };
  assert.deepEqual([...await lockedOf(conn, new Map([["a", info(true, keys.slice(0, 3))], ["b", info(false, keys.slice(3))]]))], [keys[2], keys[4]].map((k) => k.publicKey.toBase58()));
  // the offset is where Meteora's own layout has the field
  const { default: sdk } = await import("../netlify/lib/dlmm-sdk.cjs"), acc = sdk.createProgram({ rpcEndpoint: "http://x" }).coder.accounts;
  const raw = Buffer.alloc(acc.size("positionV2")); Buffer.from(sdk.IDL.accounts.find((a) => a.name === "PositionV2").discriminator).copy(raw); raw.writeBigUInt64LE(soon, 7992);
  assert.equal(String(acc.decode("positionV2", raw).lockReleasePoint), String(soon));
  const fee = Buffer.alloc(112); fee.writeUInt16LE(1, 0); fee.writeUInt16LE(108, 2); fee.writeUInt16LE(300, 4 + 32 + 32 + 8 + 8 + 8 + 8); fee.writeUInt16LE(500, 4 + 32 + 32 + 8 + 18 + 8 + 8);
  assert.equal(transferTax({ tlvData: fee }), 5); assert.equal(transferTax({ tlvData: Buffer.alloc(0) }), 0);
});

test("steps: storage two steps share is made once; an account that already exists costs nothing", async () => {
  const k = () => Keypair.generate().publicKey, me = k(), arr = k(), a = k(), b = k(), DLMM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const m = (pubkey) => ({ pubkey, isSigner: false, isWritable: true }), init = (x) => new TransactionInstruction({ programId: DLMM, keys: [m(k()), m(x)], data: Buffer.from("235613b94ed44bd300000000", "hex") }), other = new TransactionInstruction({ programId: DLMM, keys: [m(arr), m(arr)], data: Buffer.alloc(8) });
  const acc = (x) => new TransactionInstruction({ programId: ATA, keys: [m(me), m(x), m(me), m(new PublicKey(COIN))], data: Buffer.from([1]) }), tx = (...ixs) => { const t = new Transaction().add(...ixs); t.feePayer = me; return t; };
  const txs = storageOnce([tx(init(arr), other, acc(a)), tx(init(arr), init(k()), other, acc(b))]); assert.deepEqual(txs.map((t) => t.instructions.length), [3, 3]);
  const fresh = await newAccounts({ getMultipleAccountsInfo: async (l) => l.map((x) => (x.equals(a) ? {} : null)) }, txs); assert.deepEqual(fresh, [b.toBase58()]);
  assert.equal(costOf(txs, fresh).accounts, RENT.account); assert.equal(costOf(txs, []).accounts, 0); assert.equal(costOf(txs, await newAccounts({ getMultipleAccountsInfo: async () => { throw new Error("rpc"); } }, txs)).accounts, 2 * RENT.account);
});

test("wiring: built, routed, in the menu and the docs; moves never ask for a swap", () => {
  const s = (f) => readFileSync(f, "utf8"), t = s("site/rescue.ts"), app = s("site/app.ts");
  assert.match(s("site/build.ts"), /"rescue"/); assert.match(s("netlify.toml"), /from = "\/rescue"\n {2}to = "\/rescue\.html"/); assert.match(s("site/menu.ts"), /\["\/rescue", "Rescue", "Find and fix out-of-range liquidity"\]/); assert.match(s("site/docs.html"), /<h2 id="rescue">/);
  assert.match(t, /noScale: true, allowSwap: false/); assert.doesNotMatch(t, /allowSwap: true|coinTarget|allowSell|jup\.ag/); assert.match(t, /if \(b\.swap \|\|/);
  assert.doesNotMatch(s("site/rescue.html") + t, /—/);
  assert.match(app, new RegExp(`RENT_POSITION = ${RENT.position}, RENT_BINARRAY = ${RENT.binArray}`));
});
