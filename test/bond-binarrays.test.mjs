// Bond "bin-arrays" transaction: the SDK's initializeBinArrays() returns its own SetComputeUnitLimit first, and
// bond.mjs adds one too. Two limits in one transaction is DuplicateInstruction, so the bond could never place its
// shape (found by Red Team A). Also checks oneComputeBudget (netlify/lib/dlmm.mjs), the generic guard.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import * as B from "../netlify/lib/bond.mjs";
import { oneComputeBudget } from "../netlify/lib/dlmm.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const CB = ComputeBudgetProgram.programId;
const limitsOf = (t) => t.instructions.filter((i) => i.programId.equals(CB) && i.data[0] === 2).map((i) => i.data.readUInt32LE(1));
const pricesOf = (t) => t.instructions.filter((i) => i.programId.equals(CB) && i.data[0] === 3).length;

async function shape(simulate) {
  const bh = Keypair.generate().publicKey.toBase58();
  const conn = {
    rpcEndpoint: "http://mock", commitment: "confirmed",
    getAccountInfo: async () => null,                       // thin/new pool: bin arrays don't exist yet
    getMultipleAccountsInfo: async (ks) => ks.map(() => null),
    simulateTransaction: simulate,
    getLatestBlockhash: async () => ({ blockhash: bh, lastValidBlockHeight: 1 }),
  };
  const lbPair = Keypair.generate().publicKey, program = dlmmPkg.createProgram(conn);
  const fake = Object.create(DLMM.prototype);
  Object.assign(fake, {
    pubkey: lbPair, program,
    lbPair: { activeId: 0, binStep: 100, reserveX: Keypair.generate().publicKey, reserveY: Keypair.generate().publicKey },
    tokenX: { owner: B.TOKEN_ID }, tokenY: { owner: B.TOKEN_ID },
    refetchStates: async () => {},
  });
  const dev = Keypair.generate().publicKey;
  const b = { address: Keypair.generate().publicKey, program: Keypair.generate().publicKey, lbPair, mintX: Keypair.generate().publicKey, mintY: Keypair.generate().publicKey,
    vaultX: Keypair.generate().publicKey, vaultY: Keypair.generate().publicKey };
  return B.buildShape({ conn, dlmm: fake, b, dev, amountX: 1_000_000n, amountY: 1_000_000n });
}

test("bond buildShape: bin-array tx has exactly one compute-unit limit, set from the test-run", async () => {
  const r = await shape(async () => ({ value: { err: null, unitsConsumed: 250_000, logs: [] } }));
  assert.equal(r.kinds[0], "bin-arrays");
  const limits = limitsOf(r.txs[0]);
  assert.equal(limits.length, 1, `duplicate SetComputeUnitLimit (${limits.join(", ")}) => runtime rejects with DuplicateInstruction`);
  assert.equal(limits[0], 300_000); // 250k used +15%, rounded up to a listed limit
  assert.equal(pricesOf(r.txs[0]), 1);
  for (const t of r.txs) assert.ok(limitsOf(t).length === 1 && pricesOf(t) === 1);
});

test("bond buildShape: bin-array tx that can't be test-run keeps one limit sized for the arrays", async () => {
  const r = await shape(async () => { throw new Error("rpc down"); });
  assert.equal(r.kinds[0], "bin-arrays");
  const inits = r.txs[0].instructions.filter((i) => !i.programId.equals(CB)).length;
  assert.equal(inits, 2); // the shape's two sides need bin arrays -1 and 0
  assert.deepEqual(limitsOf(r.txs[0]), [600_000]); // 2 × 250k, rounded up to a listed limit
});

test("oneComputeBudget keeps the first limit and price, drops repeats, leaves the rest alone", () => {
  const t = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 }),
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }));
  oneComputeBudget(t);
  assert.deepEqual(limitsOf(t), [300_000]);
  assert.equal(pricesOf(t), 1);
  assert.equal(oneComputeBudget([...t.instructions, ComputeBudgetProgram.setComputeUnitLimit({ units: 1 })]).length, 2);
});
