// Atlas in the keeper (beta, off by default): the Sniper (keeper-src/sniperrun.mjs) and DLMM Pro (keeper-src/dlmmprorun.mjs,
// keeper-src/dlmmproguard.mjs). Off: nothing runs, reads or sends, and keeper-src/entry.mjs only reaches them behind the
// settings. On: every transaction is built by the real builders (offline, mocked chain), checked, and signed as exactly
// the checked message bytes. Nothing here touches a network or a real key.
// Run: node --test test/keeper-atlas.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { buildSniperPlace, buildSniperCancel, binUiPrice } from "../netlify/lib/sniper-tx.mjs";
import { WSOL } from "../keeper-src/sniperguard.mjs";
import { initSniper, binPrice, planSniper, sniperOpts, plain } from "../keeper-src/sniper.mjs";
import { sniperKeeperOpts, sniperRound, wireFromMessage, signBytes, receiptShape, confirmPlaced, priceWindow, withBackoff } from "../keeper-src/sniperrun.mjs";
import { dlmmProKeeperOpts, dlmmProRound, weightsFromLegs, floorBase } from "../keeper-src/dlmmprorun.mjs";
import { proGuard, checkProBatch, PRO_KINDS } from "../keeper-src/dlmmproguard.mjs";
import { proLib } from "../keeper-src/dlmmprochain.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";
import { world, withPosition, sdk as proSdk, bell, program as proProgram } from "./dlmmpro-mock.mjs";

const seed = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const ME = seed(1), PAIR = seed(2).publicKey, COIN = seed(3).publicKey, STRANGER = seed(4).publicKey;
const POOL = PAIR.toBase58(), RPC = "https://rpc.example.invalid";
const DLMM = dlmmPkg.default ?? dlmmPkg;
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

// a proxy that fails the test if anything at all is touched
const untouchable = (name) => new Proxy(() => {}, { get: (_, k) => { if (k === "then") return undefined; throw new Error(`${name}.${String(k)} touched while off`); }, apply: () => { throw new Error(`${name}() called while off`); } });

// ------------------------------------------------------------------------------------------------------------------
// off = unchanged
test("off by default: no setting, false, or anything but true is off, with no reason to log", () => {
  for (const cfg of [{}, { sniper: null }, { sniper: {} }, { sniper: { enabled: false } }, { sniper: { enabled: "true" } }, { sniper: { on: true } }, { sniper: [true] }])
    assert.deepEqual(sniperKeeperOpts({ ...cfg, pool: POOL, rpc: RPC }), { on: false });
  for (const cfg of [{}, { dlmmPro: null }, { dlmmPro: {} }, { dlmmPro: { enabled: false, pool: POOL } }, { dlmmPro: { enabled: 1, pool: POOL } }, { dlmmPro: { on: true, pool: POOL } }])
    assert.deepEqual(dlmmProKeeperOpts({ ...cfg, rpc: RPC }), { on: false });
});

test("off: a round touches nothing (no chain, wallet, state, log or send)", async () => {
  const io = { me: ME.publicKey.toBase58(), signer: untouchable("signer"), send: untouchable("send"), get: untouchable("get"), put: untouchable("put"), say: untouchable("say") };
  assert.deepEqual(await sniperRound({ ...io, o: { on: false }, pool: POOL, coin: COIN.toBase58(), chain: untouchable("chain") }), { sent: 0 });
  assert.deepEqual(await sniperRound({ ...io, o: sniperKeeperOpts({ sniper: { enabled: true }, hosted: { keeper: "x" } }), pool: POOL, coin: COIN.toBase58(), chain: untouchable("chain") }), { sent: 0 });
  assert.deepEqual(await dlmmProRound({ ...io, o: { on: false }, coin: COIN.toBase58(), lib: untouchable("lib"), conn: untouchable("conn"), wallet: untouchable("wallet") }), { sent: 0 });
});

test("off: keeper-src/entry.mjs reaches Atlas only behind the settings, and loads its SDK code only on demand", () => {
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  // the one call into a round, the report fields, the idle-SOL sweep and the start-up lines
  assert.ok(src.includes("if ((snOpt.on || dpOpt.on) && !state.mid) { try { await atlasRound(SENT > sent0); }"));
  assert.equal(src.match(/atlasRound\(/g).length, 2, "defined once, called once");
  assert.ok(src.includes("sniper: snOpt.on ? sniperReport(") && src.includes("dlmmPro: dpOpt.on ? dlmmProReport("));
  assert.ok(src.includes("cfg.walletSolReserve != null && !snOpt.on && !dpOpt.on && Date.now()"));
  assert.ok(src.includes("if (snOpt.on || snOpt.refused) say(") && src.includes("if (dpOpt.on || dpOpt.refused) say("));
  // nothing that loads an SDK or talks to the chain is imported up front
  for (const m of ["sniperchain.mjs", "dlmmprochain.mjs", "sniper-tx.mjs", "dlmmpro.mjs", "dlmmpro-sdk.cjs"]) assert.ok(!new RegExp(`^import .*${m.replace(".", "\\.")}`, "m").test(src), m);
  for (const m of ["sniperrun.mjs", "dlmmprorun.mjs"]) {
    const s = readFileSync(new URL(`../keeper-src/${m}`, import.meta.url), "utf8");
    assert.ok(!/from "\.\.\/netlify\/lib\//.test(s) && !/dlmm-sdk|dlmmpro-sdk/.test(s.replace(/^\/\/.*$/gm, "")), `${m} imports no SDK`);
  }
  // what the keeper loads at start-up (static imports only, followed through every package): no token-program library
  // (it loads native bindings and prints a warning), no Meteora SDK, no Atlas chain code. Those come in by await import.
  const r = buildSync({ entryPoints: [fileURLToPath(new URL("../keeper-src/entry.mjs", import.meta.url))], bundle: true, platform: "node", format: "esm", write: false, metafile: true, logLevel: "silent", outdir: "/tmp/atlas-graph-check" });
  const ins = r.metafile.inputs, seen = new Set(), todo = Object.keys(ins).filter((k) => k.endsWith("keeper-src/entry.mjs"));
  assert.equal(todo.length, 1);
  while (todo.length) { const k = todo.pop(); if (seen.has(k)) continue; seen.add(k); for (const i of ins[k]?.imports || []) if (i.kind !== "dynamic-import" && !i.external) todo.push(i.path); }
  const stat = [...seen];
  for (const bad of ["@solana/spl-token", "bigint-buffer", "@meteora-ag/dlmm", "@meteora-ag/dlmm-pro-sdk", "keeper-src/sniperchain.mjs", "keeper-src/dlmmprochain.mjs", "netlify/lib/sniper-tx.mjs", "netlify/lib/dlmmpro.mjs"])
    assert.ok(!stat.some((p) => p.includes(bad)), `start-up loads ${bad}: ${stat.find((p) => p.includes(bad))}`);
  assert.ok(stat.some((p) => p.endsWith("keeper-src/sniperrun.mjs")) && stat.some((p) => p.endsWith("keeper-src/dlmmprorun.mjs")), "the graph walk sees the Atlas modules");
  // with it off, the report carries no sniper / dlmmPro field at all (undefined fields are dropped)
  assert.equal(JSON.stringify({ a: 1, sniper: undefined, dlmmPro: undefined }), JSON.stringify({ a: 1 }));
});

test("refused next to what it can't run with, each with a plain reason", () => {
  const on = { sniper: { enabled: true }, pool: POOL, rpc: RPC };
  assert.equal(sniperKeeperOpts(on).on, true);
  // never under the keeper's own gas floor (re-morph fees and rent), whatever settings say
  assert.ok(sniperKeeperOpts({ ...on, sniper: { enabled: true, reserveSol: 0.01 } }).reserveSol >= 0.13);
  assert.ok(sniperKeeperOpts({ ...on, walletSolReserve: 0.5 }).reserveSol >= 0.55);
  assert.ok(dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: POOL, reserveSol: 0.02 } }).reserveSol >= 0.13);
  for (const [extra, re] of [[{ hosted: { keeper: "k" } }, /hosted/], [{ rpc: undefined }, /rpc/], [{ rpc: "not a url" }, /rpc/], [{ lastStand: { enabled: true } }, /lastStand/],
    [{ marketMaker: { enabled: true } }, /marketMaker/], [{ backstopPool: { enabled: true } }, /backstopPool/], [{ policy: { solBelow: true } }, /solBelow/], [{ coin: WSOL }, /SOL itself/]]) {
    const o = sniperKeeperOpts({ ...on, ...extra });
    assert.equal(o.on, false); assert.match(o.refused, re);
  }
  const pro = { dlmmPro: { enabled: true, pool: POOL }, rpc: RPC };
  assert.equal(dlmmProKeeperOpts(pro).on, true);
  for (const [extra, re] of [[{ hosted: { keeper: "k" } }, /hosted/], [{ rpc: "" }, /rpc/], [{ dlmmPro: { enabled: true, pool: "nope" } }, /pool/], [{ sniper: { enabled: true } }, /Sniper/]]) {
    const o = dlmmProKeeperOpts({ ...pro, ...extra });
    assert.equal(o.on, false); assert.match(o.refused, re);
  }
  const o = dlmmProKeeperOpts({ ...pro, dlmmPro: { enabled: true, pool: POOL, open: { id: " a ", sol: -5, coin: "x" }, close: { id: "" }, maxRanges: 99, slippageBps: 9999 } });
  assert.deepEqual(o.open, { id: "a", sol: 0, coin: 0 });
  assert.equal(o.close, null);
  assert.equal(o.maxRanges, 45); assert.equal(o.slippageBps, 500);
});

// ------------------------------------------------------------------------------------------------------------------
// Sniper: the round, on a mocked chain, with the real builder and guard
function pool({ activeId = 1000 } = {}) {
  const conn = new Connection("http://127.0.0.1:9"); // never reached
  conn.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 4242 });
  const d = Object.create(DLMM.prototype);
  Object.assign(d, { program: dlmmPkg.createProgram(conn), pubkey: PAIR, opt: {}, binArrayBitmapExtension: null,
    lbPair: { activeId, binStep: 100, reserveX: seed(6).publicKey, reserveY: seed(7).publicKey, parameters: { functionType: 2 }, rewardInfos: [] },
    tokenX: { mint: { address: COIN, decimals: 6 }, owner: TOKEN, transferHookAccountMetas: [] },
    tokenY: { mint: { address: new PublicKey(WSOL), decimals: 9 }, owner: TOKEN, transferHookAccountMetas: [] },
    createBinArraysIfNeeded: async () => [] });
  return d;
}
const wsolAccount = PublicKey.findProgramAddressSync([ME.publicKey.toBuffer(), TOKEN.toBuffer(), new PublicKey(WSOL).toBuffer()], new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0].toBase58();
function chainOf({ orders = () => [], wallet = { sol: 5, coin: 1e6 }, gone = async (ids, minSlot) => ({ gone: new Set(), slot: minSlot }), slot = 777, receipt = null, buildPlace, keys = [] } = {}) {
  let k = 0;
  return { wsolAccount, loadPool: async () => pool(), readOrders: async () => orders(), wallet: async () => wallet, tip: async () => ({ blockHeight: 100, slot: 5000 }), gone,
    slotOf: async () => slot, receipt: async (sig) => (typeof receipt === "function" ? receipt(sig) : receipt),
    buildPlace: buildPlace || ((dlmm, a, o) => buildSniperPlace(dlmm, a, { ...o, newKeypair: () => keys[k++] || Keypair.generate() })),
    buildCancel: (dlmm, a, o) => buildSniperCancel(dlmm, a, o), priceOf: (dlmm, bin) => binUiPrice(dlmm, bin) };
}
function io(state0 = {}) {
  let state = state0; const said = [], sent = [];
  return { said, sent, st: () => state, me: ME.publicKey.toBase58(), signer: ME, say: (m) => said.push(m), get: () => state, put: (p) => { state = { ...state, ...p }; },
    send: async (b64) => { const tx = Transaction.from(Buffer.from(b64, "base64")); assert.ok(tx.verifySignatures(), "every signature valid"); sent.push(tx); return bs58.encode(tx.signatures[0].signature); } };
}
const T0 = 1_750_000_000_000;
const O = () => sniperKeeperOpts({ sniper: { enabled: true }, pool: POOL, rpc: RPC });

test("Sniper on: a fresh round places its dip orders, each checked, signed as the checked bytes, booked before it is sent and opened at its slot", async () => {
  const x = io(), keys = [seed(30), seed(31), seed(32)];
  const r = await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ keys }), now: T0 });
  assert.equal(r.sent, 3); assert.equal(x.sent.length, 3);
  const L = initSniper(x.st().sniper);
  assert.equal(L.pool, POOL); assert.equal(L.ownerFloor, 1e6, "the owner's coin when it started: never sold");
  assert.deepEqual(Object.keys(L.orders).sort(), keys.map((k) => k.publicKey.toBase58()).sort());
  for (const o of Object.values(L.orders)) { assert.equal(o.side, "bid"); assert.equal(o.status, "open"); assert.equal(o.slot, 777); assert.equal(o.lvbh, 4242); }
  for (const tx of x.sent) {
    const signers = tx.signatures.map((s) => s.publicKey.toBase58());
    assert.equal(signers[0], ME.publicKey.toBase58(), "this wallet pays");
    assert.equal(signers.length, 2, "the wallet and the new order account, nobody else");
    assert.ok(tx.instructions.every((ix) => [SystemProgram.programId.toBase58(), TOKEN.toBase58(), "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"].includes(ix.programId.toBase58())));
  }
  assert.ok(Array.isArray(x.st().sniperPx) && x.st().sniperPx.length === 1);
  assert.ok(x.said.some((m) => /placed a dip order/.test(m)));
});

test("Sniper on: a built transaction that doesn't match the plan is never signed, sent or booked", async () => {
  const x = io();
  const evil = async (dlmm, a, o) => { const r = await buildSniperPlace(dlmm, a, o); r.tx.add(SystemProgram.transfer({ fromPubkey: ME.publicKey, toPubkey: STRANGER, lamports: 1 })); return r; };
  await assert.rejects(sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ buildPlace: evil }) }), /refusing to sign/);
  assert.equal(x.sent.length, 0);
  assert.equal(Object.keys(initSniper(x.st().sniper).orders).length, 0, "nothing booked");
  // a stranger's pool, or a pool that isn't coin / SOL: nothing read further, nothing sent
  await assert.rejects(sniperRound({ ...x, o: O(), pool: STRANGER.toBase58(), coin: COIN.toBase58(), chain: chainOf() }), /keeper's pool/);
  await assert.rejects(sniperRound({ ...x, o: O(), pool: POOL, coin: STRANGER.toBase58(), chain: chainOf() }), /coin \(token X\) against SOL/);
  assert.equal(x.sent.length, 0);
});

test("Sniper on: a send that fails leaves the order booked as pending (it counts against every cap) and stops the round", async () => {
  const x = io();
  x.send = async () => { throw new Error("send failed"); };
  await assert.rejects(sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ keys: [seed(30)] }) }), /send failed/);
  const L = initSniper(x.st().sniper);
  const os = Object.values(L.orders);
  assert.equal(os.length, 1); assert.equal(os[0].status, "pending"); assert.equal(os[0].lvbh, 4242);
});

test("Sniper on: orders a reading misses are kept (nothing new placed); dropped only when a fetch at their slot shows them gone", async () => {
  const x = io();
  await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ keys: [seed(30), seed(31), seed(32)] }), now: T0 });
  const ids = Object.keys(initSniper(x.st().sniper).orders);
  // a lagging reading (no orders), no fetch showing them gone: kept, missing, and nothing new placed
  let asked = null;
  const r1 = await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), now: T0 + 3_600_000,
    chain: chainOf({ gone: async (g, minSlot) => { asked = minSlot; return { gone: new Set(), slot: minSlot }; } }) });
  assert.equal(r1.sent, 0);
  assert.equal(asked, 5000, "the fetch must be at least as new as the block height it is judged with (and the orders' slots)");
  assert.ok(Object.values(initSniper(x.st().sniper).orders).every((o) => o.miss === 1));
  // a fetch from a node older than asked: ignored
  await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), now: T0 + 7_200_000, chain: chainOf({ gone: async () => ({ gone: new Set(ids), slot: 10 }) }) });
  assert.equal(Object.keys(initSniper(x.st().sniper).orders).length, 3);
  // an open order whose landing slot was never read is never dropped on a "gone"
  const noSlot = { ...x.st().sniper, orders: Object.fromEntries(Object.entries(x.st().sniper.orders).map(([k, v]) => { const { slot, ...rest } = v; return [k, rest]; })) };
  const y = io({ sniper: noSlot });
  await sniperRound({ ...y, o: O(), pool: POOL, coin: COIN.toBase58(), now: T0 + 7_200_000, chain: chainOf({ gone: async (g, minSlot) => ({ gone: new Set(ids), slot: minSlot }) }) });
  assert.equal(Object.keys(initSniper(y.st().sniper).orders).length, 3);
  // shown gone by a fetch at their slot: dropped, their unfilled SOL counted as stuck until the owner reconciles
  await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), now: T0 + 7_200_000, chain: chainOf({ gone: async (g, minSlot) => ({ gone: new Set(ids), slot: minSlot }), keys: [] }) });
  const L = initSniper(x.st().sniper);
  assert.ok(ids.every((id) => !L.orders[id] || L.orders[id].status === "pending"));
  assert.ok(L.stuck > 0);
});

test("Sniper on: a filled dip order is cancelled and its coin proven only from the cancel transaction's own receipt", async () => {
  const id = seed(40).publicKey.toBase58(), bins = [946, 947, 948], m = { activeBin: 1000, price: binUiPrice(pool(), 1000), binStep: 100 };
  const per = 0.01, swapped = bins.map((b) => Math.floor((per / binPrice(m, b)) * 1e6) / 1e6);
  const ledger = { ...initSniper(null, { walletCoin: 1e6, pool: POOL }), orders: { [id]: { side: "bid", rung: 0, bins, deposit: 0.03, ref: m.price, at: 1, status: "open", booked: { filled: 0, swapped: 0, feeX: 0, feeY: 0 }, miss: 0, slot: 100 } } };
  const parsed = [{ publicKey: id, limitOrderData: { limitOrderBinData: bins.map((b, i) => ({ binId: b, isAskSide: false, depositAmountY: String(per), filledAmountY: String(per), swappedAmountX: String(swapped[i]), feeAmountX: "0", feeAmountY: "0" })) } }];
  const coinBase = BigInt(swapped.reduce((t, v) => t + Math.round(v * 1e6), 0));
  const x = io({ sniper: ledger });
  let cancelTx = null;
  x.send = async (b64) => { cancelTx = Transaction.from(Buffer.from(b64, "base64")); assert.ok(cancelTx.verifySignatures()); assert.equal(cancelTx.signatures.length, 1, "only this wallet signs a cancel"); return "SIG"; };
  // the receipt: what getTransaction would return for that very transaction
  const receipt = () => {
    const msg = cancelTx.compileMessage(), keys = msg.accountKeys.map((k) => k.toBase58()), n = keys.length;
    const pre = new Array(n).fill(0), post = new Array(n).fill(0);
    pre[0] = 5e9; post[0] = 5e9 - 5000 + 2_000_000; pre[keys.indexOf(id)] = 2_000_000;
    return receiptShape({ transaction: { message: msg }, meta: { err: null, fee: 5000, preBalances: pre, postBalances: post,
      preTokenBalances: [{ accountIndex: 1, mint: COIN.toBase58(), owner: ME.publicKey.toBase58(), uiTokenAmount: { amount: "0" } }],
      postTokenBalances: [{ accountIndex: 1, mint: COIN.toBase58(), owner: ME.publicKey.toBase58(), uiTokenAmount: { amount: String(coinBase) } }] } });
  };
  const r = await sniperRound({ ...x, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ orders: () => parsed, receipt, wallet: { sol: 5, coin: 1e6 } }), now: T0 });
  assert.equal(r.sent, 1);
  const L = initSniper(x.st().sniper);
  assert.equal(L.orders[id], undefined, "closed");
  assert.ok(Math.abs(L.wal - Number(coinBase) / 1e6) < 1e-6, "the coin it bought is proven in the wallet");
  assert.ok(Math.abs(L.coin - L.wal) < 1e-6 && L.cost > 0);
  // the same with no receipt: closed blind, nothing proven
  const y = io({ sniper: ledger }); y.send = x.send;
  await sniperRound({ ...y, o: O(), pool: POOL, coin: COIN.toBase58(), chain: chainOf({ orders: () => parsed, receipt: null }), now: T0 });
  assert.equal(initSniper(y.st().sniper).wal, 0);
  assert.ok(y.said.some((s) => /unproven/.test(s)));
});

test("Sniper helpers: signed bytes only, receipts read exactly, slots and price windows", async () => {
  const { tx } = await buildSniperCancel(pool(), { type: "cancel", id: seed(40).publicKey.toBase58(), side: "bid", bins: [946] }, { wallet: ME.publicKey, pool: POOL });
  const bytes = tx.compileMessage().serialize();
  const w = wireFromMessage(bytes, new Map([[ME.publicKey.toBase58(), signBytes(ME, bytes)]]));
  const back = Transaction.from(Buffer.from(w, "base64"));
  assert.ok(back.verifySignatures());
  assert.deepEqual(Buffer.from(back.serializeMessage()), Buffer.from(bytes), "exactly the checked bytes");
  assert.throws(() => wireFromMessage(bytes, new Map()), /no valid signature/);
  assert.throws(() => wireFromMessage(bytes, new Map([[ME.publicKey.toBase58(), signBytes(seed(9), bytes)]])), /no valid signature/);
  // receipts: lookup-table addresses refused (their balances would be misread); junk is null
  assert.equal(receiptShape({ transaction: { message: tx.compileMessage() }, meta: { err: null, fee: 1, preBalances: [], postBalances: [], loadedAddresses: { writable: [STRANGER], readonly: [] } } }), null);
  assert.equal(receiptShape(null), null);
  const s = receiptShape({ transaction: { message: tx.compileMessage() }, meta: { err: null, fee: 1, preBalances: [1], postBalances: [1], preTokenBalances: [], postTokenBalances: [] } });
  assert.equal(s.accountKeys[0], ME.publicKey.toBase58());
  assert.ok(s.instructions.length === tx.instructions.length);
  // confirmPlaced: pending → open at its slot; never lowers a slot
  const L0 = { ...initSniper(null, { walletCoin: 0, pool: POOL }), orders: { a1111111111111111111111111111111: { side: "bid", rung: 0, bins: [1], deposit: 1, ref: 1, at: 1, status: "pending", booked: {}, miss: 0, slot: 900 } } };
  assert.equal(confirmPlaced(L0, "a1111111111111111111111111111111", 500).orders.a1111111111111111111111111111111.slot, 900);
  assert.equal(confirmPlaced(L0, "a1111111111111111111111111111111", 1000).orders.a1111111111111111111111111111111.status, "open");
  assert.deepEqual(priceWindow([[1, 2], [2, 5], [3, 1], [10, 9]], 10, 100), { high: 5, low: 1 });
  assert.deepEqual(priceWindow([], 10), { high: 0, low: 0 });
});

// ------------------------------------------------------------------------------------------------------------------
// DLMM Pro: the guard, on transactions the real builders make on the mocked chain
const OWNER = Keypair.fromSeed(new Uint8Array(32).fill(2)); // the mock world's owner
const nftOf = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n));
const guard = proGuard(proSdk);
const proPool = (w) => ({ address: w.pool.toBase58(), tokenXMint: w.tokenX.toBase58(), tokenYMint: WSOL, tokenXProgram: TOKEN.toBase58(), tokenYProgram: TOKEN.toBase58() });
const proName = (ix) => { try { return proProgram.coder.instruction.decode(ix.data)?.name; } catch { return null; } };

test("DLMM Pro guard: the builders' own open and close pass; every tampering is refused", async () => {
  const w = await world({ tickSpacing: 10 });
  const me = OWNER.publicKey.toBase58(), nft = nftOf(50);
  const c = proLib.compileShape({ weights: bell, binStepBps: 100, tickSpacing: 10, currentTick: w.tickCurrentId, maxRanges: 20 });
  const open = await proLib.buildOpenPosition({ client: w.client, pool: w.pool, owner: OWNER.publicKey, nftMint: nft.publicKey, compiled: c, amountX: "5000000000", amountY: "2000000000" });
  const exp = { kind: "open", nftMint: nft.publicKey, maxWrapLamports: 2_000_000_000n, maxCoin: 5_000_000_000n };
  const opt = { me, pool: proPool(w) };
  for (const t of open.txs) assert.equal(guard(t.tx, exp, opt).why, null);
  const nftMint = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220, liquidity: "5000000", feeY: 7 }], { nftMint: nft.publicKey });
  const close = await proLib.buildClosePosition({ client: w.client, nftMint, owner: OWNER.publicKey });
  for (const t of close.txs) assert.equal(guard(t.tx, { kind: "close", nftMint }, opt).why, null);
  // the wrong kind, the wrong NFT, the wrong pool, the wrong wallet
  assert.match(guard(close.txs[0].tx, exp, opt).why, /not allowed for this open/);
  assert.match(guard(open.txs[0].tx, { kind: "close", nftMint: nft.publicKey }, opt).why, /not allowed for this close|asks someone else to sign/);
  assert.match(guard(open.txs[0].tx, { ...exp, nftMint: nftOf(51).publicKey }, opt).why, /someone else|isn't this keeper's/);
  assert.match(guard(open.txs[0].tx, exp, { ...opt, pool: { ...proPool(w), address: STRANGER.toBase58() } }).why, /pool isn't this keeper's/);
  assert.match(guard(open.txs[0].tx, exp, { ...opt, me: STRANGER.toBase58() }).why, /not paid by this wallet/);
  // tampering with the accounts of a built close or open
  const fresh = async () => (await proLib.buildClosePosition({ client: w.client, nftMint, owner: OWNER.publicKey })).txs;
  const proIx = (tx, name) => tx.instructions.find((ix) => ix.programId.equals(proSdk.DLMM_PRO_PROGRAM_ID) && proName(ix) === name);
  const idx = (name, acc) => proSdk.DlmmProIDL.instructions.find((d) => d.name === name).accounts.findIndex((a) => a.name === acc);
  for (const [ix, acc] of [["claimFee", "user_token_x"], ["claimFee", "user_token_y"], ["removeLiquidityByBps", "user_token_y"], ["removePosition", "rent_receiver"], ["closePosition", "rent_receiver"], ["closePosition", "nft_account"], ["removeLiquidityByBps", "signer"]]) {
    const txs = await fresh(); const t = txs.find((x) => proIx(x.tx, ix)).tx; const i = proIx(t, ix);
    const snake = ix.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    i.keys[idx(snake, acc)] = { ...i.keys[idx(snake, acc)], pubkey: STRANGER };
    assert.ok(guard(t, { kind: "close", nftMint }, opt).why, `${ix}.${acc}`);
  }
  const openFresh = async () => (await proLib.buildOpenPosition({ client: w.client, pool: w.pool, owner: OWNER.publicKey, nftMint: nftOf(52).publicKey, compiled: c, amountX: "5000000000", amountY: "2000000000" })).txs;
  const e2 = { ...exp, nftMint: nftOf(52).publicKey };
  for (const [ix, acc] of [["openPosition", "owner"], ["openPosition", "payer"], ["addLiquidityByWeight", "user_token_x"], ["addLiquidityByWeight", "position"], ["addLiquidityByWeight", "nft_account"]]) {
    const txs = await openFresh(); const t = txs.find((x) => proIx(x.tx, ix)).tx; const i = proIx(t, ix);
    const snake = ix.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    i.keys[idx(snake, acc)] = { ...i.keys[idx(snake, acc)], pubkey: STRANGER };
    assert.ok(guard(t, e2, opt).why, `${ix}.${acc}`);
  }
  // SOL to a stranger, more SOL wrapped than asked, an unknown program, an unknown DLMM Pro instruction, a durable nonce
  let t = (await openFresh()).find((x) => x.tx.instructions.some((ix) => ix.programId.equals(SystemProgram.programId))).tx;
  t.add(SystemProgram.transfer({ fromPubkey: OWNER.publicKey, toPubkey: STRANGER, lamports: 1 }));
  assert.match(guard(t, e2, opt).why, /SOL transfer to someone else/);
  t = (await openFresh()).find((x) => x.tx.instructions.some((ix) => ix.programId.equals(SystemProgram.programId))).tx;
  assert.match(guard(t, { ...e2, maxWrapLamports: 1n }, opt).why, /wraps more SOL/);
  t = (await fresh())[0].tx; t.add({ programId: STRANGER, keys: [], data: Buffer.alloc(1) });
  assert.match(guard(t, { kind: "close", nftMint }, opt).why, /not allowed/);
  const dp = proSdk.DlmmProIDL.instructions.find((d) => d.name === "update_position_delegate_permission");
  t = (await fresh())[0].tx; t.add({ programId: proSdk.DLMM_PRO_PROGRAM_ID, keys: [{ pubkey: OWNER.publicKey, isSigner: true, isWritable: false }], data: Buffer.concat([Buffer.from(dp.discriminator), Buffer.alloc(40)]) });
  assert.match(guard(t, { kind: "close", nftMint }, opt).why, /update_position_delegate_permission is not allowed/);
  t = (await fresh())[0].tx; t.nonceInfo = { nonce: "11111111111111111111111111111111", nonceInstruction: SystemProgram.transfer({ fromPubkey: OWNER.publicKey, toPubkey: STRANGER, lamports: 1 }) };
  assert.match(guard(t, { kind: "close", nftMint }, opt).why, /durable-nonce/);
  assert.deepEqual(PRO_KINDS.open, ["open_position", "expand_position", "add_liquidity_by_weight"]);
  // deposits capped per transaction: more coin or SOL than the open asked for is refused
  const one = open.txs.find((x) => x.tx.instructions.some((ix) => proName(ix) === "addLiquidityByWeight")).tx;
  assert.match(guard(one, { ...exp, maxCoin: 1n }, opt).why, /more coin/);
  assert.equal(guard(one, { ...exp, maxCoin: undefined }, opt).why.length > 0, true, "no coin cap: no coin");
});

test("DLMM Pro guard: an open's transactions together never wrap or deposit more than asked", async () => {
  const w = await world({ tickSpacing: 1 });
  const me = OWNER.publicKey.toBase58(), nft = nftOf(53), opt = { me, pool: proPool(w) };
  const c = proLib.compileShape({ weights: bell, binStepBps: 100, tickSpacing: 1, currentTick: w.tickCurrentId });
  const open = await proLib.buildOpenPosition({ client: w.client, pool: w.pool, owner: OWNER.publicKey, nftMint: nft.publicKey, compiled: c, amountX: "5000000000", amountY: "2000000000" });
  const txs = open.txs.map((t) => t.tx), exp = { kind: "open", nftMint: nft.publicKey, maxWrapLamports: 2_000_000_000n, maxCoin: 5_000_000_000n };
  const ok = checkProBatch(guard, txs, exp, opt);
  assert.equal(ok.why, null); assert.equal(ok.list.length, txs.length);
  const each = ok.list.map((x) => x.maxY), most = each.reduce((a, b) => (b > a ? b : a), 0n), total = each.reduce((a, b) => a + b, 0n);
  const eachX = ok.list.map((x) => x.maxX), mostX = eachX.reduce((a, b) => (b > a ? b : a), 0n), totalX = eachX.reduce((a, b) => a + b, 0n);
  assert.ok(txs.length > 2 && total > most && totalX > mostX, "several funding transactions");
  // a cap every transaction meets alone, but not together: refused, nothing signable
  const r1 = checkProBatch(guard, txs, { ...exp, maxWrapLamports: total - 1n }, opt);
  assert.match(r1.why, /together the transactions (wrap|deposit) more SOL/); assert.equal(r1.list, null);
  const r2 = checkProBatch(guard, txs, { ...exp, maxCoin: totalX - 1n }, opt);
  assert.match(r2.why, /together the transactions deposit more coin/);
});

test("DLMM Pro on: opens only when asked (once per id), with the keeper's shape; closes only when asked; never re-morphs by itself", async () => {
  const w = await world({ tickSpacing: 10 });
  const coin = w.tokenX.toBase58(), nft = nftOf(60);
  const x = io(); x.me = OWNER.publicKey.toBase58(); x.signer = OWNER;
  const wallet = async () => ({ sol: 3, coin: 5000, decimals: 6 });
  const legs = legsOf(initialGenome());
  const base = { ...x, coin, lib: proLib, conn: w.conn, wallet, legs, newKeypair: () => nft };
  const opts = (d) => dlmmProKeeperOpts({ rpc: RPC, dlmmPro: { enabled: true, pool: w.pool.toBase58(), ...d } });
  // on, nothing asked: reads only, sends nothing
  assert.deepEqual(await dlmmProRound({ ...base, o: opts({}) }), { sent: 0 });
  assert.equal(x.sent.length, 0);
  // asked to open: at most what was asked, never the wallet's last reserveSol
  const r = await dlmmProRound({ ...base, o: opts({ open: { id: "o1", sol: 10, coin: 1000 } }), now: 1000 });
  assert.ok(r.sent >= 1 && x.sent.length === r.sent);
  assert.equal(x.st().dlmmPro.nftMint, nft.publicKey.toBase58());
  assert.deepEqual(x.st().dlmmPro.done, ["o1"]);
  for (const tx of x.sent) {
    assert.equal(tx.signatures[0].publicKey.toBase58(), OWNER.publicKey.toBase58());
    assert.ok(tx.signatures.every((s) => [OWNER.publicKey.toBase58(), nft.publicKey.toBase58()].includes(s.publicKey.toBase58())));
    const wraps = tx.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId)).reduce((t, ix) => t + Buffer.from(ix.data).readBigUInt64LE(4), 0n);
    assert.ok(wraps <= floorBase(3 - 0.13, 9), "never more SOL than the wallet minus the gas floor");
  }
  const deposits = x.sent.flatMap((tx) => tx.instructions.filter((ix) => ix.programId.equals(proSdk.DLMM_PRO_PROGRAM_ID) && proName(ix) === "addLiquidityByWeight"));
  assert.ok(deposits.length >= 1);
  for (const d of deposits) { const p = proProgram.coder.instruction.decode(d.data).data.parameters; assert.ok(p.maxAmountX.lte(new BN(1000 * 1e6)), "coin capped at what was asked"); }
  // the same request again: nothing (once per id); a second open while one exists: refused, nothing sent
  const n = x.sent.length;
  await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1000000" }], { nftMint: nft.publicKey });
  await dlmmProRound({ ...base, o: opts({ open: { id: "o1", sol: 1, coin: 1 } }), now: 2000 });
  await dlmmProRound({ ...base, o: opts({ open: { id: "o2", sol: 1, coin: 1 } }), now: 3000 });
  assert.equal(x.sent.length, n);
  assert.ok(x.said.some((s) => /already has a DLMM Pro position/.test(s)));
  // price outside the range: said, not acted on
  assert.equal(x.st().dlmmPro.last.inRange, false);
  // asked to close: everything back, then nothing more
  const c = await dlmmProRound({ ...base, o: opts({ close: { id: "c1" } }), now: 4000 });
  assert.ok(c.sent >= 1);
  assert.equal(x.st().dlmmPro.nftMint, null);
  const n2 = x.sent.length;
  await dlmmProRound({ ...base, o: opts({ close: { id: "c1" } }), now: 5000 });
  assert.equal(x.sent.length, n2);
});

test("DLMM Pro helpers: shape weights from the keeper's legs; amounts floored", () => {
  const s = weightsFromLegs(legsOf(initialGenome()));
  assert.ok(s.weights.length > 100 && s.firstOffset < 0);
  assert.ok(s.weights.every((v) => v >= 0) && s.weights.reduce((a, b) => a + b, 0) > 0);
  assert.equal(weightsFromLegs([]), null);
  assert.equal(weightsFromLegs([{ fromOffset: 2, toOffset: 1 }]), null);
  assert.equal(floorBase(0.29, 2), 28n);
  assert.equal(floorBase(1.5, 9), 1_500_000_000n);
  assert.throws(() => floorBase(-1, 9));
});

test("backoff: a step that keeps failing waits 1, 2, 4 … minutes (at most an hour), said once per wait; success clears it", async () => {
  let state = {}; const said = [];
  const io = (now) => ({ get: () => state, put: (p) => { state = { ...state, ...p }; }, say: (m) => said.push(m), now, label: "Sniper" });
  const boom = async () => { throw new Error("Sniper: refusing to sign an order (x)"); };
  let calls = 0; const counted = async () => { calls++; throw new Error("nope"); };
  assert.deepEqual(await withBackoff("h", io(0), boom), { sent: 0, error: true });
  assert.equal(state.h.until, 60_000); assert.match(said[0], /^Sniper: refusing to sign an order \(x\) Nothing more from it for 1 min\.$/);
  assert.deepEqual(await withBackoff("h", io(30_000), counted), { sent: 0, held: true });
  assert.equal(calls, 0, "not tried while held"); assert.equal(said.length, 1, "said once per wait");
  await withBackoff("h", io(60_000), counted); assert.equal(state.h.until, 60_000 + 120_000);
  for (let i = 0; i < 12; i++) await withBackoff("h", io(state.h.until), counted);
  assert.ok(state.h.until - (state.h.until - 3_600_000) === 3_600_000 && said[said.length - 1].includes("60 min"), "never more than an hour");
  assert.deepEqual(await withBackoff("h", io(state.h.until), async () => ({ sent: 2 })), { sent: 2 });
  assert.equal(state.h, null);
  // nothing in state when it never failed
  state = {}; await withBackoff("h", io(0), async () => ({ sent: 0 })); assert.deepEqual(state, {});
});

test("log lines use plain numbers, never scientific notation", () => {
  for (const [x, want] of [[1.8e-7, "0.00000018"], [0.000123456789, "0.000123457"], [12.5, "12.5"], [12345678.9, "12345700"]]) assert.equal(plain(x), want);
  const o = sniperOpts({ sniper: { enabled: true } });
  const L = { ...initSniper(null, { walletCoin: 1e6, pool: POOL }), coin: 1000, cost: 0.0000008, wal: 1000, boughtCoin: 1000, boughtSol: 0.0000008 };
  const m = { now: T0, pool: POOL, activeBin: 0, price: 1.8e-9, binStep: 100, high: 1.8e-9, low: 1.7e-9, regime: "chop", walletSol: 5, walletCoin: 1e6 + 1000, read: true };
  const p = planSniper(L, m, o);
  assert.ok(p.actions.length > 0);
  for (const a of p.actions) assert.ok(!/\de[-+]?\d/.test(a.why), a.why);
});
