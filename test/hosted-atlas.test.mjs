// Phase 8 (beta) on hosted keepers: the withdrawal clears limit orders and DLMM Pro positions before anything is sent
// home (guardian-src/withdraw.mjs, with mocks), the opt-ins reach a hosted keeper's settings only for a wallet made
// with the matching rules (guardian-src/hosted.mjs), the keeper takes them only then (keeper-src/sniperrun.mjs,
// dlmmprorun.mjs), a hosted keeper signs checked bytes through Turnkey only when Turnkey returns that very message
// (keeper-src/hostedsign.mjs), and the site offers the options only when Morph Guardian says it can take them
// (netlify/lib/hosted.mjs).
// Run: node --test test/hosted-atlas.test.mjs
import { outDir, load as loadBuilt } from "./built.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { readFileSync } from "node:fs";
import { Connection } from "@solana/web3.js";
import { withdrawSequence, clearOpen, closeDlmm, MAX_FOREIGN } from "../guardian-src/withdraw.mjs";
import { cancelOrderTxs, binPieces } from "../guardian-src/ordercancel.mjs";
import { hostedKeeperSettings, withAtlasRpc, proRequests, HOSTED_PRO_MAX_RANGES } from "../guardian-src/hosted.mjs";
import { proIdlTag } from "../guardian-src/turnkey.mjs";
import { sniperKeeperOpts } from "../keeper-src/sniperrun.mjs";
import { dlmmProKeeperOpts } from "../keeper-src/dlmmprorun.mjs";
import { turnkeyMessageSigner } from "../keeper-src/hostedsign.mjs";
import { hostedMessage, cleanHostedOptions, hostedSettingsSummary, atlasReady, versionAtLeast, ATLAS_GUARDIAN, ATLAS_ONE_ONLY, SNIPER_NOT_WITH_WALL } from "../netlify/lib/hosted.mjs";

const noWait = async () => {};
const kp = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const KEEPER = kp(11).publicKey.toBase58(), OWNER = kp(12).publicKey.toBase58();
const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", PRO = "5yST1i8ay8fBuYAMtEDNxTEXAUTE7sYE3nbh3Kzo3LJJ";

// ---------------- the withdrawal ----------------
function mockIo({ orders = [], pros = [], stuckOrders = false, stuckPro = false, failFor = [] } = {}) {
  const calls = [];
  let o = orders.map((x) => ({ own: true, ...x })), p = pros.map((x) => ({ own: true, id: x.mint, ...x }));
  const io = {
    wait: noWait, log: () => {},
    listOrders: async () => { calls.push("listOrders"); return [...o]; },
    cancelOrderTxs: async (x) => { calls.push(`cancelTx:${x.id}`); if (failFor.includes(x.id)) throw new Error("too big"); return [{ kind: "cancel", id: x.id }]; },
    listPro: async () => { calls.push("listPro"); return [...p]; },
    closeProTxs: async (x) => { calls.push(`proTx:${x.mint}`); if (failFor.includes(x.mint)) throw new Error("locked"); return [{ kind: "pro", id: x.mint, n: 1 }, { kind: "pro", id: x.mint, n: 2 }]; },
    send: async (tx) => {
      calls.push(`send:${tx.kind}:${tx.id}${tx.n ? `:${tx.n}` : ""}`);
      if (tx.kind === "cancel" && !stuckOrders) o = o.filter((x) => x.id !== tx.id);
      if (tx.kind === "pro" && tx.n === 2 && !stuckPro) p = p.filter((x) => x.mint !== tx.id);
      return `sig-${calls.length}`;
    },
    closePositions: async () => { calls.push("closePositions"); },
    tokensHome: async () => { calls.push("tokensHome"); },
    solHome: async () => { calls.push("solHome"); },
    finalCheck: async () => { calls.push("finalCheck"); },
    land: (x) => { o.push({ own: true, ...x }); }, // an order that lands late
  };
  return { io, calls };
}

test("withdraw with open limit orders: every order is cancelled (and checked gone) before positions, tokens and SOL go home", async () => {
  const { io, calls } = mockIo({ orders: [{ id: "A" }, { id: "B" }] });
  await withdrawSequence({ limitOrders: true }, io);
  assert.deepEqual(calls, ["listOrders", "cancelTx:A", "send:cancel:A", "cancelTx:B", "send:cancel:B", "listOrders", "closePositions", "tokensHome", "listOrders", "solHome", "finalCheck", "listOrders"]);
});

test("withdraw: an order that lands late is found while the SOL is still there, closed, and its coin sent home before the SOL", async () => {
  const { io, calls } = mockIo();
  const tokensHome = io.tokensHome;
  io.tokensHome = async () => { await tokensHome(); if (calls.filter((c) => c === "tokensHome").length === 1) io.land({ id: "LATE" }); };
  await withdrawSequence({ limitOrders: true }, io);
  assert.deepEqual(calls, ["listOrders", "closePositions", "tokensHome", "listOrders", "cancelTx:LATE", "send:cancel:LATE", "listOrders", "tokensHome", "solHome", "finalCheck", "listOrders"]);
});

test("withdraw: after the SOL is home a late order is only logged (nothing can be closed without SOL)", async () => {
  const { io, calls } = mockIo(), said = [];
  io.log = (m) => said.push(m);
  const solHome = io.solHome;
  io.solHome = async () => { await solHome(); io.land({ id: "AFTER" }); };
  await withdrawSequence({ limitOrders: true }, io);
  assert.equal(calls.at(-1), "listOrders");
  assert.ok(!calls.includes("cancelTx:AFTER"));
  assert.ok(said.some((m) => /showed up after the SOL was sent home/.test(m)));
});

test("withdraw: the keeper's own orders that still show after cancelling stop the withdrawal before anything is sent home", async () => {
  const { io, calls } = mockIo({ orders: [{ id: "A" }], stuckOrders: true });
  await assert.rejects(withdrawSequence({ limitOrders: true }, io), /limit orders still open after closing; nothing was sent home yet/);
  assert.ok(!calls.includes("closePositions") && !calls.includes("tokensHome") && !calls.includes("solHome"));
  assert.equal(calls.filter((c) => c === "listOrders").length, 7, "read once, then six more times a moment apart");
});

test("withdraw: orders the keeper didn't make that can't be cancelled are logged and left; they never block the withdrawal", async () => {
  const { io, calls } = mockIo({ orders: [{ id: "GRIEF", own: false }, { id: "A" }], failFor: ["GRIEF"] }), said = [];
  io.log = (m) => said.push(m);
  await withdrawSequence({ limitOrders: true }, io);
  assert.ok(calls.includes("send:cancel:A") && calls.includes("solHome"));
  assert.equal(calls.filter((c) => c === "cancelTx:GRIEF").length, 1, "tried once, not again on the second pass");
  assert.ok(said.some((m) => /left one of the limit orders the keeper didn't make/.test(m)));
  // the keeper's own order failing still stops everything
  const own = mockIo({ orders: [{ id: "MINE" }], failFor: ["MINE"] });
  await assert.rejects(withdrawSequence({ limitOrders: true }, own.io), /too big/);
  assert.ok(!own.calls.includes("tokensHome"));
  // a flood of foreign orders: at most MAX_FOREIGN are tried
  const flood = mockIo({ orders: Array.from({ length: MAX_FOREIGN + 15 }, (_, i) => ({ id: `F${i}`, own: false })), failFor: Array.from({ length: MAX_FOREIGN + 15 }, (_, i) => `F${i}`) });
  await withdrawSequence({ limitOrders: true }, flood.io);
  assert.equal(flood.calls.filter((c) => c.startsWith("cancelTx:")).length, MAX_FOREIGN);
  assert.ok(flood.calls.includes("solHome"));
});

test("withdraw: a lagging read that still shows a cancelled order is read again, not treated as stuck", async () => {
  let reads = 0;
  const sent = [];
  const n = await clearOpen({ what: "limit orders", wait: noWait,
    list: async () => (reads++ < 3 ? [{ id: "A", own: true }] : []), closeTxs: async () => ["tx"], send: async (t) => { sent.push(t); return "s"; } });
  assert.equal(n, 1); assert.deepEqual(sent, ["tx"]); assert.equal(reads, 4);
});

test("withdraw: DLMM Pro positions are closed (all their transactions) after orders and before the DLMM positions; foreign ones that fail are left", async () => {
  const PRO_REC = { dlmmPro: true, proIdl: proIdlTag() };
  const { io, calls } = mockIo({ pros: [{ mint: "N1" }] });
  await withdrawSequence(PRO_REC, io);
  assert.deepEqual(calls, ["listPro", "proTx:N1", "send:pro:N1:1", "send:pro:N1:2", "listPro", "closePositions", "tokensHome", "listPro", "solHome", "finalCheck", "listPro"]);
  const stuck = mockIo({ pros: [{ mint: "N1" }], stuckPro: true });
  await assert.rejects(withdrawSequence(PRO_REC, stuck.io), /DLMM Pro positions still open/);
  assert.ok(!stuck.calls.includes("tokensHome"));
  const grief = mockIo({ pros: [{ mint: "X", own: false }], failFor: ["X"] });
  await withdrawSequence(PRO_REC, grief.io);
  assert.ok(grief.calls.includes("solHome"));
});

test("withdraw: a wallet made without those rules never reads orders or DLMM Pro positions (exactly the old order)", async () => {
  const { io, calls } = mockIo({ orders: [{ id: "A" }], pros: [{ mint: "N" }] });
  await withdrawSequence({}, io);
  await withdrawSequence({ limitOrders: "yes", dlmmPro: 1 }, io);
  assert.deepEqual(calls, ["closePositions", "tokensHome", "solHome", "finalCheck", "closePositions", "tokensHome", "solHome", "finalCheck"]);
});

test("withdraw: a failing cancel of the keeper's own order stops everything (nothing sent home); a read error too", async () => {
  const { io, calls } = mockIo({ orders: [{ id: "A" }] });
  io.send = async () => { throw new Error("transaction failed on-chain"); };
  await assert.rejects(withdrawSequence({ limitOrders: true }, io), /failed on-chain/);
  assert.ok(!calls.includes("tokensHome"));
  const r = mockIo();
  r.io.listOrders = async () => { throw new Error("rpc down"); };
  await assert.rejects(withdrawSequence({ limitOrders: true }, r.io), /rpc down/);
  assert.ok(!r.calls.includes("closePositions"));
});

test("guardian: every withdrawal waits for a later tick after stopping the keeper, never sleeping in the loop", () => {
  const g = readFileSync(new URL("../guardian-src/hosted.mjs", import.meta.url), "utf8");
  assert.match(g, /await stopKid\(rec\.keeper\);[\s\S]{0,700}?\n\s*if \(!stoppedAt\.has\(rec\.keeper\)\) stoppedAt\.set\(rec\.keeper, Date\.now\(\)\);\s*if \(Date\.now\(\) - stoppedAt\.get\(rec\.keeper\) < SETTLE_MS\) continue;/, 'no stop on record (Guardian restart) counts as stopped now, for every wallet');
  assert.ok(!/await sleep\(9/.test(g), "no long sleep");
});

// ---------------- a 50-bin order spread over 50 bin arrays (griefing): cancelled in pieces that fit ----------------
const SOL = "So11111111111111111111111111111111111111112", MORPH = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const DL = dlmmPkg.default ?? dlmmPkg, DL_IDL = DL.IDL ?? dlmmPkg.IDL;
let DL_CODER = null;
// the pool as netlify/lib/sniper-tx.mjs reads it (the same stand-in as test/guardian-limitorders.test.mjs; no network)
function dlmmMock() {
  const conn = new Connection("http://127.0.0.1:9"); // never reached
  conn.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });
  const d = Object.create(DL.prototype);
  Object.assign(d, { program: dlmmPkg.createProgram(conn), pubkey: new PublicKey(POOL), opt: {}, binArrayBitmapExtension: null,
    lbPair: { activeId: 1000, binStep: 100, reserveX: kp(6).publicKey, reserveY: kp(7).publicKey, parameters: { functionType: 2 }, rewardInfos: [] },
    tokenX: { mint: { address: new PublicKey(MORPH), decimals: 6 }, owner: new PublicKey(P.TOKEN), transferHookAccountMetas: [] },
    tokenY: { mint: { address: new PublicKey(SOL), decimals: 9 }, owner: new PublicKey(P.TOKEN), transferHookAccountMetas: [] },
    createBinArraysIfNeeded: async () => [] });
  DL_CODER ||= d.program.coder.instruction;
  return d;
}
test("cancel: a 50-bin order across 50 bin arrays is cancelled in pieces that each fit and pass the policy; only the last closes it", async () => {
  const keeper = KEEPER, order = kp(70).publicKey.toBase58();
  const bins = Array.from({ length: 50 }, (_, i) => 1000 + (i - 25) * 70); // one bin in each of 50 bin arrays
  const txs = await cancelOrderTxs(dlmmMock(), { id: order, bins }, { wallet: keeper, pool: POOL });
  assert.ok(txs.length >= 7, `${txs.length} pieces`);
  const cond = condition(addresses({ keeper, owner: OWNER, pool: POOL, mintX: MORPH, mintY: SOL, limitOrders: true }));
  const idls = { [P.DLMM]: DL.IDL ?? dlmmPkg.IDL };
  const name = (ix) => ix.programId.toBase58() === P.DLMM ? DL_IDL.instructions.find((d) => Buffer.from(d.discriminator).equals(Buffer.from(ix.data).subarray(0, 8)))?.name : null;
  const seen = [];
  for (const [i, tx] of txs.entries()) {
    assert.ok(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232);
    assert.equal(allows(cond, tx, { keeper, idls }), true, refusedBy(cond, tx, { keeper, idls }).join(" | "));
    const names = tx.instructions.map(name).filter(Boolean);
    assert.equal(names.includes("close_limit_order_if_empty"), i === txs.length - 1, `piece ${i}`);
    const cancel = tx.instructions.find((ix) => name(ix) === "cancel_limit_order");
    seen.push(...DL_CODER.decode(cancel.data).data.bins ?? DL_CODER.decode(cancel.data).data.binIds);
  }
  assert.deepEqual(seen.map(Number).sort((a, b) => a - b), [...bins].sort((a, b) => a - b), "every bin cancelled exactly once");
  for (const p of binPieces(bins)) assert.ok(p.length <= 8);
  // an order with no bins: just closed
  const empty = await cancelOrderTxs(dlmmMock(), { id: order, bins: [] }, { wallet: keeper, pool: POOL });
  assert.equal(empty.length, 1);
  assert.deepEqual(empty[0].instructions.map(name), ["close_limit_order_if_empty"]);
  assert.equal(allows(cond, empty[0], { keeper, idls }), true);
});

// ---------------- what a hosted keeper is started with ----------------
const ctx = { site: "https://morphliquidity.fun", dir: "/g" };
const rec0 = { owner: OWNER, pool: POOL, coin: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe", keeper: KEEPER, subOrgId: "s", settings: { mix: "sol" } };

test("settings: a wallet made without the rules gets none of it, whatever the owner signed (byte-identical)", () => {
  const plain = JSON.stringify(hostedKeeperSettings(rec0, ctx), null, 2);
  for (const settings of [{ mix: "sol", sniper: true }, { mix: "sol", sniper: false }, { mix: "sol", dlmmPro: PRO, dlmmProOpen: { id: "hosted-1", sol: 1, coin: 0 }, dlmmProClose: { id: "hosted-2" } }]) {
    assert.equal(JSON.stringify(hostedKeeperSettings({ ...rec0, settings }, ctx), null, 2), plain, JSON.stringify(settings));
    assert.equal(JSON.stringify(withAtlasRpc(hostedKeeperSettings({ ...rec0, settings }, ctx), "https://rpc.example"), null, 2), plain);
  }
  assert.equal(withAtlasRpc(hostedKeeperSettings(rec0, ctx), "https://rpc.example").rpc, undefined, "no rpc without the Sniper or DLMM Pro");
});

test("settings: the Sniper on a limit-order wallet; signed off later it winds down; never next to the SOL-only wall", () => {
  const on = hostedKeeperSettings({ ...rec0, limitOrders: true, settings: { mix: "sol", sniper: true } }, ctx);
  assert.deepEqual(on.sniper, { enabled: true });
  assert.equal(on.hosted.limitOrders, true);
  assert.equal(withAtlasRpc(on, "https://rpc.example").rpc, "https://rpc.example");
  assert.equal(withAtlasRpc(on, "not a url").rpc, undefined);
  assert.deepEqual(hostedKeeperSettings({ ...rec0, limitOrders: true, settings: { mix: "sol", sniper: false } }, ctx).sniper, { enabled: true, windDown: true });
  assert.deepEqual(hostedKeeperSettings({ ...rec0, limitOrders: true, settings: { mix: "sol", sniper: true, solBelow: true } }, ctx).sniper, { enabled: true, windDown: true }, "next to the wall: winds down, never dropped");
  // the keeper takes it (with an rpc), and refuses it on a wallet without the rules
  assert.equal(sniperKeeperOpts(withAtlasRpc(on, "https://rpc.example")).on, true);
  const without = { ...withAtlasRpc(on, "https://rpc.example"), hosted: { ...on.hosted, limitOrders: undefined } };
  assert.match(sniperKeeperOpts(without).refused, /made without the Sniper/);
});

test("settings: DLMM Pro on a DLMM Pro wallet: its pool, few ranges, one-off requests by id; the keeper builds opens as one transaction", () => {
  const rec = { ...rec0, dlmmPro: true, proPool: PRO, proIdl: proIdlTag(), settings: { mix: "sol", dlmmProOpen: { id: "hosted-5", sol: 0.5, coin: 0 } } };
  const s = withAtlasRpc(hostedKeeperSettings(rec, ctx), "https://rpc.example");
  // a wallet made with the DLMM Pro interface of SDK 0.1.4 (the program's old layout) (no proIdl, or another one):
  // Turnkey reads the new layout wrongly, so it gets no DLMM Pro at all
  for (const proIdl of [undefined, "0123456789abcdef"]) {
    const old = withAtlasRpc(hostedKeeperSettings({ ...rec, proIdl }, ctx), "https://rpc.example");
    assert.equal(old.dlmmPro, undefined); assert.equal(old.hosted.dlmmPro, undefined);
  }
  assert.deepEqual(s.dlmmPro, { enabled: true, pool: PRO, maxRanges: HOSTED_PRO_MAX_RANGES, open: { id: "hosted-5", sol: 0.5, coin: 0 } });
  assert.deepEqual([s.hosted.dlmmPro, s.hosted.proPool], [true, PRO]);
  const o = dlmmProKeeperOpts(s);
  assert.equal(o.on, true); assert.equal(o.oneTx, true); assert.equal(o.maxRanges, HOSTED_PRO_MAX_RANGES);
  assert.deepEqual(o.open, { id: "hosted-5", sol: 0.5, coin: 0 });
  assert.match(dlmmProKeeperOpts({ ...s, dlmmPro: { ...s.dlmmPro, pool: POOL } }).refused, /isn't the DLMM Pro pool/);
  assert.match(dlmmProKeeperOpts({ ...s, hosted: { ...s.hosted, dlmmPro: undefined } }).refused, /made without DLMM Pro/);
  // a self-run keeper: unchanged (no oneTx)
  const self = { rpc: "https://rpc.example", dlmmPro: { enabled: true, pool: PRO } };
  assert.equal(dlmmProKeeperOpts(self).oneTx, undefined);
});

// ---------------- signing through Turnkey ----------------
function msgBytes(signers) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: signers[0].publicKey, toPubkey: kp(40).publicKey, lamports: 1 }));
  for (const s of signers.slice(1)) tx.instructions[0].keys.push({ pubkey: s.publicKey, isSigner: true, isWritable: false });
  tx.recentBlockhash = "11111111111111111111111111111111"; tx.feePayer = signers[0].publicKey;
  return tx.compileMessage().serialize();
}
const fakeTurnkey = (who, tamper = (b) => b) => async (unsigned) => {
  const b = Buffer.from(unsigned), n = b[0], body = b.subarray(1 + 64 * n);
  const keys = (await import("@solana/web3.js")).Message.from(body).accountKeys;
  const i = keys.findIndex((k) => k.equals(who.publicKey));
  const out = Buffer.from(b);
  Buffer.from(ed25519.sign(body, who.secretKey.slice(0, 32))).copy(out, 1 + 64 * i);
  return tamper(out);
};

test("Turnkey message signer: returns the keeper's signature over exactly the checked bytes", async () => {
  const keeper = kp(11), order = kp(21);
  const bytes = msgBytes([keeper, order]);
  const sig = await turnkeyMessageSigner({ keeper: KEEPER, signTx: fakeTurnkey(keeper) })(bytes);
  assert.ok(ed25519.verify(sig, bytes, keeper.publicKey.toBytes()));
});

test("Turnkey message signer: a different message, a bad signature or a transaction the keeper isn't in: refused", async () => {
  const keeper = kp(11), bytes = msgBytes([keeper]);
  const changed = (b) => { const o = Buffer.from(b); o[o.length - 1] ^= 1; return o; };
  await assert.rejects(turnkeyMessageSigner({ keeper: KEEPER, signTx: fakeTurnkey(keeper, changed) })(bytes), /different transaction/);
  await assert.rejects(turnkeyMessageSigner({ keeper: KEEPER, signTx: fakeTurnkey(kp(50)) })(msgBytes([keeper, kp(50)])), /doesn't verify/);
  await assert.rejects(turnkeyMessageSigner({ keeper: KEEPER, signTx: fakeTurnkey(keeper) })(msgBytes([kp(60)])), /isn't asked to sign/);
  await assert.rejects(turnkeyMessageSigner({ keeper: KEEPER, signTx: async (u) => Buffer.from(u).subarray(0, 50) })(bytes), /different transaction/);
});

// ---------------- what the owner signs, and when the site offers it ----------------
test("signed message: no Phase 8 options = the same message as before; each option adds its own line", () => {
  const p = { owner: OWNER, pool: POOL, at: 5 };
  const old = hostedMessage("enroll", p);
  assert.equal(hostedMessage("enroll", { ...p, sniper: undefined, dlmmPro: undefined, dlmmProOpen: undefined, dlmmProClose: undefined }), old);
  assert.match(hostedMessage("enroll", { ...p, sniper: true }), /\nSniper \(beta\): on \(limit orders in this pool/);
  assert.match(hostedMessage("resume", { ...p, sniper: false }), /\nSniper \(beta\): off/);
  assert.match(hostedMessage("enroll", { ...p, dlmmPro: PRO }), new RegExp(`DLMM Pro \\(beta\\) pool: ${PRO}`));
  assert.match(hostedMessage("resume", { ...p, dlmmProOpen: { sol: 0.0000001, coin: 5 } }), /DLMM Pro open: up to 0.0000001 SOL \+ 5 coins/);
  assert.match(hostedMessage("resume", { ...p, dlmmProClose: true }), /DLMM Pro close:/);
});

test("options: only clean values; one of Sniper / DLMM Pro; the Sniper never with the SOL-only wall", () => {
  assert.deepEqual(cleanHostedOptions({ sniper: true }).options, { sniper: true });
  for (const bad of [{ sniper: "yes" }, { dlmmPro: "nope" }, { dlmmPro: 5 }, { dlmmProOpen: { sol: 0, coin: 0 } }, { dlmmProOpen: { sol: -1 } }, { dlmmProOpen: "1" }, { dlmmProClose: "true" }])
    assert.ok(cleanHostedOptions(bad).error, JSON.stringify(bad));
  assert.equal(cleanHostedOptions({ sniper: true, dlmmPro: PRO }).error, ATLAS_ONE_ONLY);
  assert.equal(cleanHostedOptions({ sniper: true, solBelow: true }).error, SNIPER_NOT_WITH_WALL);
  assert.ok(cleanHostedOptions({ dlmmProOpen: { sol: 1 }, dlmmProClose: true }).error);
  assert.deepEqual(cleanHostedOptions({ sniper: false, solBelow: true }).options, { sniper: false, solBelow: true });
  assert.deepEqual(hostedSettingsSummary({ sniper: true, sniperWallet: true, dlmmPro: PRO, junk: 1 }), { sniper: true, sniperWallet: true, dlmmPro: PRO });
});

test("the site offers Sniper / DLMM Pro only when the guardian's heartbeat says 1.4.0+ AND reports that feature", () => {
  assert.equal(ATLAS_GUARDIAN, "1.4.0");
  assert.deepEqual(atlasReady(null), { sniper: false, dlmmPro: false, router: false });
  assert.deepEqual(atlasReady({ version: "1.3.1", features: ["sniper", "dlmmPro"] }), { sniper: false, dlmmPro: false, router: false });
  assert.deepEqual(atlasReady({ version: "1.4.0" }), { sniper: false, dlmmPro: false, router: false }, "a self-test that hasn't passed hides it");
  assert.deepEqual(atlasReady({ version: "1.4.0", features: ["sniper"] }), { sniper: true, dlmmPro: false, router: false });
  assert.deepEqual(atlasReady({ version: "1.10.2", features: ["dlmmPro", "sniper"] }), { sniper: true, dlmmPro: true, router: false });
  for (const v of ["", "1.4", "x.y.z", "1.4.0-beta", null]) assert.equal(versionAtLeast(v, "1.4.0"), false, String(v));
});

// ---------------- /api/hosted: the options wait for a guardian that can take them ----------------
import { mkdirSync } from "node:fs";
import { build } from "esbuild";
import bs58 from "bs58";
import { ATLAS_NOT_YET, SNIPER_NEEDS_NEW_WALLET } from "../netlify/lib/hosted.mjs";
const OUT = outDir("hosted-atlas-test");
mkdirSync(OUT, { recursive: true });
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__haBlobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null,
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
} };
let fn = null;
async function api(body) {
  if (!fn) {
    await build({ entryPoints: ["netlify/functions/hosted.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/hosted.mjs`, logLevel: "error",
      banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
    fn = (await loadBuilt(`${OUT}/hosted.mjs`)).default;
  }
  const r = await fn(new Request("https://x/api/hosted", { method: "POST", body: JSON.stringify(body) }));
  return { status: r.status, j: await r.json() };
}
const blobs = () => (globalThis.__haBlobs ||= new Map());
const beat = (version, features) => blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version, ...(features ? { features } : {}) }));
const pk = () => Keypair.generate().publicKey.toBase58();
function keeperRec(owner, pool, settings) {
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify({ owner, pool, mintX: pk(), mintY: "So11111111111111111111111111111111111111112", status: "running", keeper: pk(), createdAt: 1, updatedAt: 1, settings }));
}
const stored = (owner, pool) => JSON.parse(blobs().get(`hosted/${owner}:${pool}`));
const signedReq = (k, pool, action, extra = {}, at = Date.now()) => {
  const { options } = cleanHostedOptions(extra);
  const msg = hostedMessage(action, { owner: k.publicKey.toBase58(), pool, at, ...options });
  return { action, owner: k.publicKey.toBase58(), pool, at, sig: bs58.encode(ed25519.sign(new TextEncoder().encode(msg), k.secretKey.slice(0, 32))), ...extra };
};

test("api: with a guardian older than 1.4.0, or one whose self-test didn't pass, Sniper / DLMM Pro requests are refused and nothing is stored", async () => {
  for (const [v, f] of [["1.3.1", ["sniper", "dlmmPro"]], ["1.4.0", []], [null, null]]) {
    if (v == null) blobs().delete("guardian/beat"); else beat(v, f);
    const k = Keypair.generate(), pool = pk(), owner = k.publicKey.toBase58();
    keeperRec(owner, pool, { mix: "sol", sniperWallet: true, dlmmPro: PRO });
    for (const extra of [{ sniper: true }, { sniper: false }, { dlmmProOpen: { sol: 1, coin: 0 } }, { dlmmProClose: true }]) {
      const r = await api(signedReq(k, pool, "resume", extra));
      assert.equal(r.status, 409, `${v} ${JSON.stringify(extra)}`); assert.equal(r.j.error, ATLAS_NOT_YET);
    }
    assert.equal(stored(owner, pool).signed, undefined);
  }
});

test("api: Sniper on a running keeper only if its wallet was made with it; DLMM Pro requests only on a DLMM Pro keeper", async () => {
  beat("1.4.0", ["sniper", "dlmmPro"]);
  const k = Keypair.generate(), pool = pk(), owner = k.publicKey.toBase58();
  keeperRec(owner, pool, { mix: "sol" });
  let r = await api(signedReq(k, pool, "resume", { sniper: true }));
  assert.equal(r.status, 400); assert.equal(r.j.error, SNIPER_NEEDS_NEW_WALLET);
  r = await api(signedReq(k, pool, "resume", { dlmmProOpen: { sol: 1, coin: 0 } }));
  assert.equal(r.status, 400); assert.match(r.j.error, /without DLMM Pro/);
  r = await api(signedReq(k, pool, "resume", { dlmmPro: PRO }));
  assert.equal(r.status, 400); assert.match(r.j.error, /set when the keeper wallet is made/);
  const k2 = Keypair.generate(), pool2 = pk(), o2 = k2.publicKey.toBase58();
  keeperRec(o2, pool2, { mix: "sol", sniperWallet: true });
  r = await api(signedReq(k2, pool2, "resume", { sniper: true }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(stored(o2, pool2).settings.sniper, true);
  assert.equal(stored(o2, pool2).signed.sniper, true);
  // the Sniper next to the SOL-only wall (now or after this request): refused
  r = await api(signedReq(k2, pool2, "resume", { solBelow: true }, Date.now() + 5));
  assert.equal(r.status, 400); assert.equal(r.j.error, SNIPER_NOT_WITH_WALL);
  const k3 = Keypair.generate(), pool3 = pk(), o3 = k3.publicKey.toBase58();
  keeperRec(o3, pool3, { mix: "sol", dlmmPro: PRO });
  const at = Date.now();
  r = await api(signedReq(k3, pool3, "resume", { dlmmProOpen: { sol: 0.5, coin: 0 } }, at));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.deepEqual(stored(o3, pool3).settings.dlmmProOpen, { sol: 0.5, coin: 0, at });
  r = await api(signedReq(k3, pool3, "resume", { dlmmProClose: true }, at + 1));
  assert.equal(r.status, 200);
  assert.deepEqual(stored(o3, pool3).settings.dlmmProClose, { at: at + 1 });
  assert.equal(stored(o3, pool3).settings.dlmmProOpen, undefined);
});

// ---------------- a hosted keeper's DLMM Pro open, end to end (mocked chain, fake Turnkey) ----------------
import { dlmmProRound } from "../keeper-src/dlmmprorun.mjs";
import { proLib } from "../keeper-src/dlmmprochain.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";
import { world } from "./dlmmpro-mock.mjs";
import { addresses, condition, P, DLMM_PRO } from "../guardian-src/policy.mjs";
import { allows, refusedBy } from "./turnkey-eval.mjs";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";

test("hosted keeper, DLMM Pro open: one transaction, signed through Turnkey as the checked bytes, and the wallet's policy allows it", async () => {
  const w = await world({ tickSpacing: 10 });
  const owner = Keypair.fromSeed(new Uint8Array(32).fill(2)); // the mocked world's wallet = the keeper wallet here
  assert.ok(owner.publicKey.equals(w.owner));
  const me = owner.publicKey.toBase58(), nft = Keypair.fromSeed(new Uint8Array(32).fill(61));
  const cfg = { rpc: "https://rpc.example", hosted: { keeper: me, dlmmPro: true, proPool: w.pool.toBase58() }, dlmmPro: { enabled: true, pool: w.pool.toBase58(), maxRanges: HOSTED_PRO_MAX_RANGES, open: { id: "hosted-1", sol: 1, coin: 1000 } } };
  const o = dlmmProKeeperOpts(cfg);
  assert.equal(o.on, true); assert.equal(o.oneTx, true);
  let state = {}; const sent = [], said = [];
  let turnkeyCalls = 0;
  const signMsg = turnkeyMessageSigner({ keeper: me, signTx: async (u) => { turnkeyCalls++; return fakeTurnkey(owner)(u); } });
  const r = await dlmmProRound({ o, me, coin: w.tokenX.toBase58(), lib: proLib, conn: w.conn, wallet: async () => ({ sol: 3, coin: 5000, decimals: 6 }),
    signer: { publicKey: owner.publicKey }, // no secret key: a hosted keeper has none
    signMsg, legs: legsOf(initialGenome()), newKeypair: () => nft, now: 1000,
    get: () => state, put: (p) => { state = { ...state, ...p }; }, say: (m) => said.push(m),
    send: async (b64) => { const tx = Transaction.from(Buffer.from(b64, "base64")); assert.ok(tx.verifySignatures()); sent.push(tx); return bs58.encode(tx.signatures[0].signature); } });
  assert.equal(r.sent, 1, said.join(" | ")); assert.equal(sent.length, 1); assert.equal(turnkeyCalls, 1);
  const cond = condition(addresses({ keeper: me, owner: kp(30).publicKey.toBase58(), pool: POOL, mintX: w.tokenX.toBase58(), mintY: "So11111111111111111111111111111111111111112", dlmmPro: true, proPool: w.pool.toBase58() }));
  const DL = dlmmPkg.default ?? dlmmPkg, idls = { [P.DLMM]: DL.IDL ?? dlmmPkg.IDL, [DLMM_PRO]: (await import("./dlmmpro-mock.mjs")).sdk.DlmmProIDL };
  assert.equal(allows(cond, sent[0], { keeper: me, idls }), true, refusedBy(cond, sent[0], { keeper: me, idls }).join(" | "));
  // a shape that can't fit in one transaction: refused with the reason, nothing sent, never split
  const big = dlmmProKeeperOpts({ ...cfg, dlmmPro: { ...cfg.dlmmPro, maxRanges: 45, open: { id: "hosted-2", sol: 1, coin: 1000 } } });
  state = {}; sent.length = 0;
  await assert.rejects(dlmmProRound({ o: big, me, coin: w.tokenX.toBase58(), lib: proLib, conn: w.conn, wallet: async () => ({ sol: 3, coin: 5000, decimals: 6 }),
    signer: { publicKey: owner.publicKey }, signMsg, legs: legsOf(initialGenome()), newKeypair: () => nft, now: 2000,
    get: () => state, put: (p) => { state = { ...state, ...p }; }, say: () => {}, send: async () => { throw new Error("must not send"); } }), /one transaction/);
  assert.equal(sent.length, 0);
});

// A real withdrawal (Dec 19): the closes landed, but /api/positions (cached up to 40s) still listed the positions, so it
// logged "stopped (try 1/3): some liquidity is still in the pool", then "/api/manage: no positions for this wallet in
// this pool" on try 2, before try 3 sent everything home. Now: fresh reads, read again before giving up, and the site's
// own "no positions" counts as nothing to close. The transactions sent are the same.
test("withdraw: DLMM positions that a lagging read still lists are not a failure; what is sent is unchanged", async () => {
  const run = async ({ shows, build = async () => ["close1", "close2"] }) => {
    const calls = []; let n = 0;
    const sent = await closeDlmm({ list: async () => { calls.push("list"); return n++ < shows ? [{ address: "P" }] : []; }, build: async () => { calls.push("build"); return build(); },
      send: async (tx) => { calls.push(`send:${tx}`); return `sig-${tx}`; }, wait: noWait });
    return { sent, calls };
  };
  // closed, and the next three reads still show it (a cached / lagging answer): done, not stopped
  const lag = await run({ shows: 4 });
  assert.equal(lag.sent, 2);
  assert.deepEqual(lag.calls.filter((c) => !c.startsWith("list")), ["build", "send:close1", "send:close2"]);
  // the site's own fresh chain read finds nothing to close (null): nothing is sent, and the reads still must show none
  const none = await run({ shows: 2, build: async () => null });
  assert.equal(none.sent, 0); assert.ok(!none.calls.some((c) => c.startsWith("send")));
  // nothing listed: nothing built
  assert.deepEqual((await run({ shows: 0 })).calls, ["list", "list", "list", "list"]);
  // one empty answer first (a node that is behind) while the position is there: it is closed, not left behind
  let k = 0, open = true; const late = await closeDlmm({ list: async () => (k++ === 0 || !open ? [] : [{ address: "P" }]), build: async () => ["close"], send: async () => { open = false; return "sig"; }, wait: noWait });
  assert.equal(late, 1);
  // really still there after every read: stopped, as before
  await assert.rejects(run({ shows: 99 }), /some liquidity is still in the pool/);
  await assert.rejects(run({ shows: 99, build: async () => null }), /some liquidity is still in the pool/);
  // a failed send stops it (nothing more is sent)
  await assert.rejects(closeDlmm({ list: async () => [{}], build: async () => ["a", "b"], send: async () => { throw new Error("failed on-chain"); }, wait: noWait }), /failed on-chain/);
});

test("guardian: the withdrawal reads positions fresh, takes the site's 'no positions' as nothing to close, and logs a retry as a retry", () => {
  const src = readFileSync(new URL("../guardian-src/hosted.mjs", import.meta.url), "utf8");
  assert.match(src, /const positionsOf = async \(rec, pool = rec\.pool\) => \{/);
  assert.match(src, /\/api\/positions\?pool=\$\{pool\}&owner=\$\{rec\.keeper\}&fresh=\$\{Date\.now\(\)\}/);
  // every pool the wallet's policy names (a Router wallet's other pool too), each closed and read again
  assert.match(src, /closePositions: async \(\) => \{ for \(const pool of poolsOf\(rec\)\) await closeDlmm\(\{\n        list: \(\) => positionsOf\(rec, pool\),/);
  assert.match(src, /if \(r\.status === 404 && m\.error === NO_POSITIONS\) return null;/);
  // the same close transactions as before: /api/manage's "close", each sent as built
  assert.match(src, /body: JSON\.stringify\(\{ pool, owner: rec\.keeper, action: "close" \}\)/);
  assert.match(src, /return m\.txs\.map\(\(t\) => Transaction\.from\(Buffer\.from\(t, "base64"\)\)\);/);
  const manage = readFileSync(new URL("../netlify/lib/manage.mjs", import.meta.url), "utf8");
  const said = src.match(/const NO_POSITIONS = "([^"]+)";/)[1];
  assert.ok(manage.includes(`throw new HttpError(404, "${said}")`), "the exact words /api/manage answers with");
  assert.ok(!/stopped \(try \$\{tries\}\/3\)/.test(src));
  assert.match(src, /tries >= 3 \? "stopped after 3 tries" : `not finished yet \(try \$\{tries\}\/3, retrying\)`/);
});

// A DLMM Pro wallet made before Meteora's DLMM Pro upgrade (no proIdl, or another one): Turnkey's old rules refuse the
// new layout's close, and its one DLMM Pro open reverted on chain, so there is nothing to close.
test("withdraw, DLMM Pro wallet made before Meteora's upgrade: the DLMM Pro close is skipped and said; everything else still goes home", async () => {
  for (const proIdl of [undefined, "0123456789abcdef"]) {
    const logs = [];
    const { io, calls } = mockIo({ pros: [] }); io.log = (l) => logs.push(l);
    await withdrawSequence({ dlmmPro: true, proIdl }, io);
    assert.deepEqual(calls, ["listPro", "closePositions", "tokensHome", "solHome", "finalCheck"]);
    assert.deepEqual(logs, ["hosted: DLMM Pro: skipped (keeper wallet made before Meteora's upgrade; no DLMM Pro position)"]);
  }
  // one found anyway: never closed (no proTx / send), only reported, and the rest still runs
  const logs = [];
  const found = mockIo({ pros: [{ mint: "N1" }] }); found.io.log = (l) => logs.push(l);
  await withdrawSequence({ dlmmPro: true }, found.io);
  assert.deepEqual(found.calls, ["listPro", "closePositions", "tokensHome", "solHome", "finalCheck"]);
  assert.match(logs[0], /DLMM Pro: 1 position\(s\) left open \(keeper wallet made before Meteora's upgrade/);
  // the read failing doesn't stop it either
  const bad = mockIo(); bad.io.listPro = async () => { throw new Error("rpc down"); };
  await withdrawSequence({ dlmmPro: true }, bad.io);
  assert.ok(bad.calls.includes("solHome"));
});

test("resume: an old DLMM Pro wallet's DLMM Pro open/close is refused and said, never 'done at the next round'; a current one runs it", () => {
  const ask = { dlmmProOpen: { sol: 0.5, coin: 0 }, dlmmProClose: true };
  for (const proIdl of [undefined, "0123456789abcdef"]) {
    for (const opts of [{ dlmmProOpen: ask.dlmmProOpen }, { dlmmProClose: true }]) {
      const r = proRequests({ dlmmPro: true, proIdl }, opts, 7);
      assert.deepEqual([r.proOpen, r.proClose], [null, null]);
      assert.equal(r.proRefused, "This keeper wallet was made before Meteora's DLMM Pro upgrade. Withdraw, then press Start with DLMM Pro ticked: you get a new keeper wallet.");
    }
  }
  // nothing asked, or a wallet without DLMM Pro: nothing said (unchanged)
  assert.equal(proRequests({ dlmmPro: true }, {}, 7).proRefused, null);
  assert.deepEqual(proRequests({ ...rec0 }, ask, 7), { proOpen: null, proClose: null, proRefused: null });
  // a current wallet: the request reaches the keeper's settings
  const rec = { ...rec0, dlmmPro: true, proPool: PRO, proIdl: proIdlTag() };
  const r = proRequests(rec, { dlmmProOpen: ask.dlmmProOpen }, 7);
  assert.deepEqual(r, { proOpen: { id: "hosted-7", sol: 0.5, coin: 0 }, proClose: null, proRefused: null });
  assert.deepEqual(hostedKeeperSettings({ ...rec, settings: { mix: "sol", dlmmProOpen: r.proOpen } }, ctx).dlmmPro.open, r.proOpen);
  assert.deepEqual(proRequests(rec, { dlmmProClose: true }, 8).proClose, { id: "hosted-8" });
});
