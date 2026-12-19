// DLMM Pro transaction builders (netlify/lib/dlmmpro.mjs) against a mocked connection. No chain calls, no signing:
// the mock answers only account reads and a blockhash, and throws on anything else.
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, ComputeBudgetProgram, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { AccountLayout, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import sdkPkg from "../netlify/lib/dlmmpro-sdk.cjs";
import { CU_LIMITS, CU_PRICES } from "../netlify/lib/dlmm.mjs";
import { proClient, proOpenRefusal, buildOpenPosition, readPosition, buildClosePosition, serializeUnsigned, TX_MAX_BYTES, DLMM_PRO_PROGRAM_ID } from "../netlify/lib/dlmmpro.mjs";
import { compileShape, priceFromTick, tickArrayIndex, sqrtPriceX64FromTickApprox, tickRanges } from "../netlify/lib/dlmmpro-shape.mjs";

const sdk = sdkPkg;
const R = 34;
const bell = Array.from({ length: 2 * R + 1 }, (_, i) => Math.exp(-(((i - R) / (R * 0.4)) ** 2)));
const seeded = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n)).publicKey;

// ---------- mock chain ----------
function mockConn() {
  const accounts = new Map(), calls = [];
  const target = {
    rpcEndpoint: "mock://no-network", commitment: "confirmed",
    set(key, info) { accounts.set(key.toBase58(), info); },
    async getAccountInfo(key) { calls.push("getAccountInfo"); return accounts.get(key.toBase58()) ?? null; },
    async getMultipleAccountsInfo(keys) { calls.push("getMultipleAccountsInfo"); return keys.map((k) => accounts.get(k.toBase58()) ?? null); },
    async getLatestBlockhash() { calls.push("getLatestBlockhash"); return { blockhash: seeded(99).toBase58(), lastValidBlockHeight: 1234 }; },
    calls,
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t || typeof prop === "symbol" || prop === "then") return t[prop];
      return () => { throw new Error(`mock connection: ${String(prop)} is not allowed in tests`); };
    },
  });
}
const program = sdk.createDlmmProProgram(mockConn());
const coder = program.coder.accounts;
const acct = (owner, data) => ({ owner, data, lamports: 1_000_000, executable: false, rentEpoch: 0 });

function mintData(decimals) {
  const b = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, b);
  return b;
}
function tokenAccountData(mint, owner, amount) {
  const b = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
  return b;
}
async function poolData({ tickSpacing, tickCurrentId, tokenXMint, tokenYMint, extensions = 0 }) {
  const buf = Buffer.alloc(coder.size("pool"));
  coder.accountDiscriminator("pool").copy(buf);
  const o = coder.decode("pool", buf);
  Object.assign(o, { tickSpacing, tickCurrentId, tokenXMint, tokenYMint, tokenXFlag: 0, tokenYFlag: 0, extensions, sqrtPrice: sdk.getSqrtPriceFromTickId(tickCurrentId).addn(1) });
  return coder.encode("pool", o);
}
// PositionArray header + one 128-byte slot per range (layout from the SDK's POSITION_LAYOUT)
async function positionData({ pool, nftMint, layoutVersion = 3, slots }) {
  const hb = Buffer.alloc(coder.size("positionArray"));
  coder.accountDiscriminator("positionArray").copy(hb);
  const h = coder.decode("positionArray", hb);
  Object.assign(h, { pool, nftMint, layoutVersion });
  const head = await coder.encode("positionArray", h);
  const body = Buffer.alloc(128 * slots.length);
  slots.forEach((s, i) => {
    const o = i * 128;
    body.set(new BN(s.liquidity ?? 0).toArrayLike(Buffer, "le", 16), o); // unlocked
    body.set(new BN(s.locked ?? 0).toArrayLike(Buffer, "le", 16), o + 16); // permanent locked
    body.writeBigUInt64LE(BigInt(s.feeX ?? 0), o + 96);
    body.writeBigUInt64LE(BigInt(s.feeY ?? 0), o + 104);
    body.writeInt32LE(s.lo, o + 112);
    body.writeInt32LE(s.hi, o + 116);
  });
  return Buffer.concat([head, body]);
}

async function world({ tickSpacing = 10, tickCurrentId = -1234, extensions = 0 } = {}) {
  const conn = mockConn();
  const pool = seeded(1), owner = seeded(2), tokenX = seeded(3);
  conn.set(pool, acct(DLMM_PRO_PROGRAM_ID, await poolData({ tickSpacing, tickCurrentId, tokenXMint: tokenX, tokenYMint: NATIVE_MINT, extensions })));
  conn.set(tokenX, acct(TOKEN_PROGRAM_ID, mintData(6)));
  conn.set(NATIVE_MINT, acct(TOKEN_PROGRAM_ID, mintData(9)));
  return { conn, client: proClient(conn), pool, owner, tokenX, tickSpacing, tickCurrentId };
}

// every DLMM Pro instruction in a list of built transactions, decoded with the SDK's own IDL coder
const proIxs = (txs) => txs.flatMap(({ tx }) => tx.instructions.filter((ix) => ix.programId.equals(DLMM_PRO_PROGRAM_ID)).map((ix) => ({ ix, d: program.coder.instruction.decode(ix.data) })));

function assertUnsignedAndSized(txs) {
  for (const { tx, signers } of txs) {
    assert.ok(tx.signatures.every((s) => s.signature === null), "nothing signed");
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
    assert.ok(bytes <= TX_MAX_BYTES, `tx is ${bytes} bytes`);
    assert.ok(serializeUnsigned(tx).length > 0);
    const needed = tx.compileMessage().accountKeys.slice(0, tx.compileMessage().header.numRequiredSignatures).map((k) => k.toBase58()).sort();
    assert.deepEqual(signers.map((k) => k.toBase58()).sort(), needed, "listed signers = the transaction's signers");
    const cb = tx.instructions.filter((ix) => ix.programId.equals(ComputeBudgetProgram.programId));
    const limits = cb.filter((ix) => ix.data[0] === 2), prices = cb.filter((ix) => ix.data[0] === 3);
    assert.equal(limits.length, 1, "one compute limit");
    assert.ok(CU_LIMITS.includes(limits[0].data.readUInt32LE(1)));
    assert.ok(prices.length <= 1);
    if (prices.length) assert.ok(CU_PRICES.includes(Number(prices[0].data.readBigUInt64LE(1))));
  }
}

// ---------- SDK cross-checks of the pure maths ----------
test("pure tick maths agrees with the SDK", () => {
  for (const t of [-443636, -200_000, -12_345, -129, -128, -1, 0, 1, 127, 128, 9_999, 300_000, 443636]) {
    assert.ok(Math.abs(Number(sdk.tickPrice(t).toString()) / priceFromTick(t) - 1) < 1e-9, `price at ${t}`);
    const exact = BigInt(sdk.getSqrtPriceFromTickId(t).toString()), approx = sqrtPriceX64FromTickApprox(t);
    const diff = Number(exact > approx ? exact - approx : approx - exact) / Number(exact);
    assert.ok(diff < 1e-9, `sqrt price at ${t}: ${diff}`);
    for (const sp of [1, 3, 10, 64, 256]) {
      const tt = Math.floor(t / sp) * sp;
      assert.equal(tickArrayIndex(tt, sp), sdk.tickIndexFromId(tt, sp), `array of ${tt} at spacing ${sp}`);
    }
  }
  for (const sp of [1, 10, 64]) {
    const c = compileShape({ weights: bell, binStepBps: 100, tickSpacing: sp, currentTick: -1234 });
    assert.ok(tickRanges(c).every((x) => sdk.isUsableTickId(x.tickLowerId, sp) && sdk.isUsableTickId(x.tickUpperId, sp)));
    assert.doesNotThrow(() => sdk.encodeAddLiquidityByWeight({ ranges: c.ranges.map(({ tickLowerId, tickUpperId, weight }) => ({ tickLowerId, tickUpperId, weight })), maxAmountX: new BN(1), maxAmountY: new BN(1), multiplier: new BN(1) }));
  }
});

// ---------- open ----------
for (const tickSpacing of [10, 1]) {
  test(`open a 45-range position, tick spacing ${tickSpacing}: unsigned, sized, slots in order, one multiplier`, async () => {
    const w = await world({ tickSpacing });
    const compiled = compileShape({ weights: bell, binStepBps: 100, tickSpacing, currentTick: w.tickCurrentId });
    assert.equal(compiled.ranges.length, 45);
    const nftMint = seeded(4);
    const budX = new BN("5000000000"), budY = new BN("20000000000");
    const r = await buildOpenPosition({ client: w.client, pool: w.pool, owner: w.owner, nftMint, compiled, amountX: budX, amountY: budY, microLamports: 123_456 });
    assertUnsignedAndSized(r.txs);
    assert.ok(r.position.equals(sdk.derivePosition(nftMint)));
    // the NFT key signs exactly the transaction that opens the position
    const withNft = r.txs.filter((t) => t.signers.some((k) => k.equals(nftMint)));
    assert.equal(withNft.length, 1);
    assert.equal(withNft[0], r.txs[0]);
    const ixs = proIxs(r.txs);
    const names = ixs.map((x) => x.d.name);
    assert.equal(names[0], "openPosition");
    assert.ok(names.every((n) => ["openPosition", "expandPosition", "addLiquidityByWeight"].includes(n)), names.join(","));
    // slots: open + expands, in order, are exactly the compiled ranges
    const opened = ixs.filter((x) => x.d.name !== "addLiquidityByWeight").flatMap((x) => x.d.data.parameters.tickRanges.map((t) => [t.tickLowerId, t.tickUpperId]));
    assert.deepEqual(opened, compiled.ranges.map((x) => [x.tickLowerId, x.tickUpperId]));
    // every slot funded once, with its own weight and the same multiplier
    const deps = ixs.filter((x) => x.d.name === "addLiquidityByWeight");
    const funded = new Map(), multipliers = new Set();
    let capX = new BN(0), capY = new BN(0);
    for (const { d } of deps) {
      const idx = sdk.positionIndexesFromBitmap(new BN(d.data.parameters.bitmap.toString()));
      const weights = [...d.data.parameters.liquidities];
      assert.equal(idx.length, weights.length);
      idx.forEach((s, i) => { assert.ok(!funded.has(s), `slot ${s} funded twice`); funded.set(s, weights[i]); });
      multipliers.add(d.data.parameters.multiplier.toString());
      capX = capX.add(d.data.parameters.maxAmountX); capY = capY.add(d.data.parameters.maxAmountY);
      assert.ok(d.data.parameters.maxAmountX.lte(budX) && d.data.parameters.maxAmountY.lte(budY), "no piece may take more than the budget");
    }
    assert.ok(capX.lte(budX) && capY.lte(budY), "all pieces together never take more than the budget");
    assert.equal(funded.size, 45);
    compiled.ranges.forEach((x, i) => assert.equal(funded.get(i), x.weight, `slot ${i} weight`));
    assert.equal(multipliers.size, 1);
    assert.equal([...multipliers][0], r.multiplier);
    assert.ok(new BN(r.expected.amountX).lte(budX) && new BN(r.expected.amountY).lte(budY));
    assert.ok(new BN(r.expected.amountY).gt(new BN(0)) && new BN(r.expected.amountX).gt(new BN(0)), "a two-sided shape takes both tokens");
    // each piece that moves SOL is self-contained: ends by closing the wrapped-SOL account it opened
    const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, w.owner, true);
    for (const { tx } of r.txs) {
      const last = tx.instructions[tx.instructions.length - 1];
      if (tx.instructions.some((ix) => ix.programId.equals(DLMM_PRO_PROGRAM_ID) && program.coder.instruction.decode(ix.data).name === "addLiquidityByWeight"))
        assert.ok(last.programId.equals(TOKEN_PROGRAM_ID) && last.data[0] === 9 && last.keys[0].pubkey.equals(wsol));
    }
    if (tickSpacing === 1) assert.ok(r.txs.length > 2, "fine spacing needs several transactions");
    assert.ok(w.conn.calls.every((c) => ["getAccountInfo", "getMultipleAccountsInfo", "getLatestBlockhash"].includes(c)));
  });
}

test("open refuses what it should", async () => {
  const w = await world();
  const compiled = compileShape({ weights: bell, binStepBps: 100, tickSpacing: 10, currentTick: w.tickCurrentId });
  const base = { client: w.client, pool: w.pool, owner: w.owner, nftMint: seeded(4), compiled, amountX: 1_000_000, amountY: 1_000_000 };
  await assert.rejects(buildOpenPosition({ ...base, compiled: compileShape({ weights: bell, binStepBps: 100, tickSpacing: 8, currentTick: w.tickCurrentId }) }), /tick spacing/);
  await assert.rejects(buildOpenPosition({ ...base, compiled: { ...compiled, currentTick: w.tickCurrentId + 500 } }), /price moved/);
  await assert.rejects(buildOpenPosition({ ...base, amountX: 0, amountY: 0 }), /nothing to deposit/);
  await assert.rejects(buildOpenPosition({ ...base, amountX: -5 }), /whole number/);
  await assert.rejects(buildOpenPosition({ ...base, amountX: 1.5 }), /whole number/);
  await assert.rejects(buildOpenPosition({ ...base, slippageBps: 5000 }), /slippage/);
  await assert.rejects(buildOpenPosition({ ...base, compiled: { ranges: [] } }), /ranges/);
  // a SOL-only wall the price has since dropped into
  const wall = compileShape({ weights: bell.map((v, i) => (i >= R ? 0 : v)), binStepBps: 100, tickSpacing: 10, currentTick: w.tickCurrentId + 150 });
  assert.equal(wall.oneSided, "y");
  const top = wall.ranges[wall.ranges.length - 1].tickUpperId;
  const w2 = await world({ tickCurrentId: top - 15 }); // price fell into the top range of the wall
  await assert.rejects(buildOpenPosition({ ...base, client: w2.client, compiled: wall, maxDriftTicks: 10_000 }), /SOL-only/);
  // wrapped SOL already in the wallet + several deposit pieces
  const w3 = await world({ tickSpacing: 1 });
  const fine = compileShape({ weights: bell, binStepBps: 100, tickSpacing: 1, currentTick: w3.tickCurrentId });
  const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, w3.owner, true);
  w3.conn.set(wsol, acct(TOKEN_PROGRAM_ID, tokenAccountData(NATIVE_MINT, w3.owner, 5n)));
  await assert.rejects(buildOpenPosition({ ...base, client: w3.client, compiled: fine }), /wrapped SOL/);
});

// ---------- who may add liquidity (the program's InvalidActivationAccess gate) ----------
// A pool account as the program lays it out: the Pool struct (IDL coder), then the ActivationAccess extension
// (3 whitelisted keys + 2 activation slots of mode + 15 bytes, the SDK's POOL_ACTIVATION_LAYOUT).
async function gatedPool({ poolStatus = 0, activationType = 1, activations = null, whitelisted = seeded(9) } = {}) {
  const buf = Buffer.alloc(coder.size("pool"));
  coder.accountDiscriminator("pool").copy(buf);
  const o = coder.decode("pool", buf);
  Object.assign(o, { tickSpacing: 10, tickCurrentId: -1234, tokenXMint: seeded(3), tokenYMint: NATIVE_MINT, poolStatus, activationType,
    extensions: activations ? 1 << sdk.PoolExtension.ActivationAccess : 0, sqrtPrice: sdk.getSqrtPriceFromTickId(-1234).addn(1) });
  const head = await coder.encode("pool", o);
  if (!activations) return head;
  const ext = Buffer.concat([seeded(10).toBuffer(), whitelisted.toBuffer(), seeded(11).toBuffer(), ...activations.map((a) => Buffer.from([a.activationMode, ...a.data]))]);
  return Buffer.concat([head, ext]);
}
function clockConn(slot, timestamp) {
  const conn = mockConn(), b = Buffer.alloc(40);
  b.writeBigUInt64LE(BigInt(slot), 0); b.writeBigInt64LE(BigInt(timestamp), 32);
  conn.set(SYSVAR_CLOCK_PUBKEY, acct(PublicKey.default, b));
  return conn;
}

test("who may open: permissionless passes; creator-only, switched off and not-yet are refused", async () => {
  const client = proClient(clockConn(5_000, 1_800_000_000));
  const open = sdk.openActivationParameters();
  const curve = (reached) => { const a = sdk.bondingCurveActivationParameters({ targetIncreaseBps: 20_000 }); a.data[0] = reached ? 1 : 0; return a; };
  const timed = (at) => sdk.timeBasedActivationParameters({ swapPoint: new BN(at), addLiquidityPoint: new BN(at), removeLiquidityPoint: new BN(at) });
  // the SDK reads our fabricated extension back the way we wrote it
  const ext = sdk.decodePoolExtensionsFromData(await gatedPool({ activations: [open, curve(false)] })).activation;
  assert.ok(ext.whitelistedAddLiquidity.equals(seeded(9)));
  assert.deepEqual(ext.activations.map((a) => a.activationMode), [sdk.ActivationMode.Open, sdk.ActivationMode.BondingCurve]);

  assert.equal(await proOpenRefusal(client, await gatedPool()), null, "no extension: anyone");
  assert.equal(await proOpenRefusal(client, await gatedPool({ activations: [open, open] })), null);
  assert.equal(await proOpenRefusal(client, await gatedPool({ activations: [open, curve(true)] })), null, "launch target reached");
  assert.equal(await proOpenRefusal(client, await gatedPool({ activations: [open, timed(1_799_999_999)] })), null, "already open");
  assert.match(await proOpenRefusal(client, await gatedPool({ activations: [open, curve(false)] })), /only lets its creator add liquidity.*Pick another DLMM Pro pool/);
  assert.equal(await proOpenRefusal(client, await gatedPool({ activations: [open, curve(false)] }), seeded(9)), null, "the whitelisted wallet may");
  assert.match(await proOpenRefusal(client, await gatedPool({ activations: [curve(true), timed(1_800_003_600)] })), /isn't open for new liquidity yet \(it opens 2027-01-15 09:00 UTC\)/);
  assert.match(await proOpenRefusal(client, await gatedPool({ activationType: 0, activations: [open, timed(5_001)] })), /isn't open for new liquidity yet, so/, "by slot");
  assert.equal(await proOpenRefusal(client, await gatedPool({ activationType: 0, activations: [open, timed(5_000)] })), null);
  assert.match(await proOpenRefusal(client, await gatedPool({ poolStatus: 1 << sdk.PoolStatus.AddLiquidity })), /switched off/);
  assert.equal(await proOpenRefusal(client, await gatedPool({ poolStatus: 1 << sdk.PoolStatus.Swap })), null, "swaps paused doesn't stop adding");

  // at enroll (notes given): not open YET is taken with a note; switched off and unknown modes are still refused
  const enrollCheck = async (o) => { const notes = []; return { why: await proOpenRefusal(client, await gatedPool(o), null, notes), notes }; };
  assert.deepEqual(await enrollCheck({ activations: [curve(true), timed(1_800_003_600)] }), { why: null, notes: ["That DLMM Pro pool isn't open for new liquidity yet (opens 2027-01-15 09:00 UTC); your keeper can open there once it is."] });
  assert.deepEqual(await enrollCheck({ activations: [open, curve(false)] }), { why: null, notes: ["That DLMM Pro pool isn't open for new liquidity yet (opens once its launch target is reached); your keeper can open there once it is."] });
  assert.deepEqual(await enrollCheck({ activationType: 0, activations: [open, timed(5_001)] }), { why: null, notes: ["That DLMM Pro pool isn't open for new liquidity yet (opens at slot 5001); your keeper can open there once it is."] });
  assert.deepEqual(await enrollCheck({ activations: [open, timed(1_799_999_999)] }), { why: null, notes: [] });
  assert.match((await enrollCheck({ poolStatus: 1 << sdk.PoolStatus.AddLiquidity })).why, /switched off/);
  assert.match((await enrollCheck({ activations: [open, { activationMode: 9, data: Array(15).fill(0) }] })).why, /limits who can add liquidity/);
  // a clock that can't be read is marked as such (the API says "try again", not "check the address")
  await assert.rejects(proOpenRefusal(proClient(mockConn()), await gatedPool({ activations: [open, timed(5)] })), (e) => e.clock === true);

  // the builder refuses before building anything, so a keeper logs why and sends nothing
  const w = await world();
  w.conn.set(w.pool, acct(DLMM_PRO_PROGRAM_ID, await gatedPool({ activations: [open, curve(false)] })));
  const compiled = compileShape({ weights: bell, binStepBps: 100, tickSpacing: 10, currentTick: w.tickCurrentId });
  await assert.rejects(buildOpenPosition({ client: w.client, pool: w.pool, owner: w.owner, nftMint: seeded(4), compiled, amountX: 1_000_000, amountY: 1_000_000 }),
    (e) => e.code === "POOL_ACCESS" && /only lets its creator/.test(e.message));
});

// ---------- read + close ----------
async function withPosition(w, slots, { nftHeld = true, nftMint = seeded(4) } = {}) {
  const position = sdk.derivePosition(nftMint);
  w.conn.set(position, acct(DLMM_PRO_PROGRAM_ID, await positionData({ pool: w.pool, nftMint, slots })));
  if (nftHeld) w.conn.set(sdk.findNftAccount(nftMint, w.owner), acct(TOKEN_2022_PROGRAM_ID, tokenAccountData(nftMint, w.owner, 1n)));
  return nftMint;
}

test("read a position", async () => {
  const w = await world();
  const nftMint = await withPosition(w, [
    { lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220, liquidity: "5000000", feeY: 7 }, { lo: -1200, hi: -1100 },
  ]);
  const p = await readPosition({ client: w.client, nftMint });
  assert.ok(p.pool.equals(w.pool));
  assert.equal(p.layoutVersion, 3);
  assert.equal(p.tickSpacing, 10);
  assert.deepEqual(p.slots.map((s) => [s.index, s.tickLowerId, s.tickUpperId, s.side, s.liquidity, s.feePendingY]), [
    [0, -1300, -1240, "bid", "1000000", "0"], [1, -1240, -1220, "active", "5000000", "7"], [2, -1200, -1100, "ask", "0", "0"],
  ]);
});

test("close: claim+withdraw per piece, delete slots top-down, close slot 0 last", async () => {
  const w = await world();
  const nftMint = await withPosition(w, [
    { lo: -1300, hi: -1240, liquidity: "1000000" }, { lo: -1240, hi: -1220, liquidity: "5000000" },
    { lo: -1220, hi: -1200, feeX: 3 }, { lo: -1200, hi: -1100, liquidity: "42" },
  ]);
  const r = await buildClosePosition({ client: w.client, nftMint, owner: w.owner });
  assertUnsignedAndSized(r.txs);
  assert.ok(r.txs.every((t) => t.signers.length === 1 && t.signers[0].equals(w.owner)), "only the owner signs");
  const ixs = proIxs(r.txs), names = ixs.map((x) => x.d.name);
  assert.equal(names[names.length - 1], "closePosition");
  // every claim comes right before its withdrawal; withdrawals take 100%
  const firstRemove = names.indexOf("removePosition");
  assert.ok(names.slice(0, firstRemove).every((n) => ["refreshFeesAndRewards", "claimFee", "removeLiquidityByBps"].includes(n)), names.join(","));
  for (const x of ixs.filter((y) => y.d.name === "removeLiquidityByBps")) assert.equal(x.d.data.parameters.bps, 10_000);
  // withdrawals carry a minimum: the bid slots' Y at today's price, less 1%
  const mins = ixs.filter((y) => y.d.name === "removeLiquidityByBps").map((y) => y.d.data.parameters);
  assert.ok(mins.some((m) => m.minAmountY.gtn(0)), "a non-zero minimum on withdraw");
  const withdrawn = ixs.filter((y) => y.d.name === "removeLiquidityByBps").flatMap((y) => sdk.positionIndexesFromBitmap(new BN(y.d.data.parameters.bitmap.toString())));
  assert.deepEqual(withdrawn.sort(), [0, 1, 3]);
  // slot 2 (fees only) is claimed too
  const claimedSlots = ixs.filter((y) => y.d.name === "refreshFeesAndRewards").flatMap((y) => sdk.positionIndexesFromBitmap(new BN(y.d.data.bitmap.toString())));
  assert.ok(claimedSlots.includes(2));
  // slots removed from the top, never slot 0
  const removed = ixs.filter((y) => y.d.name === "removePosition").map((y) => sdk.positionIndexesFromBitmap(new BN(y.d.data.parameters.bitmap.toString())));
  const flat = removed.flat();
  assert.deepEqual([...flat].sort(), [1, 2, 3]);
  assert.ok(!flat.includes(0));
  for (let i = 0; i + 1 < removed.length; i++) assert.ok(Math.min(...removed[i]) > Math.max(...removed[i + 1]), "higher slots go first");
});

test("close a 45-slot position on tick spacing 1 still fits, piece by piece", async () => {
  const w = await world({ tickSpacing: 1 });
  const c = compileShape({ weights: bell, binStepBps: 100, tickSpacing: 1, currentTick: w.tickCurrentId });
  const nftMint = await withPosition(w, c.ranges.map((x) => ({ lo: x.tickLowerId, hi: x.tickUpperId, liquidity: "123456789" })));
  const r = await buildClosePosition({ client: w.client, nftMint, owner: w.owner, microLamports: 50_000 });
  assertUnsignedAndSized(r.txs);
  const ixs = proIxs(r.txs);
  assert.equal(ixs.filter((y) => y.d.name === "removePosition").flatMap((y) => sdk.positionIndexesFromBitmap(new BN(y.d.data.parameters.bitmap.toString()))).length, 44);
  assert.equal(ixs[ixs.length - 1].d.name, "closePosition");
  assert.ok(r.txs.length > 3);
});

test("close refuses what it should", async () => {
  const w = await world();
  const notHeld = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1" }], { nftHeld: false, nftMint: seeded(5) });
  await assert.rejects(buildClosePosition({ client: w.client, nftMint: notHeld, owner: w.owner }), /does not hold/);
  const locked = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1", locked: "9" }], { nftMint: seeded(6) });
  await assert.rejects(buildClosePosition({ client: w.client, nftMint: locked, owner: w.owner }), /locked/);
  const someoneElse = await withPosition(w, [{ lo: -1300, hi: -1240, liquidity: "1" }], { nftMint: seeded(7) });
  await assert.rejects(buildClosePosition({ client: w.client, nftMint: someoneElse, owner: seeded(8) }), /does not hold/);
});
