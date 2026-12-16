// POST /api/build  { pool, user, legs:[{fromOffset,toOffset,amountX,amountY}], slippagePct }
// → one transaction per leg, each opening a Spot position over that leg's bins.
// positionKeys (optional, one per leg): position addresses made in the browser. Then nothing is signed here:
// the wallet signs first and the browser adds the position key's signature after (what Phantom asks for).
// Without them, each tx is partially signed here by a fresh position keypair (older clients). Nothing here can move funds without the user signing.
// guardian: true adds "make Morph Guardian this position's operator" to the same transaction, so protection costs no
// extra approval. If that would make a transaction too big, it's left out and the position is listed in guardianLater.
import { ComputeBudgetProgram, Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import { connection, handle, HttpError, loadPool, pubkey, StrategyType, withPriority, livePriority, capCompute, snapCompute, oneComputeBudget } from "../lib/dlmm.mjs";
import { creatorOf, requireDev } from "../lib/creator.mjs";
import { registerCoin } from "../lib/registry.mjs";
import { referCoin } from "../lib/referral.mjs";
import { GUARDIAN_PUBKEY } from "../lib/guardian.mjs";
import { fitCompute } from "../lib/rebalance.mjs";

const toUnits = (v, d) => new BN(BigInt(Math.floor(v * 10 ** d)).toString());
const CB = ComputeBudgetProgram.programId;
// test-run a transaction the way a wallet would before showing it (no signatures needed)
async function simulatesCleanly(conn, tx) {
  try {
    const v = new VersionedTransaction(tx.compileMessage());
    const r = await conn.simulateTransaction(v, { sigVerify: false, replaceRecentBlockhash: true });
    return !r.value.err;
  } catch { return false; }
}

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const body = await req.json().catch(() => null);
  if (!body) throw new HttpError(400, "bad json");
  const user = pubkey(body.user, "wallet");
  const legs = Array.isArray(body.legs) ? body.legs : [];
  if (!legs.length || legs.length > 8) throw new HttpError(400, "1–8 legs required");
  for (const l of legs) {
    const ok = Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset &&
      l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200 &&
      Number.isFinite(l.amountX) && Number.isFinite(l.amountY) && l.amountX >= 0 && l.amountY >= 0;
    if (!ok) throw new HttpError(400, "invalid leg");
  }
  // How far price may move (in %, turned into bins by Meteora) between building and landing the deposit.
  // New coins move fast while the wallet is open, so up to 10% is allowed; the app retries with a fresh build if it's exceeded.
  const slippage = Math.min(10, Math.max(2.5, Number(body.slippagePct) || 2.5));

  const { dlmm } = await loadPool(body.pool);
  const conn = await connection();
  await requireDev(conn, dlmm.tokenX.publicKey, dlmm.tokenY.publicKey, user);
  const active = await dlmm.getActiveBin();
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;

  const micro = await livePriority(conn, [dlmm.pubkey]);
  const keys = Array.isArray(body.positionKeys) ? body.positionKeys.slice(0, legs.length).map((k) => pubkey(k, "position key")) : null;
  const txs = [], positions = [], legIndex = [], guardianLater = [];
  const wantGuardian = body.guardian === true && !!GUARDIAN_PUBKEY;
  for (const [i, l] of legs.entries()) {
    // a leg entirely above price holds only X; entirely below holds only Y
    const amountX = l.toOffset < 0 ? 0 : l.amountX;
    const amountY = l.fromOffset > 0 ? 0 : l.amountY;
    if (amountX === 0 && amountY === 0) continue;
    const given = keys?.[i] ?? null;
    const position = given ? null : Keypair.generate();
    const positionPubKey = given ?? position.publicKey;
    const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey,
      user,
      totalXAmount: toUnits(amountX, decX),
      totalYAmount: toUnits(amountY, decY),
      strategy: {
        minBinId: active.binId + l.fromOffset,
        maxBinId: active.binId + l.toOffset,
        strategyType: StrategyType.Spot,
      },
      slippage,
    });
    // Compute limit from a test-run of this exact transaction (+15%). A fixed cap was too low for thin pools, where
    // the deposit also opens new bin arrays: the deposit then ran out of compute and the wallet couldn't simulate it.
    // If the test-run can't be done, the limit stays at 800k (a deposit that fits gets a lower one).
    oneComputeBudget(tx); // never two compute limits or prices in one transaction (the SDK brings its own limit)
    withPriority(tx, micro);
    tx.feePayer = user;
    capCompute(tx, 800_000);
    if (!tx.recentBlockhash) tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
    await fitCompute(conn, tx, 1_400_000);
    if (wantGuardian) {
      // The SDK sizes the compute limit to the deposit alone, so the extra instruction gets its own headroom. Then the
      // whole transaction is test-run here: wallets (Phantom) flag a transaction they can't simulate cleanly as
      // "could be malicious", so a deposit with Guardian must simulate cleanly or Guardian is left out of it.
      const op = await dlmm.program.methods.updatePositionOperator(new PublicKey(GUARDIAN_PUBKEY)).accountsPartial({ position: positionPubKey, owner: user }).instruction();
      const cu = tx.instructions.find((ix) => ix.programId.equals(CB) && ix.data[0] === 2);
      const units = cu ? cu.data.readUInt32LE(1) : null;
      if (cu) cu.data.writeUInt32LE(Math.min(1_400_000, units + 60_000), 1);
      tx.add(op);
      let ok = true;
      try { tx.serialize({ requireAllSignatures: false, verifySignatures: false }); } catch { ok = false; }
      if (ok) ok = await simulatesCleanly(conn, tx);
      if (!ok) { tx.instructions.pop(); if (cu) cu.data.writeUInt32LE(units, 1); guardianLater.push(positionPubKey.toBase58()); }
    }
    snapCompute(tx); // onto the listed limits and priority fees (hosted keepers' policy allows only those)
    if (position) tx.partialSign(position);
    txs.push(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
    positions.push(positionPubKey.toBase58());
    legIndex.push(i);
  }
  await registerCoin({ pool: dlmm.pubkey.toBase58(), owner: user.toBase58(), mintX: dlmm.tokenX.publicKey.toBase58(), mintY: dlmm.tokenY.publicKey.toBase58() });
  // referral link: remember who brought this coin to Morph (first come, once)
  // only the coin's own dev can bring it in through a link, so nobody can claim a coin's referral by building for it
  if (body.ref) {
    const SOLM = "So11111111111111111111111111111111111111112", mx = dlmm.tokenX.publicKey.toBase58(), coin = mx === SOLM ? dlmm.tokenY.publicKey.toBase58() : mx;
    const { creator } = await creatorOf(await connection(), new PublicKey(coin)).catch(() => ({}));
    if (creator && creator === user.toBase58()) await referCoin(coin, user.toBase58(), String(body.ref));
  }
  return { activeBinId: active.binId, txs, positions, legIndex, guardian: wantGuardian, guardianLater };
});

export const config = { path: "/api/build" };
