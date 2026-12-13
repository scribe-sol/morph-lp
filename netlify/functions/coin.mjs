// GET /api/coin?mint=<token>  → { creator, priceSol, onCurve, graduated }
// For brand-new pump.fun coins that price sites haven't listed yet.
import { connection, handle, handleCached, pubkey } from "../lib/dlmm.mjs";
import { creatorOf, pumpCurve } from "../lib/creator.mjs";

export default handleCached(60, async (req) => {
  const mint = pubkey(new URL(req.url).searchParams.get("mint"), "mint");
  const conn = await connection();
  const [c, curve] = await Promise.all([creatorOf(conn, mint), pumpCurve(conn, mint)]);
  return { creator: c.creator, priceSol: curve?.priceSol ?? 0, onCurve: !!curve && !curve.complete, graduated: !!curve?.complete };
});

export const config = { path: "/api/coin" };
