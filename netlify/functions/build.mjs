// POST /api/build  { pool, user, legs:[{fromOffset,toOffset,amountX,amountY}], slippagePct }
// → one transaction per leg, each opening a Spot position over that leg's bins.
// positionKeys (optional, one per leg): position addresses made in the browser. Then nothing is signed here:
// the wallet signs first and the browser adds the position key's signature after (what Phantom asks for).
// Without them, each tx is partially signed here by a fresh position keypair (older clients). Nothing here can move funds without the user signing.
// guardian: true adds "make Morph Guardian this position's operator" to the same transaction, so protection costs no
// extra approval. If that would make a transaction too big, it's left out and the position is listed in guardianLater.
// pdaPositions: true opens each position at a program address (initialize_position_pda), so the wallet is the only
// signer; the response then has pda: [bool per tx] (true = wallet-only, no position key signs; positionKeys[i] unused).
// A leg that can't (wider than 70 bins, or every nearby address taken) keeps the position-key path, with positionKeys.
// simulate: true (testing only) adds simulation: [{ err, unitsConsumed, logs, signers }] per tx and registers nothing.
// register: false builds the same transactions but doesn't note the coin on Morph's coins list or take a referral
// (the MCP server sends it: its transactions may never be signed). Left out, the coin is registered as before.
import { PublicKey } from "@solana/web3.js";
import { connection, handle, HttpError, loadPool, newAccounts, pubkey } from "../lib/dlmm.mjs";
import { creatorOf, requireDev } from "../lib/creator.mjs";
import { registerCoin } from "../lib/registry.mjs";
import { referCoin } from "../lib/referral.mjs";
import { GUARDIAN_PUBKEY } from "../lib/guardian.mjs";
import { buildDeposit } from "../lib/deposit.mjs";
import { simulateAll } from "../lib/pdapos.mjs";

/**
 * After a build: note the coin on Morph's coins list, and remember a referral (first come, once). register: false
 * (the MCP server, which hands out transactions that may never be signed) skips both; the site's default is unchanged.
 * Only the coin's own dev can bring it in through a referral link, so nobody can claim a coin's referral by building for it.
 */
export async function registerBuild(body, { pool, owner, mintX, mintY }, deps = {}) {
  if (body?.register === false) return { registered: false };
  const { register = registerCoin, refer = referCoin, creatorOfCoin = async (mint) => creatorOf(await connection(), new PublicKey(mint)) } = deps;
  await register({ pool, owner, mintX, mintY });
  if (body.ref) {
    const SOLM = "So11111111111111111111111111111111111111112", coin = mintX === SOLM ? mintY : mintX;
    const { creator } = await creatorOfCoin(coin).catch(() => ({}));
    if (creator && creator === owner) await refer(coin, owner, String(body.ref));
  }
  return { registered: true };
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
  const keys = Array.isArray(body.positionKeys) ? body.positionKeys.slice(0, legs.length).map((k) => pubkey(k, "position key")) : null;
  const wantGuardian = body.guardian === true && !!GUARDIAN_PUBKEY;
  const pdaPositions = body.pdaPositions === true;
  const r = await buildDeposit({ conn, dlmm, user, legs, slippage, keys, guardian: wantGuardian ? GUARDIAN_PUBKEY : null, pdaPositions });
  const txs = r.txs.map((tx) => tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"));
  const { positions, legIndex, guardianLater } = r;
  // simulate: true (testing only) test-runs each transaction unsigned and changes nothing (no coin registered)
  if (body.simulate === true) {
    return { activeBinId: r.activeBinId, txs, positions, legIndex, guardian: wantGuardian, guardianLater, ...(pdaPositions ? { pda: r.pda } : {}), simulation: await simulateAll(conn, r.txs) };
  }
  await registerBuild(body, { pool: dlmm.pubkey.toBase58(), owner: user.toBase58(), mintX: dlmm.tokenX.publicKey.toBase58(), mintY: dlmm.tokenY.publicKey.toBase58() });
  return { activeBinId: r.activeBinId, txs, newAccounts: await newAccounts(conn, r.txs), positions, legIndex, guardian: wantGuardian, guardianLater, ...(pdaPositions ? { pda: r.pda } : {}) };
});

export const config = { path: "/api/build" };
