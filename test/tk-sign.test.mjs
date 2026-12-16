// signTx must hand back the real signed transaction bytes. Turnkey's helper returns "0x…" and Buffer.from(…, "hex")
// stops at the "x", which once gave the hosted keeper 0 bytes ("failed to deserialize transaction").
// A local stand-in for Turnkey signs with a throwaway key; the returned bytes must decode and verify.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { p256 } from "@noble/curves/p256";

const keeper = Keypair.generate();
let mode = "good";
const srv = http.createServer((req, res) => {
  let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => {
    const b = JSON.parse(d || "{}");
    if (mode === "refuse") { res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ activity: { id: "a2", status: "ACTIVITY_STATUS_FAILED", type: b.type, organizationId: b.organizationId, result: {}, failure: { message: "policy denied" } } })); }
    if (mode === "down") { res.writeHead(503, { "content-type": "text/plain" }); return res.end("down"); }
    const t = Transaction.from(Buffer.from(b.parameters.unsignedTransaction, "hex"));
    t.partialSign(keeper);
    const signed = mode === "empty" ? "" : t.serialize({ requireAllSignatures: false }).toString("hex");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ activity: { id: "a1", status: "ACTIVITY_STATUS_COMPLETED", type: b.type, organizationId: b.organizationId, result: { signTransactionResult: { signedTransaction: signed } } } }));
  });
});

test("signTx returns decodable, correctly signed bytes", async (t) => {
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  process.env.TURNKEY_API_BASE = `http://127.0.0.1:${srv.address().port}`;
  const { signTx, refusedByTurnkey } = await import("../guardian-src/tk-sign.mjs");
  const { canary } = await import("../guardian-src/turnkey.mjs");
  const priv = Buffer.from(p256.utils.randomPrivateKey());
  const key = { privateKey: priv.toString("hex"), publicKey: Buffer.from(p256.getPublicKey(priv, true)).toString("hex") };
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  tx.recentBlockhash = Keypair.generate().publicKey.toBase58(); tx.feePayer = keeper.publicKey;
  const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });

  const signed = await signTx({ key, subOrgId: "org", keeper: keeper.publicKey.toBase58(), tx: raw });
  assert.equal(signed.length, raw.length, "signed transaction has the same length as the unsigned one");
  const back = Transaction.from(signed);
  assert.ok(back.verifySignatures(), "keeper signature verifies");

  const K = keeper.publicKey.toBase58();
  mode = "empty";
  await assert.rejects(signTx({ key, subOrgId: "org", keeper: K, tx: raw }), (e) => e.turnkeySigned === true && !refusedByTurnkey(e));

  // the theft canary: passes only on a real refusal, never when Turnkey signed or couldn't be reached
  mode = "good";  await assert.rejects(canary({ key, subOrgId: "org", keeper: K }), /signed a transfer to a stranger/);
  mode = "empty"; await assert.rejects(canary({ key, subOrgId: "org", keeper: K }), /signed a transfer to a stranger/);
  mode = "down";  await assert.rejects(canary({ key, subOrgId: "org", keeper: K }), /couldn't run/);
  mode = "refuse"; assert.equal(await canary({ key, subOrgId: "org", keeper: K }), true);

  // classification
  assert.equal(refusedByTurnkey(new TypeError("fetch failed")), false);
  assert.equal(refusedByTurnkey(Object.assign(new Error("Turnkey error 8: rate limited"), { name: "TurnkeyRequestError", code: 8 })), false);
  assert.equal(refusedByTurnkey(Object.assign(new Error("Consensus needed"), { name: "TurnkeyActivityError", activityStatus: "ACTIVITY_STATUS_CONSENSUS_NEEDED" })), false);
  assert.equal(refusedByTurnkey(Object.assign(new Error("Activity a1 was rejected"), { name: "TurnkeyActivityError", activityStatus: "ACTIVITY_STATUS_REJECTED" })), true);
});
