// POST /api/bond — Morph Liquidity Bond transactions, built unsigned for whoever must sign them.
//   { action: "read",    cluster, bond }                                   -> the bond, its positions, vault, price fence
//   { action: "create",  cluster, dev, pool, keeper, lockDays, coin, sol, id? } -> tx for the dev's wallet
//   { action: "reshape", cluster, bond, operator, legs, centerBinId? }     -> txs for the keeper (or dev) to sign
//   { action: "extend",  cluster, bond, dev, lockDays }                    -> tx for the dev's wallet
//   { action: "unwind",  cluster, bond, operator }                         -> txs: every position back into the vault (keeper or dev)
//   { action: "withdraw",cluster, bond, dev }                              -> tx for the dev's wallet (works only after unlock; unwind first)
// cluster: "devnet" or "mainnet-beta". The Bond is not on mainnet until an outside audit passes.
import { Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { connection, DLMM, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";
import * as B from "../lib/bond.mjs";

const b64 = (t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");

async function clusterOf(name) {
  const cluster = name === "devnet" ? "devnet" : "mainnet-beta";
  const program = B.BOND_PROGRAMS[cluster];
  if (!program) throw new HttpError(400, "The Liquidity Bond isn't on mainnet yet: it goes there only after an outside audit passes. Try it on devnet.");
  const conn = cluster === "devnet" ? new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed") : await connection();
  return { cluster, conn, program: new PublicKey(program) };
}
const pool = async (conn, cluster, key) => {
  try { return await DLMM.create(conn, key, { cluster }); } catch { throw new HttpError(404, "not a Meteora DLMM pool on " + cluster); }
};
async function finish(conn, payer, ixs) {
  const t = new Transaction().add(...ixs);
  withPriority(t);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  t.feePayer = payer; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight;
  return b64(t);
}
const ownerTokenAccount = (owner, mint, programId) => getAssociatedTokenAddressSync(mint, owner, true, programId);

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const q = await req.json().catch(() => null);
  if (!q) throw new HttpError(400, "bad json");
  const { cluster, conn, program } = await clusterOf(q.cluster);

  if (q.action === "create") {
    if (B.BOND_LOCK_PAUSED[cluster]) throw new HttpError(409, "Locking is paused: the AI review found a critical bug in the first devnet Bond program. The fixed version goes to devnet next.");
    const dev = pubkey(q.dev, "dev wallet"), poolKey = pubkey(q.pool, "pool"), keeper = pubkey(q.keeper || q.dev, "keeper");
    const lockDays = Number(q.lockDays);
    if (!(Number.isInteger(lockDays) && lockDays >= B.MIN_LOCK_DAYS && lockDays <= B.MAX_LOCK_DAYS)) throw new HttpError(400, `lock must be a whole number of days from ${B.MIN_LOCK_DAYS} to ${B.MAX_LOCK_DAYS}`);
    const dlmm = await pool(conn, cluster, poolKey);
    const mintX = dlmm.tokenX.publicKey, mintY = dlmm.tokenY.publicKey, px = dlmm.tokenX.owner, py = dlmm.tokenY.owner;
    const solIsX = mintX.equals(NATIVE_MINT), solIsY = mintY.equals(NATIVE_MINT);
    if (!solIsX && !solIsY) throw new HttpError(400, "Bonds are for coin/SOL pools");
    const coin = Number(q.coin) || 0, sol = Number(q.sol) || 0;
    if (!(coin >= 0 && sol >= 0 && coin + sol > 0)) throw new HttpError(400, "lock some coin, some SOL, or both");
    const units = (v, d) => BigInt(Math.floor(v * 10 ** d));
    const amountX = units(solIsX ? sol : coin, dlmm.tokenX.mint.decimals), amountY = units(solIsY ? sol : coin, dlmm.tokenY.mint.decimals);
    const devX = ownerTokenAccount(dev, mintX, px), devY = ownerTokenAccount(dev, mintY, py);
    const id = q.id != null ? BigInt(q.id) : BigInt(Date.now());
    const ixs = [
      createAssociatedTokenAccountIdempotentInstruction(dev, devX, dev, mintX, px),
      createAssociatedTokenAccountIdempotentInstruction(dev, devY, dev, mintY, py),
    ];
    // SOL is locked as wrapped SOL: wrap exactly what goes in
    const wsol = solIsX ? devX : devY, lamports = solIsX ? amountX : amountY;
    if (lamports > 0n) ixs.push(SystemProgram.transfer({ fromPubkey: dev, toPubkey: wsol, lamports }), createSyncNativeInstruction(wsol));
    const { bond, ix } = B.createBondIx({ program, dev, keeper, lbPair: poolKey, mintX, mintY, devX, devY, tokenXProgram: px, tokenYProgram: py, id, lockDays, amountX, amountY });
    ixs.push(ix);
    return { cluster, bond: bond.toBase58(), id: id.toString(), unlocksAt: Date.now() + lockDays * 86_400_000, tx: await finish(conn, dev, ixs) };
  }

  const bondKey = pubkey(q.bond, "bond");
  const b = await B.readBond(conn, program, bondKey).catch((e) => { throw new HttpError(404, e.message); });
  const dlmm = await pool(conn, cluster, b.lbPair);
  const px = dlmm.tokenX.owner, py = dlmm.tokenY.owner;
  const devX = ownerTokenAccount(b.dev, b.mintX, px), devY = ownerTokenAccount(b.dev, b.mintY, py);

  if (q.action === "read" || !q.action) {
    const [{ userPositions }, vx, vy] = await Promise.all([
      dlmm.getPositionsByUserAndLbPair(bondKey), conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY),
    ]);
    const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
    const now = Math.floor(Date.now() / 1000);
    return {
      cluster, bond: bondKey.toBase58(), dev: b.dev.toBase58(), keeper: b.keeper.toBase58(), pool: b.lbPair.toBase58(),
      lockDays: b.lockDays, lockedAt: b.createdAt * 1000, unlockAt: b.unlockAt * 1000, unlocked: now >= b.unlockAt,
      vault: { x: Number(vx.value.uiAmount || 0), y: Number(vy.value.uiAmount || 0) },
      positions: userPositions.map((p) => ({
        address: p.publicKey.toBase58(), lowerBinId: p.positionData.lowerBinId, upperBinId: p.positionData.upperBinId,
        x: Number(p.positionData.totalXAmount) / 10 ** decX, y: Number(p.positionData.totalYAmount) / 10 ** decY,
      })),
      activeBinId: dlmm.lbPair.activeId, binStep: dlmm.lbPair.binStep, fence: B.fenceOk(b, dlmm.lbPair.activeId, dlmm.lbPair.binStep),
    };
  }

  if (q.action === "reshape" || q.action === "unwind") {
    const operator = pubkey(q.operator, "operator");
    if (!operator.equals(b.keeper) && !operator.equals(b.dev)) throw new HttpError(403, "only the bond's keeper or its dev can reshape it");
    if (q.action === "reshape" && (!Array.isArray(q.legs) || !q.legs.length)) throw new HttpError(400, "no shape");
    const legs = (q.action === "unwind" ? [] : q.legs).map((l) => ({ fromOffset: Math.round(l.fromOffset), toOffset: Math.round(l.toOffset), xValueShare: Number(l.xValueShare) || 0, yValueShare: Number(l.yValueShare) || 0 }));
    const r = await B.buildBondReshape({ conn, dlmm, b, operator, legs, centerBinId: Number.isInteger(q.centerBinId) ? q.centerBinId : null, devX, devY });
    if (r.skipped) return { cluster, skipped: r.skipped, fence: r.fence, txs: (r.txs || []).map(b64), kinds: r.kinds || [] };
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds, opened: r.opened, activeBinId: r.activeBinId, vault: r.vault };
  }

  if (q.action === "extend") {
    const dev = pubkey(q.dev, "dev wallet");
    if (!dev.equals(b.dev)) throw new HttpError(403, "only the bond's dev can extend it");
    const lockDays = Number(q.lockDays);
    if (!(Number.isInteger(lockDays) && lockDays >= B.MIN_LOCK_DAYS && lockDays <= B.MAX_LOCK_DAYS)) throw new HttpError(400, `lock must be ${B.MIN_LOCK_DAYS} to ${B.MAX_LOCK_DAYS} days from now`);
    if (Date.now() / 1000 + lockDays * 86_400 <= b.unlockAt) throw new HttpError(400, "that would unlock earlier than now; a Bond's unlock can only move later");
    return { cluster, tx: await finish(conn, dev, [B.extendLockIx({ b, dev, lockDays })]) };
  }

  if (q.action === "withdraw") {
    const dev = pubkey(q.dev, "dev wallet");
    if (!dev.equals(b.dev)) throw new HttpError(403, "only the bond's dev can withdraw");
    if (Date.now() / 1000 < b.unlockAt) throw new HttpError(400, `still locked until ${new Date(b.unlockAt * 1000).toISOString()}`);
    const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
    return {
      cluster,
      tx: await finish(conn, dev, [
        createAssociatedTokenAccountIdempotentInstruction(dev, devX, dev, b.mintX, px),
        createAssociatedTokenAccountIdempotentInstruction(dev, devY, dev, b.mintY, py),
        B.withdrawIx({ b, dev, devX, devY, tokenXProgram: px, tokenYProgram: py, amountX: BigInt(vx.value.amount), amountY: BigInt(vy.value.amount) }),
      ]),
      note: "Only what's in the vault comes out. Liquidity still in the pool comes back to the vault with action unwind first.",
    };
  }

  throw new HttpError(400, "unknown action");
});

export const config = { path: "/api/bond" };
