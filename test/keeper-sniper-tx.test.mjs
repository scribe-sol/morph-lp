// Sniper transactions (netlify/lib/sniper-tx.mjs builds, keeper-src/sniperguard.mjs checks). Offline: the transactions
// are built by the pinned SDK's own DLMM#placeLimitOrder / DLMM#cancelLimitOrder code on a pool object assembled in
// memory (no RPC; nothing is signed or sent).
// Run: node --test test/keeper-sniper-tx.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { buildSniperPlace, buildSniperCancel, toBase } from "../netlify/lib/sniper-tx.mjs";
import { checkSniperTx, sniperMessage, decodePlace, decodeCancel, poolInfo, LO_IX, PLACE_ACC, CANCEL_ACC, CLOSE_ACC, WSOL } from "../keeper-src/sniperguard.mjs";
import { checkTx } from "../keeper-src/txguard.mjs";
import { planSniper, sniperOpts, initSniper } from "../keeper-src/sniper.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const seed = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => n));
const ME = seed(1).publicKey, PAIR = seed(2).publicKey, COIN = seed(3).publicKey, STRANGER = seed(4).publicKey;
const ORDER = seed(5);
const POOL = PAIR.toBase58();
const TOKEN22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

// a pool object as DLMM.create would make it, without the network
function pool({ functionType = 2, x = COIN, y = new PublicKey(WSOL), activeId = 1000, binArrayInit = [], xOwner = TOKEN, xTlv = null, hooks = [] } = {}) {
  const conn = new Connection("http://127.0.0.1:9"); // never reached
  conn.getLatestBlockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });
  const program = dlmmPkg.createProgram(conn);
  const d = Object.create(DLMM.prototype);
  Object.assign(d, { program, pubkey: PAIR, opt: {}, binArrayBitmapExtension: null,
    lbPair: { activeId, binStep: 100, reserveX: seed(6).publicKey, reserveY: seed(7).publicKey, parameters: { functionType }, rewardInfos: [] },
    tokenX: { mint: { address: x, decimals: 6, ...(xTlv ? { tlvData: xTlv } : {}) }, owner: xOwner, transferHookAccountMetas: hooks },
    tokenY: { mint: { address: y, decimals: 9 }, owner: TOKEN, transferHookAccountMetas: [] },
    createBinArraysIfNeeded: async () => binArrayInit });
  return d;
}
const bid = { type: "place", side: "bid", rung: 0, bins: [{ id: 946, amount: 0.0123456789 }, { id: 947, amount: 0.0123456789 }, { id: 948, amount: 0.0123456789 }], ref: 0.001 };
const ask = { type: "place", side: "ask", rung: 0, bins: [{ id: 1012, amount: 33.3333339 }, { id: 1013, amount: 33.3333339 }], ref: 0.001, floor: 0.001 };
const opts = { wallet: ME, pool: POOL, newKeypair: () => ORDER };
const PI = poolInfo(pool());
const dlmmIx = (tx, disc) => tx.instructions.find((ix) => ix.programId.toBase58() === dlmmPkg.LBCLMM_PROGRAM_IDS["mainnet-beta"] && Buffer.from(ix.data).subarray(0, 8).toString("hex") === disc);
const expectPlace = (side, bins) => ({ kind: "place", side, order: ORDER.publicKey, bins });

test("the guard's discriminators and account indexes match the pinned SDK's IDL", () => {
  const by = Object.fromEntries(dlmmPkg.IDL.instructions.map((i) => [i.name, i]));
  const hex = (n) => Buffer.from(by[n].discriminator).toString("hex");
  assert.equal(hex("place_limit_order"), LO_IX.place);
  assert.equal(hex("cancel_limit_order"), LO_IX.cancel);
  assert.equal(hex("close_limit_order_if_empty"), LO_IX.close);
  const names = (n) => by[n].accounts.map((a) => a.name);
  const P = names("place_limit_order");
  assert.deepEqual([P[PLACE_ACC.pair], P[PLACE_ACC.mint], P[PLACE_ACC.order], P[PLACE_ACC.payer], P[PLACE_ACC.owner], P[PLACE_ACC.user], P[PLACE_ACC.sender]],
    ["lb_pair", "token_mint", "limit_order", "payer", "owner", "user_token", "sender"]);
  const C = names("cancel_limit_order");
  assert.deepEqual([C[CANCEL_ACC.pair], C[CANCEL_ACC.order], C[CANCEL_ACC.userX], C[CANCEL_ACC.userY], C[CANCEL_ACC.owner]], ["lb_pair", "limit_order", "owner_token_x", "owner_token_y", "owner"]);
  const X = names("close_limit_order_if_empty");
  assert.deepEqual([X[CLOSE_ACC.order], X[CLOSE_ACC.owner], X[CLOSE_ACC.rent]], ["limit_order", "owner", "rent_receiver"]);
  // SDK surface the builder relies on (1.9.14)
  for (const f of ["placeLimitOrder", "cancelLimitOrder", "closeLimitOrderIfEmpty", "getLimitOrderByUserAndLbPair", "quoteCreateLimitOrder"]) assert.equal(typeof DLMM.prototype[f], "function", f);
  assert.equal(typeof dlmmPkg.isSupportLimitOrder, "function");
});

test("the keeper's normal guard (txguard) still refuses limit orders: nothing can be signed until the Sniper is wired in", async () => {
  const { tx } = await buildSniperPlace(pool(), bid, opts);
  assert.match(checkTx(tx, { me: ME, pools: [POOL] }), /Meteora instruction not allowed/);
});

test("place a dip order: SOL in, the planned bins and floored amounts, signed only by the wallet and the new order", async () => {
  const r = await buildSniperPlace(pool(), bid, opts);
  assert.equal(r.limitOrder, ORDER);
  assert.deepEqual(r.bins.map((b) => [b.id, b.amount]), [[946, 12345678n], [947, 12345678n], [948, 12345678n]], "floored to lamports");
  assert.ok(r.sent <= 0.0123456789 * 3 && r.sent > 0.037);
  const p = decodePlace(dlmmIx(r.tx, LO_IX.place).data);
  assert.equal(p.ask, false); assert.equal(p.relative, null);
  assert.deepEqual(p.bins, r.bins);
  const signers = new Set(r.tx.instructions.flatMap((ix) => ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())));
  assert.deepEqual([...signers].sort(), [ME.toBase58(), ORDER.publicKey.toBase58()].sort());
  assert.equal(r.tx.signatures.every((s) => s.signature == null), true, "unsigned");
  // the SOL it wraps is exactly the order's SOL
  const wrap = r.tx.instructions.find((ix) => ix.programId.equals(SystemProgram.programId));
  assert.equal(Buffer.from(wrap.data).readBigUInt64LE(4), 12345678n * 3n);
});

test("place a take-profit: coin in, no SOL moved", async () => {
  const r = await buildSniperPlace(pool(), ask, opts);
  const p = decodePlace(dlmmIx(r.tx, LO_IX.place).data);
  assert.equal(p.ask, true);
  assert.deepEqual(p.bins.map((b) => [b.id, b.amount]), [[1012, 33333333n], [1013, 33333333n]]);
  assert.equal(r.tx.instructions.some((ix) => ix.programId.equals(SystemProgram.programId)), false);
});

test("the builder refuses wrong sides, foreign pools, pools without limit orders, SOL as the coin, bad bins", async () => {
  await assert.rejects(buildSniperPlace(pool({ activeId: 940 }), bid, opts), /below the active bin/);
  await assert.rejects(buildSniperPlace(pool({ activeId: 1013 }), ask, opts), /above the active bin/);
  await assert.rejects(buildSniperPlace(pool(), bid, { ...opts, pool: STRANGER.toBase58() }), /Sniper's pool/);
  await assert.rejects(buildSniperPlace(pool(), bid, { ...opts, pool: undefined }), /Sniper's pool/);
  await assert.rejects(buildSniperPlace(pool({ functionType: 1 }), bid, opts), /doesn't take limit orders/);
  await assert.rejects(buildSniperPlace(pool({ x: new PublicKey(WSOL), y: COIN }), bid, opts), /coin as token X/);
  await assert.rejects(buildSniperPlace(pool(), { ...bid, bins: [{ id: 947, amount: 1 }, { id: 946, amount: 1 }] }, opts), /increasing/);
  await assert.rejects(buildSniperPlace(pool(), { ...bid, bins: [] }, opts), /bins/);
  await assert.rejects(buildSniperPlace(pool(), { ...bid, bins: [...Array(51)].map((_, k) => ({ id: 800 + k, amount: 0.01 })) }, opts), /bins/);
  await assert.rejects(buildSniperPlace(pool(), { ...bid, bins: [{ id: 900, amount: 1e-12 }] }, opts), /rounds to zero/);
  await assert.rejects(buildSniperPlace(pool(), { ...bid, type: "cancel" }, opts), /not a place/);
});

test("creating a bin array (≈0.07 SOL rent) is refused unless explicitly allowed", async () => {
  const program = pool().program;
  const init = await program.methods.initializeBinArray(new BN(13)).accountsPartial({ lbPair: PAIR, binArray: seed(9).publicKey, funder: ME }).instruction();
  await assert.rejects(buildSniperPlace(pool({ binArrayInit: [init] }), bid, opts), /bin array/);
  await assert.doesNotReject(buildSniperPlace(pool({ binArrayInit: [init] }), bid, { ...opts, allowBinArrayInit: true }));
});

test("cancel: the whole order, proceeds and rent back to this wallet only", async () => {
  const a = { type: "cancel", id: ORDER.publicKey.toBase58(), side: "bid", bins: [946, 947, 948] };
  const { tx } = await buildSniperCancel(pool(), a, { wallet: ME, pool: POOL });
  assert.deepEqual(decodeCancel(dlmmIx(tx, LO_IX.cancel).data), [946, 947, 948]);
  assert.ok(dlmmIx(tx, LO_IX.close), "closes the empty order (rent back)");
  // part of the order only: the close that follows would fail, so the guard wants the exact bins
  assert.match(checkSniperTx(tx, { kind: "cancel", order: ORDER.publicKey, bins: [946, 947] }, { me: ME, pool: PI }), /exactly the order's bins/);
  // rent to someone else
  const bad = await pool().cancelLimitOrder({ limitOrderPubkey: ORDER.publicKey, owner: ME, rentReceiver: STRANGER, binIds: [946, 947, 948] });
  assert.match(checkSniperTx(bad, { kind: "cancel", order: ORDER.publicKey, bins: [946, 947, 948] }, { me: ME, pool: PI }), /rent would go to another wallet/);
  await assert.rejects(buildSniperCancel(pool(), a, { wallet: ME, pool: STRANGER.toBase58() }), /Sniper's pool/);
  // every pinned cancel account: pool, reserves, mints, token programs, owner accounts
  for (const k of [CANCEL_ACC.pair, CANCEL_ACC.reserveX, CANCEL_ACC.reserveY, CANCEL_ACC.mintX, CANCEL_ACC.mintY, CANCEL_ACC.userX, CANCEL_ACC.userY, CANCEL_ACC.programX, CANCEL_ACC.programY, CANCEL_ACC.order]) {
    const t = (await buildSniperCancel(pool(), a, { wallet: ME, pool: POOL })).tx;
    const ix = dlmmIx(t, LO_IX.cancel); ix.keys[k] = { ...ix.keys[k], pubkey: STRANGER };
    assert.ok(checkSniperTx(t, { kind: "cancel", order: ORDER.publicKey, bins: [946, 947, 948] }, { me: ME, pool: PI }), `cancel account ${k}`);
  }
});

test("the guard catches every tampering with a built place transaction", async () => {
  const fresh = async (action = bid) => (await buildSniperPlace(pool(), action, opts)).tx;
  const want = (action = bid) => expectPlace(action.side, action.bins.map((b) => ({ id: b.id, amount: toBase(b.amount, action.side === "bid" ? 9 : 6) })));
  const check = (tx, exp = want()) => checkSniperTx(tx, exp, { me: ME, pool: PI });
  assert.equal(check(await fresh()), null);
  assert.equal(check(await fresh(ask), want(ask)), null);

  const mutate = async (fn, action = bid) => { const tx = await fresh(action); fn(tx, dlmmIx(tx, LO_IX.place)); return tx; };
  // a bigger amount in one bin
  assert.match(check(await mutate((tx, ix) => { const d = Buffer.from(ix.data); d.writeBigUInt64LE(d.readBigUInt64LE(8 + 1 + 16 + 1 + 4 + 4) + 1n, 8 + 1 + 16 + 1 + 4 + 4); ix.data = d; })), /differ from the plan/);
  // flipped to the ask side (would sell coin)
  assert.match(check(await mutate((tx, ix) => { const d = Buffer.from(ix.data); d[8] = 1; ix.data = d; })), /wrong side/);
  // a different owner / sender / pool / order account
  for (const [k, re] of [[PLACE_ACC.owner, /this wallet/], [PLACE_ACC.sender, /signed by someone other|someone else to sign|this wallet/], [PLACE_ACC.pair, /isn't this Sniper's/], [PLACE_ACC.order, /not the order account|signed by someone|someone else to sign/],
    [PLACE_ACC.reserve, /reserve/], [PLACE_ACC.mint, /put in SOL/], [PLACE_ACC.tokenProgram, /token program/]])
    assert.match(check(await mutate((tx, ix) => { ix.keys[k] = { ...ix.keys[k], pubkey: STRANGER }; })), re);
  // the user token account swapped for someone else's
  assert.match(check(await mutate((tx, ix) => { ix.keys[PLACE_ACC.user] = { ...ix.keys[PLACE_ACC.user], pubkey: STRANGER }; })), /isn't this wallet's/);
  // SOL sent to a stranger, a token transfer, an unknown program, an extra DLMM instruction
  assert.match(check(await mutate((tx) => tx.add(SystemProgram.transfer({ fromPubkey: ME, toPubkey: STRANGER, lamports: 5 })))), /SOL transfer to someone else/);
  assert.match(check(await mutate((tx) => tx.add(new TransactionInstruction({ programId: TOKEN, keys: [{ pubkey: ME, isSigner: true, isWritable: true }], data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) })))), /token instruction 3/);
  assert.match(check(await mutate((tx) => tx.add(new TransactionInstruction({ programId: STRANGER, keys: [], data: Buffer.alloc(1) })))), /not allowed/);
  assert.match(check(await mutate((tx, ix) => tx.add(new TransactionInstruction({ programId: ix.programId, keys: ix.keys, data: ix.data })))), /exactly one/);
  // a take-profit that also wraps SOL, a stranger as fee payer, a huge priority fee
  assert.match(check(await mutate((tx) => tx.add(SystemProgram.transfer({ fromPubkey: ME, toPubkey: ataOf(ME), lamports: 5 })), ask), want(ask)), /must not move SOL/);
  assert.match(check(await mutate((tx) => { tx.feePayer = STRANGER; })), /not paid by this wallet/);
  const cb = (price) => new TransactionInstruction({ programId: new PublicKey("ComputeBudget111111111111111111111111111111"), keys: [], data: Buffer.concat([Buffer.from([3]), Buffer.from(new BigUint64Array([BigInt(price)]).buffer)]) });
  assert.match(check(await mutate((tx) => tx.add(cb(1e12)))), /priority fee/);
  // no pool list or no plan: refused
  assert.match(checkSniperTx(await fresh(), want(), { me: ME }), /no pool/);
  assert.match(checkSniperTx(await fresh(), want(), { me: ME, pool: { ...PI, pair: STRANGER.toBase58() } }), /isn't this Sniper's/);
  assert.match(checkSniperTx(await fresh(), null, { me: ME, pool: PI }), /planned action/);
});
function ataOf(owner) {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), new PublicKey(WSOL).toBuffer()], new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0];
}

test("decoders reject anything that isn't exactly a limit-order payload", () => {
  assert.equal(decodePlace(Buffer.alloc(8)), null);
  assert.equal(decodeCancel(Buffer.from(LO_IX.place, "hex")), null);
  const ok = Buffer.concat([Buffer.from(LO_IX.place, "hex"), Buffer.from([0]), Buffer.alloc(16), Buffer.from([0]), Buffer.from([1, 0, 0, 0]),
    Buffer.from([10, 0, 0, 0]), Buffer.from(new BigUint64Array([5n]).buffer), Buffer.from([0, 0, 0, 0])]);
  assert.deepEqual(decodePlace(ok), { ask: false, relative: null, bins: [{ id: 10, amount: 5n }] });
  assert.equal(decodePlace(Buffer.concat([ok, Buffer.from([0])])), null, "trailing bytes");
  const pad = Buffer.from(ok); pad[12] = 1;
  assert.equal(decodePlace(pad), null, "non-zero padding");
});

test("toBase floors, never rounds up", () => {
  assert.equal(toBase(0.0123456789, 9), 12345678n);
  assert.equal(toBase(0.29, 2), 28n);
  assert.equal(toBase(1, 6), 1000000n);
  assert.equal(toBase(0.07, 2), 7n);
  for (let i = 0; i < 2000; i++) { const a = Math.random() * 1000; for (const d of [0, 6, 9]) assert.ok(Number(toBase(a, d)) / 10 ** d <= a); }
  assert.throws(() => toBase(-1, 6)); assert.throws(() => toBase(1e20, 9)); assert.throws(() => toBase(1, 1.5));
});

test("planner → builder → guard, end to end, for a fresh Sniper (dip orders only)", async () => {
  const o = sniperOpts({ sniper: { enabled: true } });
  const m = { now: Date.now(), pool: POOL, activeBin: 1000, price: 0.001, binStep: 100, high: 0.001, low: 0.0009, regime: "chop", walletSol: 5, walletCoin: 1e6, read: true };
  const plan = planSniper(initSniper(null, { walletCoin: 1e6, pool: POOL }), m, o);
  assert.equal(plan.actions.length, 3);
  for (const [k, a] of plan.actions.entries()) {
    const r = await buildSniperPlace(pool(), a, { wallet: ME, pool: POOL, newKeypair: () => seed(20 + k) });
    assert.ok(r.sent <= a.total + 1e-12);
    assert.equal(decodePlace(dlmmIx(r.tx, LO_IX.place).data).ask, false);
  }
});

// ------------------------------------------------------------------------------------------------------------------
// Regression tests from the independent review: each asserts the guard now refuses.
test("review: reserve swapped, durable nonce, another mint on a take-profit, stray signature slots", async () => {
  const want = (action = bid) => expectPlace(action.side, action.bins.map((b) => ({ id: b.id, amount: toBase(b.amount, action.side === "bid" ? 9 : 6) })));
  const check = (tx, exp = want()) => checkSniperTx(tx, exp, { me: ME, pool: PI });
  const fresh = async (action = bid) => (await buildSniperPlace(pool(), action, opts)).tx;
  // 1. the reserve (place account 2) swapped for someone else's token account
  let tx = await fresh(); let ix = dlmmIx(tx, LO_IX.place); ix.keys[2] = { ...ix.keys[2], pubkey: STRANGER };
  assert.match(check(tx), /reserve/);
  // 2. a durable nonce adds an instruction the instruction list doesn't show
  tx = await fresh(); tx.nonceInfo = { nonce: "11111111111111111111111111111111", nonceInstruction: SystemProgram.transfer({ fromPubkey: ME, toPubkey: STRANGER, lamports: 1e9 }) };
  assert.match(check(tx), /durable-nonce/);
  // 3. a take-profit with another (non-SOL) mint and that mint's own account of this wallet
  tx = await fresh(ask); ix = dlmmIx(tx, LO_IX.place); const OTHER = seed(9).publicKey;
  const ataO = PublicKey.findProgramAddressSync([ME.toBuffer(), TOKEN.toBuffer(), OTHER.toBuffer()], new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0];
  ix.keys[3] = { ...ix.keys[3], pubkey: OTHER }; ix.keys[7] = { ...ix.keys[7], pubkey: ataO };
  assert.match(check(tx, want(ask)), /put in the coin/);
  // 4. a signature slot for someone else
  tx = await fresh(); tx.signatures.push({ publicKey: STRANGER, signature: null });
  assert.match(check(tx), /signature slot|unknown signer/);
  // 5. the compiled message must match the checked instructions (a key flagged as a signer is caught either way)
  tx = await fresh(); tx.instructions[0].keys.push({ pubkey: STRANGER, isSigner: true, isWritable: false });
  assert.ok(check(tx));
});

test("review: the guard returns a reason, never throws (versioned tx, bad wallet, junk)", async () => {
  const tx = (await buildSniperPlace(pool(), bid, opts)).tx;
  const exp = expectPlace("bid", bid.bins.map((b) => ({ id: b.id, amount: toBase(b.amount, 9) })));
  const { VersionedTransaction, TransactionMessage } = await import("@solana/web3.js");
  const v = new VersionedTransaction(new TransactionMessage({ payerKey: ME, recentBlockhash: tx.recentBlockhash, instructions: tx.instructions }).compileToV0Message());
  assert.match(checkSniperTx(v, exp, { me: ME, pool: PI }), /legacy/);
  assert.match(checkSniperTx(tx, exp, { me: "not a key", pool: PI }), /unreadable/);
  for (const junk of [null, {}, { instructions: "x" }, 5]) assert.equal(typeof checkSniperTx(junk, exp, { me: ME, pool: PI }), "string");
});

test("review: a take-profit under its floor (SDK prices, decimals applied) is refused; Token-2022 transfer fees and hooks too", async () => {
  // bin 1012 at 1% steps with 6/9 decimals is about 23.6 SOL per coin
  await assert.rejects(buildSniperPlace(pool(), { ...ask, floor: 100 }, opts), /under its floor/);
  await assert.rejects(buildSniperPlace(pool(), { ...ask, floor: undefined }, opts), /cost floor/);
  await assert.doesNotReject(buildSniperPlace(pool(), { ...ask, floor: 20 }, opts));
  // a Token-2022 coin with the transfer-fee extension
  const tlv = Buffer.alloc(4 + 108); tlv.writeUInt16LE(1, 0); tlv.writeUInt16LE(108, 2);
  await assert.rejects(buildSniperPlace(pool({ xOwner: TOKEN22, xTlv: tlv }), bid, opts), /transfer fee/);
  await assert.rejects(buildSniperPlace(pool({ hooks: [{ pubkey: STRANGER, isSigner: false, isWritable: false }] }), bid, opts), /transfer hook/);
  await assert.rejects(buildSniperCancel(pool({ hooks: [{ pubkey: STRANGER, isSigner: false, isWritable: false }] }), { type: "cancel", id: ORDER.publicKey.toBase58(), bins: [946] }, { wallet: ME, pool: POOL }), /transfer hook/);
});

test("review: end to end with SDK-consistent prices, a take-profit from proven coin passes builder and guard", async () => {
  // activeId 0 with 6/9 decimals = 0.001 SOL per coin
  const L = { ...initSniper(null, { walletCoin: 1e6, pool: POOL }), coin: 1000, cost: 0.8, wal: 1000, boughtCoin: 1000, boughtSol: 0.8 };
  const m = { now: Date.now(), pool: POOL, activeBin: 0, price: 0.001, binStep: 100, high: 0.001, low: 0.0009, regime: "chop", walletSol: 5, walletCoin: 1e6 + 1000, read: true };
  const asks = planSniper(L, m, sniperOpts({ sniper: { enabled: true } })).actions.filter((a) => a.side === "ask");
  assert.ok(asks.length);
  for (const [k, a] of asks.entries()) {
    const r = await buildSniperPlace(pool({ activeId: 0 }), a, { wallet: ME, pool: POOL, newKeypair: () => seed(40 + k) });
    assert.equal(decodePlace(dlmmIx(r.tx, LO_IX.place).data).ask, true);
  }
});

test("review 2: the keeper signs the checked message bytes; a fee payer left unset is refused", async () => {
  const { Message } = await import("@solana/web3.js");
  const want = expectPlace("bid", bid.bins.map((b) => ({ id: b.id, amount: toBase(b.amount, 9) })));
  const fresh = async () => (await buildSniperPlace(pool(), bid, opts)).tx;
  // an object whose instruction list changes after it is read: the bytes returned hold only what was checked
  let tx = await fresh(); const real = tx.instructions; let n = 0;
  const evil = [...real, SystemProgram.transfer({ fromPubkey: ME, toPubkey: STRANGER, lamports: 1e9 })];
  Object.defineProperty(tx, "instructions", { get: () => (n++ < 1 ? real : evil), set: () => {}, configurable: true });
  const r = sniperMessage(tx, want, { me: ME, pool: PI });
  assert.equal(r.why, null);
  const signed = Message.from(r.bytes);
  assert.equal(signed.instructions.length, real.length);
  assert.ok(!signed.accountKeys.some((k) => k.equals(STRANGER)), "the transfer to a stranger is not in what gets signed");
  // nothing to sign when refused
  tx = await fresh(); tx.nonceInfo = { nonce: "11111111111111111111111111111111", nonceInstruction: SystemProgram.transfer({ fromPubkey: ME, toPubkey: STRANGER, lamports: 1 }) };
  assert.deepEqual(sniperMessage(tx, want, { me: ME, pool: PI }).bytes, null);
  // fee payer unset, a stranger in the first signature slot
  tx = await fresh(); tx.feePayer = undefined; tx.signatures = [{ publicKey: STRANGER, signature: null }];
  assert.match(checkSniperTx(tx, want, { me: ME, pool: PI }), /fee payer/);
  // a take-profit floor checked with the SDK's prices (bin 1012 is about 23.6 SOL per coin here)
  for (const [f, ok] of [[1, true], [20, true], [23, true], [24, false], [1000, false]]) {
    const p = buildSniperPlace(pool(), { ...ask, floor: f }, opts);
    if (ok) await assert.doesNotReject(p); else await assert.rejects(p, /under its floor/);
  }
});
