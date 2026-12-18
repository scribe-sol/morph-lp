// Sniper transaction builder (roadmap Phase 8 "Atlas"): turns one planned Sniper action (keeper-src/sniper.mjs) into an
// UNSIGNED Meteora limit-order transaction with the pinned SDK (@meteora-ag/dlmm 1.9.14: DLMM#placeLimitOrder,
// DLMM#cancelLimitOrder). Nothing here signs or sends. Every transaction it returns has passed
// keeper-src/sniperguard.mjs#checkSniperTx against the exact action and the pool as the SDK read it from chain (the
// keeper runs the same check again, with the pool as it reads it itself, before it signs).
//
// A place needs two signatures: the wallet's, and the new limit-order account's (a fresh keypair made here, returned as
// `limitOrder`; it holds no funds and is only used once). Amounts are floored to base units, so a transaction can only
// put in less than planned, never more; `sent` is what it really puts in (UI units), for commitPlace. A take-profit is
// refused if any of its bins, priced by the SDK (decimals applied), sits under the action's floor.
//
// Not wired into any function or the keeper yet.
import { Keypair, PublicKey } from "@solana/web3.js";
import { getTransferFeeConfig } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "./dlmm-sdk.cjs";
import { checkSniperTx, poolInfo, WSOL } from "../../keeper-src/sniperguard.mjs";

const isSupportLimitOrder = dlmmPkg.isSupportLimitOrder;
export const MAX_BINS = 50;
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

/** UI amount → base units, floored (never more than asked). Throws on anything that can't be represented exactly. */
export function toBase(amount, decimals) {
  if (!(typeof amount === "number" && Number.isFinite(amount) && amount >= 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 12) throw new Error("bad amount or decimals");
  const v = Math.floor(amount * 10 ** decimals);
  if (!Number.isSafeInteger(v)) throw new Error("amount too large");
  return BigInt(v * 10 ** -decimals > amount ? v - 1 : v);
}
const fromBase = (b, decimals) => Number(b) / 10 ** decimals;

/** SOL per coin of a bin, as the SDK prices it (decimals applied). */
export function binUiPrice(dlmm, binId) {
  return Number(dlmm.fromPricePerLamport(Number(dlmmPkg.getPriceOfBinByBinId(binId, dlmm.lbPair.binStep))));
}

function poolChecks(dlmm, pool) {
  const pair = dlmm?.pubkey?.toBase58?.();
  if (!pair || typeof pool !== "string" || pair !== pool) throw new Error("not this Sniper's pool");
  if (!isSupportLimitOrder(dlmm.lbPair)) throw new Error("this pool doesn't take limit orders (a liquidity-mining pool, or rewards set)");
  if (dlmm.tokenY?.mint?.address?.toBase58?.() !== WSOL || dlmm.tokenX?.mint?.address?.toBase58?.() === WSOL) throw new Error("the Sniper needs the coin as token X and SOL as token Y");
  // Token-2022 coins with a transfer fee or a transfer hook: amounts in and out wouldn't match the ledger (and a hook runs
  // someone's program on every transfer): refused
  if (dlmm.tokenX.owner?.toBase58?.() === TOKEN22 && getTransferFeeConfig(dlmm.tokenX.mint)) throw new Error("the coin charges a transfer fee (Token-2022): not supported");
  if ((dlmm.tokenX.transferHookAccountMetas || []).length || (dlmm.tokenY.transferHookAccountMetas || []).length) throw new Error("the coin has a transfer hook: not supported");
}

/**
 * action: a "place" action from planSniper. dlmm: a DLMM instance (DLMM.create) for the Sniper's pool, refreshed.
 * opts.pool: the Sniper ledger's pool address. Returns { tx (unsigned), limitOrder (Keypair: must also sign), sent (UI
 * units), bins (base units) }.
 */
export async function buildSniperPlace(dlmm, action, { wallet, pool, newKeypair = () => Keypair.generate(), allowBinArrayInit = false, maxPrioritySol } = {}) {
  const me = new PublicKey(wallet);
  if (action?.type !== "place" || (action.side !== "bid" && action.side !== "ask")) throw new Error("not a place action");
  poolChecks(dlmm, pool);
  const bins = action.bins || [];
  if (!bins.length || bins.length > MAX_BINS) throw new Error(`1 to ${MAX_BINS} bins`);
  const active = dlmm.lbPair.activeId;
  for (let i = 0; i < bins.length; i++) {
    if (!Number.isInteger(bins[i].id) || (i > 0 && bins[i].id <= bins[i - 1].id)) throw new Error("bins must be increasing integers");
    if (action.side === "bid" ? bins[i].id >= active : bins[i].id <= active) throw new Error(`a ${action.side} must sit ${action.side === "bid" ? "below" : "above"} the active bin (price moved: re-plan)`);
  }
  if (action.side === "ask") {
    const floor = Number(action.floor);
    if (!(floor > 0)) throw new Error("a take-profit needs its cost floor");
    const lowest = binUiPrice(dlmm, bins[0].id);
    if (!(lowest >= floor * (1 - 1e-9))) throw new Error(`a take-profit bin is priced ${lowest} SOL per coin, under its floor ${floor}`);
  }
  const dec = action.side === "bid" ? dlmm.tokenY.mint.decimals : dlmm.tokenX.mint.decimals;
  const base = bins.map((b) => ({ id: b.id, amount: toBase(b.amount, dec) }));
  if (base.some((b) => b.amount <= 0n)) throw new Error("an amount rounds to zero");
  const kp = newKeypair();
  const tx = await dlmm.placeLimitOrder({ owner: me, payer: me, sender: me, limitOrder: kp.publicKey,
    params: { isAskSide: action.side === "ask", relativeBin: null, bins: base.map((b) => ({ id: b.id, amount: new BN(b.amount.toString()) })) } });
  const why = checkSniperTx(tx, { kind: "place", side: action.side, order: kp.publicKey, bins: base }, { me: me.toBase58(), pool: poolInfo(dlmm), allowBinArrayInit, ...(maxPrioritySol != null ? { maxPrioritySol } : {}) });
  if (why) throw new Error(`refused: ${why}`);
  const total = base.reduce((t, b) => t + b.amount, 0n);
  return { tx, limitOrder: kp, sent: fromBase(total, dec), bins: base };
}

/** action: a "cancel" action from planSniper (all of the order's bins). Returns { tx (unsigned) }. */
export async function buildSniperCancel(dlmm, action, { wallet, pool, maxPrioritySol } = {}) {
  const me = new PublicKey(wallet);
  if (action?.type !== "cancel" || !action.id || !Array.isArray(action.bins) || !action.bins.length) throw new Error("not a cancel action");
  poolChecks(dlmm, pool);
  const order = new PublicKey(action.id);
  const tx = await dlmm.cancelLimitOrder({ limitOrderPubkey: order, owner: me, rentReceiver: me, binIds: [...action.bins] });
  const why = checkSniperTx(tx, { kind: "cancel", order, bins: action.bins }, { me: me.toBase58(), pool: poolInfo(dlmm), ...(maxPrioritySol != null ? { maxPrioritySol } : {}) });
  if (why) throw new Error(`refused: ${why}`);
  return { tx };
}
