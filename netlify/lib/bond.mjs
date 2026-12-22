// Morph Liquidity Bond (simple lock): builds transactions for the Bond program (bond/ in this repo).
// Nothing here signs for anyone except the throwaway keys of brand-new position accounts, and not even those
// when the browser makes them (positionKeys): then the wallet signs first and the browser adds their signatures.
// The dev signs everything in their wallet: create, place the shape, seal, extend, and after unlock
// unwind and withdraw. Claiming fees can be sent by anyone; the fees only ever go to the dev.
//
// A bond's shape: SOL in bins under the price, the coin in bins over it, never the active bin itself
// (the program refuses that). Once sealed, nothing can be added or removed until the unlock date.
import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "./dlmm-sdk.cjs";
import { HttpError, oneComputeBudget, snapLimitUp } from "./dlmm.mjs";
import { fitCompute } from "./rebalance.mjs";

const { binIdToBinArrayIndex, deriveBinArray, deriveEventAuthority, LBCLMM_PROGRAM_IDS } = dlmmPkg;
export const DLMM_ID = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]); // same id on devnet
export const MEMO_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const TOKEN_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN22_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
// Where the simple-lock Bond program lives (filled in when it's deployed). The first devnet program
// (6PuQ…, the old reshaping design) had the bug the AI review found and is retired.
export const RETIRED_PROGRAMS = ["6PuQGaJnyR68DGFKrPVqjEHRhtmzikGvL3uM9v6NyBvP"];
export const BOND_PROGRAMS = {
  devnet: process.env.MORPH_BOND_PROGRAM_DEVNET || "",
  "mainnet-beta": process.env.MORPH_BOND_PROGRAM || "J1wYTPe4CkK2QDzFS9wRWaviXW2bpyTotMx8NpuAkyz8", // deployed immutable (bond/mainnet.json)
};
export const MIN_LOCK_DAYS = 1, MAX_LOCK_DAYS = 3650;
/** Same as the program: the dev can place liquidity only this long after creating the bond. */
export const PLACE_WINDOW_SECS = 3600;
/** Bins left empty on each side of the price when the shape is placed, so a small move before the
 *  transaction lands doesn't make the add touch the active bin (which the program refuses). */
export const SHAPE_GAP = 2;
const SPOT_IMBALANCED = 6; // on-chain StrategyType index

const sha = (s) => createHash("sha256").update(s).digest();
export const ixDisc = (name) => sha(`global:${name}`).subarray(0, 8);
export const BOND_ACCOUNT_DISC = sha("account:Bond").subarray(0, 8);

// ---------------------------------------------------------------- encoding (borsh)
const u8 = (v) => Buffer.from([v & 255]);
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v.toString())); return b; };

/** LiquidityParameterByStrategy for the Bond's add_liquidity (spot, any mix). */
export function encodeLiquidity({ amountX, amountY, activeId, maxSlippage = 3, minBinId, maxBinId }) {
  return Buffer.concat([u64(amountX), u64(amountY), i32(activeId), i32(maxSlippage), i32(minBinId), i32(maxBinId), u8(SPOT_IMBALANCED), Buffer.alloc(64)]);
}

// ---------------------------------------------------------------- addresses
export function bondPda(program, lbPair, dev, id) {
  return PublicKey.findProgramAddressSync([Buffer.from("bond"), new PublicKey(lbPair).toBuffer(), new PublicKey(dev).toBuffer(), u64(id)], new PublicKey(program))[0];
}
export function vaultPda(program, bond, mint) {
  return PublicKey.findProgramAddressSync([Buffer.from("vault"), new PublicKey(bond).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(program))[0];
}
export const eventAuthority = () => deriveEventAuthority(DLMM_ID)[0];
export function binArraysFor(lbPair, lo, hi) {
  const a = binIdToBinArrayIndex(new BN(lo)).toNumber(), b = binIdToBinArrayIndex(new BN(hi)).toNumber();
  const out = [];
  for (let i = a; i <= b; i++) out.push(deriveBinArray(new PublicKey(lbPair), new BN(i), DLMM_ID)[0]);
  return out;
}

// ---------------------------------------------------------------- reading a bond
export const BOND_ACCOUNT_SIZE = 308;
export function decodeBond(data) {
  const d = Buffer.from(data);
  if (d.length < 244 || !d.subarray(0, 8).equals(BOND_ACCOUNT_DISC)) return null;
  const pk = (o) => new PublicKey(d.subarray(o, o + 32));
  return {
    dev: pk(8), lbPair: pk(40), mintX: pk(72), mintY: pk(104), vaultX: pk(136), vaultY: pk(168),
    id: d.readBigUInt64LE(200), lockDays: d.readUInt16LE(208), createdAt: Number(d.readBigInt64LE(210)), unlockAt: Number(d.readBigInt64LE(218)),
    sealed: d[226] === 1 || Date.now() / 1000 >= Number(d.readBigInt64LE(210)) + PLACE_WINDOW_SECS, sealedFlag: d[226] === 1, depositedX: d.readBigUInt64LE(227), depositedY: d.readBigUInt64LE(235), bump: d[243],
  };
}
export async function readBond(conn, program, bond) {
  const a = await conn.getAccountInfo(new PublicKey(bond));
  if (!a || a.owner.toBase58() !== new PublicKey(program).toBase58()) throw new Error("not a Morph Liquidity Bond");
  const b = decodeBond(a.data);
  if (!b) throw new Error("not a Morph Liquidity Bond");
  return { address: new PublicKey(bond), program: new PublicKey(program), ...b };
}

/** How deep each side of the shape goes, in bins: about 25% of price, at most one position (69 bins). */
export function shapeDepth(binStep, depthPct = 25) {
  const pct = Math.min(90, Math.max(2, Number(depthPct) || 25));
  const bins = Math.ceil(Math.log(1 + pct / 100) / Math.log(1 + Math.max(1, binStep) / 10_000));
  return Math.min(69 - SHAPE_GAP, Math.max(3, bins));
}
/** The bins each side goes into. SOL strictly under the price, coin strictly over it. */
export function shapeRanges(active, binStep, depthPct) {
  const d = shapeDepth(binStep, depthPct);
  return {
    y: { lo: active - SHAPE_GAP - d, hi: active - SHAPE_GAP - 1 },
    x: { lo: active + SHAPE_GAP + 1, hi: active + SHAPE_GAP + d },
  };
}

// ---------------------------------------------------------------- instructions
const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(pubkey), isWritable, isSigner });
const ix = (program, keys, data) => new TransactionInstruction({ programId: new PublicKey(program), keys, data });

export function createBondIx({ program, dev, lbPair, mintX, mintY, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, id, lockDays, amountX, amountY }) {
  if (!(Number.isInteger(lockDays) && lockDays >= MIN_LOCK_DAYS && lockDays <= MAX_LOCK_DAYS)) throw new Error(`lock must be ${MIN_LOCK_DAYS} to ${MAX_LOCK_DAYS} days`);
  const bond = bondPda(program, lbPair, dev, id);
  return {
    bond,
    ix: ix(program, [
      m(dev, true, true), m(lbPair), m(bond, true), m(mintX), m(mintY),
      m(vaultPda(program, bond, mintX), true), m(vaultPda(program, bond, mintY), true),
      m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram), m(SystemProgram.programId),
    ], Buffer.concat([ixDisc("create_bond"), u64(id), u16(lockDays), u64(amountX), u64(amountY)])),
  };
}
export function extendLockIx({ b, dev, lockDays }) {
  return ix(b.program, [m(dev, false, true), m(b.address, true)], Buffer.concat([ixDisc("extend_lock"), u16(lockDays)]));
}
export function sealIx({ b, dev }) {
  return ix(b.program, [m(dev, false, true), m(b.address, true)], ixDisc("seal"));
}
export function openPositionIx({ b, dev, position, lowerBinId, width }) {
  return ix(b.program, [m(dev, true, true), m(b.address), m(position, true, true), m(b.lbPair), m(DLMM_ID), m(eventAuthority()), m(SystemProgram.programId), m(SYSVAR_RENT_PUBKEY)],
    Buffer.concat([ixDisc("open_position"), i32(lowerBinId), i32(width)]));
}
function liquidityKeys({ b, pair, dev, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }) {
  return [
    m(dev, false, true), m(b.address), m(position, true), m(b.lbPair, true),
    bitmapExt ? m(bitmapExt, true) : m(b.program), // anchor: this program's id means "no extension"
    m(b.vaultX, true), m(b.vaultY, true), m(pair.reserveX, true), m(pair.reserveY, true), m(b.mintX), m(b.mintY),
    m(tokenXProgram), m(tokenYProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID),
    ...binArraysFor(b.lbPair, lo, hi).map((k) => m(k, true)),
  ];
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
export function closePositionIx({ b, dev, position }) {
  return ix(b.program, [m(dev, true, true), m(b.address), m(position, true), m(eventAuthority()), m(DLMM_ID)], ixDisc("close_position"));
}
export function withdrawIx({ b, dev, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, amountX, amountY }) {
  return ix(b.program, [m(dev, false, true), m(b.address), m(b.mintX), m(b.mintY), m(b.vaultX, true), m(b.vaultY, true), m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram)],
    Buffer.concat([ixDisc("withdraw"), u64(amountX), u64(amountY)]));
}

// ---------------------------------------------------------------- building whole steps
// The Evolving Lock (lock.mjs) places, unwinds and claims the same way with its own instructions.
const BOND_API = { openPositionIx, addLiquidityIx, sealIx, removeLiquidityIx, claimFeesIx, closePositionIx };
const cu = (units) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 200_000 })];
const big = (v) => BigInt(v?.toString?.() ?? v ?? 0);
// ours go first, so if `ixs` brings its own compute limit or price (SDK instructions do), ours is the one kept
const newTx = (ixs, units) => { const t = new Transaction(); t.add(...cu(units), ...ixs); return oneComputeBudget(t); };
const CB_ID = ComputeBudgetProgram.programId;
// what one initialize_bin_array may need when the transaction can't be test-run first (generous; the test-run lowers it)
const BIN_ARRAY_CU = 250_000, MAX_CU = 1_400_000;

/**
 * Place a bond's shape from what is (or will be) in its vault, then seal it.
 * `b` is a bond object (address, program, lbPair, mints, vaults). amountX/amountY: what to place.
 * Returns unsigned transactions in send order.
 * positionKeys (optional): public keys (base58) for the new positions, one per leg in order (SOL leg first, then
 * coin), made in the browser. Then nothing is signed here: the wallet signs first (Phantom flags transactions that
 * arrive already signed by another key) and the browser adds the position keys' signatures after it. Extra keys
 * (a leg with nothing to place) are ignored. Without them (keeper, tests) fresh keys are made here and have
 * already signed.
 */
export async function buildShape({ conn, dlmm, b, dev, amountX, amountY, depthPct = 25, seal = true, positionKeys = null, api = BOND_API }) {
  dev = new PublicKey(dev);
  const given = positionKeys == null ? null : asPositionKeys(positionKeys, dev);
  await dlmm.refetchStates();
  const pair = dlmm.lbPair, active = pair.activeId, binStep = pair.binStep;
  const tokenXProgram = dlmm.tokenX.owner ?? TOKEN_ID, tokenYProgram = dlmm.tokenY.owner ?? TOKEN_ID;
  const bitmapExt = dlmm.binArrayBitmapExtension?.publicKey ?? null;
  const r = shapeRanges(active, binStep, depthPct);
  const txs = [], kinds = [], signers = [], placed = [];
  const legs = [];
  if (big(amountY) > 0n) legs.push({ side: "y", ...r.y, amountX: 0n, amountY: big(amountY) });
  if (big(amountX) > 0n) legs.push({ side: "x", ...r.x, amountX: big(amountX), amountY: 0n });
  // bin arrays the shape needs that don't exist yet (permissionless; the dev pays their rent)
  const idx = new Set();
  for (const l of legs) for (let i = binIdToBinArrayIndex(new BN(l.lo)).toNumber(); i <= binIdToBinArrayIndex(new BN(l.hi)).toNumber(); i++) idx.add(i);
  const keys = [...idx].map((i) => deriveBinArray(b.lbPair, new BN(i), DLMM_ID)[0]);
  const infos = keys.length ? await conn.getMultipleAccountsInfo(keys) : [];
  const missing = [...idx].filter((_, k) => !infos[k]);
  // The SDK puts its own compute limit first in what it returns; drop it and set one sized for the arrays here
  // (two limits in one transaction is DuplicateInstruction: the bond could never place its shape). A test-run below sets the real limit.
  if (missing.length) {
    const inits = (await dlmm.initializeBinArrays(missing.map((i) => new BN(i)), dev)).filter((i) => !i.programId.equals(CB_ID));
    if (inits.length) { txs.push(newTx(inits, Math.min(MAX_CU, snapLimitUp(BIN_ARRAY_CU * inits.length)))); kinds.push("bin-arrays"); signers.push(null); }
  }
  if (given && given.length < legs.length) throw new HttpError(400, `need ${legs.length} position key${legs.length === 1 ? "" : "s"} (one per side placed), got ${given.length}`);
  for (const [k, l] of legs.entries()) {
    const kp = given ? null : Keypair.generate();
    const position = given ? given[k] : kp.publicKey;
    txs.push(newTx([
      api.openPositionIx({ b, dev, position, lowerBinId: l.lo, width: l.hi - l.lo + 1 }),
      api.addLiquidityIx({ b, pair, dev, position, lo: l.lo, hi: l.hi, amountX: l.amountX, amountY: l.amountY, activeId: active, bitmapExt, tokenXProgram, tokenYProgram }),
    ], 900_000));
    kinds.push(l.side === "y" ? "place-sol" : "place-coin"); signers.push(kp);
    placed.push({ side: l.side, position: position.toBase58(), fromBinId: l.lo, toBinId: l.hi });
  }
  if (seal) { txs.push(newTx([api.sealIx({ b, dev })], 50_000)); kinds.push("seal"); signers.push(null); }
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  txs.forEach((t) => { t.feePayer = dev; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; });
  // the bin-array transaction can be test-run now (it needs nothing earlier in the batch): its limit is what it used +15%.
  // If the test-run fails it keeps the per-array limit above. Before any signing: signatures cover the limit.
  if (kinds[0] === "bin-arrays") await fitCompute(conn, txs[0], MAX_CU);
  txs.forEach((t, i) => { if (signers[i]) t.partialSign(signers[i]); }); // only keys made here (no positionKeys)
  return { txs, kinds, placed, activeBinId: active };
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Browser-made position keys: base58 public keys, at most one per side (2), all different, none the dev. */
export function asPositionKeys(keys, dev) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 2) throw new HttpError(400, "positionKeys: one or two position public keys");
  const out = keys.map((k) => {
    if (k instanceof PublicKey) return k;
    if (typeof k !== "string" || !B58.test(k)) throw new HttpError(400, "invalid position key");
    try { return new PublicKey(k); } catch { throw new HttpError(400, "invalid position key"); }
  });
  if (new Set(out.map((k) => k.toBase58())).size !== out.length) throw new HttpError(400, "position keys must all be different");
  if (dev && out.some((k) => k.equals(new PublicKey(dev)))) throw new HttpError(400, "a position key can't be the dev wallet");
  return out;
}

const hasLiquidity = (p) => Number(p.positionData.totalXAmount) > 0 || Number(p.positionData.totalYAmount) > 0;
/** Withdraw only moves the vault: refuse it while the pool still holds liquidity or unclaimed fees. */
export async function mustBeUnwound(dlmm, owner) {
  const { userPositions } = await dlmm.getPositionsByUserAndLbPair(new PublicKey(owner));
  const left = userPositions.filter((p) => hasLiquidity(p) || Number(p.positionData.feeX) > 0 || Number(p.positionData.feeY) > 0);
  if (left.length) throw new HttpError(400, `Nothing was withdrawn: ${left.length} position${left.length === 1 ? " still has" : "s still have"} liquidity or fees in the pool. Press "Pull everything into the vault" first, then Withdraw.`);
}
/** The token programs of a bond's (or lock's) two coins, read from the mints: works when the pool itself can't be read. */
export async function tokenPrograms(conn, b) {
  const mints = await conn.getMultipleAccountsInfo([b.mintX, b.mintY]);
  if (mints.some((a) => !a)) throw new HttpError(502, "couldn't read the coin's mint right now; try again in a moment");
  return mints.map((a) => a.owner);
}
/** Fees go to the dev's own token accounts, which must exist; the wrapped-SOL one is often closed (unwrapping closes it). */
const devAccountIxs = ({ b, payer, devX, devY, tokenXProgram, tokenYProgram }) => [
  createAssociatedTokenAccountIdempotentInstruction(payer, devX, b.dev, b.mintX, tokenXProgram),
  createAssociatedTokenAccountIdempotentInstruction(payer, devY, b.dev, b.mintY, tokenYProgram),
];

/** After unlock: every bond position back into the vault (fees to the dev), then closed. All the removes come before any
 *  close, so a position that can't close never holds up another's liquidity. positions[i]: the position txs[i] is about. */
export async function buildUnwind({ conn, dlmm, b, dev, devX, devY, api = BOND_API }) {
  dev = new PublicKey(dev);
  await dlmm.refetchStates();
  const pair = dlmm.lbPair;
  const tokenXProgram = dlmm.tokenX.owner ?? TOKEN_ID, tokenYProgram = dlmm.tokenY.owner ?? TOKEN_ID;
  const bitmapExt = dlmm.binArrayBitmapExtension?.publicKey ?? null;
  const { userPositions } = await dlmm.getPositionsByUserAndLbPair(b.address);
  const txs = [], kinds = [], positions = [];
  const add = (p, kind, tx) => { txs.push(tx); kinds.push(kind); positions.push(p.publicKey.toBase58()); };
  for (const p of userPositions) {
    const d = p.positionData, lo = d.lowerBinId, hi = d.upperBinId;
    const ixs = devAccountIxs({ b, payer: dev, devX, devY, tokenXProgram, tokenYProgram });
    if (hasLiquidity(p)) ixs.push(api.removeLiquidityIx({ b, pair, dev, position: p.publicKey, lo, hi, bitmapExt, tokenXProgram, tokenYProgram }));
    ixs.push(api.claimFeesIx({ b, pair, position: p.publicKey, lo, hi, devX, devY, tokenXProgram, tokenYProgram }));
    add(p, "remove", newTx(ixs, 700_000));
  }
  for (const p of userPositions) add(p, "close", newTx([api.closePositionIx({ b, dev, position: p.publicKey })], 100_000));
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  txs.forEach((t) => { t.feePayer = dev; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; });
  return { txs, kinds, positions };
}

/** Claim fees on every bond position; anyone can send these (payer pays the fee), fees go to the dev. */
export async function buildClaim({ conn, dlmm, b, payer, devX, devY, api = BOND_API }) {
  payer = new PublicKey(payer);
  await dlmm.refetchStates();
  const pair = dlmm.lbPair;
  const tokenXProgram = dlmm.tokenX.owner ?? TOKEN_ID, tokenYProgram = dlmm.tokenY.owner ?? TOKEN_ID;
  const { userPositions } = await dlmm.getPositionsByUserAndLbPair(b.address);
  const txs = userPositions.map((p) => newTx([...devAccountIxs({ b, payer, devX, devY, tokenXProgram, tokenYProgram }), api.claimFeesIx({ b, pair, position: p.publicKey, lo: p.positionData.lowerBinId, hi: p.positionData.upperBinId, devX, devY, tokenXProgram, tokenYProgram })], 400_000));
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  txs.forEach((t) => { t.feePayer = payer; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; });
  return { txs, kinds: txs.map(() => "claim") };
}
