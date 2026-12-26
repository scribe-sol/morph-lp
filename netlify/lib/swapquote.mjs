// A quote for spending SOL in a coin's own Meteora pool, with the limits every Morph swap keeps (/api/swap, and MORPH Eats).
import BN from "bn.js";
import { HttpError } from "./dlmm.mjs";
const SOL = "So11111111111111111111111111111111111111112";
export const MAX_IMPACT_PCT = 3;
/** lamports: BigInt. → { q (the SDK's), quote, keys (what dlmm.swap needs besides the user) }. Refuses a swap that moves the price more than 3%. */
export async function quoteBuy(dlmm, lamports, slippagePct) {
  const mx = dlmm.tokenX.publicKey.toBase58(), my = dlmm.tokenY.publicKey.toBase58();
  if (mx !== SOL && my !== SOL) throw new HttpError(400, "not a coin/SOL pool");
  const solIsY = my === SOL;
  const swapForY = !solIsY; // in: SOL. SOL is X → swapping X for Y; SOL is Y → swapping Y for X
  const decIn = solIsY ? dlmm.tokenY.mint.decimals : dlmm.tokenX.mint.decimals;
  const decOut = solIsY ? dlmm.tokenX.mint.decimals : dlmm.tokenY.mint.decimals;
  const sol = Number(lamports) / 10 ** decIn;
  await dlmm.refetchStates();
  const arrays = await dlmm.getBinArrayForSwap(swapForY, 6);
  let q;
  try { q = dlmm.swapQuote(new BN(lamports.toString()), swapForY, new BN(Math.round(slippagePct * 100)), arrays); }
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
  return { q, quote, keys: { inToken: solIsY ? dlmm.tokenY.publicKey : dlmm.tokenX.publicKey, outToken: solIsY ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey, inAmount: q.consumedInAmount, minOutAmount: q.minOutAmount, lbPair: dlmm.pubkey, binArraysPubkey: q.binArraysPubkey } };
}
/** The swap is built against the quote the person saw: if the pool moved against them since, refuse instead of re-pricing. */
export function stillGood(minNow, minSeen) {
  if (Number.isFinite(minSeen) && minSeen > 0 && minNow < minSeen * 0.999) throw new HttpError(409, "The price moved since you looked. Check the new quote and try again.");
}
