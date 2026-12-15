// Morph Liquidity Bond: builds transactions for the Bond program (bond/ in this repo).
// Nothing here signs for anyone. The dev signs create / top-up / extend / withdraw in their wallet;
// the keeper signs reshapes (open, add, remove, claim fees, close) on its own PC.
//
// The Bond owns the positions and the vault, so a reshape here is: remove each bond position into the
// vault, claim its fees (they go to the dev), close it, then open the shape again from the vault.
// There is no swap step: the vault can't trade, so the shape reopens with the mix it holds
// (coin above price, SOL below), which is what the Bond allows.
import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";
import BN from "bn.js";
import dlmmPkg from "./dlmm-sdk.cjs";

const { binIdToBinArrayIndex, deriveBinArray, deriveEventAuthority, LBCLMM_PROGRAM_IDS } = dlmmPkg;
export const DLMM_ID = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]); // same id on devnet
export const MEMO_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const TOKEN_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN22_ID = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
// Where the Bond program lives. Mainnet stays empty until an outside audit passes.
// The first devnet program (6PuQ…) has the bug the AI review found (audit C-01). Kept only to read it.
export const BOND_LOCK_PAUSED = { devnet: true };
export const BOND_PROGRAMS = {
  devnet: "6PuQGaJnyR68DGFKrPVqjEHRhtmzikGvL3uM9v6NyBvP",
  "mainnet-beta": process.env.MORPH_BOND_PROGRAM || "",
};
// Same numbers as the program (lib.rs)
export const ANCHOR_BAND_BPS = 1500, ANCHOR_SPEED_BPS_PER_HOUR = 2000, ANCHOR_MAX_BANK_SECS = 3600, ANCHOR_MIN_AGE = 300, MIN_LOCK_DAYS = 1, MAX_LOCK_DAYS = 3650;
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
export function decodeBond(data) {
  const d = Buffer.from(data);
  if (d.length < 258 || !d.subarray(0, 8).equals(BOND_ACCOUNT_DISC)) return null;
  const pk = (o) => new PublicKey(d.subarray(o, o + 32));
  return {
    dev: pk(8), keeper: pk(40), lbPair: pk(72), mintX: pk(104), mintY: pk(136), vaultX: pk(168), vaultY: pk(200),
    id: d.readBigUInt64LE(232), lockDays: d.readUInt16LE(240), createdAt: Number(d.readBigInt64LE(242)), unlockAt: Number(d.readBigInt64LE(250)),
    anchorBin: d.readInt32LE(258), anchorAt: Number(d.readBigInt64LE(262)),
    depositedX: d.readBigUInt64LE(270), depositedY: d.readBigUInt64LE(278), bump: d[286],
    refBin: d.length >= 299 ? d.readInt32LE(287) : d.readInt32LE(258), movedAt: d.length >= 299 ? Number(d.readBigInt64LE(291)) : Number(d.readBigInt64LE(262)),
  };
}
export async function readBond(conn, program, bond) {
  const a = await conn.getAccountInfo(new PublicKey(bond));
  if (!a || a.owner.toBase58() !== new PublicKey(program).toBase58()) throw new Error("not a Morph Liquidity Bond");
  const b = decodeBond(a.data);
  if (!b) throw new Error("not a Morph Liquidity Bond");
  return { address: new PublicKey(bond), program: new PublicKey(program), ...b };
}

// The program's price fence, computed the same way, so the keeper never removes liquidity it can't put back.
/** One anchor step: follows the active bin at ANCHOR_SPEED_BPS_PER_HOUR, at most an hour banked. */
export function nextAnchor(anchor, anchorAt, active, binStep, now) {
  const start = Math.max(anchorAt, now - ANCHOR_MAX_BANK_SECS);
  const elapsed = Math.max(0, now - start), bs = Math.max(1, binStep);
  const step = Math.floor(Math.floor((ANCHOR_SPEED_BPS_PER_HOUR * elapsed) / 3600) / bs);
  const gap = active - anchor;
  if (Math.abs(gap) <= step) return { anchor: active, at: now };
  const moved = Math.max(-step, Math.min(step, gap));
  const cost = Math.ceil((Math.abs(moved) * bs * 3600) / ANCHOR_SPEED_BPS_PER_HOUR);
  return { anchor: anchor + moved, at: Math.min(now, start + cost) };
}
/** Bond::follow: the anchor moves at most once per ANCHOR_MIN_AGE seconds. */
export function follow(b, active, binStep, now) {
  const s = { anchorBin: b.anchorBin, anchorAt: b.anchorAt, refBin: b.refBin ?? b.anchorBin, movedAt: b.movedAt ?? b.anchorAt };
  if (now - s.movedAt < ANCHOR_MIN_AGE) return s;
  const n = nextAnchor(s.anchorBin, s.anchorAt, active, binStep, now);
  if (n.anchor !== s.anchorBin) { s.refBin = s.anchorBin; s.anchorBin = n.anchor; s.movedAt = now; }
  s.anchorAt = n.at;
  return s;
}
/** Bond::reference: the anchor as it stood at least ANCHOR_MIN_AGE seconds ago. */
export const reference = (s, now) => (now - s.movedAt >= ANCHOR_MIN_AGE ? s.anchorBin : s.refBin);
/** Can liquidity be added right now, and which side? (SOL only at or below the reference, coin only at or above.) */
export function fenceOk(bond, active, binStep, now = Math.floor(Date.now() / 1000)) {
  const s = follow(bond, active, binStep, now), ref = reference(s, now);
  const band = Math.max(1, Math.floor(ANCHOR_BAND_BPS / Math.max(1, binStep)));
  const ok = Math.abs(active - ref) <= band;
  return { ok, anchor: s.anchorBin, reference: ref, band, gap: active - ref, allowX: ok && active >= ref, allowY: ok && active <= ref, moves: s.anchorBin !== bond.anchorBin };
}


// ---------------------------------------------------------------- instructions
const m = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(pubkey), isWritable, isSigner });
const ix = (program, keys, data) => new TransactionInstruction({ programId: new PublicKey(program), keys, data });

export function createBondIx({ program, dev, keeper, lbPair, mintX, mintY, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, id, lockDays, amountX, amountY }) {
  if (!(Number.isInteger(lockDays) && lockDays >= MIN_LOCK_DAYS && lockDays <= MAX_LOCK_DAYS)) throw new Error(`lock must be ${MIN_LOCK_DAYS} to ${MAX_LOCK_DAYS} days`);
  const bond = bondPda(program, lbPair, dev, id);
  return {
    bond,
    ix: ix(program, [
      m(dev, true, true), m(lbPair), m(bond, true), m(mintX), m(mintY),
      m(vaultPda(program, bond, mintX), true), m(vaultPda(program, bond, mintY), true),
      m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram), m(SystemProgram.programId),
    ], Buffer.concat([ixDisc("create_bond"), u64(id), u16(lockDays), new PublicKey(keeper).toBuffer(), u64(amountX), u64(amountY)])),
  };
}

export function topUpIx({ b, dev, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, amountX, amountY }) {
  return ix(b.program, [m(dev, false, true), m(b.address, true), m(b.mintX), m(b.mintY), m(b.vaultX, true), m(b.vaultY, true), m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram)],
    Buffer.concat([ixDisc("top_up"), u64(amountX), u64(amountY)]));
}

export function extendLockIx({ b, dev, lockDays }) {
  return ix(b.program, [m(dev, false, true), m(b.address, true)], Buffer.concat([ixDisc("extend_lock"), u16(lockDays)]));
}

export function openPositionIx({ b, operator, position, lowerBinId, width }) {
  return ix(b.program, [m(operator, true, true), m(b.address), m(position, true, true), m(b.lbPair), m(DLMM_ID), m(eventAuthority()), m(SystemProgram.programId), m(SYSVAR_RENT_PUBKEY)],
    Buffer.concat([ixDisc("open_position"), i32(lowerBinId), i32(width)]));
}

function liquidityKeys({ b, pair, operator, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }) {
  return [
    m(operator, false, true), m(b.address, true), m(position, true), m(b.lbPair, true),
    bitmapExt ? m(bitmapExt, true) : m(b.program), // anchor: the program id means "no extension"
    m(b.vaultX, true), m(b.vaultY, true), m(pair.reserveX, true), m(pair.reserveY, true), m(b.mintX), m(b.mintY),
    m(tokenXProgram), m(tokenYProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID),
    ...binArraysFor(b.lbPair, lo, hi).map((k) => m(k, true)),
  ];
}

export function addLiquidityIx({ b, pair, operator, position, lo, hi, amountX, amountY, activeId, maxSlippage = 3, bitmapExt = null, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  return ix(b.program, liquidityKeys({ b, pair, operator, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }),
    Buffer.concat([ixDisc("add_liquidity"), encodeLiquidity({ amountX, amountY, activeId, maxSlippage, minBinId: lo, maxBinId: hi })]));
}

export function removeLiquidityIx({ b, pair, operator, position, lo, hi, bps = 10000, bitmapExt = null, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  return ix(b.program, liquidityKeys({ b, pair, operator, position, bitmapExt, tokenXProgram, tokenYProgram, lo, hi }),
    Buffer.concat([ixDisc("remove_liquidity"), i32(lo), i32(hi), u16(bps)]));
}

export function claimFeesIx({ b, pair, operator, position, lo, hi, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID }) {
  return ix(b.program, [
    m(operator, false, true), m(b.address), m(position, true), m(b.lbPair, true), m(pair.reserveX, true), m(pair.reserveY, true),
    m(devX, true), m(devY, true), m(b.mintX), m(b.mintY), m(tokenXProgram), m(tokenYProgram), m(MEMO_ID), m(eventAuthority()), m(DLMM_ID),
    ...binArraysFor(b.lbPair, lo, hi).map((k) => m(k, true)),
  ], Buffer.concat([ixDisc("claim_fees"), i32(lo), i32(hi)]));
}

export function pokeAnchorIx({ b, operator }) {
  return ix(b.program, [m(operator, true), m(b.address, true), m(b.lbPair)], ixDisc("poke_anchor"));
}
export function closePositionIx({ b, operator, position }) {
  return ix(b.program, [m(operator, true, true), m(b.address), m(position, true), m(eventAuthority()), m(DLMM_ID)], ixDisc("close_position"));
}

export function withdrawIx({ b, dev, devX, devY, tokenXProgram = TOKEN_ID, tokenYProgram = TOKEN_ID, amountX, amountY }) {
  return ix(b.program, [m(dev, false, true), m(b.address), m(b.mintX), m(b.mintY), m(b.vaultX, true), m(b.vaultY, true), m(devX, true), m(devY, true), m(tokenXProgram), m(tokenYProgram)],
    Buffer.concat([ixDisc("withdraw"), u64(amountX), u64(amountY)]));
}

// ---------------------------------------------------------------- the keeper's reshape
const cu = (units) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 })];
const big = (v) => BigInt(v?.toString?.() ?? v ?? 0);

/**
 * Reshape a bond's liquidity onto `legs` (or, with legs = [], just pull it all back into the vault) (the same leg format as buildRebalance) around `centerBinId`
 * (default: the active bin). Returns unsigned transactions in send order; new position keys have signed.
 * The operator (keeper or dev) pays fees and position rent; nothing can leave the vault but into the pool.
 */
export async function buildBondReshape({ conn, dlmm, b, operator, legs, centerBinId = null, keep = 0.99, devX, devY }) {
  operator = new PublicKey(operator);
  await dlmm.refetchStates();
  const pair = dlmm.lbPair, active = pair.activeId, binStep = pair.binStep;
  // removing is never fenced; only putting liquidity back is (legs = [] just unwinds into the vault)
  const fence = fenceOk(b, active, binStep);
  const tx = (ixs, units = 400_000) => { const t = new Transaction(); t.add(...cu(units), ...ixs); return t; };
  const stamp = (list) => getLatest().then(({ blockhash, lastValidBlockHeight }) => { list.forEach((t) => { t.feePayer = operator; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; }); return list; });
  const getLatest = () => conn.getLatestBlockhash("confirmed");
  // Reshaping takes everything out first. Only do it when both sides can go back in; otherwise
  // just let the anchor follow the price (a cheap poke) and wait.
  if (legs.length && !(fence.allowX && fence.allowY)) {
    const why = !fence.ok
      ? `price is ${fence.gap} bins from the Bond's reference price (band ${fence.band})`
      : `price is ${fence.gap > 0 ? "above" : "below"} the Bond's reference price, so only one side could go back in`;
    const txs = fence.moves ? await stamp([tx([pokeAnchorIx({ b, operator })], 50_000)]) : [];
    return { skipped: `${why}; waiting for the reference to catch up (it follows at most 20% an hour, checked against where it stood 5 minutes earlier)`, fence, txs, kinds: txs.map(() => "poke") };
  }
  const txs = [], kinds = [], signers = [];
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  const tokenXProgram = dlmm.tokenX.owner ?? TOKEN_ID, tokenYProgram = dlmm.tokenY.owner ?? TOKEN_ID;
  const bitmapExt = dlmm.binArrayBitmapExtension?.publicKey ?? null;

  // 1) everything back into the vault, fees to the dev, old positions closed
  const { userPositions } = await dlmm.getPositionsByUserAndLbPair(b.address);
  let X = 0n, Y = 0n;
  for (const p of userPositions) {
    const d = p.positionData, lo = d.lowerBinId, hi = d.upperBinId;
    const hasLiq = big(d.totalXAmount) > 0n || big(d.totalYAmount) > 0n, hasFee = big(d.feeX) > 0n || big(d.feeY) > 0n;
    X += big(d.totalXAmount); Y += big(d.totalYAmount);
    const ixs = [];
    if (hasLiq) ixs.push(removeLiquidityIx({ b, pair, operator, position: p.publicKey, lo, hi, bitmapExt, tokenXProgram, tokenYProgram }));
    if (hasFee && devX && devY) ixs.push(claimFeesIx({ b, pair, operator, position: p.publicKey, lo, hi, devX, devY, tokenXProgram, tokenYProgram }));
    if (ixs.length) { txs.push(tx(ixs, 600_000)); kinds.push("withdraw"); signers.push(null); }
    txs.push(tx([closePositionIx({ b, operator, position: p.publicKey })], 100_000)); kinds.push("close"); signers.push(null);
  }
  const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
  X += big(vx.value.amount); Y += big(vy.value.amount);

  // 2) the shape again, from the vault: coin only at or above price, SOL only at or below
  const centre = Number.isInteger(centerBinId) ? centerBinId : active;
  const xs = legs.reduce((s, l) => s + (centre + l.toOffset >= active ? l.xValueShare : 0), 0);
  const ys = legs.reduce((s, l) => s + (centre + l.fromOffset <= active ? l.yValueShare : 0), 0);
  const useX = (X * BigInt(Math.round(keep * 10000))) / 10000n, useY = (Y * BigInt(Math.round(keep * 10000))) / 10000n;
  const need = new Set();
  const opened = [];
  for (const l of legs) {
    const lo = centre + l.fromOffset, hi = centre + l.toOffset, width = hi - lo + 1;
    if (width < 1 || width > 70) throw new Error(`leg ${lo}..${hi} is wider than one position (70 bins)`);
    const ax = hi < active || xs <= 0 ? 0n : (useX * BigInt(Math.round((l.xValueShare / xs) * 1e6))) / 1_000_000n;
    const ay = lo > active || ys <= 0 ? 0n : (useY * BigInt(Math.round((l.yValueShare / ys) * 1e6))) / 1_000_000n;
    if (ax <= 0n && ay <= 0n) continue;
    for (const k of binArraysFor(b.lbPair, lo, hi)) need.add(k.toBase58());
    const position = Keypair.generate();
    txs.push(tx([
      openPositionIx({ b, operator, position: position.publicKey, lowerBinId: lo, width }),
      addLiquidityIx({ b, pair, operator, position: position.publicKey, lo, hi, amountX: ax, amountY: ay, activeId: active, bitmapExt, tokenXProgram, tokenYProgram }),
    ], 600_000));
    kinds.push("open"); signers.push(position);
    opened.push({ position: position.publicKey.toBase58(), fromBinId: lo, toBinId: hi, amountX: Number(ax) / 10 ** decX, amountY: Number(ay) / 10 ** decY });
  }
  // bin arrays the new shape needs that don't exist yet (permissionless; the operator pays their rent)
  const missing = [];
  const keys = [...need].map((k) => new PublicKey(k));
  const infos = keys.length ? await conn.getMultipleAccountsInfo(keys) : [];
  infos.forEach((a, i) => { if (!a) missing.push(keys[i]); });
  if (missing.length) {
    const idx = [];
    for (const l of legs) {
      const a = binIdToBinArrayIndex(new BN(centre + l.fromOffset)).toNumber(), z = binIdToBinArrayIndex(new BN(centre + l.toOffset)).toNumber();
      for (let i = a; i <= z; i++) if (missing.some((k) => k.equals(deriveBinArray(b.lbPair, new BN(i), DLMM_ID)[0])) && !idx.includes(i)) idx.push(i);
    }
    const init = await dlmm.initializeBinArrays(idx.map((i) => new BN(i)), operator);
    const at = kinds.indexOf("open");
    txs.splice(at < 0 ? txs.length : at, 0, tx(init, 200_000)); kinds.splice(at < 0 ? kinds.length : at, 0, "bin-arrays"); signers.splice(at < 0 ? signers.length : at, 0, null);
  }

  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  txs.forEach((t, i) => { t.feePayer = operator; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight; if (signers[i]) t.partialSign(signers[i]); });
  return { txs, kinds, opened, activeBinId: active, fence, vault: { x: Number(X) / 10 ** decX, y: Number(Y) / 10 ** decY } };
}
