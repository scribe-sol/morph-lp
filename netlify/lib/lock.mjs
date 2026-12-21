// Morph Evolving Lock: builds transactions for the Lock program (bond/programs/morph-lock).
// Same shape and placement as the bond (bond.mjs, reused here); after sealing, the keeper may reshape,
// but the program only lets SOL move to the same or lower prices and the coin to the same or higher ones.
// Nothing here signs for anyone except throwaway keys of brand-new position accounts (as bond.mjs).
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { DLMM_ID, MEMO_ID, TOKEN_ID, eventAuthority, binArraysFor, encodeLiquidity, ixDisc, vaultPda, shapeRanges, SHAPE_GAP } from "./bond.mjs";

export { shapeRanges, SHAPE_GAP };
export const LOCK_PROGRAMS = {
  devnet: process.env.MORPH_LOCK_PROGRAM_DEVNET || "",
  "mainnet-beta": process.env.MORPH_LOCK_PROGRAM || "G7KseUgHNWS49LvsJfhQbKsS3tLaNLUbQwsqCSUiUBkH", // immutable, bond/lock-mainnet.json
};
export const PERMANENT = 0, MAX_LOCK_DAYS = 3650, PLACE_WINDOW_SECS = 3600;
export const LOCK_ACCOUNT_DISC = createHash("sha256").update("account:Lock").digest().subarray(0, 8);
export const LOCK_ACCOUNT_SIZE = 338;
const I64_MAX = 9223372036854775807n;

const u8 = (v) => Buffer.from([v & 255]);
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v.toString())); return b; };
const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(pubkey), isWritable, isSigner });
const ix = (program, keys, data) => new TransactionInstruction({ programId: new PublicKey(program), keys, data });

// ---------------------------------------------------------------- addresses & reading
export function lockPda(program, lbPair, dev, id) {
  return PublicKey.findProgramAddressSync([Buffer.from("lock"), new PublicKey(lbPair).toBuffer(), new PublicKey(dev).toBuffer(), u64(id)], new PublicKey(program))[0];
}
export { vaultPda };

export function decodeLock(data) {
  const d = Buffer.from(data);
  if (d.length < 278 || !d.subarray(0, 8).equals(LOCK_ACCOUNT_DISC)) return null;
  const pk = (o) => new PublicKey(d.subarray(o, o + 32));
  const unlock = d.readBigInt64LE(248), createdAt = Number(d.readBigInt64LE(240));
  return {
    dev: pk(8), keeper: pk(40), lbPair: pk(72), mintX: pk(104), mintY: pk(136), vaultX: pk(168), vaultY: pk(200),
    id: d.readBigUInt64LE(232), createdAt, permanent: unlock === I64_MAX, unlockAt: unlock === I64_MAX ? null : Number(unlock),
    sealedFlag: d[256] === 1, sealed: d[256] === 1 || Date.now() / 1000 >= createdAt + PLACE_WINDOW_SECS,
    depositedX: d.readBigUInt64LE(257), depositedY: d.readBigUInt64LE(265), bump: d[273], anchorBin: d.readInt32LE(274),
  };
}
export async function readLock(conn, program, lock) {
  const a = await conn.getAccountInfo(new PublicKey(lock));
  const l = a && a.owner.equals(new PublicKey(program)) ? decodeLock(a.data) : null;
  if (!l) throw new Error("not a Morph Evolving Lock");
  return { address: new PublicKey(lock), program: new PublicKey(program), ...l };
}

// ---------------------------------------------------------------- instructions
export function createLockIx({ program, dev, lbPair, mintX, mintY, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, id, lockDays, keeper, amountX, amountY }) {
  if (!(Number.isInteger(lockDays) && lockDays >= 0 && lockDays <= MAX_LOCK_DAYS)) throw new Error(`lock must be 1 to ${MAX_LOCK_DAYS} days, or 0 for permanent`);
  const lock = lockPda(program, lbPair, dev, id);
  return {
    lock,
    ix: ix(program, [
      m(dev, true, true), m(lbPair), m(lock, true), m(mintX), m(mintY),
      m(vaultPda(program, lock, mintX), true), m(vaultPda(program, lock, mintY), true),
      m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram), m(SystemProgram.programId),
    ], Buffer.concat([ixDisc("create_lock"), u64(id), u16(lockDays), new PublicKey(keeper ?? PublicKey.default).toBuffer(), u64(amountX), u64(amountY)])),
  };
}
const devOnly = (b, dev, data) => ix(b.program, [m(dev, false, true), m(b.address, true)], data);
export const extendLockIx = ({ b, dev, lockDays }) => devOnly(b, dev, Buffer.concat([ixDisc("extend_lock"), u16(lockDays)]));
export const sealIx = ({ b, dev }) => devOnly(b, dev, ixDisc("seal"));
export const setKeeperIx = ({ b, dev, keeper }) => devOnly(b, dev, Buffer.concat([ixDisc("set_keeper"), new PublicKey(keeper ?? PublicKey.default).toBuffer()]));

export function openPositionIx({ b, payer, dev, position, lowerBinId, width }) {
  return ix(b.program, [m(payer ?? dev, true, true), m(b.address), m(position, true, true), m(b.lbPair), m(DLMM_ID), m(eventAuthority()), m(SystemProgram.programId), m(SYSVAR_RENT_PUBKEY)],
    Buffer.concat([ixDisc("open_position"), i32(lowerBinId), i32(width)]));
}
function pairKeys({ b, pair, bitmapExt, tokenXProgram, tokenYProgram }) {
  return [
    m(b.lbPair, true), bitmapExt ? m(bitmapExt, true) : m(b.program), // anchor: this program's id means "no extension"
    m(b.vaultX, true), m(b.vaultY, true), m(pair.reserveX, true), m(pair.reserveY, true), m(b.mintX), m(b.mintY),
    m(tokenXProgram), m(tokenYProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID),
  ];
}
function liquidityKeys(a) {
  return [m(a.dev, false, true), m(a.b.address, true), m(a.position, true), ...pairKeys(a), ...binArraysFor(a.b.lbPair, a.lo, a.hi).map((k) => m(k, true))];
}
export function addLiquidityIx({ b, pair, dev, position, lo, hi, amountX, amountY, activeId, maxSlippage = SHAPE_GAP, bitmapExt = null, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  if (BigInt(amountX) > 0n === BigInt(amountY) > 0n) throw new Error("one side per add");
  return ix(b.program, liquidityKeys({ b, pair, dev, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }),
    Buffer.concat([ixDisc("add_liquidity"), encodeLiquidity({ amountX, amountY, activeId, maxSlippage, minBinId: lo, maxBinId: hi })]));
}
export function removeLiquidityIx({ b, pair, dev, position, lo, hi, bps = 10000, bitmapExt = null, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  return ix(b.program, liquidityKeys({ b, pair, dev, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }),
    Buffer.concat([ixDisc("remove_liquidity"), i32(lo), i32(hi), u16(bps)]));
}
export function claimFeesIx({ b, pair, position, lo, hi, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  return ix(b.program, [
    m(b.address), m(position, true), m(b.lbPair, true), m(pair.reserveX, true), m(pair.reserveY, true),
    m(devX, true), m(devY, true), m(b.mintX), m(b.mintY), m(tokenXProgram), m(tokenYProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID),
    ...binArraysFor(b.lbPair, lo, hi).map((k) => m(k, true)),
  ], Buffer.concat([ixDisc("claim_fees"), i32(lo), i32(hi)]));
}
/** Farm rewards (if the pair has any) from a lock position; anyone can send it, they only go to the dev. */
export function claimRewardsIx({ b, position, lo, hi, rewardIndex, rewardVault, rewardMint, devReward, tokenProgram = TOKEN_ID }) {
  return ix(b.program, [
    m(b.address), m(position, true), m(b.lbPair, true), m(rewardVault, true), m(rewardMint), m(devReward, true),
    m(tokenProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID), ...binArraysFor(b.lbPair, lo, hi).map((k) => m(k, true)),
  ], Buffer.concat([ixDisc("claim_rewards"), u64(rewardIndex), i32(lo), i32(hi)]));
}
export function closePositionIx({ b, operator, dev, position }) {
  return ix(b.program, [m(operator ?? dev, false, true), m(b.address), m(b.dev, true), m(position, true), m(eventAuthority()), m(DLMM_ID)], ixDisc("close_position"));
}
export function withdrawIx({ b, dev, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, amountX, amountY }) {
  return ix(b.program, [m(dev, false, true), m(b.address), m(b.mintX), m(b.mintY), m(b.vaultX, true), m(b.vaultY, true), m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram)],
    Buffer.concat([ixDisc("withdraw"), u64(amountX), u64(amountY)]));
}

/**
 * One reshape: removes run first, then adds. Each op names a position (public key) and its bin range;
 * the bin arrays each op needs are worked out here and passed once.
 *   removes: [{ position, lo, hi, bps = 10000 }]
 *   adds:    [{ position, lo, hi, amountX, amountY }]   (one side each; amounts are caps: the program
 *            spends at most what this reshape removed and hasn't put back yet)
 */
export function reshapeIx({ b, pair, operator, activeId, removes = [], adds = [], bitmapExt = null, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, maxSlippage = SHAPE_GAP }) {
  const positions = [], arrays = [];
  const posIndex = (p) => { const k = new PublicKey(p).toBase58(); let i = positions.indexOf(k); if (i < 0) { i = positions.push(k) - 1; } return i; };
  // bin arrays: one shared, ordered list; each op takes a contiguous slice of it
  const slice = (lo, hi) => {
    const need = binArraysFor(b.lbPair, lo, hi).map((k) => k.toBase58());
    let start = arrays.indexOf(need[0]);
    if (start < 0 || need.some((k, j) => arrays[start + j] !== k)) { start = arrays.length; arrays.push(...need); }
    return Buffer.from([start, need.length]);
  };
  const rs = removes.map((r) => Buffer.concat([u8(posIndex(r.position)), i32(r.lo), i32(r.hi), u16(r.bps ?? 10000), slice(r.lo, r.hi)]));
  const as = adds.map((a) => {
    if (BigInt(a.amountX ?? 0) > 0n === BigInt(a.amountY ?? 0) > 0n) throw new Error("one side per add");
    return Buffer.concat([u8(posIndex(a.position)), encodeLiquidity({ amountX: a.amountX ?? 0, amountY: a.amountY ?? 0, activeId, maxSlippage, minBinId: a.lo, maxBinId: a.hi }), slice(a.lo, a.hi)]);
  });
  if (arrays.length > 255 || positions.length > 255) throw new Error("reshape too large");
  return ix(b.program, [
    m(operator, false, true), m(b.address, true), ...pairKeys({ b, pair, bitmapExt, tokenXProgram, tokenYProgram }),
    ...positions.map((p) => m(p, true)), ...arrays.map((k) => m(k, true)),
  ], Buffer.concat([ixDisc("reshape"), u8(positions.length), u32(rs.length), ...rs, u32(as.length), ...as]));
}

// ---------------------------------------------------------------- the ratchet, client side
// Same rule as the program's Book: removed SOL counts at the bottom of its range, added SOL at the top;
// the coin the other way round. A reshape the program would refuse is never sent.
export function ratchetOk({ removes = [], adds = [] }) {
  const sum = (v, f) => v.filter(f).reduce((s, o) => s + o.amount, 0n);
  const ry = removes.filter((r) => r.y > 0n).map((r) => ({ bin: r.lo, amount: r.y }));
  const rx = removes.filter((r) => r.x > 0n).map((r) => ({ bin: r.hi, amount: r.x }));
  const ay = adds.filter((a) => a.y > 0n).map((a) => ({ bin: a.hi, amount: a.y }));
  const ax = adds.filter((a) => a.x > 0n).map((a) => ({ bin: a.lo, amount: a.x }));
  for (const { bin } of ay) if (sum(ay, (o) => o.bin >= bin) > sum(ry, (o) => o.bin >= bin)) return { ok: false, why: "SOL would move up" };
  for (const { bin } of ax) if (sum(ax, (o) => o.bin <= bin) > sum(rx, (o) => o.bin <= bin)) return { ok: false, why: "coin would move down" };
  return { ok: true };
}

/** The lock's instructions in the call shapes bond.mjs's buildShape / buildUnwind / buildClaim use. */
export const LOCK_API = { openPositionIx, addLiquidityIx, sealIx, removeLiquidityIx, claimFeesIx, closePositionIx };

// The program's price gate (check_price, PRICE_BAND_BPS 300): the shape is only placed while the pool's price is within
// 3% of where its current run of trades began. Checked before building, so the wallet is never asked to sign a placement
// that would fail (a failing transaction is what makes Phantom show its "could be malicious" warning).
export const priceBandBins = (binStep) => Math.max(1, Math.floor(300 / Math.max(1, binStep)));
export const placeableNow = (pair) => Math.abs(pair.activeId - pair.vParameters.indexReference) <= priceBandBins(pair.binStep);
export const PRICE_MOVED_MSG = "The price moved more than 3% since this pool's current run of trades began, so the shape can't be placed right now (this stops a lock being placed mid-pump). It clears on the first trade in this pool after a short quiet spell (a few minutes).";
