// POST /api/swap { pool, user, sol, slippagePct?, quoteOnly? }
// A one-time SOL → coin swap on the coin's own Meteora pool, asked for by the user when they deploy with "also buy some
// of the coin" (so a wallet that holds none of the coin can still fill the coin side of its shape).
// → { quote: { inSol, outCoin, minOutCoin, priceImpactPct }, tx? } — tx is unsigned: the user's wallet signs it.
// Refused when the swap would move the price more than 3%: in a thin pool it would cost more than it's worth.
import { connection, handle, HttpError, loadPool, pubkey, withPriority, livePriority, capCompute, snapCompute, oneComputeBudget } from "../lib/dlmm.mjs";
import { fitCompute } from "../lib/rebalance.mjs";
import { quoteBuy, stillGood } from "../lib/swapquote.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const body = await req.json().catch(() => null);
  if (!body) throw new HttpError(400, "bad json");
  const user = pubkey(body.user, "wallet");
  const sol = Number(body.sol);
  if (!(sol > 0) || sol > 1000) throw new HttpError(400, "sol must be between 0 and 1000");
  const slippagePct = Math.min(5, Math.max(0.5, Number(body.slippagePct) || 1));
  const { dlmm } = await loadPool(body.pool);
  const conn = await connection();
  const { quote, keys } = await quoteBuy(dlmm, BigInt(Math.floor(sol * 1e9)), slippagePct);
  if (body.quoteOnly) return { quote };
  stillGood(quote.minOutCoin, Number(body.minOutCoin));
  const tx = await dlmm.swap({ ...keys, user });
  oneComputeBudget(tx); // never two compute limits or prices in one transaction
  capCompute(tx, 400_000);
  withPriority(tx, await livePriority(conn, [dlmm.pubkey]));
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.feePayer = user; tx.recentBlockhash = blockhash; tx.lastValidBlockHeight = lastValidBlockHeight;
  // compute limit from a test-run of this swap with full room (+15%): a swap through a thin pool can cross more bins
  // than 400k covers. If the test-run can't be done, it keeps the 400k cap. Then onto the listed limits and fees.
  await fitCompute(conn, tx, 1_400_000);
  snapCompute(tx);
  return { quote, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64") };
});
export const config = { path: "/api/swap" };
