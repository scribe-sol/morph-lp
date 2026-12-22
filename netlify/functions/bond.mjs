// POST /api/bond — Morph Liquidity Bond (simple lock) transactions, built unsigned for the wallet that signs them.
//   { action: "programs" }                                                     -> where the Bond is deployed
//   { action: "read",     cluster, bond }                                        -> the bond, its positions and vault
//   { action: "create",   cluster, dev, pool, lockDays, coin, sol, depthPct?, id?, positionKeys? } -> txs for the dev's wallet:
//                                                                                   lock, place the shape, seal
//   { action: "shape",    cluster, bond, dev, depthPct?, positionKeys? }         -> txs: place what's in the vault and seal
//                                                                                   (only for a bond not sealed yet)
//   positionKeys (create, shape; optional): base58 public keys for the new positions, one per side (send two: SOL
//   side first, then coin; one not needed is ignored), made in the browser. Then nothing is signed here: the wallet
//   signs first and the browser adds the position keys' signatures. placed[].position are these keys.
//   { action: "extend",   cluster, bond, dev, lockDays }                         -> tx for the dev's wallet
//   { action: "claim",    cluster, bond, payer }                                 -> txs anyone can send; fees go to the dev
//   { action: "unwind",   cluster, bond, dev }                                   -> txs after unlock: positions back to the vault
//   { action: "withdraw", cluster, bond, dev, vaultOnly? }                          -> tx after unlock: vault back to the dev
// cluster: "devnet" or "mainnet-beta".
import { Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { connection, DLMM, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";
import * as B from "../lib/bond.mjs";

const b64 = (t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");

async function clusterOf(name) {
  const cluster = name === "devnet" ? "devnet" : "mainnet-beta";
  const program = B.BOND_PROGRAMS[cluster];
  if (!program) throw new HttpError(409, `The Liquidity Bond isn't deployed on ${cluster} yet.`);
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
// the browser's position keys, or null (then the server makes and signs with its own, as before)
const positionKeysOf = (v, dev) => (v == null ? null : B.asPositionKeys(Array.isArray(v) ? v.map((k) => pubkey(k, "position key")) : v, dev));
const lockDaysOf = (v) => {
  const d = Number(v);
  if (!(Number.isInteger(d) && d >= B.MIN_LOCK_DAYS && d <= B.MAX_LOCK_DAYS)) throw new HttpError(400, `lock must be a whole number of days from ${B.MIN_LOCK_DAYS} to ${B.MAX_LOCK_DAYS}`);
  return d;
};

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const q = await req.json().catch(() => null);
  if (!q) throw new HttpError(400, "bad json");
  if (q.action === "programs") return { devnet: B.BOND_PROGRAMS.devnet || null, mainnet: B.BOND_PROGRAMS["mainnet-beta"] || null };
  const { cluster, conn, program } = await clusterOf(q.cluster);
  if (q.action === "status") {
    // the page polls here on mainnet: the public RPC refuses browser requests
    const sigs = (Array.isArray(q.sigs) ? q.sigs : []).slice(0, 10).map(String);
    const r = await conn.getSignatureStatuses(sigs);
    return { statuses: r.value.map((s) => (s ? { err: s.err, confirmationStatus: s.confirmationStatus } : null)) };
  }

  if (q.action === "create") {
    const dev = pubkey(q.dev, "dev wallet"), poolKey = pubkey(q.pool, "pool");
    const lockDays = lockDaysOf(q.lockDays);
    const positionKeys = positionKeysOf(q.positionKeys, dev);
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
    const { bond, ix } = B.createBondIx({ program, dev, lbPair: poolKey, mintX, mintY, devX, devY, tokenXProgram: px, tokenYProgram: py, id, lockDays, amountX, amountY });
    ixs.push(ix);
    const b = { address: bond, program, lbPair: poolKey, mintX, mintY, vaultX: B.vaultPda(program, bond, mintX), vaultY: B.vaultPda(program, bond, mintY) };
    const shape = await B.buildShape({ conn, dlmm, b, dev, amountX, amountY, depthPct: q.depthPct, positionKeys });
    return {
      cluster, bond: bond.toBase58(), id: id.toString(), unlocksAt: Date.now() + lockDays * 86_400_000,
      txs: [await finish(conn, dev, ixs), ...shape.txs.map(b64)], kinds: ["lock", ...shape.kinds], placed: shape.placed,
    };
  }

  const bondKey = pubkey(q.bond, "bond");
  const b = await B.readBond(conn, program, bondKey).catch((e) => { throw new HttpError(404, e.message); });
  // vaultOnly: the way out of the vault that needs nothing from the pool. A read still answers without it (positions: null).
  const vaultOnly = q.action === "withdraw" && q.vaultOnly === true, reading = q.action === "read" || !q.action;
  const dlmm = vaultOnly ? null : await pool(conn, cluster, b.lbPair).catch((e) => { if (reading) return null; throw e; });
  const [px, py] = dlmm ? [dlmm.tokenX.owner, dlmm.tokenY.owner] : await B.tokenPrograms(conn, b);
  const devX = ownerTokenAccount(b.dev, b.mintX, px), devY = ownerTokenAccount(b.dev, b.mintY, py);
  const now = Math.floor(Date.now() / 1000);
  const mustBeDev = (k) => { const dev = pubkey(k, "dev wallet"); if (!dev.equals(b.dev)) throw new HttpError(403, "only the bond's dev can do that"); return dev; };

  if (q.action === "read" || !q.action) {
    const [userPositions, vx, vy] = await Promise.all([
      dlmm ? dlmm.getPositionsByUserAndLbPair(bondKey).then((r) => r.userPositions).catch(() => null) : null, conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY),
    ]);
    const decX = dlmm?.tokenX.mint.decimals, decY = dlmm?.tokenY.mint.decimals;
    return {
      cluster, bond: bondKey.toBase58(), dev: b.dev.toBase58(), pool: b.lbPair.toBase58(), sealed: b.sealed,
      placeUntil: (b.createdAt + B.PLACE_WINDOW_SECS) * 1000, lockDays: b.lockDays, lockedAt: b.createdAt * 1000, unlockAt: b.unlockAt * 1000, unlocked: now >= b.unlockAt,
      vault: { x: Number(vx.value.uiAmount || 0), y: Number(vy.value.uiAmount || 0) },
      positions: userPositions && userPositions.map((p) => ({
        address: p.publicKey.toBase58(), lowerBinId: p.positionData.lowerBinId, upperBinId: p.positionData.upperBinId,
        x: Number(p.positionData.totalXAmount) / 10 ** decX, y: Number(p.positionData.totalYAmount) / 10 ** decY,
        feeX: Number(p.positionData.feeX) / 10 ** decX, feeY: Number(p.positionData.feeY) / 10 ** decY,
      })),
      activeBinId: dlmm?.lbPair.activeId ?? null, binStep: dlmm?.lbPair.binStep ?? null,
    };
  }

  if (q.action === "shape") {
    const dev = mustBeDev(q.dev);
    const positionKeys = positionKeysOf(q.positionKeys, dev);
    if (b.sealed) throw new HttpError(400, "this bond is sealed (or its 1-hour placement window has closed): its shape can't change");
    const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
    const r = await B.buildShape({ conn, dlmm, b, dev, amountX: BigInt(vx.value.amount), amountY: BigInt(vy.value.amount), depthPct: q.depthPct, positionKeys });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds, placed: r.placed };
  }

  if (q.action === "extend") {
    const dev = mustBeDev(q.dev);
    const lockDays = lockDaysOf(q.lockDays);
    if (now + lockDays * 86_400 <= b.unlockAt) throw new HttpError(400, "that would unlock earlier than now; a Bond's unlock can only move later");
    return { cluster, tx: await finish(conn, dev, [B.extendLockIx({ b, dev, lockDays })]) };
  }

  if (q.action === "claim") {
    const payer = pubkey(q.payer || q.dev, "payer");
    const r = await B.buildClaim({ conn, dlmm, b, payer, devX, devY });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds };
  }

  if (q.action === "unwind") {
    const dev = mustBeDev(q.dev);
    if (now < b.unlockAt) throw new HttpError(400, `still locked until ${new Date(b.unlockAt * 1000).toISOString()}`);
    const r = await B.buildUnwind({ conn, dlmm, b, dev, devX, devY });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds, positions: r.positions };
  }

  if (q.action === "withdraw") {
    const dev = mustBeDev(q.dev);
    if (now < b.unlockAt) throw new HttpError(400, `still locked until ${new Date(b.unlockAt * 1000).toISOString()}`);
    if (!vaultOnly) await B.mustBeUnwound(dlmm, bondKey);
    const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
    return {
      cluster,
      tx: await finish(conn, dev, [
        createAssociatedTokenAccountIdempotentInstruction(dev, devX, dev, b.mintX, px),
        createAssociatedTokenAccountIdempotentInstruction(dev, devY, dev, b.mintY, py),
        B.withdrawIx({ b, dev, devX, devY, tokenXProgram: px, tokenYProgram: py, amountX: BigInt(vx.value.amount), amountY: BigInt(vy.value.amount) }),
        // unwrap: the SOL lands in the wallet as plain SOL, not wrapped SOL
        ...[[b.mintX, devX], [b.mintY, devY]].filter(([mint]) => mint.equals(NATIVE_MINT)).map(([, account]) => createCloseAccountInstruction(account, dev, dev)),
      ]),
    };
  }

  throw new HttpError(400, "unknown action");
});

export const config = { path: "/api/bond" };
