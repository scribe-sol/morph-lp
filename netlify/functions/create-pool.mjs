// POST /api/create-pool { user, mintX, mintY, binStep, feeBps, price }
// Builds the transaction that creates a new Meteora DLMM pool for any token pair,
// starting at `price` (token Y per token X). Returns it unsigned plus the pool address.
// If that pool already exists, returns { exists: true, pool } instead.
import BN from "bn.js";
import { PublicKey } from "@solana/web3.js";
import { connection, DLMM, handle, HttpError, pubkey, ActivationType, deriveCustomizablePermissionlessLbPair, LBCLMM_PROGRAM_IDS } from "../lib/dlmm.mjs";

const BIN_STEPS = [1, 2, 4, 5, 8, 10, 15, 16, 20, 25, 50, 80, 100, 125, 150, 200, 250, 300, 400];

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const user = pubkey(b.user, "wallet");
  const mintX = pubkey(b.mintX, "token X"), mintY = pubkey(b.mintY, "token Y");
  if (mintX.equals(mintY)) throw new HttpError(400, "the two tokens must differ");
  const binStep = Number(b.binStep), feeBps = Number(b.feeBps), price = Number(b.price);
  if (!BIN_STEPS.includes(binStep)) throw new HttpError(400, "unsupported bin step");
  if (!(feeBps >= 1 && feeBps <= 1000)) throw new HttpError(400, "fee must be between 0.01% and 10%");
  if (!(price > 0 && Number.isFinite(price))) throw new HttpError(400, "invalid starting price");

  const conn = await connection();
  const programId = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
  const [pool] = deriveCustomizablePermissionlessLbPair(mintX, mintY, programId);
  if (await conn.getAccountInfo(pool)) return { exists: true, pool: pool.toBase58() };

  const decimals = async (mint) => {
    const info = await conn.getParsedAccountInfo(mint);
    const d = info.value?.data?.parsed?.info?.decimals;
    if (typeof d !== "number") throw new HttpError(400, `${mint.toBase58()} is not a token mint`);
    return d;
  };
  const [decX, decY] = await Promise.all([decimals(mintX), decimals(mintY)]);
  const perLamport = DLMM.getPricePerLamport(decX, decY, price);
  const activeId = DLMM.getBinIdFromPrice(perLamport, binStep, true);

  const tx = await DLMM.createCustomizablePermissionlessLbPair2(
    conn, new BN(binStep), mintX, mintY, new BN(activeId), new BN(feeBps),
    ActivationType.Timestamp, false, user,
  );
  tx.feePayer = user;
  if (!tx.recentBlockhash) tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  return {
    exists: false,
    pool: pool.toBase58(),
    activeId,
    tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
  };
});

export const config = { path: "/api/create-pool" };
