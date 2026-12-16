// The creator-fee claim the site puts first in a keeper re-morph must pass the keeper's own guard (found by Red Team A):
// when the creator's PumpSwap vault token account doesn't exist yet, the SDK adds "create it for the vault", which
// the guard refuses, and every re-morph stopped. netlify/lib/creatorfees.mjs trimCreatorClaim drops that part.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, Transaction } from "@solana/web3.js";
import { createRequire } from "node:module";
// the pump SDK through its CJS build (its ESM build has an import Node rejects outside the bundler)
const { OnlinePumpSdk } = createRequire(import.meta.url)("@pump-fun/pump-sdk");
import { trimCreatorClaim } from "../netlify/lib/creatorfees.mjs";
import { withPriority, snapCompute } from "../netlify/lib/dlmm.mjs";
import { checkTx, PROGRAMS } from "../keeper-src/txguard.mjs";

// same as creatorFeeClaimIxs, with the SDK from above
const claimIxs = async (conn, creator) => trimCreatorClaim(await new OnlinePumpSdk(conn).collectCoinCreatorFeeInstructions(creator, creator), creator);
// exactly what netlify/functions/rebalance.mjs + lib/rebalance.mjs do to a "claim" pre-tx
function asClaimTx(ixs, me) {
  const tx = new Transaction().add(...ixs); withPriority(tx, 50_000); tx.feePayer = me; tx.recentBlockhash = Keypair.generate().publicKey.toBase58(); snapCompute(tx);
  return tx;
}
const tokenAcct = { owner: { equals: (p) => p.toBase58() === PROGRAMS.TOKEN, toBase58: () => PROGRAMS.TOKEN }, data: Buffer.alloc(165), lamports: 2_039_280, executable: false };

test("vault token account missing: only the bonding-curve claim, and the keeper accepts it", async () => {
  const me = Keypair.generate().publicKey, pool = Keypair.generate().publicKey.toBase58();
  const conn = { rpcEndpoint: "http://mock", commitment: "confirmed", getMultipleAccountsInfo: async (ks) => ks.map(() => null) };
  const ixs = await claimIxs(conn, me);
  assert.deepEqual(ixs.map((i) => i.programId.toBase58()), [PROGRAMS.PUMP]);
  assert.equal(checkTx(asClaimTx(ixs, me), { me, guardian: null, pools: [pool] }), null);
});

test("vault token account exists: both claims are kept, and the keeper accepts them", async () => {
  const me = Keypair.generate().publicKey, pool = Keypair.generate().publicKey.toBase58();
  // vault token account exists, the creator's own wrapped-SOL account doesn't (the SDK creates and closes it, all this wallet's)
  const conn = { rpcEndpoint: "http://mock", commitment: "confirmed", getMultipleAccountsInfo: async (ks) => ks.map((_, i) => (i === 0 ? tokenAcct : null)) };
  const ixs = await claimIxs(conn, me);
  assert.ok(ixs.some((i) => i.programId.toBase58() === PROGRAMS.PUMP_AMM), "PumpSwap claim kept");
  assert.equal(checkTx(asClaimTx(ixs, me), { me, guardian: null, pools: [pool] }), null);
});
