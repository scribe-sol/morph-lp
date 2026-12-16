// The Guardian signs creator-fee payouts as fee payer: only pump's own programs and a compute budget may be in them,
// and no other signer. sharedFeeStatus must say "not a recipient" for a coin without a pump.fun sharing config.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram, ComputeBudgetProgram, TransactionInstruction, PublicKey } from "@solana/web3.js";
import { checkPayoutIxs, sharedFeeStatus, PUMP } from "../guardian-src/sharedfees.mjs";

const payer = Keypair.generate().publicKey;
const pumpIx = (signers = []) => new TransactionInstruction({ programId: new PublicKey(PUMP), data: Buffer.alloc(8), keys: [{ pubkey: payer, isSigner: true, isWritable: true }, ...signers.map((p) => ({ pubkey: p, isSigner: true, isWritable: false }))] });

test("payout instructions: pump + compute budget only, payer the only signer", async () => {
  assert.ok(checkPayoutIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), pumpIx()], payer));
  assert.throws(() => checkPayoutIxs([pumpIx(), SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 })], payer), /unexpected program/);
  assert.throws(() => checkPayoutIxs([pumpIx([Keypair.generate().publicKey])], payer), /another signer/);
  const conn = { getAccountInfo: async () => null };
  assert.deepEqual(await sharedFeeStatus(conn, Keypair.generate().publicKey.toBase58(), payer.toBase58()), { shared: false, shareBps: 0, active: false });
});
