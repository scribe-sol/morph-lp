// Phantom wants to sign first. The browser now makes the position key, the server builds with its address only,
// the wallet signs, then the position key signs. This checks that order gives a fully valid transaction, and that
// the keeper path (no keys given) still pre-signs with a fresh key.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, SystemProgram, Transaction, PublicKey } from "@solana/web3.js";

const blockhash = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k";
function build(user, positionPub) {
  const tx = new Transaction({ feePayer: user, recentBlockhash: blockhash });
  tx.add(SystemProgram.createAccount({ fromPubkey: user, newAccountPubkey: positionPub, lamports: 1, space: 0, programId: SystemProgram.programId }));
  return tx;
}
const roundTrip = (tx) => Transaction.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));

test("wallet signs first, position key after: all signatures valid", () => {
  const wallet = Keypair.generate(), pos = Keypair.generate();
  const fromServer = roundTrip(build(wallet.publicKey, pos.publicKey));
  assert.ok(fromServer.signatures.every((s) => s.signature === null), "server must not pre-sign");
  fromServer.partialSign(wallet);            // what the wallet does
  const back = roundTrip(fromServer);        // wallet hands it back serialized
  for (const s of back.signatures) if (s.publicKey.equals(pos.publicKey)) back.partialSign(pos);
  assert.ok(back.verifySignatures(), "both signatures valid");
});

test("keeper path still pre-signs with the position key", () => {
  const wallet = Keypair.generate(), pos = Keypair.generate();
  const tx = build(wallet.publicKey, pos.publicKey); tx.partialSign(pos);
  const t2 = roundTrip(tx); t2.partialSign(wallet);
  assert.ok(t2.verifySignatures());
});
