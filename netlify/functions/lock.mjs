// POST /api/lock — Morph Evolving Lock transactions, built unsigned for the wallet that signs them.
// Same flow as /api/bond (create = lock, place the shape, seal), plus a keeper that may reshape under the ratchet.
//   { action: "programs" }                                                              -> where the Lock is deployed
//   { action: "ready",    cluster, pool }                                               -> whether a lock can be placed in that pool now, and why not
//   { action: "read",     cluster, lock }                                               -> the lock, its positions and vault, and whether the program is immutable
//   { action: "create",   cluster, dev, pool, lockDays (0 = permanent), keeper?, coin, sol, depthPct?, id?, positionKeys? }
//   { action: "shape",    cluster, lock, dev, depthPct?, positionKeys? }                 -> place what's in the vault, seal
//   { action: "extend",   cluster, lock, dev, lockDays (0 = permanent) }
//   { action: "keeper",   cluster, lock, dev, keeper (or null for none) }
//   { action: "claim",    cluster, lock, payer }                                         -> anyone; fees go to the dev
//   { action: "unwind",   cluster, lock, dev }  /  { action: "withdraw", cluster, lock, dev, vaultOnly? }   (after unlock; never if permanent)
// keeper: who may reshape. Default: Morph's hosted keeper is not assumed; none unless given.
import { Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createSyncNativeInstruction, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { connection, DLMM, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";
import * as B from "../lib/bond.mjs";
import * as L from "../lib/lock.mjs";
import { lockReady } from "../lib/lock-ready.mjs";

const b64 = (t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");

async function clusterOf(name) {
  const cluster = name === "devnet" ? "devnet" : "mainnet-beta";
  const program = L.LOCK_PROGRAMS[cluster];
  if (!program) throw new HttpError(409, `The Evolving Lock isn't deployed on ${cluster} yet.`);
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
const positionKeysOf = (v, dev) => (v == null ? null : B.asPositionKeys(Array.isArray(v) ? v.map((k) => pubkey(k, "position key")) : v, dev));
// strict: only a whole number (or digits) counts, so a missing value can never turn into 0 = permanent
const lockDaysOf = (v) => {
  const d = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!(Number.isInteger(d) && d >= 0 && d <= L.MAX_LOCK_DAYS)) throw new HttpError(400, `lock must be a whole number of days from 1 to ${L.MAX_LOCK_DAYS}, or 0 for permanent`);
  return d;
};
const keeperOf = (v) => (v == null || v === "" ? PublicKey.default : pubkey(v, "keeper"));

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const q = await req.json().catch(() => null);
  if (!q) throw new HttpError(400, "bad json");
  if (q.action === "programs") return { devnet: L.LOCK_PROGRAMS.devnet || null, mainnet: L.LOCK_PROGRAMS["mainnet-beta"] || null };
  const { cluster, conn, program } = await clusterOf(q.cluster);
  if (q.action === "status") {
    const sigs = (Array.isArray(q.sigs) ? q.sigs : []).slice(0, 10).map(String);
    const r = await conn.getSignatureStatuses(sigs);
    return { statuses: r.value.map((s) => (s ? { err: s.err, confirmationStatus: s.confirmationStatus } : null)) };
  }

  if (q.action === "ready") {
    const dlmm = await pool(conn, cluster, pubkey(q.pool, "pool"));
    return { cluster, pool: q.pool, ...lockReady(dlmm.lbPair) };
  }

  if (q.action === "create") {
    const dev = pubkey(q.dev, "dev wallet"), poolKey = pubkey(q.pool, "pool");
    const lockDays = lockDaysOf(q.lockDays), keeper = keeperOf(q.keeper);
    const positionKeys = positionKeysOf(q.positionKeys, dev);
    const dlmm = await pool(conn, cluster, poolKey);
    const can = lockReady(dlmm.lbPair);
    if (!can.ready) throw new HttpError(400, `${can.message} Nothing was created; try again ${can.why === "new" ? "after that" : "in a few minutes"}.`);
    const mintX = dlmm.tokenX.publicKey, mintY = dlmm.tokenY.publicKey, px = dlmm.tokenX.owner, py = dlmm.tokenY.owner;
    const solIsX = mintX.equals(NATIVE_MINT), solIsY = mintY.equals(NATIVE_MINT);
    if (!solIsX && !solIsY) throw new HttpError(400, "Evolving Locks are for coin/SOL pools");
    const coin = Number(q.coin ?? 0), sol = Number(q.sol ?? 0);
    if (!(Number.isFinite(coin) && Number.isFinite(sol) && coin >= 0 && sol >= 0 && coin + sol > 0 && coin < 1e15 && sol < 1e9)) throw new HttpError(400, "lock some coin, some SOL, or both");
    if (q.id != null && !/^\d{1,19}$/.test(String(q.id))) throw new HttpError(400, "bad lock id");
    const units = (v, d) => BigInt(Math.floor(v * 10 ** d));
    const amountX = units(solIsX ? sol : coin, dlmm.tokenX.mint.decimals), amountY = units(solIsY ? sol : coin, dlmm.tokenY.mint.decimals);
    const devX = ownerTokenAccount(dev, mintX, px), devY = ownerTokenAccount(dev, mintY, py);
    const id = q.id != null ? BigInt(q.id) : BigInt(Date.now());
    const ixs = [
      createAssociatedTokenAccountIdempotentInstruction(dev, devX, dev, mintX, px),
      createAssociatedTokenAccountIdempotentInstruction(dev, devY, dev, mintY, py),
    ];
    const wsol = solIsX ? devX : devY, lamports = solIsX ? amountX : amountY;
    if (lamports > 0n) ixs.push(SystemProgram.transfer({ fromPubkey: dev, toPubkey: wsol, lamports }), createSyncNativeInstruction(wsol));
    const { lock, ix } = L.createLockIx({ program, dev, lbPair: poolKey, mintX, mintY, devX, devY, tokenXProgram: px, tokenYProgram: py, id, lockDays, keeper, amountX, amountY });
    ixs.push(ix);
    const b = { address: lock, program, lbPair: poolKey, mintX, mintY, vaultX: L.vaultPda(program, lock, mintX), vaultY: L.vaultPda(program, lock, mintY) };
    const shape = await B.buildShape({ conn, dlmm, b, dev, amountX, amountY, depthPct: q.depthPct, positionKeys, api: L.LOCK_API });
    return {
      cluster, lock: lock.toBase58(), id: id.toString(), unlocksAt: lockDays === 0 ? null : Date.now() + lockDays * 86_400_000,
      txs: [await finish(conn, dev, ixs), ...shape.txs.map(b64)], kinds: ["lock", ...shape.kinds], placed: shape.placed,
    };
  }

  const lockKey = pubkey(q.lock, "lock");
  const b = await L.readLock(conn, program, lockKey).catch((e) => { throw new HttpError(404, e.message); });
  // vaultOnly: the way out of the vault that needs nothing from the pool. A read still answers without it (positions: null).
  const vaultOnly = q.action === "withdraw" && q.vaultOnly === true, reading = q.action === "read" || !q.action;
  const dlmm = vaultOnly ? null : await pool(conn, cluster, b.lbPair).catch((e) => { if (reading) return null; throw e; });
  const [px, py] = dlmm ? [dlmm.tokenX.owner, dlmm.tokenY.owner] : await B.tokenPrograms(conn, b);
  const devX = ownerTokenAccount(b.dev, b.mintX, px), devY = ownerTokenAccount(b.dev, b.mintY, py);
  const now = Math.floor(Date.now() / 1000);
  const unlocked = !b.permanent && now >= b.unlockAt;
  const mustBeDev = (k) => { const dev = pubkey(k, "dev wallet"); if (!dev.equals(b.dev)) throw new HttpError(403, "only the lock's dev can do that"); return dev; };
  const mustBeUnlocked = () => { if (!unlocked) throw new HttpError(400, b.permanent ? "this lock is permanent: it never unlocks" : `still locked until ${new Date(b.unlockAt * 1000).toISOString()}`); };

  if (q.action === "read" || !q.action) {
    // immutable: the program's programdata (bytes 4..36 of the program account) has no upgrade authority (option byte 12 = 0); null = couldn't check
    const immutable = conn.getAccountInfo(program).then((a) => a && conn.getAccountInfo(new PublicKey(a.data.subarray(4, 36)))).then((d) => (d ? d.data[12] === 0 : null)).catch(() => null);
    const [userPositions, vx, vy, imm] = await Promise.all([
      dlmm ? dlmm.getPositionsByUserAndLbPair(lockKey).then((r) => r.userPositions).catch(() => null) : null, conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY), immutable,
    ]);
    const decX = dlmm?.tokenX.mint.decimals, decY = dlmm?.tokenY.mint.decimals;
    return {
      cluster, lock: lockKey.toBase58(), program: program.toBase58(), immutable: imm, coin: (b.mintX.equals(NATIVE_MINT) ? b.mintY : b.mintX).toBase58(), dev: b.dev.toBase58(), keeper: b.keeper.equals(PublicKey.default) ? null : b.keeper.toBase58(),
      pool: b.lbPair.toBase58(), sealed: b.sealed, placeUntil: (b.createdAt + L.PLACE_WINDOW_SECS) * 1000, lockedAt: b.createdAt * 1000,
      permanent: b.permanent, unlockAt: b.permanent ? null : b.unlockAt * 1000, unlocked,
      vault: { x: Number(vx.value.uiAmount || 0), y: Number(vy.value.uiAmount || 0) },
      positions: userPositions && userPositions.map((p) => ({
        address: p.publicKey.toBase58(), lowerBinId: p.positionData.lowerBinId, upperBinId: p.positionData.upperBinId,
        x: Number(p.positionData.totalXAmount) / 10 ** decX, y: Number(p.positionData.totalYAmount) / 10 ** decY,
        feeX: Number(p.positionData.feeX) / 10 ** decX, feeY: Number(p.positionData.feeY) / 10 ** decY,
      })),
      activeBinId: dlmm?.lbPair.activeId ?? null, binStep: dlmm?.lbPair.binStep ?? null, solIsX: b.mintX.equals(NATIVE_MINT),
    };
  }

  if (q.action === "shape") {
    const dev = mustBeDev(q.dev);
    const positionKeys = positionKeysOf(q.positionKeys, dev);
    if (b.sealed) throw new HttpError(400, "this lock is sealed (or its 1-hour placement window has closed): only the keeper's reshapes change it now");
    if (!L.placeableNow(dlmm.lbPair)) throw new HttpError(400, `${L.PRICE_MOVED_MSG} Nothing was sent; press Place and seal again after the next trade, within the hour.`);
    const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
    const r = await B.buildShape({ conn, dlmm, b, dev, amountX: BigInt(vx.value.amount), amountY: BigInt(vy.value.amount), depthPct: q.depthPct, positionKeys, api: L.LOCK_API });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds, placed: r.placed };
  }

  if (q.action === "extend") {
    const dev = mustBeDev(q.dev);
    const lockDays = lockDaysOf(q.lockDays);
    if (b.permanent) throw new HttpError(400, "this lock is already permanent");
    if (lockDays !== 0 && now + lockDays * 86_400 <= b.unlockAt) throw new HttpError(400, "that would unlock earlier; the unlock can only move later");
    return { cluster, tx: await finish(conn, dev, [L.extendLockIx({ b, dev, lockDays })]) };
  }

  if (q.action === "keeper") {
    const dev = mustBeDev(q.dev);
    return { cluster, tx: await finish(conn, dev, [L.setKeeperIx({ b, dev, keeper: keeperOf(q.keeper) })]) };
  }

  if (q.action === "claim") {
    const payer = pubkey(q.payer || q.dev, "payer");
    const r = await B.buildClaim({ conn, dlmm, b, payer, devX, devY, api: L.LOCK_API });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds };
  }

  if (q.action === "unwind") {
    const dev = mustBeDev(q.dev);
    mustBeUnlocked();
    const r = await B.buildUnwind({ conn, dlmm, b, dev, devX, devY, api: L.LOCK_API });
    return { cluster, txs: r.txs.map(b64), kinds: r.kinds, positions: r.positions };
  }

  if (q.action === "withdraw") {
    const dev = mustBeDev(q.dev);
    mustBeUnlocked();
    if (!vaultOnly) await B.mustBeUnwound(dlmm, lockKey);
    const [vx, vy] = await Promise.all([conn.getTokenAccountBalance(b.vaultX), conn.getTokenAccountBalance(b.vaultY)]);
    return {
      cluster,
      tx: await finish(conn, dev, [
        createAssociatedTokenAccountIdempotentInstruction(dev, devX, dev, b.mintX, px),
        createAssociatedTokenAccountIdempotentInstruction(dev, devY, dev, b.mintY, py),
        L.withdrawIx({ b, dev, devX, devY, tokenXProgram: px, tokenYProgram: py, amountX: BigInt(vx.value.amount), amountY: BigInt(vy.value.amount) }),
        // unwrap: the SOL lands in the wallet as plain SOL, not wrapped SOL
        ...[[b.mintX, devX], [b.mintY, devY]].filter(([mint]) => mint.equals(NATIVE_MINT)).map(([, account]) => createCloseAccountInstruction(account, dev, dev)),
      ]),
    };
  }

  throw new HttpError(400, "unknown action");
});

export const config = { path: "/api/lock" };
