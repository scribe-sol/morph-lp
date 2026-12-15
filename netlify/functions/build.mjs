// POST /api/build  { pool, user, legs:[{fromOffset,toOffset,amountX,amountY}], slippagePct }
// → one transaction per leg, each opening a Spot position over that leg's bins.
// positionKeys (optional, one per leg): position addresses made in the browser. Then nothing is signed here:
// the wallet signs first and the browser adds the position key's signature after (what Phantom asks for).
// Without them, each tx is partially signed here by a fresh position keypair (older clients). Nothing here can move funds without the user signing.
import { Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { connection, handle, HttpError, loadPool, pubkey, StrategyType, withPriority } from "../lib/dlmm.mjs";
import { creatorOf, requireDev } from "../lib/creator.mjs";
import { registerCoin } from "../lib/registry.mjs";
import { referCoin } from "../lib/referral.mjs";

const toUnits = (v, d) => new BN(BigInt(Math.floor(v * 10 ** d)).toString());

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
  await requireDev(await connection(), dlmm.tokenX.publicKey, dlmm.tokenY.publicKey, user);
  const active = await dlmm.getActiveBin();
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;

  const keys = Array.isArray(body.positionKeys) ? body.positionKeys.slice(0, legs.length).map((k) => pubkey(k, "position key")) : null;
  const txs = [], positions = [], legIndex = [];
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
    withPriority(tx);
    tx.feePayer = user;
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
  return { activeBinId: active.binId, txs, positions, legIndex };
});

export const config = { path: "/api/build" };
