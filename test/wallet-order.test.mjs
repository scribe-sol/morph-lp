// site/wallet-core.mjs: batches whose steps depend on each other go to the wallet one step at a time, each only after
// the one before has confirmed. Signed together, a later step is test-run by the wallet (Phantom) against the chain
// before the earlier one changed it, fails that test-run, and Phantom shows "This dApp could be malicious".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { addKeySigs, freshenTx, relayOne, signEachInOrder, SETTLE_MS } from "../site/wallet-core.mjs";

const oldHash = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", newHash = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const owner = Keypair.generate();
const legacy = (...signers) => {
  const t = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: oldHash });
  for (const s of signers) t.add(SystemProgram.transfer({ fromPubkey: s.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  return Transaction.from(t.serialize({ requireAllSignatures: false, verifySignatures: false }));
};
const versioned = (...signers) => new VersionedTransaction(new TransactionMessage({
  payerKey: signers[0].publicKey, recentBlockhash: oldHash,
  instructions: signers.map((s) => SystemProgram.transfer({ fromPubkey: s.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })),
}).compileToV0Message());
const idOf = (t) => (t instanceof VersionedTransaction ? t.message.staticAccountKeys.at(-2) : t.instructions.at(-1).keys[1].pubkey).toBase58();
function stubFetch(answer) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return answer(String(url), init); };
  return { calls, restore: () => (globalThis.fetch = real) };
}
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
// a wallet that logs every prompt; signs as the owner
const wallet = (log, { sendable = false } = {}) => ({
  publicKey: owner.publicKey,
  signTransaction: async (t) => { log.push(`sign ${idOf(t)}`); if (t instanceof VersionedTransaction) t.sign([owner]); else t.partialSign(owner); return t; },
  ...(sendable ? { signAndSendTransaction: async (t) => { log.push(`wallet-send ${idOf(t)}`); return { signature: "5".repeat(88) }; } } : {}),
});

test("signEachInOrder: the wallet sees a step only after the one before it confirmed, with a pause between", async () => {
  const log = [], p1 = Keypair.generate();
  const txs = [legacy(owner), legacy(owner, p1), legacy(owner)];
  const ids = txs.map(idOf);
  const sigs = await signEachInOrder({
    provider: wallet(log), txs, keys: [p1],
    send: async (t, i) => { assert.equal(t.verifySignatures(), true, "the wallet and the page's key both signed before sending"); log.push(`sent ${i}`); await new Promise((r) => setTimeout(r, 2)); log.push(`confirmed ${i}`); return `sig${i}`; },
    sleep: async (ms) => { log.push(`pause ${ms}`); },
  });
  assert.deepEqual(sigs, ["sig0", "sig1", "sig2"]);
  assert.deepEqual(log, [
    `sign ${ids[0]}`, "sent 0", "confirmed 0", `pause ${SETTLE_MS}`,
    `sign ${ids[1]}`, "sent 1", "confirmed 1", `pause ${SETTLE_MS}`,
    `sign ${ids[2]}`, "sent 2", "confirmed 2",
  ]);
});

test("signEachInOrder: a wallet-only step goes through signAndSendTransaction when an owner is given; a keyed step doesn't", async () => {
  const log = [], p1 = Keypair.generate();
  const txs = [legacy(owner), legacy(owner, p1)];
  const f = stubFetch(() => json({ state: "confirmed" }));
  try {
    const sigs = await signEachInOrder({ provider: wallet(log, { sendable: true }), owner: owner.publicKey.toBase58(), txs, keys: [p1], send: async () => { log.push("relay"); return "r"; }, sleep: async () => {} });
    assert.equal(sigs.length, 2);
    assert.deepEqual(log, [`wallet-send ${idOf(txs[0])}`, `sign ${idOf(txs[1])}`, "relay"]);
  } finally { f.restore(); }
  // no owner (devnet): every step is signed and sent by the page
  const log2 = [];
  await signEachInOrder({ provider: wallet(log2, { sendable: true }), txs: [legacy(owner)], send: async () => "x", sleep: async () => {} });
  assert.match(log2[0], /^sign /);
});

test("signEachInOrder: stops at the first failure, says where, and keeps the wallet's own error code", async () => {
  const txs = [legacy(owner), legacy(owner), legacy(owner)];
  let n = 0;
  await assert.rejects(
    signEachInOrder({ provider: wallet([]), txs, send: async () => { if (n++ === 1) throw new Error("boom"); return "s"; }, sleep: async () => {} }),
    (e) => e.at === 1 && e.sigs.length === 1 && /boom/.test(e.message),
  );
  const declined = { provider: { signTransaction: async () => { throw { code: 4001, message: "User rejected the request." }; } } };
  await assert.rejects(signEachInOrder({ ...declined, txs, send: async () => "s", sleep: async () => {} }), (e) => e.code === 4001 && e.at === 0 && e.sigs.length === 0);
  let sends = 0;
  await signEachInOrder({ provider: wallet([]), txs: [], send: async () => { sends++; return "s"; } });
  assert.equal(sends, 0);
});

test("freshenTx: a new blockhash only on a transaction nothing has signed (legacy and versioned)", async () => {
  const get = async () => ({ blockhash: newHash, lastValidBlockHeight: 123 });
  const a = legacy(owner); await freshenTx(a, get);
  assert.equal(a.recentBlockhash, newHash); assert.equal(a.lastValidBlockHeight, 123);
  const b = legacy(owner); b.partialSign(owner); await freshenTx(b, get);
  assert.equal(b.recentBlockhash, oldHash, "a signed transaction keeps its blockhash (changing it would break the signature)");
  const v = versioned(owner); await freshenTx(v, get);
  assert.equal(v.message.recentBlockhash, newHash);
  const vs = versioned(owner); vs.sign([owner]); await freshenTx(vs, get);
  assert.equal(vs.message.recentBlockhash, oldHash);
  const c = legacy(owner); await freshenTx(c, async () => { throw new Error("down"); });
  assert.equal(c.recentBlockhash, oldHash, "no answer: left as it was");
});

test("addKeySigs: a versioned transaction gets the page key's signature after the wallet's (the launch mint)", async () => {
  const mint = Keypair.generate(), stranger = Keypair.generate();
  const t = versioned(owner, mint);
  await wallet([]).signTransaction(t);
  addKeySigs([t], [mint, stranger]);
  assert.ok(t.signatures.every((s) => s.some((b) => b !== 0)), "both required signatures filled");
  VersionedTransaction.deserialize(t.serialize());
  const solo = versioned(owner); await wallet([]).signTransaction(solo);
  assert.doesNotThrow(() => addKeySigs([solo], [mint]), "a key the transaction doesn't ask for is skipped");
});

test("relayOne: waits for a pending transaction to confirm; a failed one throws its reason", async () => {
  const signedTx = () => { const t = legacy(owner); t.partialSign(owner); return t; };
  let f = stubFetch((url) => (url.startsWith("/api/send") ? json({ results: [{ ok: true, sig: "abc", pending: true }] }) : json({ state: "confirmed" })));
  try { assert.equal(await relayOne(signedTx()), "abc"); assert.ok(f.calls.some((c) => c.url.startsWith("/api/status"))); } finally { f.restore(); }
  f = stubFetch(() => json({ results: [{ ok: false, sig: null, err: "not enough SOL in the wallet for fees and rent" }] }));
  try { await assert.rejects(relayOne(signedTx()), /not enough SOL/); } finally { f.restore(); }
  f = stubFetch(() => json({ error: "bad transaction" }, false));
  try { await assert.rejects(relayOne(signedTx()), /bad transaction/); } finally { f.restore(); }
});

test("pages: dependent batches are never signed in one approval", () => {
  const src = (p) => readFileSync(new URL(`../site/${p}.ts`, import.meta.url), "utf8");
  // /bond: lock, place the shape, seal; /launch: create, then a first buy
  for (const p of ["bond", "launch"]) {
    assert.match(src(p), /signEachInOrder\(/, `${p}.ts signs its steps one at a time`);
    assert.doesNotMatch(src(p), /signAll\(/, `${p}.ts still signs a whole batch at once`);
  }
  // /me: the close and the Jupiter sale are not signed together; the sale is built after the close lands
  const me = src("me");
  assert.doesNotMatch(me, /signAll\(/, "me.ts signs a batch at once");
  assert.doesNotMatch(me, /presigned/, "me.ts pre-signs the sale with the close");
  // /app: a run of steps that need position keys is no longer one approval
  const app = src("app");
  assert.doesNotMatch(app, /while \(j < n && !solo\(txs\[j\]\)\) j\+\+/, "app.ts groups keyed steps into one approval");
});
