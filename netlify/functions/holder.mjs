// GET /api/holder?wallet=<address> → { wallet, mint, balance, raw, decimals, min, holder, normalCut, holderCut, at }
// The wallet's Morph, read from Solana (all its token accounts of the Morph mint), and whether it gets the holder rate
// on the community keeper's fee split (netlify/lib/holder.mjs). Read-only, no keys. A failed read is an error, never a
// zero: the keeper then keeps the normal cut.
import { PublicKey } from "@solana/web3.js";
import { connection, handleCached, pubkey } from "../lib/dlmm.mjs";
import { HOLDER_MINT, HOLDER_MIN, MORPH_CUT, HOLDER_CUT, readHolding, isHolder } from "../lib/holder.mjs";

export default handleCached(60, async (req) => {
  const wallet = pubkey(new URL(req.url).searchParams.get("wallet"), "wallet");
  const conn = await connection();
  const h = await readHolding(conn, wallet, new PublicKey(HOLDER_MINT));
  return {
    wallet: wallet.toBase58(), mint: HOLDER_MINT, balance: h.balance, raw: h.raw.toString(), decimals: h.decimals,
    min: HOLDER_MIN, holder: isHolder(h), normalCut: MORPH_CUT, holderCut: HOLDER_CUT, at: Date.now(),
  };
});

export const config = { path: "/api/holder" };
