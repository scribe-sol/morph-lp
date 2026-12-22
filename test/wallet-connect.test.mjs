// site/wallet-core.mjs + site/wallet.ts: connecting a wallet, and the connection carrying across every page.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { pickInjected, pickStandard, walletName, fromStandard, restoreWallet, SAVED_KEY, signAll, walletSendOne, addKeySigs, walletOnly } from "../site/wallet-core.mjs";

const owner = Keypair.generate(), A = owner.publicKey.toBase58();
const blockhash = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k";
const ix = () => SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 });
const legacy = () => { const t = new Transaction({ feePayer: owner.publicKey, recentBlockhash: blockhash }); t.add(ix()); return t; };
const versioned = () => new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey, recentBlockhash: blockhash, instructions: [ix()] }).compileToV0Message());

// an injected provider (Phantom-like): trusted = connects silently; log records every connect call
const injected = (flags, { trusted = false, log = [] } = {}) => ({
  ...flags, publicKey: null, log,
  async connect(o) {
    log.push(o?.onlyIfTrusted ? "silent" : "popup");
    if (o?.onlyIfTrusted && !trusted) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
    this.publicKey = owner.publicKey; return { publicKey: owner.publicKey };
  },
});
// a wallet-standard wallet that really signs with `owner`
function standard(name = "Glow", { trusted = true, log = [] } = {}) {
  const account = { address: A, publicKey: owner.publicKey.toBytes(), chains: ["solana:mainnet"] };
  const sign = (bytes) => {
    try { const t = VersionedTransaction.deserialize(bytes); t.sign([owner]); return t.serialize(); } catch {}
    const t = Transaction.from(bytes); t.partialSign(owner); return t.serialize({ requireAllSignatures: false });
  };
  let onChange = null;
  return {
    name, chains: ["solana:mainnet", "solana:devnet"], accounts: [], log, emit: (c) => onChange?.(c),
    features: {
      "standard:connect": { connect: async (o) => { log.push(o?.silent ? "silent" : "popup"); return { accounts: o?.silent && !trusted ? [] : [account] }; } },
      "standard:disconnect": { disconnect: async () => { log.push("disconnect"); } },
      "standard:events": { on: (ev, cb) => { if (ev === "change") onChange = cb; return () => {}; } },
      "solana:signTransaction": { signTransaction: async (...ins) => { log.push(`sign ${ins.length} ${ins[0].chain}`); return ins.map((i) => ({ signedTransaction: sign(i.transaction) })); } },
      "solana:signAndSendTransaction": { signAndSendTransaction: async () => [{ signature: new Uint8Array(64).fill(7) }] },
      "solana:signMessage": { signMessage: async ({ message }) => [{ signedMessage: message, signature: new Uint8Array(64).fill(1) }] },
    },
  };
}

test("pickInjected: Phantom, then Solflare, Backpack, window.solana; skips objects that can't connect", () => {
  const ph = injected({ isPhantom: true }), sf = injected({ isSolflare: true }), bp = injected({ isBackpack: true });
  assert.equal(pickInjected({ phantom: { solana: ph }, solflare: sf, solana: ph }), ph);
  assert.equal(pickInjected({ solflare: sf, backpack: bp }), sf);
  assert.equal(pickInjected({ backpack: bp }), bp);
  assert.equal(pickInjected({ phantom: {}, solflare: { isSolflare: true }, solana: bp }), bp);
  assert.equal(pickInjected({}), null);
  assert.equal(walletName(ph), "Phantom"); assert.equal(walletName(sf), "Solflare"); assert.equal(walletName({}), "");
});

test("pickStandard: only Solana wallets that connect and sign; the preferred name first", () => {
  const evm = { name: "Eth", chains: ["eip155:1"], features: { "standard:connect": {}, "solana:signTransaction": {} } };
  const noSign = { name: "View", chains: ["solana:mainnet"], features: { "standard:connect": {} } };
  const g = standard("Glow"), s = standard("Solflare");
  assert.equal(pickStandard([evm, noSign, g, s]), g);
  assert.equal(pickStandard([evm, noSign, g, s], "Solflare"), s);
  assert.equal(pickStandard([evm, noSign]), null);
});

test("fromStandard: connect, sign (legacy + versioned, one approval for many), send, message, account change, disconnect", async () => {
  const w = standard("Glow"), p = fromStandard(w);
  assert.equal(p.publicKey, null);
  await assert.rejects(p.signTransaction(legacy()), /isn't connected/);
  const r = await p.connect();
  assert.equal(r.publicKey.toString(), A); assert.equal(p.publicKey.toBase58(), A); assert.equal(walletName(p), "Glow");
  const [l, v] = await signAll(p, [legacy(), versioned()]);
  assert.deepEqual(w.log.slice(-1), ["sign 2 solana:mainnet"]);
  assert.ok(l instanceof Transaction && l.verifySignatures(), "legacy comes back as a signed Transaction");
  assert.ok(v instanceof VersionedTransaction && v.signatures[0].some((b) => b !== 0), "versioned comes back signed");
  assert.ok((await p.signTransaction(legacy())).verifySignatures());
  // signAndSendTransaction's Uint8Array signature goes through the existing send path
  const real = globalThis.fetch; globalThis.fetch = async () => ({ ok: true, json: async () => ({ state: "confirmed" }) });
  try { assert.match(await walletSendOne(p, legacy()), /^[1-9A-HJ-NP-Za-km-z]{60,100}$/); } finally { globalThis.fetch = real; }
  assert.equal((await p.signMessage(new Uint8Array([1]))).signature.length, 64);
  const seen = []; p.on("accountChanged", (pk) => seen.push(pk?.toString() ?? null));
  w.emit({ accounts: [] }); assert.deepEqual(seen, [null]); assert.equal(p.publicKey, null);
  await p.connect(); await p.disconnect(); assert.equal(p.publicKey, null); assert.equal(w.log.at(-1), "disconnect");
});

test("fromStandard: onlyIfTrusted is a silent connect, and an untrusted site gets no address and no pop-up", async () => {
  const w = standard("Glow", { trusted: false }), p = fromStandard(w);
  await assert.rejects(p.connect({ onlyIfTrusted: true }), /not trusted/);
  assert.deepEqual(w.log, ["silent"]);
});

test("restoreWallet: never connected here (or pressed Disconnect) = stays disconnected, nothing is asked", async () => {
  const log = [], ph = injected({ isPhantom: true }, { trusted: true, log }), s = standard("Phantom");
  assert.equal(await restoreWallet({ injected: ph, standards: [s], saved: "" }), null);
  assert.deepEqual(log, []); assert.deepEqual(s.log, []);
});

test("restoreWallet: Phantom/Backpack reconnect silently when trusted; untrusted never opens a pop-up", async () => {
  for (const flag of ["isPhantom", "isBackpack"]) {
    const log = [], p = injected({ [flag]: true }, { trusted: true, log });
    const c = await restoreWallet({ injected: p, saved: A });
    assert.equal(c.provider, p); assert.equal(c.address, A); assert.deepEqual(log, ["silent"]);
    const log2 = [], u = injected({ [flag]: true }, { log: log2 }), s = standard(flag === "isPhantom" ? "Phantom" : "Backpack", { trusted: false });
    assert.equal(await restoreWallet({ injected: u, standards: [s], saved: A }), null);
    assert.deepEqual(log2, ["silent"]); assert.deepEqual(s.log, []);
  }
});

test("restoreWallet: Solflare (no onlyIfTrusted) is never asked by connect(); its wallet-standard twin is asked silently", async () => {
  const log = [], sf = injected({ isSolflare: true }, { log });
  // already connected: used as is
  const on = { ...injected({ isSolflare: true }, { log }), isConnected: true, publicKey: owner.publicKey };
  assert.equal((await restoreWallet({ injected: on, saved: A })).provider, on);
  // not connected: the standard "Solflare" (not another wallet) is asked silently
  const other = standard("Glow"), twin = standard("Solflare");
  const c = await restoreWallet({ injected: sf, standards: [other, twin], saved: A });
  assert.equal(c.address, A); assert.equal(c.provider.standardName, "Solflare");
  assert.deepEqual(twin.log, ["silent"]); assert.deepEqual(other.log, []); assert.deepEqual(log, []);
  // no twin: stays disconnected rather than popping up
  assert.equal(await restoreWallet({ injected: sf, standards: [other], saved: A }), null); assert.deepEqual(log, []);
});

test("restoreWallet: a wallet-standard-only wallet reconnects silently, or not at all", async () => {
  const s = standard("Glow");
  assert.equal((await restoreWallet({ injected: null, standards: [s], saved: A })).address, A);
  const u = standard("Glow", { trusted: false });
  assert.equal(await restoreWallet({ injected: null, standards: [u], saved: A }), null);
  assert.deepEqual(u.log, ["silent"]);
  assert.equal(await restoreWallet({ injected: null, standards: [], saved: A }), null);
});

test("fromStandard: a co-signed transaction keeps both signatures, whether the other key signs before or after the wallet", async () => {
  const mint = Keypair.generate(), p = fromStandard(standard("Glow")); await p.connect();
  const ixs = () => [ix(), SystemProgram.transfer({ fromPubkey: mint.publicKey, toPubkey: owner.publicKey, lamports: 1 })];
  const l = () => new Transaction({ feePayer: owner.publicKey, recentBlockhash: blockhash }).add(...ixs());
  const v = () => new VersionedTransaction(new TransactionMessage({ payerKey: owner.publicKey, recentBlockhash: blockhash, instructions: ixs() }).compileToV0Message());
  const full = (t) => (t instanceof Transaction ? t.verifySignatures() : t.signatures.length === 2 && t.signatures.every((s) => s.some((b) => b !== 0)));
  assert.equal(walletOnly(l(), A), false, "goes down the wallet-signs path, not signAndSend");
  // the other key first: it survives the round trip through the wallet's bytes
  const pre = [l(), v()]; pre[0].partialSign(mint); pre[1].sign([mint]);
  const preSig = [pre[0].signatures.find((s) => s.publicKey.equals(mint.publicKey)).signature, pre[1].signatures[1]].map((s) => Buffer.from(s));
  const a = await signAll(p, pre);
  assert.ok(a.every(full));
  assert.deepEqual([a[0].signatures.find((s) => s.publicKey.equals(mint.publicKey)).signature, a[1].signatures[1]].map((s) => Buffer.from(s)), preSig);
  // the wallet first, then the page's key (what the pages do), and the result serializes for the relay
  const b = [await p.signTransaction(l()), await p.signTransaction(v())];
  assert.ok(!b.some(full), "still missing the page's key");
  addKeySigs(b, [mint]);
  assert.ok(b.every(full)); b.forEach((t) => t.serialize());
});

test("fromStandard: the account is the wallet's Solana one, on connect and on a change", async () => {
  const w = standard("Multi"), evm = { address: "0xabc", chains: ["eip155:1"] }, B = Keypair.generate().publicKey.toBase58();
  const connect = w.features["standard:connect"].connect;
  w.features["standard:connect"].connect = async (o) => ({ accounts: [evm, ...(await connect(o)).accounts] });
  const p = fromStandard(w), seen = [];
  assert.equal((await p.connect()).publicKey.toString(), A);
  p.on("accountChanged", (pk) => seen.push(pk?.toString() ?? null));
  w.emit({ accounts: [evm, { address: B, chains: ["solana:mainnet"] }] }); assert.equal(p.publicKey.toString(), B);
  w.emit({ accounts: [evm] }); assert.equal(p.publicKey, null);
  assert.deepEqual(seen, [B, null]);
  w.features["standard:connect"].connect = async () => ({ accounts: [evm] });
  await assert.rejects(p.connect(), /didn't share an address/);
});

test("restoreWallet: only the wallet that was connected comes back", async () => {
  const ph = injected({ isPhantom: true }, { trusted: true }), glow = standard("Glow"), other = Keypair.generate().publicKey.toBase58();
  // Glow was connected; Phantom, installed since, is never asked, and neither is another wallet-standard one
  assert.equal(await restoreWallet({ injected: ph, standards: [glow], saved: A, name: "Glow" }), null); assert.deepEqual(ph.log, []);
  assert.equal(await restoreWallet({ injected: null, standards: [glow], saved: A, name: "Solflare" }), null); assert.deepEqual(glow.log, []);
  assert.equal(pickInjected({ phantom: { solana: ph } }, "Glow"), null);
  // same wallet, another account selected since: that wallet's account
  assert.equal((await restoreWallet({ injected: ph, saved: other, name: "Phantom" })).address, A);
  // connected before names were remembered: only if it reports the saved address
  assert.equal(await restoreWallet({ injected: ph, saved: other }), null);
  assert.equal(await restoreWallet({ injected: null, standards: [glow], saved: other }), null);
  assert.equal((await restoreWallet({ injected: ph, saved: A })).address, A);
  // a wallet that also claims to be Phantom keeps its own name
  assert.equal(walletName({ isPhantom: true, isBackpack: true }), "Backpack");
});

// every page that has a Connect wallet button wires it through the shared walletButton (the keeper page's header button
// had no handler at all, and only /me and /run restored a connection made on another page)
test("every Connect wallet button is wired through walletButton, and the shared code restores and disconnects", () => {
  const pages = { app: "wallet", launch: "wallet", keeper: "wallet", run: "conn", me: "conn", refer: "conn", lock: "connect", bond: "connect" };
  for (const [page, id] of Object.entries(pages)) {
    assert.match(readFileSync(`site/${page}.html`, "utf8"), new RegExp(`id="${id}">Connect wallet<`), `${page}.html has the button`);
    const ts = readFileSync(`site/${page}.ts`, "utf8");
    assert.ok(ts.includes(`walletButton($("${id}")`), `${page}.ts wires #${id} with walletButton`);
    assert.ok(!/onlyIfTrusted/.test(ts), `${page}.ts leaves the silent reconnect to wallet.ts`);
  }
  const w = readFileSync("site/wallet.ts", "utf8");
  assert.match(w, /wallet-standard:app-ready/); assert.match(w, /wallet-standard:register-wallet/);
  assert.match(w, /localStorage\.removeItem\(SAVED_KEY\)/);
  // every flow that asks the wallet for something runs inside flow(): Disconnect and account switches wait for it
  const flows = { app: ["morphIt", "deploy", "createPool", "rebalance", "runIt247", "hostedWithdraw"], launch: ["launch"], lock: ["lock", "async (body", "unwind"], bond: ["lock", "async (body", "unwind"], me: ["act", "guardAct"], run: ["enroll", "deposit", "confirmDeposit", "act", "setWall", "setSniper", "proAsk", "sign"] };
  for (const [page, fns] of Object.entries(flows)) for (const f of fns) assert.ok(readFileSync(`site/${page}.ts`, "utf8").includes(`flow(${f}`), `${page}.ts: ${f} runs inside flow()`);
  // the page's account comes from walletButton, never from a provider whose publicKey can turn null mid-flow
  for (const page of ["app", "launch", "lock", "bond"]) assert.ok(!/wallet\.publicKey/.test(readFileSync(`site/${page}.ts`, "utf8")), `${page}.ts`);
  assert.equal(SAVED_KEY, "morph_wallet"); // the key /keeper and the alerts panel already read
});
