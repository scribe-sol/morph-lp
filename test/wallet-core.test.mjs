// site/wallet-core.mjs: the signing and sending every wallet page shares (/app, /me, /bond, /launch, /run).
import test from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { b64ToBytes, bytesToB64, bs58enc, SIG58, walletOnly, canWalletSend, signAll, addKeySigs, relay, waitConfirmed, walletSendOne, liveAddress, walletMoved, fromWalletText } from "../site/wallet-core.mjs";
import { readFileSync } from "node:fs";

const blockhash = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k";
const owner = Keypair.generate(), other = Keypair.generate();
const legacy = (...signers) => {
  const t = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: blockhash });
  for (const s of signers) t.add(SystemProgram.transfer({ fromPubkey: s.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  // as the pages get them: unsigned bytes from the server, read back with Transaction.from
  return Transaction.from(t.serialize({ requireAllSignatures: false, verifySignatures: false }));
};
const versioned = (...signers) => new VersionedTransaction(new TransactionMessage({
  payerKey: signers[0].publicKey, recentBlockhash: blockhash,
  instructions: signers.map((s) => SystemProgram.transfer({ fromPubkey: s.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })),
}).compileToV0Message());

// stubs the global fetch for one test; returns the calls it saw
function stubFetch(answer) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return answer(String(url), init); };
  return { calls, restore: () => (globalThis.fetch = real) };
}
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

test("base64 round trip matches Node's own encoder", () => {
  for (const n of [0, 1, 2, 3, 255, 1232]) {
    const u = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    assert.equal(bytesToB64(u), Buffer.from(u).toString("base64"));
    assert.deepEqual(b64ToBytes(bytesToB64(u)), u);
  }
  const tx = legacy(owner); tx.sign(owner);
  assert.equal(bytesToB64(tx.serialize()), tx.serialize().toString("base64")); // a Buffer from web3.js encodes the same
});

test("bs58enc matches the bs58 package, leading zeros included", () => {
  for (const u of [new Uint8Array(64).fill(7), Uint8Array.from([0, 0, 1, 2, 3]), new Uint8Array(3), Keypair.generate().secretKey]) assert.equal(bs58enc(u), bs58.encode(u));
  const sig = Keypair.generate().secretKey; // 64 bytes, like a signature
  assert.ok(SIG58.test(bs58enc(sig)));
});

test("walletOnly: only the owner signs, and nothing is signed yet (legacy and versioned)", () => {
  const me = owner.publicKey.toBase58();
  assert.equal(walletOnly(legacy(owner), me), true);
  assert.equal(walletOnly(versioned(owner), me), true);
  assert.equal(walletOnly(legacy(owner), other.publicKey.toBase58()), false, "someone else's transaction");
  assert.equal(walletOnly(legacy(owner, other), me), false, "needs a second signer");
  assert.equal(walletOnly(versioned(owner, other), me), false, "versioned, second signer");
  const signed = legacy(owner); signed.sign(owner);
  assert.equal(walletOnly(signed, me), false, "already signed");
  const vs = versioned(owner); vs.sign([owner]);
  assert.equal(walletOnly(vs, me), false, "versioned, already signed");
});

test("canWalletSend needs signAndSendTransaction, at least one transaction, and every one wallet-only", () => {
  const me = owner.publicKey.toBase58(), p = { signAndSendTransaction() {} };
  assert.equal(canWalletSend(p, me, [legacy(owner), legacy(owner)]), true);
  assert.equal(canWalletSend(p, me, []), false);
  assert.equal(canWalletSend({}, me, [legacy(owner)]), false);
  assert.equal(canWalletSend(null, me, [legacy(owner)]), false);
  assert.equal(canWalletSend(p, me, [legacy(owner), legacy(owner, other)]), false);
});

test("signAll: one signAllTransactions approval for a batch, one signTransaction at a time otherwise, in order", async () => {
  const seen = [];
  const both = { signAllTransactions: async (t) => { seen.push(["all", t.length]); return t.map((x) => x + "!"); }, signTransaction: async (t) => { seen.push(["one", t]); return t + "?"; } };
  assert.deepEqual(await signAll(both, ["a", "b"]), ["a!", "b!"]);
  assert.deepEqual(await signAll(both, ["a"]), ["a?"]); // a single one goes through signTransaction
  assert.deepEqual(seen, [["all", 2], ["one", "a"]]);
  const order = [];
  const oneOnly = { signTransaction: async (t) => { order.push(`start ${t}`); await new Promise((r) => setTimeout(r, 5)); order.push(`end ${t}`); return t + "?"; } };
  assert.deepEqual(await signAll(oneOnly, ["a", "b", "c"]), ["a?", "b?", "c?"]);
  assert.deepEqual(order, ["start a", "end a", "start b", "end b", "start c", "end c"], "never two wallet prompts at once");
  assert.deepEqual(await signAll(both, []), []);
  await assert.rejects(signAll({ signTransaction: async () => { throw new Error("User rejected the request."); } }, ["a"]), /rejected/);
  // a wallet whose signAllTransactions hands back a short list: stop before anything is sent
  await assert.rejects(signAll({ signAllTransactions: async (t) => t.slice(0, 1) }, ["a", "b"]), /signed 1 of 2 transactions; nothing was sent/);
});

test("addKeySigs: the wallet signs first, then the page's keys; the result verifies", () => {
  const pos = Keypair.generate(), unused = Keypair.generate();
  const t = legacy(owner, pos);
  t.partialSign(owner); // stands in for the wallet
  const [out] = addKeySigs([t], [pos, unused]);
  assert.equal(out, t);
  assert.equal(t.verifySignatures(), true);
  assert.equal(t.signatures.length, 2, "a key the transaction doesn't ask for adds nothing");
  const lone = legacy(owner); lone.partialSign(owner);
  addKeySigs([lone], [pos]);
  assert.equal(lone.verifySignatures(), true);
});

test("relay posts every transaction as base64 to /api/send and hands back the response", async () => {
  const f = stubFetch(() => json({ results: [] }));
  try {
    const a = Uint8Array.from([1, 2, 3]), b = Uint8Array.from([250, 0]);
    const r = await relay([a, b]);
    assert.deepEqual(await r.json(), { results: [] });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, "/api/send");
    assert.equal(f.calls[0].init.method, "POST");
    assert.equal(f.calls[0].init.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(f.calls[0].init.body), { txs: [bytesToB64(a), bytesToB64(b)] });
  } finally { f.restore(); }
});

test("walletSendOne: wallet signs and sends, the signature is reported, then waits for /api/status", async () => {
  const sigBytes = Keypair.generate().secretKey, sig = bs58.encode(sigBytes);
  const f = stubFetch((url) => json({ state: url.includes(encodeURIComponent(sig)) ? "confirmed" : "?" }));
  try {
    let sent = "";
    assert.equal(await walletSendOne({ signAndSendTransaction: async () => ({ signature: sigBytes }) }, {}, (s) => (sent = s)), sig);
    assert.equal(sent, sig);
    assert.equal(await walletSendOne({ signAndSendTransaction: async () => sig }, {}), sig, "a wallet that answers with the string");
    assert.equal(f.calls[0].url, `/api/status?sig=${encodeURIComponent(sig)}`);
    await assert.rejects(walletSendOne({ signAndSendTransaction: async () => ({ signature: "nope" }) }, {}), /didn't return a transaction signature/);
  } finally { f.restore(); }
});

test("waitConfirmed: a failed transaction throws with the chain's error; no answer in time throws pending", async () => {
  let f = stubFetch(() => json({ state: "failed", err: { InstructionError: [0, "Custom"] } }));
  try { await assert.rejects(waitConfirmed("x"), /failed on chain \(\{"InstructionError":\[0,"Custom"\]\}\)/); } finally { f.restore(); }
  f = stubFetch(() => json(null, false));
  try {
    await assert.rejects(waitConfirmed("abc", 1), (e) => e.pending === true && /hasn't confirmed after 0 s.*abc/.test(e.message));
  } finally { f.restore(); }
});

// A wallet without signAllTransactions (some mobile and older wallets): every transaction of a batch must still be
// signed, one prompt at a time and in order, and every one sent. /app, /bond and /launch used to sign only the first.
const keyWallet = (kp, log) => ({
  publicKey: kp.publicKey,
  signTransaction: async (t) => {
    log.push(`open ${log.filter((x) => x.startsWith("open")).length}`);
    await new Promise((r) => setTimeout(r, 3));
    if (t instanceof VersionedTransaction) t.sign([kp]); else t.partialSign(kp);
    log.push("close");
    return t;
  },
});

test("no signAllTransactions: a legacy batch with position keys (/app, /bond) is signed in full, in order, and all of it relayed", async () => {
  const prompts = [], w = keyWallet(owner, prompts);
  const p1 = Keypair.generate(), p2 = Keypair.generate();
  const txs = [legacy(owner), legacy(owner, p1), legacy(owner, p2)];
  const ids = txs.map((t) => t.instructions[t.instructions.length - 1].keys[1].pubkey.toBase58());
  const signed = addKeySigs(await signAll(w, txs), [p1, p2]);
  assert.equal(signed.length, 3, "no transaction dropped");
  assert.deepEqual(prompts, ["open 0", "close", "open 1", "close", "open 2", "close"], "one wallet prompt at a time");
  assert.deepEqual(signed.map((t) => t.instructions[t.instructions.length - 1].keys[1].pubkey.toBase58()), ids, "same order as the server sent");
  for (const t of signed) assert.equal(t.verifySignatures(), true);
  const f = stubFetch(() => json({ results: [{ ok: true, sig: "s" }] }));
  try {
    for (const t of signed) await relay([t.serialize()]); // the pages relay one per request
    const sent = f.calls.map((c) => JSON.parse(c.init.body).txs);
    assert.deepEqual(sent, signed.map((t) => [bytesToB64(t.serialize())]), "every transaction sent once, in order");
  } finally { f.restore(); }
});

test("no signAllTransactions: a versioned launch batch (/launch) is signed in full, then the mint key signs", async () => {
  const prompts = [], w = keyWallet(owner, prompts), mint = Keypair.generate();
  const txs = [versioned(owner, mint), versioned(owner)];
  const signed = await signAll(w, txs);
  assert.equal(signed.length, 2);
  assert.deepEqual(prompts, ["open 0", "close", "open 1", "close"]);
  const mk = mint.publicKey.toBase58();
  for (const tx of signed) { // as site/launch.ts does it
    const keys = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map((k) => k.toBase58());
    if (keys.includes(mk)) tx.sign([mint]);
  }
  for (const tx of signed) {
    assert.ok(tx.signatures.every((s) => s.some((b) => b !== 0)), "every required signature filled");
    VersionedTransaction.deserialize(tx.serialize()); // serializes cleanly
  }
});

test("the pages sign batches through signAll or signEachInOrder (no first-only or parallel-prompt fallback left)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const page of ["app", "bond", "launch", "me"]) {
    const src = readFileSync(new URL(`../site/${page}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /signTransaction\(txs\[0\]\)/, `${page}.ts signs only the first transaction somewhere`);
    assert.doesNotMatch(src, /Promise\.all\([^)]*signTransaction/, `${page}.ts opens several wallet prompts at once`);
    assert.doesNotMatch(src, /\.signAllTransactions\(/, `${page}.ts calls signAllTransactions directly instead of signAll`);
    assert.match(src, /await signAll\(|signEachInOrder\(/, `${page}.ts doesn't use signAll or signEachInOrder`);
  }
});

// A real-money test: the page built with a stale connection (the user's other Phantom account) and Phantom refused. Pages
// now read the wallet's account at the moment they build and sign, show it, and drop what was built after a switch.
test("which wallet: the account the wallet reports now, shown as From wallet ABCD…WXYZ", () => {
  const A = owner.publicKey.toBase58(), B = other.publicKey.toBase58();
  const phantom = { publicKey: owner.publicKey };
  assert.equal(liveAddress(phantom), A);
  assert.equal(liveAddress({ publicKey: null }), "");
  assert.equal(liveAddress(null), "");
  assert.equal(liveAddress({ get publicKey() { throw new Error("locked"); } }), "");
  assert.equal(walletMoved(phantom, A), false);
  phantom.publicKey = other.publicKey; // the user switched accounts in Phantom
  assert.equal(walletMoved(phantom, A), true);
  assert.equal(walletMoved({}, A), false, "a wallet that reports no key isn't treated as switched");
  assert.equal(fromWalletText(B), `From wallet ${B.slice(0, 4)}…${B.slice(-4)}`);
  const w = readFileSync(new URL("../site/wallet.ts", import.meta.url), "utf8");
  assert.match(w, /export \{ liveAddress, walletMoved, fromWalletText,/);
});

test("which wallet: Atlas builds for the current account, shows it, and rebuilds after a switch", () => {
  const ui = readFileSync(new URL("../site/atlas-deploy.ts", import.meta.url), "utf8");
  // built for the account selected now, after connecting
  assert.match(ui, /const w = \{ provider: c\.provider, address: liveAddress\(c\.provider\) \|\| c\.address \};/);
  assert.match(ui, /owner: w\.address, mint: o\.coin/);
  // the preview names it; a switch (or disconnect) during the build shows no preview
  assert.match(ui, /building = w\.address;\n      const g0 = gen;/);
  assert.match(ui, /if \(g0 !== gen \|\| walletMoved\(w\.provider, w\.address\)\) \{ out\.innerHTML = `<p>Your wallet switched[^`]*Press Preview again\.<\/p>`; return; \}\n      out\.innerHTML = `<p style="margin:6px 0"><b>\$\{esc\(fromWalletText\(w\.address\)\)\}<\/b><\/p>` \+ atlasPreviewHtml/);
  // accountChanged drops what was built; Approve checks again, and so does each step before the wallet is asked
  assert.match(ui, /p\.on\("accountChanged", /);
  // compared with what was built or is being built; null (disconnect) counts as a switch; mid-run it stops the run
  assert.match(ui, /const was = builtFor \|\| building;/);
  assert.match(ui, /else \{ builtFor = ""; gen\+\+; \}/);
  assert.match(ui, /dropBuilt\("Your wallet switched to another account/);
  assert.match(ui, /if \(g === gen\) sign\(/);
  assert.match(ui, /if \(walletMoved\(w\.provider, w\.address\) \|\| builtFor !== w\.address\) \{ dropBuilt\([^)]*\); return; \}\n    busy = true;/);
  assert.match(ui, /onStep: \(i: number\) => \{\n\s*if \(walletMoved\(w\.provider, w\.address\) \|\| builtFor !== w\.address\) throw/);
});

test("which wallet: /run shows it in Start and the deposit confirm, follows a switch, and never sends for another account", () => {
  const run = readFileSync(new URL("../site/run.ts", import.meta.url), "utf8");
  assert.equal(run.match(/wallet = c;/g).length, 1, "every connect goes through setWallet");
  // walletButton (wallet.ts) follows accountChanged for every page; /run closes open confirms, then uses the new account
  assert.match(readFileSync(new URL("../site/wallet.ts", import.meta.url), "utf8"), /c\.provider\.on\("accountChanged", /);
  assert.match(run, /if \(c\?\.address !== wallet\?\.address\) \{\n[^\n]*\n    setup = null; keepers = \[\]; renderMine\(\[\]\);/);
  assert.match(run, /if \(!list\.length\) \{ box\.innerHTML = ""; cardHtml\.clear\(\); confirmFor\.clear\(\); return; \}/, "no cards, no open confirms");
  assert.match(run, /<p class="small mute" id="h-from"><\/p>/, "From wallet under Start");
  assert.match(run, /el\.textContent = wallet \? fromWalletText\(wallet\.address\) : ""/);
  assert.match(run, /cardMsg\(pool, \{ text: rv\.text!, warns: rv\.warns, from \}\);/, "From wallet in the deposit confirm");
  assert.match(run, /<p class="cf-from">\$\{esc\(fromWalletText\(m\.from\)\)\}<\/p>/);
  const conf = run.slice(run.indexOf("async function confirmDeposit("), run.indexOf("async function act("));
  assert.match(conf, /if \(walletMoved\(wallet\.provider, c\.from\) \|\| wallet\.address !== c\.from\) \{[\s\S]*?Nothing was sent[\s\S]*?return;\n  \}\n  cardMsg\(pool, \{ busy/);
  assert.ok(conf.indexOf("walletMoved(") < conf.indexOf("sendDeposit("));
  const sign = run.slice(run.indexOf("async function sign("), run.indexOf("async function find("));
  assert.ok(sign.indexOf("walletMoved(") > 0 && sign.indexOf("walletMoved(") < sign.indexOf("signHosted("), "Start / Withdraw / Resume check the account before signing");
  assert.match(run, /if \(wallet\?\.address !== me\) return;/, "a keeper list read for the old account is never shown for the new one");
  assert.ok(sign.indexOf("if (!wallet) throw") > 0 && sign.indexOf("if (!wallet) throw") < sign.indexOf("walletMoved("), "a disconnected wallet gets a plain message");
  // every signHosted call on /run (Start/Withdraw/Resume, Start after a graduation, SOL-only wall, Sniper, DLMM Pro) checks the account first
  const at = [...run.matchAll(/signHosted\(\{/g)].map((m) => m.index);
  assert.equal(at.length, 6);
  for (const i of at) assert.match(run.slice(i - 400, i), /if \(walletMoved\(wallet\.provider, wallet\.address\)\) throw[^\n]*\n[^\n]*\n?[^\n]*\n?[^\n]*$/);
});
