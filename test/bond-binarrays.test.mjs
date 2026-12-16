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

async function shape(simulate, extra = {}, dev = Keypair.generate().publicKey) {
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
  const b = { address: Keypair.generate().publicKey, program: Keypair.generate().publicKey, lbPair, mintX: Keypair.generate().publicKey, mintY: Keypair.generate().publicKey,
    vaultX: Keypair.generate().publicKey, vaultY: Keypair.generate().publicKey };
  return { dev, ...(await B.buildShape({ conn, dlmm: fake, b, dev, amountX: 1_000_000n, amountY: 1_000_000n, ...extra })) };
}
const okSim = async () => ({ value: { err: null, unitsConsumed: 250_000, logs: [] } });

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

test("bond buildShape without positionKeys: server-made position keys have already signed (keeper path)", async () => {
  const r = await shape(okSim);
  for (const [i, t] of r.txs.entries()) {
    const filled = t.signatures.filter((s) => s.signature).map((s) => s.publicKey.toBase58());
    if (r.kinds[i].startsWith("place-")) assert.deepEqual(filled, [r.placed.find((p) => t.signatures.some((s) => s.publicKey.toBase58() === p.position)).position]);
    else assert.equal(filled.length, 0);
  }
});

test("bond buildShape with browser positionKeys: nothing signed, positions are the browser's keys, wallet signs first", async () => {
  const keys = [Keypair.generate(), Keypair.generate()];
  const r = await shape(okSim, { positionKeys: keys.map((k) => k.publicKey.toBase58()) });
  assert.deepEqual(r.kinds, ["bin-arrays", "place-sol", "place-coin", "seal"]);
  assert.deepEqual(r.placed.map((p) => p.position), keys.map((k) => k.publicKey.toBase58()));
  // what the browser gets: base64 of each transaction, as the function serializes it
  const wire = r.txs.map((t) => Transaction.from(t.serialize({ requireAllSignatures: false, verifySignatures: false })));
  for (const [i, t] of wire.entries()) {
    assert.ok(t.signatures.every((s) => !s.signature), `transaction ${i} (${r.kinds[i]}) arrived already signed`);
    const signers = t.signatures.map((s) => s.publicKey.toBase58());
    assert.equal(signers[0], r.dev.toBase58()); // the wallet (fee payer) is the first signer
    if (r.kinds[i].startsWith("place-")) assert.deepEqual(signers.slice(1), [r.placed[i - 1].position]);
    else assert.equal(signers.length, 1);
  }
});

test("bond buildShape with browser positionKeys: wallet signs, then the browser's key; fully signed", async () => {
  const devKp = Keypair.generate(), keys = [Keypair.generate(), Keypair.generate()];
  const r = await shape(okSim, { positionKeys: keys.map((k) => k.publicKey) }, devKp.publicKey);
  const t = Transaction.from(r.txs[1].serialize({ requireAllSignatures: false, verifySignatures: false }));
  assert.equal(t.verifySignatures(), false);
  t.partialSign(devKp); // stand-in for the wallet
  assert.equal(t.verifySignatures(), false);
  t.partialSign(keys[0]); // then the browser's position key
  assert.ok(t.verifySignatures());
});

test("bond buildShape with browser positionKeys: SOL only uses the first key, the spare one is ignored", async () => {
  const keys = [Keypair.generate(), Keypair.generate()].map((k) => k.publicKey.toBase58());
  const r = await shape(okSim, { positionKeys: keys, amountX: 0n });
  assert.deepEqual(r.kinds.filter((k) => k.startsWith("place-")), ["place-sol"]);
  assert.deepEqual(r.placed.map((p) => p.position), [keys[0]]);
});

test("bond buildShape positionKeys: bad, duplicate, too few or the dev's own key is refused", async () => {
  const a = Keypair.generate().publicKey.toBase58();
  await assert.rejects(shape(okSim, { positionKeys: ["not-base58!"] }), /invalid position key/);
  await assert.rejects(shape(okSim, { positionKeys: [a, a] }), /different/);
  await assert.rejects(shape(okSim, { positionKeys: [a] }), /need 2 position keys/);
  await assert.rejects(shape(okSim, { positionKeys: [] }), /one or two/);
  assert.throws(() => B.asPositionKeys([a], a), /dev wallet/);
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
