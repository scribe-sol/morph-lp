// GET /api/creator?mint=<token>  → { creator, source }: the coin's dev wallet (the wallet that launched it)
import { connection, handle, pubkey } from "../lib/dlmm.mjs";
import { creatorOf } from "../lib/creator.mjs";

export default handle(async (req) => {
  const mint = pubkey(new URL(req.url).searchParams.get("mint"), "mint");
  return await creatorOf(await connection(), mint);
});

export const config = { path: "/api/creator" };
