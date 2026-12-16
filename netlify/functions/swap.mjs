// POST /api/swap { pool, user, sol, slippagePct?, quoteOnly? }
// A one-time SOL → coin swap on the coin's own Meteora pool, asked for by the user when they deploy with "also buy some
// of the coin" (so a wallet that holds none of the coin can still fill the coin side of its shape).
// → { quote: { inSol, outCoin, minOutCoin, priceImpactPct }, tx? } — tx is unsigned: the user's wallet signs it.
// Refused when the swap would move the price more than 3%: in a thin pool it would cost more than it's worth.
import BN from "bn.js";
import { connection, handle, HttpError, loadPool, pubkey, withPriority, livePriority, capCompute, snapCompute, oneComputeBudget } from "../lib/dlmm.mjs";
import { fitCompute } from "../lib/rebalance.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const MAX_IMPACT_PCT = 3;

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
  const mx = dlmm.tokenX.publicKey.toBase58(), my = dlmm.tokenY.publicKey.toBase58();
  if (mx !== SOL && my !== SOL) throw new HttpError(400, "not a coin/SOL pool");
  const solIsY = my === SOL;
  const swapForY = !solIsY; // in: SOL. SOL is X → swapping X for Y; SOL is Y → swapping Y for X
  const decIn = solIsY ? dlmm.tokenY.mint.decimals : dlmm.tokenX.mint.decimals;
  const decOut = solIsY ? dlmm.tokenX.mint.decimals : dlmm.tokenY.mint.decimals;
  const inUnits = new BN(BigInt(Math.floor(sol * 10 ** decIn)).toString());
  await dlmm.refetchStates();
  const arrays = await dlmm.getBinArrayForSwap(swapForY, 6);
  let q;
  try { q = dlmm.swapQuote(inUnits, swapForY, new BN(Math.round(slippagePct * 100)), arrays); }
  catch (e) { throw new HttpError(400, `This pool can't fill that swap right now (${String(e?.message ?? e).slice(0, 120)}).`); }
  const impact = Number(q.priceImpact?.toString?.() ?? 0);
  const used = Number(q.consumedInAmount.toString()) / 10 ** decIn;
  const quote = {
    inSol: used, outCoin: Number(q.outAmount.toString()) / 10 ** decOut, minOutCoin: Number(q.minOutAmount.toString()) / 10 ** decOut,
    priceImpactPct: Math.round(impact * 100) / 100, slippagePct,
  };
  if (!(quote.outCoin > 0)) throw new HttpError(400, "This pool has no coin to sell into that swap right now.");
  if (used < sol * 0.99) throw new HttpError(400, `This pool can only take ${used.toFixed(4)} SOL of that swap right now. Buy less, or skip it.`);
  if (impact > MAX_IMPACT_PCT) throw new HttpError(400, `That swap would move this pool's price ${quote.priceImpactPct}%, more than the ${MAX_IMPACT_PCT}% limit. Buy less, or skip it: in a pool this thin it would cost more than it's worth.`);
  if (body.quoteOnly) return { quote };
  // the swap is built against the quote the user saw: if the pool moved against them since, refuse instead of re-pricing
  const approved = Number(body.minOutCoin);
  if (Number.isFinite(approved) && approved > 0 && quote.minOutCoin < approved * 0.999) throw new HttpError(409, "The price moved since you looked. Check the new quote and try again.");
  const tx = await dlmm.swap({
    inToken: solIsY ? dlmm.tokenY.publicKey : dlmm.tokenX.publicKey,
    outToken: solIsY ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey,
    inAmount: q.consumedInAmount, minOutAmount: q.minOutAmount,
    lbPair: dlmm.pubkey, user, binArraysPubkey: q.binArraysPubkey,
  });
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
