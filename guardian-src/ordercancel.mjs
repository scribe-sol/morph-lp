// Cancelling one Meteora limit order owned by a hosted keeper wallet, for a withdrawal (guardian-src/hosted.mjs).
//
// Anyone can place an order whose owner is the keeper wallet, so an order can be shaped to be hard to cancel: up to 50
// bins spread over many bin arrays (one cancel instruction lists every bin array it touches, and too many don't fit
// in one transaction), or no bins at all. So the bins are cancelled in pieces of at most MAX_ARRAYS bin arrays and
// MAX_BINS bins (smaller still if a piece is too big), and only the last piece closes the order (its rent back to the
// keeper). An order with no bins is just closed. Every piece is built by netlify/lib/sniper-tx.mjs (checked there
// against the keeper's own Sniper check) and signed only through the keeper wallet's Turnkey policy.
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { buildSniperCancel } from "../netlify/lib/sniper-tx.mjs";

export const MAX_ARRAYS = 8, MAX_BINS = 25, TX_MAX_BYTES = 1232;
const DLMM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const IDL = (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL;
const CLOSE = Buffer.from(IDL.instructions.find((i) => i.name === "close_limit_order_if_empty").discriminator);
const isClose = (ix) => ix.programId.toBase58() === DLMM_ID && Buffer.from(ix.data).subarray(0, 8).equals(CLOSE);
const arrayOf = (bin) => dlmmPkg.binIdToBinArrayIndex(new BN(bin)).toNumber();
const size = (tx) => { try { return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length; } catch { return Infinity; } };

/** bins → pieces of at most maxArrays bin arrays and maxBins bins, in bin order. */
export function binPieces(bins, { maxArrays = MAX_ARRAYS, maxBins = MAX_BINS } = {}) {
  const sorted = [...new Set(bins)].sort((a, b) => a - b), out = [];
  let cur = [], arrays = new Set();
  for (const b of sorted) {
    const a = arrayOf(b);
    if (cur.length && (cur.length >= maxBins || (!arrays.has(a) && arrays.size >= maxArrays))) { out.push(cur); cur = []; arrays = new Set(); }
    cur.push(b); arrays.add(a);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * The transactions that empty and close one order, in order. dlmm: the pool (DLMM.create); order: { id, bins };
 * wallet / pool: base58. Each transaction fits; only the last one closes the order.
 */
export async function cancelOrderTxs(dlmm, order, { wallet, pool }) {
  const { PublicKey } = await import("@solana/web3.js");
  if (!order.bins.length) {
    const tx = await dlmm.closeLimitOrderIfEmpty({ limitOrder: new PublicKey(order.id), owner: new PublicKey(wallet), rentReceiver: new PublicKey(wallet) });
    return [tx];
  }
  const txs = [];
  const build = async (bins) => {
    const { tx } = await buildSniperCancel(dlmm, { type: "cancel", id: order.id, side: "bid", bins }, { wallet, pool });
    if (size(tx) <= TX_MAX_BYTES) return [tx];
    if (bins.length === 1) throw new Error("a limit-order cancel doesn't fit in one transaction even for one bin");
    const mid = Math.ceil(bins.length / 2);
    return [...(await build(bins.slice(0, mid))), ...(await build(bins.slice(mid)))];
  };
  for (const piece of binPieces(order.bins)) txs.push(...(await build(piece)));
  // only the last piece closes the order: before that it still has bins
  for (const tx of txs.slice(0, -1)) tx.instructions = tx.instructions.filter((ix) => !isClose(ix));
  return txs;
}
