// The close side of Raydium CLMM and Orca (roadmap Phase 10 "Everywhere": the self-run keeper re-morphs positions there):
// netlify/lib/venue-raydium.mjs buildRaydiumClose / readRaydiumPositions + checkCloseTx (venue-raydium-guard.mjs), and
// netlify/lib/venue-orca.mjs buildOrcaClose / readOrcaPositions + checkOrcaCloseTx. Fully offline: pools, positions,
// tick arrays and the owner's NFT accounts are fixtures behind a mock connection; nothing is sent.
// ORCA_REF was generated from Orca's own legacy SDK (@orca-so/whirlpools-sdk 0.22.0, IDL 0.9.0, @coral-xyz/anchor
// 0.32.1) in a throwaway directory outside the repo, as test/venue-orca.test.mjs's REF: the three close instructions'
// bytes and accounts (WhirlpoolIx.decreaseLiquidityV2Ix / collectFeesV2Ix / closePositionWithTokenExtensionsIx), the
// SDK's own parse of a fixed and a dynamic tick array and of a Position (ParsableTickArray / ParsablePosition, on the
// exact bytes whose sha256 is listed), and collectFeesQuote on the same inputs.
// Run: node --test test/venue-close.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { MintLayout, MINT_SIZE, AccountLayout, ACCOUNT_SIZE, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import { PoolInfoLayout, PersonalPositionLayout, TickArrayLayout, TickUtil, LiquidityMathUtil, TickArrayUtil, getPdaTickArrayAddress, getPdaPersonalPositionAddress, getPdaExBitmapAccount } from "@raydium-io/raydium-sdk-v2";
import { buildRaydiumClose, readRaydiumPositions, checkCloseTx, RAYDIUM_CLMM, VenueRefusal } from "../netlify/lib/venue-raydium.mjs";
import { DECREASE_V2, CLOSE_POSITION } from "../netlify/lib/venue-raydium-guard.mjs";
import {
  P, DISC, decreaseLiquidityIx, collectFeesIx, closePositionIx, tickFeeGrowth, decodePosition, positionFees, positionPda, tickArrayPda, ataOf,
  tickToSqrtPriceX64, tickArrayStart, heldAt, buildOrcaClose, readOrcaPositions, checkOrcaCloseTx,
} from "../netlify/lib/venue-orca.mjs";
import { SOL, ownerNftMints } from "../netlify/lib/venues.mjs";
import { canWalletSend, freshenTx } from "../site/wallet-core.mjs";
import { venueRound, venuesOpts } from "../keeper-src/venuekeep.mjs";
import { venueLib } from "../keeper-src/venuechain.mjs";
import { remorphOpts } from "../keeper-src/remorph.mjs";
import { legsOf, initialGenome } from "../keeper-src/swarm.mjs";

const ORCA_REF = {"decrease":{"data":"3a7fbc3e4f52c460f591d9beb155bf0c000000000000000015cd5b0700000000b168de3a0000000000","keys":[["cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",0,1],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",0,0],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,0],["5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",0,1],["2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",0,0],["US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx",0,0],["So11111111111111111111111111111111111111112",0,0],["4rmkjv3AhxparyZcPGWH4PwqWTkJqwjMSCtjtHt2jNen",0,1],["7azMPufyz8EfKAif9WajHfBbFj5ic8C8rLfaTBfKdN1A",0,1],["3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz",0,1],["3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh",0,1],["AX5nALygnWGNfY59njJugcbX3AHH1k6ULoEKWKAQbdjA",0,1],["59r3gDPgUXQ39ErKiFCHZpT6XJTWHZ3Tz8o9oQhaZSTY",0,1]]},"collect":{"data":"cf755fbfe5b4e20f00","keys":[["cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",0,0],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,0],["5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",0,1],["2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",0,0],["US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx",0,0],["So11111111111111111111111111111111111111112",0,0],["4rmkjv3AhxparyZcPGWH4PwqWTkJqwjMSCtjtHt2jNen",0,1],["3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz",0,1],["7azMPufyz8EfKAif9WajHfBbFj5ic8C8rLfaTBfKdN1A",0,1],["3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh",0,1],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",0,0]]},"close":{"data":"01b6873b9b1963df","keys":[["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,0],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",0,1],["5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",0,1],["9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu",0,1],["2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",0,1],["TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",0,0]]},"parsed":{"fixed":[[0,true,"340282366920938463463374607431768211100","7777777777777"],[5,true,"340282366920938463463374607431768211105","46666666666662"],[6,false,"0","0"],[87,true,"340282366920938463463374607431768211187","684444444444376"]],"dynamic":[[0,true,"340282366920938463463374607431768211100","7777777777777"],[5,true,"340282366920938463463374607431768211105","46666666666662"],[6,false,"0","0"],[87,true,"340282366920938463463374607431768211187","684444444444376"]],"fixedStart":-61952,"dynStart":-56320,"position":{"liquidity":"918547070906372597","lower":-61440,"upper":-56320,"ca":"340282366920938463463374607431768211000","oa":"11","cb":"123456789012345678901","ob":"22","mint":"9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu","pool":"cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN"}},"feeQuotes":[[-70000,"29","16944202736665395994025545498594655250"],[-60000,"61474735854559832402534","16944202736665395998943519764284452256"],[-50000,"37","16944202736665395994025609014292311816"]],"sha":{"fixed":"9eb7d0d57483b318a3e23596119d41c5184de60b10e8d58938bed6dd3eed8c44","dynamic":"2ce6edb7160b38897699a6dd43b575e6104943f8e1a0fe217dfd9e7e1ab63304","position":"7a782e3bd3eb6b6db9ed69ed10e7524a1702cb887ddc0a639ff3d4e9027a59a7"}};
const OREF = { owner: "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9", positionMint: "9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu", pool: "cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",
  coin: "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx", vaultA: "3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz", vaultB: "3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh" };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const metas = (ix) => ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner ? 1 : 0, k.isWritable ? 1 : 0]);
const pk = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const OWNER_KP = Keypair.fromSeed(Buffer.alloc(32, 1)), OWNER = OWNER_KP.publicKey.toBase58(), STRANGER = Keypair.fromSeed(Buffer.alloc(32, 66)).publicKey.toBase58();
const BH = pk(200);
const decode = (b64) => Transaction.from(Buffer.from(b64, "base64"));
const u128 = (v) => { const b = Buffer.alloc(16); b.writeBigUInt64LE(BigInt.asUintN(128, v) & ((1n << 64n) - 1n)); b.writeBigUInt64LE(BigInt.asUintN(128, v) >> 64n, 8); return b; };
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const t22Ata = (owner, mint) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, TOKEN_2022_PROGRAM_ID).toBase58();
/** A Token-2022 NFT account (amount 1) for the owner, as getTokenAccountsByOwner returns it. */
function nftAccount(owner, mint, { amount = 1n, at = null } = {}) {
  const data = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode({ mint: new PublicKey(mint), owner: new PublicKey(owner), amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
  return { pubkey: new PublicKey(at ?? t22Ata(owner, mint)), account: { owner: TOKEN_2022_PROGRAM_ID, data, lamports: 1, executable: false } };
}
/** accounts: Map address → { owner, data }; nfts: what getTokenAccountsByOwner answers for the owner. */
function mockConn(accounts, nfts) {
  return {
    async getMultipleAccountsInfo(keys) { return keys.map((k) => { const a = accounts.get(k.toBase58()); return a ? { owner: new PublicKey(a.owner), data: a.data, lamports: 1, executable: false } : null; }); },
    async getTokenAccountsByOwner(owner, { programId }) { assert.equal(programId.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58()); return { value: owner.toBase58() === OWNER ? nfts : [] }; },
    async getLatestBlockhash() { return { blockhash: BH, lastValidBlockHeight: 1 }; },
  };
}
// a transaction rebuilt from its bytes with one instruction changed (guards run on what would be signed)
function tamper(b64, f) { const tx = decode(b64); f(tx); return tx; }
const setKey = (ix, i, key) => { ix.keys[i] = { ...ix.keys[i], pubkey: new PublicKey(key) }; };

// ---- shared ------------------------------------------------------------------------------------------------------------
test("owner NFT mints: only amount-1 Token-2022 NFTs in the owner's own associated accounts", async () => {
  const a = pk(90), b = pk(91), c = pk(92), d = pk(93);
  const conn = mockConn(new Map(), [nftAccount(OWNER, a), nftAccount(OWNER, b, { amount: 0n }), nftAccount(OWNER, c, { at: pk(94) }), nftAccount(STRANGER, d, { at: t22Ata(OWNER, d) }), nftAccount(OWNER, a)]);
  assert.deepEqual(await ownerNftMints(conn, OWNER), [a]);
});

// ---- Orca: reference vectors (Orca's SDK) ---------------------------------------------------------------------------
test("orca close ref: the three close instructions equal the SDK's bytes and accounts", () => {
  const w = { mintA: OREF.coin, mintB: SOL, vaultA: OREF.vaultA, vaultB: OREF.vaultB, tickSpacing: 64 };
  const args = { owner: OREF.owner, pool: OREF.pool, positionMint: OREF.positionMint, w, programA: P.TOKEN, programB: P.TOKEN, tickLower: -61440, tickUpper: -56320 };
  const dec = decreaseLiquidityIx({ ...args, liquidity: 918547070906372597n, minA: 123456789n, minB: 987654321n });
  assert.equal(Buffer.from(dec.data).toString("hex"), ORCA_REF.decrease.data); assert.deepEqual(metas(dec), ORCA_REF.decrease.keys);
  const col = collectFeesIx(args);
  assert.equal(Buffer.from(col.data).toString("hex"), ORCA_REF.collect.data); assert.deepEqual(metas(col), ORCA_REF.collect.keys);
  const cls = closePositionIx(args);
  assert.equal(Buffer.from(cls.data).toString("hex"), ORCA_REF.close.data); assert.deepEqual(metas(cls), ORCA_REF.close.keys);
  // discriminators as in Orca's IDL
  assert.deepEqual([...DISC.decreaseLiquidityV2], [58, 127, 188, 62, 79, 82, 196, 96]);
  assert.deepEqual([...DISC.collectFeesV2], [207, 117, 95, 191, 229, 180, 226, 15]);
  assert.deepEqual([...DISC.closePositionWithTokenExtensions], [1, 182, 135, 59, 155, 25, 99, 223]);
});

// the same bytes the SDK parsed (checked by sha256 below)
const tv = (i) => ({ net: -(1000n + BigInt(i)), gross: 2000n + BigInt(i), a: BigInt("340282366920938463463374607431768211" + String(100 + i)), b: 7777777777777n * BigInt(i + 1) });
const tickBytes = (i) => { const t = tv(i); return Buffer.concat([u128(t.net), u128(t.gross), u128(t.a), u128(t.b), u128(1n), u128(2n), u128(3n)]); };
const SET = new Set([0, 5, 87]);
const ORCA_DISC = { tickArray: [69, 97, 189, 190, 110, 7, 66, 187], dynamic: [17, 216, 246, 142, 225, 199, 218, 56], position: [170, 188, 143, 228, 122, 64, 247, 208] };
function fixedArray(start, pool = OREF.pool) { return Buffer.concat([Buffer.from(ORCA_DISC.tickArray), i32(start), ...Array.from({ length: 88 }, (_, i) => SET.has(i) ? Buffer.concat([Buffer.from([1]), tickBytes(i)]) : Buffer.alloc(113)), new PublicKey(pool).toBuffer()]); }
function dynamicArray(start, pool = OREF.pool) { return Buffer.concat([Buffer.from(ORCA_DISC.dynamic), i32(start), new PublicKey(pool).toBuffer(), u128(1n | (1n << 5n) | (1n << 87n)), ...Array.from({ length: 88 }, (_, i) => SET.has(i) ? Buffer.concat([Buffer.from([1]), tickBytes(i)]) : Buffer.from([0]))]); }
function positionAcc({ pool = OREF.pool, mint = OREF.positionMint, liquidity = 918547070906372597n, lower = -61440, upper = -56320, ca = 340282366920938463463374607431768211000n, oa = 11n, cb = 123456789012345678901n, ob = 22n } = {}) {
  return Buffer.concat([Buffer.from(ORCA_DISC.position), new PublicKey(pool).toBuffer(), new PublicKey(mint).toBuffer(), u128(liquidity), i32(lower), i32(upper), u128(ca), u64(oa), u128(cb), u64(ob), Buffer.alloc(72)]);
}

test("orca close ref: fixed and dynamic tick arrays, and the Position account, read as the SDK reads them", () => {
  const fx = fixedArray(-61952), dy = dynamicArray(-56320), pos = positionAcc();
  assert.equal(sha(fx), ORCA_REF.sha.fixed); assert.equal(sha(dy), ORCA_REF.sha.dynamic); assert.equal(sha(pos), ORCA_REF.sha.position);
  for (const [buf, start, want] of [[fx, -61952, ORCA_REF.parsed.fixed], [dy, -56320, ORCA_REF.parsed.dynamic]])
    for (const [i, , a, b] of want) assert.deepEqual(tickFeeGrowth(buf, start, start + i * 64, 64), { a: BigInt(a), b: BigInt(b) }, `tick ${i}`);
  assert.equal(tickFeeGrowth(fx, -61952, -61952 + 88 * 64, 64), null, "past the array");
  assert.equal(tickFeeGrowth(fx, -56320, -56320, 64), null, "another start");
  assert.equal(tickFeeGrowth(Buffer.alloc(9988), -61952, -61952, 64), null, "not a tick array");
  const p = decodePosition(pos), r = ORCA_REF.parsed.position;
  assert.deepEqual([p.liquidity, p.tickLower, p.tickUpper, p.feeGrowthCheckpointA, p.feeOwedA, p.feeGrowthCheckpointB, p.feeOwedB, p.positionMint, p.whirlpool],
    [BigInt(r.liquidity), r.lower, r.upper, BigInt(r.ca), BigInt(r.oa), BigInt(r.cb), BigInt(r.ob), r.mint, r.pool]);
  assert.equal(decodePosition(Buffer.alloc(216)), null);
});

test("orca close ref: fees owed equal the SDK's collectFeesQuote below, inside and above the range", () => {
  const p = decodePosition(positionAcc()), lower = { a: tv(5).a, b: tv(5).b }, upper = { a: tv(87).a, b: tv(87).b };
  for (const [tickCurrent, a, b] of ORCA_REF.feeQuotes) {
    const f = positionFees({ tickCurrent, feeGrowthGlobalA: 1234567890123456789012345n, feeGrowthGlobalB: 98765432109876543210n }, p, lower, upper);
    assert.deepEqual(f, { a: BigInt(a), b: BigInt(b) }, `tick ${tickCurrent}`);
  }
});

// ---- Orca: the close builder and its guard ---------------------------------------------------------------------------
const OPOOL = OREF.pool, OCOIN = OREF.coin;
const putU128 = (b, o, v) => u128(v).copy(b, o);
function whirlAcc({ tickCurrent = -60000, rewardMint = null, globalA = 0n, globalB = 0n } = {}) {
  const b = Buffer.alloc(653);
  Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(b, 0);
  b.writeUInt16LE(64, 41); b.writeUInt16LE(3000, 45); putU128(b, 49, 10n ** 15n); putU128(b, 65, tickToSqrtPriceX64(tickCurrent) + 12345n); b.writeInt32LE(tickCurrent, 81);
  new PublicKey(OCOIN).toBuffer().copy(b, 101); new PublicKey(OREF.vaultA).toBuffer().copy(b, 133); putU128(b, 165, globalA);
  new PublicKey(SOL).toBuffer().copy(b, 181); new PublicKey(OREF.vaultB).toBuffer().copy(b, 213); putU128(b, 245, globalB);
  if (rewardMint) new PublicKey(rewardMint).toBuffer().copy(b, 269);
  return b;
}
const splMint = (decimals) => { const b = Buffer.alloc(82); b[44] = decimals; b[45] = 1; return b; };
/** Two positions of the owner in the pool (one across the price, one SOL-only below it), one in another pool, one of a stranger. */
function orcaWorld({ pool = {}, liquidity = 10n ** 12n } = {}) {
  const m1 = pk(101), m2 = pk(102), m3 = pk(103);
  const acc = new Map([[OPOOL, { owner: P.WHIRLPOOL, data: whirlAcc(pool) }], [SOL, { owner: P.TOKEN, data: splMint(9) }], [OCOIN, { owner: P.TOKEN, data: splMint(6) }]]);
  acc.set(positionPda(m1).toBase58(), { owner: P.WHIRLPOOL, data: positionAcc({ mint: m1, liquidity, lower: -61440, upper: -56320, ca: 0n, oa: 5n, cb: 0n, ob: 7n }) });
  acc.set(positionPda(m2).toBase58(), { owner: P.WHIRLPOOL, data: positionAcc({ mint: m2, liquidity, lower: -66560, upper: -61440, ca: 0n, oa: 0n, cb: 0n, ob: 0n }) });
  acc.set(positionPda(m3).toBase58(), { owner: P.WHIRLPOOL, data: positionAcc({ mint: m3, pool: pk(77), liquidity }) });
  // empty tick arrays (fixed layout): every tick uninitialized
  for (const s of [-61952, -56320, -67584, -62]) { const st = tickArrayStart(s, 64); acc.set(tickArrayPda(OPOOL, st).toBase58(), { owner: P.WHIRLPOOL, data: Buffer.concat([Buffer.from(ORCA_DISC.tickArray), i32(st), Buffer.alloc(88 * 113), new PublicKey(OPOOL).toBuffer()]) }); }
  return { conn: mockConn(acc, [nftAccount(OWNER, m1), nftAccount(OWNER, m2), nftAccount(OWNER, m3)]), m1, m2, acc };
}
const orcaCtx = (c) => c.ctx;

test("orca close: reads only the owner's positions in this pool, with fees and what they hold; one guarded transaction each", async () => {
  const W = orcaWorld({ pool: { globalA: 1n << 64n, globalB: 3n << 64n } });
  const read = await readOrcaPositions({ conn: W.conn, pool: OPOOL, owner: OWNER });
  assert.deepEqual(read.positions.map((x) => x.nftMint), [W.m1, W.m2]);
  assert.equal(read.solIsA, false); assert.equal(read.coin, OCOIN); assert.equal(read.coinDecimals, 6);
  // in range: fee growth inside = global (no growth outside), fees = owed + global × liquidity / 2^64; out of range: nothing
  assert.deepEqual(read.positions[0].fees, { a: 5n + 10n ** 12n, b: 7n + 3n * 10n ** 12n });
  assert.deepEqual(read.positions[1].fees, { a: 0n, b: 0n });
  assert.equal(read.positions[1].held.a, 0n, "below the price: SOL (token B) only");
  const r = await buildOrcaClose({ conn: W.conn, pool: OPOOL, owner: OWNER, read });
  assert.equal(r.txs.length, 2);
  for (const [k, b64] of r.txs.entries()) {
    const tx = decode(b64), c = r.positions[k];
    assert.equal(checkOrcaCloseTx(tx, orcaCtx(c)), null);
    const kinds = tx.instructions.map((ix) => ix.programId.toBase58() === P.WHIRLPOOL ? Buffer.from(ix.data).subarray(0, 8).toString("hex") : ix.programId.toBase58());
    assert.deepEqual(kinds.slice(4), [DISC.decreaseLiquidityV2.toString("hex"), DISC.collectFeesV2.toString("hex"), DISC.closePositionWithTokenExtensions.toString("hex"), P.TOKEN]);
    const d = Buffer.from(tx.instructions[4].data);
    assert.equal(d.readBigUInt64LE(8) + (d.readBigUInt64LE(16) << 64n), 10n ** 12n, "the whole liquidity");
    assert.equal(String(d.readBigUInt64LE(24)), read.solIsA ? c.min.solLamports : c.min.coinRaw);
    assert.equal(String(d.readBigUInt64LE(32)), read.solIsA ? c.min.coinRaw : c.min.solLamports);
    // only the owner signs; no SOL moves in
    const msg = tx.compileMessage();
    assert.deepEqual(msg.accountKeys.slice(0, msg.header.numRequiredSignatures).map((x) => x.toBase58()), [OWNER]);
    assert.ok(!tx.instructions.some((ix) => ix.programId.toBase58() === P.SYSTEM));
  }
  // the minimum out is below what it holds at today's price, but not zero, for a position across the price
  const c0 = r.positions[0];
  assert.ok(BigInt(c0.min.coinRaw) > 0n && BigInt(c0.min.solLamports) > 0n);
  assert.ok(BigInt(c0.min.coinRaw) <= read.positions[0].held.a && BigInt(c0.min.solLamports) <= read.positions[0].held.b);
  assert.equal(c0.expected.coinRaw, String(read.positions[0].held.a + read.positions[0].fees.a));
  // coin is token A: least of it at the top of the 2.5% band, least SOL (B) at the bottom
  assert.equal(c0.min.coinRaw, String(heldAt(tickToSqrtPriceX64(-60000 + 248), -61440, -56320, 10n ** 12n).a));
  assert.equal(c0.min.solLamports, String(heldAt(tickToSqrtPriceX64(-60000 - 254), -61440, -56320, 10n ** 12n).b));
  // only the asked-for ones
  assert.equal((await buildOrcaClose({ conn: W.conn, pool: OPOOL, owner: OWNER, read, only: [W.m2] })).txs.length, 1);
});

test("orca close guard: wrong recipient, extra program, wrong pool, missing min-out, another position or signer are refused", async () => {
  const W = orcaWorld({ pool: { globalA: 1n << 64n } });
  const r = await buildOrcaClose({ conn: W.conn, pool: OPOOL, owner: OWNER });
  const b64 = r.txs[0], ctx = orcaCtx(r.positions[0]);
  assert.equal(checkOrcaCloseTx(decode(b64), ctx), null);
  const strangerAta = ataOf(STRANGER, OCOIN, P.TOKEN).toBase58();
  const cases = {
    "withdraw to a stranger": (tx) => setKey(tx.instructions[4], 9, strangerAta),
    "fees to a stranger": (tx) => setKey(tx.instructions[5], 6, strangerAta),
    "rent to a stranger": (tx) => setKey(tx.instructions[6], 1, STRANGER),
    "an extra program": (tx) => tx.instructions.splice(6, 0, new TransactionInstruction({ programId: new PublicKey(P.MEMO), keys: [], data: Buffer.from("hi") })),
    "a SOL transfer out": (tx) => tx.instructions.splice(2, 0, SystemProgram.transfer({ fromPubkey: new PublicKey(OWNER), toPubkey: new PublicKey(STRANGER), lamports: 1 })),
    "a SOL transfer into the wallet's own WSOL": (tx) => tx.instructions.splice(2, 0, SystemProgram.transfer({ fromPubkey: new PublicKey(OWNER), toPubkey: ataOf(OWNER, SOL, P.TOKEN), lamports: 1 })),
    "the wrong pool": (tx) => { for (const i of [4, 5]) setKey(tx.instructions[i], 0, pk(77)); },
    "missing min-out": (tx) => { const d = Buffer.from(tx.instructions[4].data); d.fill(0, 24, 40); tx.instructions[4].data = d; },
    "less than the whole liquidity": (tx) => { const d = Buffer.from(tx.instructions[4].data); d.writeBigUInt64LE(1n, 8); tx.instructions[4].data = d; },
    "another position closed": (tx) => setKey(tx.instructions[6], 2, positionPda(W.m2).toBase58()),
    "the collect dropped": (tx) => tx.instructions.splice(5, 1),
    "WSOL not closed at the end": (tx) => tx.instructions.pop(),
    "a stranger signs": (tx) => { tx.instructions[6].keys.push({ pubkey: new PublicKey(STRANGER), isSigner: true, isWritable: false }); },
    "fee payer a stranger": (tx) => { tx.feePayer = new PublicKey(STRANGER); },
  };
  for (const [name, f] of Object.entries(cases)) assert.ok(checkOrcaCloseTx(tamper(b64, f), ctx), `refused: ${name}`);
  // the guard needs its bounds
  assert.ok(checkOrcaCloseTx(decode(b64), { ...ctx, minA: undefined }));
  // a position with no liquidity left: collect + close only, no withdraw
  const W0 = orcaWorld({ liquidity: 0n });
  const r0 = await buildOrcaClose({ conn: W0.conn, pool: OPOOL, owner: OWNER });
  const tx0 = decode(r0.txs[0]);
  assert.equal(checkOrcaCloseTx(tx0, orcaCtx(r0.positions[0])), null);
  assert.equal(tx0.instructions.filter((ix) => ix.programId.toBase58() === P.WHIRLPOOL).length, 2);
});

test("orca close: refused in a pool with rewards, with no positions, or for a pool that isn't a coin/SOL Whirlpool", async () => {
  const rejects = async (p, re) => assert.rejects(p, (e) => { assert.equal(e.refusal, true); assert.match(e.message, re); return true; });
  await rejects(buildOrcaClose({ conn: orcaWorld({ pool: { rewardMint: pk(55) } }).conn, pool: OPOOL, owner: OWNER }), /rewards/);
  await rejects(buildOrcaClose({ conn: orcaWorld().conn, pool: OPOOL, owner: STRANGER }), /no Morph positions/);
  await rejects(buildOrcaClose({ conn: orcaWorld().conn, pool: pk(78), owner: OWNER }), /not found/);
});

// ---- Raydium ------------------------------------------------------------------------------------------------------------
const RCOIN = pk(7), RPOOL = pk(50), VAULT_A = pk(51), VAULT_B = pk(52);
const CLMM = new PublicKey(RAYDIUM_CLMM);
const PERSONAL_DISC = [70, 111, 150, 126, 230, 15, 25, 117];
function rMint(decimals) { const b = Buffer.alloc(MINT_SIZE); MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, b); return b; }
function rPool({ tickCurrent = -69_081, rewardMint = null, globalA = 0n, globalB = 0n, status = 0 } = {}) {
  const o = PoolInfoLayout.decode(Buffer.alloc(PoolInfoLayout.span));
  const lo = TickUtil.getSqrtPriceAtTick(tickCurrent), hi = TickUtil.getSqrtPriceAtTick(tickCurrent + 1);
  Object.assign(o, { bump: 255, mintA: new PublicKey(RCOIN), mintB: new PublicKey(SOL), vaultA: new PublicKey(VAULT_A), vaultB: new PublicKey(VAULT_B), mintDecimalsA: 6, mintDecimalsB: 9,
    tickSpacing: 60, tickCurrent, liquidity: new BN(10).pow(new BN(12)), sqrtPriceX64: lo.add(hi.sub(lo).muln(3).divn(10)), status,
    feeGrowthGlobalX64A: new BN(globalA.toString()), feeGrowthGlobalX64B: new BN(globalB.toString()) });
  if (rewardMint) o.rewardInfos[0].mint = new PublicKey(rewardMint);
  const b = Buffer.alloc(PoolInfoLayout.span); PoolInfoLayout.encode(o, b); Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]).copy(b, 0);
  return b;
}
function rPosition({ mint, pool = RPOOL, tickLower, tickUpper, liquidity, owedA = 0n, owedB = 0n }) {
  const o = PersonalPositionLayout.decode(Buffer.alloc(PersonalPositionLayout.span));
  Object.assign(o, { bump: 255, nftMint: new PublicKey(mint), poolId: new PublicKey(pool), tickLower, tickUpper, liquidity: new BN(liquidity.toString()), tokenFeesOwedA: new BN(owedA.toString()), tokenFeesOwedB: new BN(owedB.toString()) });
  const b = Buffer.alloc(PersonalPositionLayout.span); PersonalPositionLayout.encode(o, b); Buffer.from(PERSONAL_DISC).copy(b, 0);
  return b;
}
const rArrayKey = (s) => getPdaTickArrayAddress(CLMM, new PublicKey(RPOOL), s).publicKey.toBase58();
function rWorld({ pool = {}, liquidity = 10n ** 12n, exBitmap = true } = {}) {
  const m1 = pk(111), m2 = pk(112), m3 = pk(113);
  const acc = new Map([[RPOOL, { owner: RAYDIUM_CLMM, data: rPool(pool) }], [SOL, { owner: TOKEN_PROGRAM_ID.toBase58(), data: rMint(9) }], [RCOIN, { owner: TOKEN_PROGRAM_ID.toBase58(), data: rMint(6) }]]);
  const put = (m, p) => acc.set(getPdaPersonalPositionAddress(CLMM, new PublicKey(m)).publicKey.toBase58(), { owner: RAYDIUM_CLMM, data: rPosition({ mint: m, liquidity, ...p }) });
  put(m1, { tickLower: -69_600, tickUpper: -68_400, owedA: 3n, owedB: 4n }); // across the price
  put(m2, { tickLower: -72_000, tickUpper: -69_600 });                       // below it: SOL (token B) only
  put(m3, { pool: pk(79), tickLower: -69_600, tickUpper: -68_400 });         // another pool
  for (const t of [-72_000, -69_600, -68_400]) { const s = TickArrayUtil.getTickArrayStartIndex(t, 60); acc.set(rArrayKey(s), { owner: RAYDIUM_CLMM, data: Buffer.alloc(TickArrayLayout.span) }); }
  if (exBitmap) acc.set(getPdaExBitmapAccount(CLMM, new PublicKey(RPOOL)).publicKey.toBase58(), { owner: RAYDIUM_CLMM, data: Buffer.alloc(1832) });
  return { conn: mockConn(acc, [nftAccount(OWNER, m1), nftAccount(OWNER, m2), nftAccount(OWNER, m3)]), m1, m2 };
}
const rIxs = (tx) => tx.instructions.filter((ix) => ix.programId.toBase58() === RAYDIUM_CLMM);

test("raydium close: reads only the owner's positions in this pool, with fees; one guarded withdraw + close each", async () => {
  const W = rWorld({ pool: { globalA: 2n << 64n, globalB: 1n << 64n } });
  const read = await readRaydiumPositions({ conn: W.conn, pool: RPOOL, owner: OWNER });
  assert.deepEqual(read.positions.map((x) => x.nftMint), [W.m1, W.m2]);
  assert.equal(read.solIsA, false); assert.equal(read.coin, RCOIN);
  // in range, no growth outside: fees = owed + global × liquidity / 2^64; below the range nothing
  assert.deepEqual([read.positions[0].fees.a.toString(), read.positions[0].fees.b.toString()], [String(3n + 2n * 10n ** 12n), String(4n + 10n ** 12n)]);
  assert.deepEqual([read.positions[1].fees.a.toString(), read.positions[1].fees.b.toString()], ["0", "0"]);
  assert.ok(read.positions[1].held.a.isZero() && read.positions[1].held.b.gtn(0));
  const r = await buildRaydiumClose({ conn: W.conn, pool: RPOOL, owner: OWNER, read });
  assert.equal(r.txs.length, 2);
  for (const [k, b64] of r.txs.entries()) {
    const tx = decode(b64), c = r.positions[k];
    assert.deepEqual(checkCloseTx(tx, c.ctx), []);
    const [dec, cls] = rIxs(tx);
    assert.equal(Buffer.from(dec.data).subarray(0, 8).toString("hex"), DECREASE_V2); assert.equal(Buffer.from(cls.data).toString("hex"), CLOSE_POSITION);
    const d = Buffer.from(dec.data);
    assert.equal(d.readBigUInt64LE(8), 10n ** 12n);
    assert.equal(String(d.readBigUInt64LE(24)), c.min.coinRaw); assert.equal(String(d.readBigUInt64LE(32)), c.min.solLamports);
    // funds into the owner's own accounts, the NFT's account closed
    assert.equal(dec.keys[9].pubkey.toBase58(), getAssociatedTokenAddressSync(new PublicKey(RCOIN), new PublicKey(OWNER), true).toBase58());
    assert.equal(dec.keys[10].pubkey.toBase58(), getAssociatedTokenAddressSync(new PublicKey(SOL), new PublicKey(OWNER), true).toBase58());
    assert.equal(cls.keys[2].pubkey.toBase58(), t22Ata(OWNER, c.nftMint));
    const last = tx.instructions[tx.instructions.length - 1];
    assert.equal(last.programId.toBase58(), TOKEN_PROGRAM_ID.toBase58()); assert.equal(last.data[0], 9);
    const msg = tx.compileMessage();
    assert.deepEqual(msg.accountKeys.slice(0, msg.header.numRequiredSignatures).map((x) => x.toBase58()), [OWNER]);
  }
  const c0 = r.positions[0], held = read.positions[0].held;
  assert.ok(BigInt(c0.min.coinRaw) > 0n && BigInt(c0.min.coinRaw) <= BigInt(held.a.toString()));
  assert.ok(BigInt(c0.min.solLamports) > 0n && BigInt(c0.min.solLamports) <= BigInt(held.b.toString()));
  // the min-out holds 2.5% either way: at the band's edges the position still pays at least that
  const sa = TickUtil.getSqrtPriceAtTick(-69_600), sb = TickUtil.getSqrtPriceAtTick(-68_400);
  const edge = (t) => LiquidityMathUtil.getAmountsForLiquidity(TickUtil.getSqrtPriceAtTick(t), sa, sb, new BN(10).pow(new BN(12)), false);
  for (const t of [-69_081 - 254, -69_081 + 248]) { const v = edge(t); assert.ok(v.amountA.gte(new BN(c0.min.coinRaw)) && v.amountB.gte(new BN(c0.min.solLamports))); }
  // coin is token A: least of it at the top of the band, least SOL (B) at the bottom
  assert.equal(c0.min.coinRaw, edge(-69_081 + 248).amountA.toString()); assert.equal(c0.min.solLamports, edge(-69_081 - 254).amountB.toString());
});

test("raydium close guard: wrong recipient, extra program, wrong pool, missing min-out, another position or signer are refused", async () => {
  const W = rWorld();
  const r = await buildRaydiumClose({ conn: W.conn, pool: RPOOL, owner: OWNER });
  const b64 = r.txs[0], ctx = r.positions[0].ctx;
  assert.deepEqual(checkCloseTx(decode(b64), ctx), []);
  const at = (tx, n) => tx.instructions.indexOf(rIxs(tx)[n]);
  const strangerAta = getAssociatedTokenAddressSync(new PublicKey(RCOIN), new PublicKey(STRANGER), true).toBase58();
  const cases = {
    "withdraw to a stranger": (tx) => setKey(tx.instructions[at(tx, 0)], 9, strangerAta),
    "close rent to a stranger": (tx) => setKey(tx.instructions[at(tx, 1)], 0, STRANGER),
    "an extra program": (tx) => tx.instructions.splice(2, 0, new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("hi") })),
    "a SOL transfer": (tx) => tx.instructions.splice(2, 0, SystemProgram.transfer({ fromPubkey: new PublicKey(OWNER), toPubkey: getAssociatedTokenAddressSync(new PublicKey(SOL), new PublicKey(OWNER), true), lamports: 1 })),
    "the wrong pool": (tx) => setKey(tx.instructions[at(tx, 0)], 3, pk(79)),
    "other vaults": (tx) => setKey(tx.instructions[at(tx, 0)], 5, pk(80)),
    "missing min-out": (tx) => { const i = at(tx, 0), d = Buffer.from(tx.instructions[i].data); d.fill(0, 24, 40); tx.instructions[i].data = d; },
    "less than the whole liquidity": (tx) => { const i = at(tx, 0), d = Buffer.from(tx.instructions[i].data); d.writeBigUInt64LE(5n, 8); tx.instructions[i].data = d; },
    "a reward account added": (tx) => { tx.instructions[at(tx, 0)].keys.push({ pubkey: new PublicKey(pk(81)), isSigner: false, isWritable: true }, { pubkey: new PublicKey(pk(82)), isSigner: false, isWritable: true }); },
    "another position closed": (tx) => setKey(tx.instructions[at(tx, 1)], 1, W.m2),
    "close without withdraw": (tx) => tx.instructions.splice(at(tx, 0), 1),
    "WSOL not closed at the end": (tx) => tx.instructions.pop(),
    "a stranger signs": (tx) => { tx.instructions[at(tx, 1)].keys.push({ pubkey: new PublicKey(STRANGER), isSigner: true, isWritable: false }); },
  };
  for (const [name, f] of Object.entries(cases)) assert.ok(checkCloseTx(tamper(b64, f), ctx).length > 0, `refused: ${name}`);
  assert.ok(checkCloseTx(decode(b64), { ...ctx, minB: null }).length > 0, "no bounds, no pass");
  // a deploy's guard doesn't pass a close, nor a close's guard a deploy-shaped one
  assert.ok(checkCloseTx(decode(b64), { ...ctx, pool: pk(79) }).length > 0);
});

test("raydium close: refused in a pool with farm rewards, with no positions, or for an account that isn't a CLMM pool", async () => {
  const rejects = async (p, re) => assert.rejects(p, (e) => { assert.ok(e instanceof VenueRefusal); assert.match(e.message, re); return true; });
  await rejects(buildRaydiumClose({ conn: rWorld({ pool: { rewardMint: pk(56) } }).conn, pool: RPOOL, owner: OWNER }), /farm rewards/);
  await rejects(buildRaydiumClose({ conn: rWorld({ pool: { status: 2 } }).conn, pool: RPOOL, owner: OWNER }), /withdrawals turned off/);
  await rejects(buildRaydiumClose({ conn: rWorld().conn, pool: RPOOL, owner: STRANGER }), /no Morph positions/);
  await rejects(buildRaydiumClose({ conn: rWorld().conn, pool: pk(78), owner: OWNER }), /not found/);
});

// ---- the keeper with the real builders and guards (keeper-src/venuekeep.mjs + venuechain.mjs), on the fixtures above ----
// Proves the keeper's own checks (its wallet, its pool, its budget) accept what the real builders make, so a re-morph
// is never closed and then refused at the open. The chain doesn't change here: the wallet is scripted.
async function keeperRound(conn, venue, pool, { trigger = 0.6 } = {}) {
  const T0 = 1_800_000_000_000, sent = [], log = [];
  let bal = { lamports: 5_000_000_000n, coin: 0n }, state = { venues: { [pool]: { base: { at: T0 - 6 * 3_600_000, feesSol: 0 } } } };
  const lib = { ...venueLib, venueOf: async () => venue, wallet: async () => ({ ...bal }) };
  await venueRound({ o: venuesOpts({ rpc: "https://rpc.example.invalid", venues: [{ pool, enabled: true, adopt: true }] }), me: OWNER, lib, conn, signer: OWNER_KP, say: (m) => log.push(m),
    send: async (b64) => {
      const tx = decode(b64);
      assert.ok(tx.verifySignatures(), "fully signed: the keeper and, for an open, the position NFT's key");
      const kinds = tx.instructions.map((ix) => ix.programId.toBase58());
      sent.push(kinds.includes(SystemProgram.programId.toBase58()) || tx.signatures.length > 1 ? "open" : "close");
      if (sent[sent.length - 1] === "close") bal = { lamports: bal.lamports + 1_000_000_000n, coin: bal.coin + 10n ** 13n };
      return `sig${sent.length}`;
    },
    get: () => state, put: (patch) => { state = { ...state, ...patch }; }, legs: legsOf(initialGenome()), binStep: async () => 100, txCost: () => 0.0001,
    trigger, rm: remorphOpts({}), horizonH: 6, now: T0 });
  return { sent, log, st: state.venues[pool] };
}

test("keeper + real builders and guards: a Raydium re-morph closes both positions and opens the shape, every step accepted", async () => {
  const W = rWorld({ pool: { globalA: 2n << 64n, globalB: 1n << 64n } });
  const r = await keeperRound(W.conn, "raydium", RPOOL);
  assert.ok(!r.log.some((m) => /refuse|stopped|can't/.test(m)), r.log.join("\n"));
  assert.deepEqual(r.sent.slice(0, 2), ["close", "close"]); assert.ok(r.sent.length > 2 && r.sent.slice(2).every((x) => x === "open"));
  assert.equal(r.st.pending, null); assert.equal(r.st.remorph.total, 1);
  assert.equal(r.st.mints.length, r.sent.length - 2, "the closed positions' mints dropped, each opened one kept");
});

test("keeper + real builders and guards: an Orca re-morph closes both positions and opens the shape, every step accepted", async () => {
  const W = orcaWorld({ pool: { globalA: 1n << 64n, globalB: 3n << 64n } });
  const r = await keeperRound(W.conn, "orca", OPOOL, { trigger: 0.2 });
  assert.ok(!r.log.some((m) => /refuse|stopped|can't/.test(m)), r.log.join("\n"));
  assert.deepEqual(r.sent.slice(0, 2), ["close", "close"]); assert.ok(r.sent.length > 2 && r.sent.slice(2).every((x) => x === "open"));
  assert.equal(r.st.pending, null); assert.equal(r.st.remorph.total, 1);
  assert.equal(r.st.mints.length, r.sent.length - 2, "the closed positions' mints dropped, each opened one kept");
});

// ---- POST /api/venue-build { action: "close" } and the Atlas panel's "Your positions here" / "Close all" ---------------
test("/api/venue-build close: the owner's positions with guarded close transactions, re-checked by the page", async () => {
  const { readBody, venueClose } = await import("../netlify/functions/venue-build.mjs");
  const { atlasCheckClose, atlasClosePreviewHtml, atlasCloseRequest } = await import("../site/atlas-view.mjs");
  const { makeRaydiumGuard } = await import("../netlify/lib/venue-raydium-guard.mjs");
  const guard = makeRaydiumGuard(PublicKey), priority = async () => 50_000, load = async () => import("../netlify/lib/venue-orca.mjs");
  const st = (f) => { try { f(); return 0; } catch (e) { return e.status; } };
  // the page's request, checked like a deploy's (no legs needed)
  const body = atlasCloseRequest({ venue: "raydium", pool: RPOOL, owner: OWNER, coin: RCOIN });
  assert.deepEqual(body, { action: "close", venue: "raydium", pool: RPOOL, owner: OWNER, mint: RCOIN });
  assert.deepEqual(readBody(body), { action: "close", venue: "raydium", pool: RPOOL, owner: OWNER, mint: RCOIN });
  assert.equal(st(() => readBody({ ...body, owner: "nope" })), 400);
  assert.equal(st(() => readBody({ ...body, owner: RPOOL })), 400);
  assert.equal(st(() => readBody({ ...body, venue: "meteora" })), 400);
  assert.equal(st(() => readBody({ ...body, action: "drain" })), 400);
  for (const [venue, W, pool, coin] of [["raydium", rWorld(), RPOOL, RCOIN], ["orca", orcaWorld(), OPOOL, OCOIN]]) {
    const req = readBody({ action: "close", venue, pool, owner: OWNER, mint: coin });
    const out = await venueClose(req, { conn: W.conn, priority, load });
    assert.deepEqual(out.positions.map((p) => p.nftMint), [W.m1, W.m2], `${venue}: only this owner's positions in this pool`);
    const back = JSON.parse(JSON.stringify(out)); // what the page gets (no bigints left)
    const txs = back.txs.map(decode);
    for (const [k, tx] of txs.entries()) {
      const p = back.positions[k];
      assert.ok(Number.isFinite(p.lowPct) && Number.isFinite(p.highPct) && p.lowPct < p.highPct);
      assert.equal(tx.feePayer.toBase58(), OWNER); assert.equal(tx.recentBlockhash, BH);
      if (venue === "raydium") assert.deepEqual(checkCloseTx(tx, p.ctx), []); else assert.equal(checkOrcaCloseTx(tx, p.ctx), null);
    }
    const at = { owner: OWNER, pool, coin, venue };
    assert.deepEqual(atlasCheckClose(back, txs, at, guard), [], `${venue}: the page's own check passes`);
    // "Close all": the owner is the only signer, so Phantom signs and sends each itself; a fresh blockhash before each
    // approval doesn't touch what the page checked
    assert.ok(canWalletSend({ signAndSendTransaction() {} }, OWNER, txs), `${venue}: owner-only, wallet sends it`);
    for (const tx of txs) await freshenTx(tx, async () => ({ blockhash: pk(201), lastValidBlockHeight: 9 }));
    assert.ok(txs.every((tx) => tx.recentBlockhash === pk(201)));
    assert.deepEqual(atlasCheckClose(back, txs, at, guard), [], `${venue}: still passes after a fresh blockhash`);
    assert.match(atlasClosePreviewHtml(back, { sym: "X" }), /Close <b>2<\/b>/);
    // the page refuses an answer for another wallet or pool, or a transaction paying a stranger
    assert.match(atlasCheckClose(back, txs, { ...at, owner: STRANGER }, guard).join(), /another wallet/);
    assert.match(atlasCheckClose(back, txs, { ...at, pool: pk(79) }, guard).join(), /another wallet, pool/);
    assert.match(atlasCheckClose(back, txs, { ...at, coin: pk(8) }, guard).join(), /isn't this coin/);
    const strangerAta = getAssociatedTokenAddressSync(new PublicKey(coin), new PublicKey(STRANGER), true).toBase58();
    const bad = tamper(back.txs[0], (tx) => { const ix = tx.instructions.find((x) => x.keys.length >= 15); setKey(ix, 9, strangerAta); });
    assert.ok(atlasCheckClose(back, [bad, txs[1]], at, guard).length > 0, `${venue}: paying a stranger is refused in the page`);
    // a stranger's wallet: nothing listed, nothing built; another coin: refused
    const none = await venueClose({ ...req, owner: STRANGER }, { conn: W.conn, priority, load });
    assert.deepEqual([none.positions, none.txs], [[], []]);
    assert.match(atlasClosePreviewHtml(JSON.parse(JSON.stringify(none))), /no .* positions in this pool/);
    await assert.rejects(venueClose({ ...req, mint: pk(8) }, { conn: W.conn, priority, load }), (e) => e.status === 400 && /isn't for that coin/.test(e.message));
    await assert.rejects(venueClose({ ...req, pool: pk(78) }, { conn: W.conn, priority, load }), (e) => e.status === 404 || e.status === 400);
  }
  // pools with rewards: a plain 400
  await assert.rejects(venueClose(readBody({ action: "close", venue: "raydium", pool: RPOOL, owner: OWNER }), { conn: rWorld({ pool: { rewardMint: pk(56) } }).conn, priority }), (e) => e.status === 400 && /farm rewards/.test(e.message));
  await assert.rejects(venueClose(readBody({ action: "close", venue: "orca", pool: OPOOL, owner: OWNER }), { conn: orcaWorld({ pool: { rewardMint: pk(55) } }).conn, priority, load }), (e) => e.status === 400 && /rewards/.test(e.message));
  await assert.rejects(venueClose(readBody({ action: "close", venue: "orca", pool: OPOOL, owner: OWNER }), { conn: {}, priority, load: async () => { throw new Error("x"); } }), (e) => e.status === 501);
  // the panel: the request comes from atlasCloseRequest with the live wallet; the page checks before signing; then the
  // deploy path: a fresh blockhash before each approval, the wallet sends owner-only steps itself, else the site relays
  const { readFileSync } = await import("node:fs");
  const ui = readFileSync(new URL("../site/atlas-deploy.ts", import.meta.url), "utf8");
  assert.match(ui, /atlasCloseRequest\(\{ venue, pool, owner: w\.address, coin: o\.coin \}\)/);
  assert.ok(ui.includes("atlasCheckClose(built, txs, { owner: w.address, pool, coin: o.coin, venue }, makeRaydiumGuard(web3.PublicKey))"));
  const closeFn = ui.slice(ui.indexOf("async function closeAll("), ui.indexOf("async function preview("));
  assert.ok(ui.indexOf("atlasCheckClose(") < ui.indexOf("async function closeAll(") && ui.includes("Your positions here") && ui.includes("Close all"));
  assert.ok(closeFn.includes("signEachInOrder({") && closeFn.includes("owner: w.address") && closeFn.includes("freshenTx(t, siteBlockhash)") && closeFn.includes("relayOne(t)") && !closeFn.includes("signAll("));
});

test("Atlas close page check: a crafted answer can't pay anyone else, add instructions or lower the minimums it shows", async () => {
  const { venueClose } = await import("../netlify/functions/venue-build.mjs");
  const { atlasCheckClose } = await import("../site/atlas-view.mjs");
  const { makeRaydiumGuard } = await import("../netlify/lib/venue-raydium-guard.mjs");
  const { createApproveInstruction, createSetAuthorityInstruction, AuthorityType, createCloseAccountInstruction, createTransferInstruction } = await import("@solana/spl-token");
  const guard = makeRaydiumGuard(PublicKey), priority = async () => 50_000, load = async () => import("../netlify/lib/venue-orca.mjs");
  const owner = new PublicKey(OWNER), stranger = new PublicKey(STRANGER);
  for (const [venue, W, pool, coin] of [["raydium", rWorld(), RPOOL, RCOIN], ["orca", orcaWorld(), OPOOL, OCOIN]]) {
    const back = JSON.parse(JSON.stringify(await venueClose({ action: "close", venue, pool, owner: OWNER, mint: coin }, { conn: W.conn, priority, load })));
    const at = { owner: OWNER, pool, coin, venue };
    const check = (tx0, b = back) => atlasCheckClose(b, [tx0, decode(back.txs[1])], at, guard);
    assert.deepEqual(check(decode(back.txs[0])), [], `${venue}: untouched passes`);
    const coinAta = getAssociatedTokenAddressSync(new PublicKey(coin), owner, true), wsol = getAssociatedTokenAddressSync(new PublicKey(SOL), owner, true);
    const strangerAta = getAssociatedTokenAddressSync(new PublicKey(coin), stranger, true);
    const addLast = (ix) => (tx) => tx.instructions.push(ix);
    const addFirst = (ix) => (tx) => tx.instructions.unshift(ix);
    const whirlOrClmm = (tx) => tx.instructions.filter((x) => [P.WHIRLPOOL, RAYDIUM_CLMM].includes(x.programId.toBase58()));
    const cases = {
      "SOL to a stranger": addFirst(SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 })),
      "SOL into the owner's own wrapped SOL": addFirst(SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsol, lamports: 1 })),
      "approve a stranger": addLast(createApproveInstruction(coinAta, stranger, owner, 1n)),
      "set authority to a stranger": addLast(createSetAuthorityInstruction(coinAta, owner, AuthorityType.AccountOwner, stranger)),
      "close the wrapped SOL to a stranger": (tx) => { tx.instructions[tx.instructions.length - 1] = createCloseAccountInstruction(wsol, stranger, owner); },
      "token transfer to a stranger": addLast(createTransferInstruction(coinAta, strangerAta, owner, 1n)),
      "Token-2022 transfer": addLast(createTransferInstruction(coinAta, strangerAta, owner, 1n, [], TOKEN_2022_PROGRAM_ID)),
      "another program": addLast(new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("hi") })),
      "a venue instruction twice": (tx) => { const v = whirlOrClmm(tx); tx.instructions.splice(tx.instructions.indexOf(v[v.length - 1]), 0, v[0]); },
      "a second signer": addLast(SystemProgram.transfer({ fromPubkey: stranger, toPubkey: owner, lamports: 1 })),
      "withdraw paid to a stranger": (tx) => setKey(whirlOrClmm(tx)[0], 9, strangerAta.toBase58()),
      "lower minimums": (tx) => { const ix = whirlOrClmm(tx)[0]; const d = Buffer.from(ix.data); d.writeBigUInt64LE(0n, 24); d.writeBigUInt64LE(0n, 32); ix.data = d; },
      "close rent to a stranger": (tx) => { const v = whirlOrClmm(tx); setKey(v[v.length - 1], venue === "orca" ? 1 : 0, STRANGER); },
      "close another position": (tx) => { const v = whirlOrClmm(tx); setKey(v[v.length - 1], venue === "orca" ? 3 : 1, pk(103)); },
    };
    if (venue === "orca") cases["fees collected from another position"] = (tx) => setKey(whirlOrClmm(tx)[1], 3, t22Ata(OWNER, pk(103)));
    for (const [name, f] of Object.entries(cases)) assert.ok(check(tamper(back.txs[0], f)).length > 0, `${venue}: ${name} is refused in the page`);
    // the floor is what the page shows ("At least"), not a ctx the answer could set lower
    const shown = JSON.parse(JSON.stringify(back));
    shown.positions[0].min = { solLamports: String(BigInt(shown.positions[0].min.solLamports) + 1n), coinRaw: String(BigInt(shown.positions[0].min.coinRaw) + 1n) };
    const hasMin = BigInt(back.positions[0].min.solLamports) > 0n || BigInt(back.positions[0].min.coinRaw) > 0n;
    if (hasMin) assert.match(check(decode(back.txs[0]), shown).join(), /minimum/, `${venue}: minimums below what the page shows are refused`);
    const noMin = JSON.parse(JSON.stringify(back)); delete noMin.positions[0].min;
    assert.ok(check(decode(back.txs[0]), noMin).length > 0, `${venue}: no minimums, refused`);
  }
});

test("/api/venue-build close: at most MAX_CLOSE positions per request, with a note on the rest", async () => {
  const { venueClose, MAX_CLOSE } = await import("../netlify/functions/venue-build.mjs");
  const many = Array.from({ length: MAX_CLOSE + 3 }, (_, i) => ({ nftMint: pk(150 + i) }));
  let asked = null;
  const mod = { coinRangePct: () => ({ lowPct: -1, highPct: 1 }), readOrcaPositions: async () => ({ pool: OPOOL, coin: OCOIN, coinDecimals: 6, solIsA: false, w: { tickCurrent: 0 }, positions: many }),
    buildOrcaClose: async ({ only }) => { asked = only; return { mintA: OCOIN, mintB: SOL, solIsA: false, positions: only.map((m) => ({ nftMint: m, ctx: {} })), txs: only.map(() => "") }; } };
  const out = await venueClose({ action: "close", venue: "orca", pool: OPOOL, owner: OWNER, mint: OCOIN }, { conn: {}, priority: async () => 5_000, load: async () => mod });
  assert.equal(asked.length, MAX_CLOSE); assert.deepEqual(asked, many.slice(0, MAX_CLOSE).map((x) => x.nftMint));
  assert.equal(out.txs.length, MAX_CLOSE); assert.ok(out.notes.some((n) => /3 more positions/.test(n)));
});
