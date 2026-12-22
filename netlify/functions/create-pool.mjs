// POST /api/create-pool { user, mintX, mintY, binStep, feeBps, price, exactFee? }
// Builds the transaction that creates a standard permissionless Meteora DLMM pool for any token pair,
// starting at `price` (token Y per token X). Anyone can create one: unlike the "customizable" pool type,
// the creator does not have to hold the token. Fee comes from Meteora's presets for that bin step
// (the closest one to feeBps). Returns it unsigned plus the pool address, or { exists: true, pool }.
// check: true only answers whether such a pool exists.
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { connection, DLMM, handle, HttpError, pubkey, LBCLMM_PROGRAM_IDS, deriveLbPairWithPresetParamWithIndexKey } from "../lib/dlmm.mjs";
import { requireDev } from "../lib/creator.mjs";

let presetCache = null, presetAt = 0;
async function presets(conn) {
  if (presetCache && Date.now() - presetAt < 3600_000) return presetCache;
  const all = await DLMM.getAllPresetParameters(conn);
  presetCache = all.presetParameter2
    .filter((p) => p.account.concreteFunctionType === 0 && p.account.collectFeeMode === 0)
    .map((p) => ({
      key: p.publicKey, binStep: p.account.binStep,
      feeBps: (p.account.baseFactor * p.account.binStep * 10 ** p.account.baseFeePowerFactor) / 1e4,
    }));
  presetAt = Date.now();
  return presetCache;
}

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const user = pubkey(b.user, "wallet");
  const mintX = pubkey(b.mintX, "token X"), mintY = pubkey(b.mintY, "token Y");
  if (mintX.equals(mintY)) throw new HttpError(400, "the two tokens must differ");
  const binStep = Number(b.binStep), feeBps = Number(b.feeBps), price = Number(b.price);
  if (!(price > 0 && Number.isFinite(price))) throw new HttpError(400, "invalid starting price");

  const conn = await connection();
  await requireDev(conn, mintX, mintY, user);
  const programId = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
  const list = (await presets(conn)).filter((p) => p.binStep === binStep);
  if (!list.length) throw new HttpError(400, `Meteora has no preset for bin step ${binStep}`);
  list.sort((a, c) => Math.abs(a.feeBps - feeBps) - Math.abs(c.feeBps - feeBps));

  // exactFee: only this fee tier counts (e.g. a second pool of the same pair at a higher fee)
  if (b.exactFee) {
    const want = list[0];
    if (Math.abs(want.feeBps - feeBps) > 0.5) throw new HttpError(400, `Meteora has no ${feeBps / 100}% preset for bin step ${binStep}; closest is ${want.feeBps / 100}%`);
    list.splice(1);
  }
  // any existing pool of this pair with this bin step? reuse it instead of creating a twin
  for (const p of list) {
    const [pair] = deriveLbPairWithPresetParamWithIndexKey(p.key, mintX, mintY, programId);
    if (await conn.getAccountInfo(pair)) return { exists: true, pool: pair.toBase58(), feeBps: p.feeBps };
  }
  if (b.check) return { exists: false }; // only asked whether there is one: nothing is built
  const preset = list[0];
  const [pool] = deriveLbPairWithPresetParamWithIndexKey(preset.key, mintX, mintY, programId);

  const decimals = async (mint) => {
    const info = await conn.getParsedAccountInfo(mint);
    const d = info.value?.data?.parsed?.info?.decimals;
    if (typeof d !== "number") throw new HttpError(400, `${mint.toBase58()} is not a token mint`);
    return d;
  };
  const [decX, decY] = await Promise.all([decimals(mintX), decimals(mintY)]);
  const activeId = DLMM.getBinIdFromPrice(DLMM.getPricePerLamport(decX, decY, price), binStep, true);

  const tx = await DLMM.createLbPair2(conn, user, mintX, mintY, preset.key, new BN(activeId));
  tx.feePayer = user;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  return {
    exists: false, pool: pool.toBase58(), activeId, feeBps: preset.feeBps,
    tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
  };
});

export const config = { path: "/api/create-pool" };
