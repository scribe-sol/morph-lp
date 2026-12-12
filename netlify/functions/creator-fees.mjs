// GET /api/creator-fees?creator=<wallet> → { claimable } (SOL waiting in the creator's pump.fun vaults)
import { connection, handle, pubkey } from "../lib/dlmm.mjs";
import { creatorFeeBalance } from "../lib/creatorfees.mjs";

export default handle(async (req) => {
  const creator = pubkey(new URL(req.url).searchParams.get("creator"), "creator");
  const conn = await connection();
  return { claimable: await creatorFeeBalance(conn, creator) };
});

export const config = { path: "/api/creator-fees" };
