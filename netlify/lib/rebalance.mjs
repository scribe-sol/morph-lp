// Rebalancing, shared by the website (/api/rebalance) and the keeper (`morph keep`).
//
// Morph's evolved shape has a rebalance trigger: when price drifts more than
// trigger × halfWidth bins from the shape's centre, the shape is moved back onto
// price. On-chain that is three steps, built here as plain transactions:
//   1. withdraw everything from the Morph positions (and claim fees, close them)
//   2. swap on the same pool to the token mix the shape needs at the new price
//   3. reopen the same shape centred on the current active bin
// Nothing here signs for the owner. The website has the wallet sign; the keeper
// signs locally with the owner's own keypair.
import { Keypair, PublicKey, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import BN from "bn.js";
import { withPriority, livePriority, capCompute, snapCompute, snapLimitUp, oneComputeBudget } from "./dlmm.mjs";
import { pickPdaPositions, openPdaPositionTx } from "./pdapos.mjs";
import { legsForHeld } from "./mix.mjs";
import { xSideBelowMinimum, ySideBelowMinimum, activeBinSlippage } from "./minliq.mjs";
// What a single open (init position + add, up to 69 bins) or withdraw (remove + claim + close) needs at most.
// Measured on mainnet: 54k to 254k units. The SDK falls back to 1.4M when it can't simulate (the tokens
// only reach the wallet after the withdraw), and priority fees are charged on that limit.
const OPEN_CU = 800_000, WITHDRAW_CU = 450_000; // limits used only when a transaction can't be test-run first
const FIT_CAP = 1_400_000; // a test-run sets the real limit (+15%), up to Solana's maximum
// An open that also creates bin arrays (a range the pool hasn't used yet) needs more than OPEN_CU: each new bin
// array gets this much more on top when the open can't be test-run (up to Solana's maximum).
const BIN_ARRAY_CU = 250_000;
const INIT_BIN_ARRAY = "235613b94ed44bd3"; // Meteora DLMM initialize_bin_array
const DLMM_PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const newBinArrays = (tx) => tx.instructions.filter((i) => i.programId.equals(DLMM_PROGRAM) && Buffer.from(i.data).subarray(0, 8).toString("hex") === INIT_BIN_ARRAY).length;

/** Lower a transaction's compute-unit limit to what a simulation used plus 15%, rounded up to a listed limit (never above `cap`). */
export async function fitCompute(conn, tx, cap) {
  if (!cap) return null;
  const cb = ComputeBudgetProgram.programId.toBase58();
  let ix = tx.instructions.find((i) => i.programId.toBase58() === cb && i.data[0] === 2);
  const prev = ix ? ix.data.readUInt32LE(1) : null;
  // the test-run gets the full cap, so a transaction that needs more than its current limit still measures cleanly
  if (ix) ix.data.writeUInt32LE(cap, 1); else { ix = ComputeBudgetProgram.setComputeUnitLimit({ units: cap }); tx.instructions.unshift(ix); }
  const restore = () => { if (prev == null) tx.instructions.splice(tx.instructions.indexOf(ix), 1); else ix.data.writeUInt32LE(prev, 1); };
  try {
    const r = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, replaceRecentBlockhash: true });
    const used = r.value.err ? 0 : Number(r.value.unitsConsumed) || 0;
    if (!(used > 0)) { restore(); return null; }
    const limit = Math.min(cap, snapLimitUp(Math.ceil(used * 1.15))); // one of the listed limits (see dlmm.mjs CU_LIMITS)
    ix.data.writeUInt32LE(limit, 1);
    return limit;
  } catch { restore(); return null; }
}

const SOL_MINT = "So11111111111111111111111111111111111111112";
export const MIXES = ["sol", "token", "both"];
export const MAX_SWAP_PCT = 50; // a mix swap never moves more than this share of the value
const HELD_MIN_SHARE = 0.01;    // with `mix`, a side worth at least 1% of the value gets legs (less is dust, not worth a position)

const big = (v) => BigInt(typeof v === "string" ? v : v?.toString?.() ?? "0");
const toUnits = (v, d) => new BN(BigInt(Math.max(0, Math.floor(v * 10 ** d))).toString());

/** Morph positions are contiguous segments of one shape, so their union is centred on the shape. */
export function summarize(positions, activeBinId, decX, decY) {
  if (!positions.length) return null;
  let lo = Infinity, hi = -Infinity, x = 0n, y = 0n, fx = 0n, fy = 0n;
  for (const p of positions) {
    const d = p.positionData;
    lo = Math.min(lo, d.lowerBinId); hi = Math.max(hi, d.upperBinId);
    x += big(d.totalXAmount); y += big(d.totalYAmount); fx += big(d.feeX); fy += big(d.feeY);
  }
  const center = Math.round((lo + hi) / 2), halfWidth = Math.round((hi - lo) / 2);
  return {
    lowerBinId: lo, upperBinId: hi, center, halfWidth,
    drift: activeBinId - center,
    amountX: Number(x) / 10 ** decX, amountY: Number(y) / 10 ** decY,
    feeX: Number(fx) / 10 ** decX, feeY: Number(fy) / 10 ** decY,
  };
}

/** Is the shape far enough off price to rebalance? trigger is the genome's fraction of halfWidth. */
export function needsRebalance(sum, trigger) {
  if (!sum || !(sum.halfWidth > 0)) return false;
  return Math.abs(sum.drift) > trigger * sum.halfWidth;
}

/**
 * Volatility-aware width. Meteora tracks how many bins price has crossed recently
 * (the pool's volatility accumulator, the same number behind its dynamic fee).
 * Calm pool → the shape is redrawn up to 20% tighter, so each trade earns more.
 * Wild pool → up to 40% wider, so price stays inside it longer.
 * Segments stay contiguous and each stays under Meteora's 70-bin position limit.
 */
export function volatilityOf(dlmm) {
  const v = Number(dlmm.lbPair?.vParameters?.volatilityAccumulator ?? 0);
  const max = Number(dlmm.lbPair?.parameters?.maxVolatilityAccumulator ?? 0);
  if (!(max > 0)) return { ratio: null, factor: 1, max: 0 }; // can't read it: keep the evolved width
  const ratio = Math.min(1, Math.max(0, v / max));
  return { ratio, factor: 0.8 + 0.6 * ratio, max };
}

export function scaleLegs(legs, factor) {
  if (!(factor > 0) || Math.abs(factor - 1) < 0.02) return legs;
  const out = [];
  for (const l of legs) {
    let from = Math.round(l.fromOffset * factor), to = Math.round((l.toOffset + 1) * factor) - 1;
    // keep sides: a leg fully above price stays above, fully below stays below
    if (l.fromOffset > 0) from = Math.max(1, from);
    if (l.toOffset < 0) to = Math.min(-1, to);
    if (out.length) from = Math.max(from, out[out.length - 1].toOffset + 1);
    if (to < from) to = from;
    // wider than one position allows: split it into equal parts, sharing its amounts by width
    const parts = Math.ceil((to - from + 1) / 69), width = to - from + 1;
    for (let k = 0, at = from; k < parts; k++) {
      const end = k === parts - 1 ? to : at + Math.ceil(width / parts) - 1;
      const share = (end - at + 1) / width;
      out.push({ ...l, fromOffset: at, toOffset: end, xValueShare: l.xValueShare * share, yValueShare: l.yValueShare * share, valueShare: (l.valueShare ?? 0) * share });
      at = end + 1;
    }
  }
  return out;
}

export async function positionsOf(dlmm, owner, only) {
  const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(owner);
  const keep = only?.length ? new Set(only) : null;
  return { activeBin, positions: userPositions.filter((p) => !keep || keep.has(p.publicKey.toBase58())) };
}

/**
 * Build the full rebalance for `owner`: remove → swap → reopen.
 * legs: the shape's segments [{ fromOffset, toOffset, xValueShare, yValueShare }] (from planSegments).
 * Returns transactions in send order; reopen transactions are partially signed by their new position keys.
 * pdaPositions (website opt-in, never the keeper): reopen each segment at a program address (initialize_position_pda)
 * that the wallet alone signs for; opened[].pda says which. A segment wider than PDA_MAX_WIDTH, or whose nearby
 * addresses are all taken, keeps the position-key path (positionKeys, else a fresh key).
 *
 * mix ("sol" | "token" | "both", optional): the owner's deposit choice. Without it everything below behaves exactly as
 * before (coinTarget, maxSwapPct and allowSell are ignored). With it:
 *   - whatever the wallet holds after the withdraw is reopened (legsForHeld): a one-sided shape that was traded
 *     through gets mirrored legs for the other token instead of leaving it in the wallet;
 *   - the swap runs only if allowSwap (old behaviour, toward the shape's mix), or coinTarget (0–1) is set and the coin
 *     share is below it (buy coin toward it), or a sale is due and allowSell === true (sell coin toward coinTarget, or
 *     toward the shape's mix when no coinTarget). A mix swap moves at most maxSwapPct (≤ 50, default 50) % of the value.
 *   - the result adds mix, heldLegs (the legs actually filled) and swap.reason ("allowSwap" | "coinTarget" | "allowSell").
 * Coin vs SOL: coinIsX = mintX is not wrapped SOL (same rule as functions/rebalance.mjs); see mix.mjs for the sides.
 */
export async function buildRebalance({ conn, dlmm, owner, legs, only, slippagePct = 1, keep = 0.995, addX = 0, addY = 0, preTxs = [], centerBinId = null, holdBack = 0, noScale = false, feeKeep = 0, positionKeys = null, allowSwap = false, pdaPositions = false, mix = null, coinTarget = null, maxSwapPct = null, allowSell = false }) {
  if (!Array.isArray(legs) || !legs.length) throw new Error("no shape to rebalance into");
  const withMix = MIXES.includes(mix);
  await dlmm.refetchStates();
  const vol = volatilityOf(dlmm);
  if (!noScale) legs = scaleLegs(legs, vol.factor);
  const { activeBin, positions } = await positionsOf(dlmm, owner, only);
  if (!positions.length) throw new Error("no Morph positions found for this wallet in this pool");
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  const price = Number(activeBin.pricePerToken); // Y per X
  const before = summarize(positions, activeBin.binId, decX, decY);

  // 1) withdraw everything, claim fees, close the old positions (their rent comes back)
  const txs = [], kinds = [], signers = [];
  // anything that must run first (e.g. claiming creator fees into the wallet)
  for (const p of preTxs) { txs.push(p.tx); kinds.push(p.kind); signers.push(null); }
  for (const p of positions) {
    const d = p.positionData;
    const empty = big(d.totalXAmount) === 0n && big(d.totalYAmount) === 0n && big(d.feeX) === 0n && big(d.feeY) === 0n;
    const out = empty
      ? [await dlmm.closePosition({ owner, position: p })]
      : await dlmm.removeLiquidity({ user: owner, position: p.publicKey, fromBinId: d.lowerBinId, toBinId: d.upperBinId, bps: new BN(10000), shouldClaimAndClose: true });
    for (const t of [out].flat()) { txs.push(t); kinds.push("withdraw"); signers.push(null); }
  }

  // 2) swap to the mix the shape needs at today's price
  // plus anything extra the owner is adding from their wallet (e.g. coin to fill the side above price)
  // feeKeep (0–1): that share of the claimed fees stays in the wallet instead of going back into the shape
  // (community fee split: part back into the pool, part to the owner, part to the Morph treasury).
  const fk = Math.min(1, Math.max(0, Number(feeKeep) || 0));
  const keptFees = { x: before.feeX * fk, y: before.feeY * fk };
  let X = before.amountX + before.feeX - keptFees.x + Math.max(0, addX), Y = before.amountY + before.feeY - keptFees.y + Math.max(0, addY);
  // coin can only sit at or above price, SOL at or below: count each side's share only where it can go
  const centre = Number.isInteger(centerBinId) ? centerBinId : activeBin.binId;
  const xs0 = legs.reduce((s, l) => s + (centre + l.toOffset >= activeBin.binId ? l.xValueShare : 0), 0);
  const ys0 = legs.reduce((s, l) => s + (centre + l.fromOffset <= activeBin.binId ? l.yValueShare : 0), 0);
  const V = X * price + Y, wantXValue = (V * xs0) / (xs0 + ys0);
  const gap = X * price - wantXValue; // >0: too much X
  let swap = null;
  // The swap is quoted now but runs after the withdrawal. If most of the pool is our own liquidity,
  // the quote would be against liquidity that's gone by then, so skip it and reopen with the mix we have.
  let ownShare = 1;
  try {
    const [rx, ry] = await Promise.all([conn.getTokenAccountBalance(dlmm.lbPair.reserveX), conn.getTokenAccountBalance(dlmm.lbPair.reserveY)]);
    const poolV = Number(rx.value.uiAmount || 0) * price + Number(ry.value.uiAmount || 0);
    const ownV = (before.amountX + before.feeX) * price + before.amountY + before.feeY;
    ownShare = poolV > 0 ? ownV / poolV : 1;
  } catch { /* unknown: be safe */ }
  // A re-morph rebuilds from what the wallet holds (coin above price, SOL below) and doesn't swap,
  // unless the caller asks for it: swapping through the pool just withdrawn from buys high and sells low.
  // move: the value (in Y) to swap, >0 = X→Y. Without mix only allowSwap can set it (as before).
  let move = allowSwap ? gap : 0, reason = allowSwap ? "allowSwap" : null;
  if (withMix && !allowSwap && V > 0) {
    const coinIsX = dlmm.tokenX.publicKey.toBase58() !== SOL_MINT;
    const coinV = coinIsX ? X * price : Y, share = coinV / V;
    const cap = V * Math.min(MAX_SWAP_PCT, Math.max(0, Number.isFinite(maxSwapPct) ? maxSwapPct : MAX_SWAP_PCT)) / 100;
    const target = Number.isFinite(coinTarget) ? Math.min(1, Math.max(0, coinTarget)) : null;
    // coin value to buy (>0) or sell (<0)
    let coinMove = 0;
    if (target != null && share < target) { coinMove = (target - share) * V; reason = "coinTarget"; }
    else if (allowSell === true && target != null && share > target) { coinMove = (target - share) * V; reason = "allowSell"; }
    else if (allowSell === true && target == null) {
      const shapeCoinGap = coinIsX ? gap : -gap; // >0: more coin than the shape wants
      if (shapeCoinGap > 0) { coinMove = -shapeCoinGap; reason = "allowSell"; }
    }
    coinMove = Math.sign(coinMove) * Math.min(Math.abs(coinMove), cap);
    // selling coin is X→Y when coin is X; buying coin is X→Y when SOL is X
    move = coinIsX ? -coinMove : coinMove;
    if (!coinMove) reason = null;
  }
  if (move && Math.abs(move) > V * 0.01 && ownShare < 0.5) {
    // In a thin or brand-new pool (often only your own liquidity, now withdrawn) there may be nothing
    // to swap against. Then skip the swap and reopen with the mix you have: X above price, Y below.
    try {
      const swapForY = move > 0;
      const inAmt = swapForY ? move / price : -move;
      const inUnits = toUnits(inAmt, swapForY ? decX : decY);
      const arrays = await dlmm.getBinArrayForSwap(swapForY, 6);
      const q = dlmm.swapQuote(inUnits, swapForY, new BN(Math.round(slippagePct * 100)), arrays);
      const impact = Number(q.priceImpact?.toString?.() ?? 0);
      if (q.consumedInAmount.gtn(0) && impact < 5) {
        const minOut = Number(q.minOutAmount.toString()) / 10 ** (swapForY ? decY : decX);
        const used = Number(q.consumedInAmount.toString()) / 10 ** (swapForY ? decX : decY);
        const tx = await dlmm.swap({
          inToken: swapForY ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey,
          outToken: swapForY ? dlmm.tokenY.publicKey : dlmm.tokenX.publicKey,
          inAmount: q.consumedInAmount, minOutAmount: q.minOutAmount,
          lbPair: dlmm.pubkey, user: owner, binArraysPubkey: q.binArraysPubkey,
        });
        txs.push(tx); kinds.push("swap"); signers.push(null);
        if (swapForY) { X -= used; Y += minOut; } else { Y -= used; X += minOut; }
        swap = { direction: swapForY ? "X→Y" : "Y→X", in: used, minOut, priceImpactPct: impact, ...(withMix ? { reason } : {}) };
      }
    } catch { /* not enough liquidity to swap against: reopen with the current mix */ }
  }

  // With a mix, everything held goes back in: a side the shape has no legs for gets the other side's legs mirrored
  // (e.g. coin bought through a SOL bid wall becomes a coin sell wall above price), instead of staying in the wallet.
  let xs = xs0, ys = ys0;
  if (withMix) {
    const Vnow = X * price + Y;
    const held = (v) => v > 0 && Vnow > 0 && v / Vnow >= HELD_MIN_SHARE;
    legs = legsForHeld(legs, held(X * price), held(Y));
    xs = legs.reduce((s, l) => s + (centre + l.toOffset >= activeBin.binId ? l.xValueShare : 0), 0);
    ys = legs.reduce((s, l) => s + (centre + l.fromOffset <= activeBin.binId ? l.yValueShare : 0), 0);
  }
  const heldLegs = [];

  // 3) reopen the same shape on the current active bin (a hair under 100% to absorb rounding and fees).
  // centerBinId: centre the shape on another bin (a satellite pool follows the main pool's price).
  // holdBack: leave this share of everything in the wallet (it is moved to another pool next).
  // Coin can only sit above this pool's active bin and SOL below it, wherever the shape is centred.
  const hb = Math.min(0.5, Math.max(0, Number(holdBack) || 0)), use = keep * (1 - hb);
  const opened = [], plan = [];
  const binStep = dlmm.lbPair?.binStep, slipBins = activeBinSlippage(slippagePct, binStep);
  for (const l of legs) {
    const lo = centre + l.fromOffset, hi = centre + l.toOffset;
    let amountX = hi < activeBin.binId || xs <= 0 ? 0 : (X * use * l.xValueShare) / xs;
    let amountY = lo > activeBin.binId || ys <= 0 ? 0 : (Y * use * l.yValueShare) / ys;
    // dust too thin for DLMM 0.13.1's per-bin minimum stays in the wallet (leftover) instead of failing the open
    const ml = { decX, decY, price, lo, hi, activeId: activeBin.binId, binStep, slipBins };
    if (xSideBelowMinimum({ amountX, ...ml })) amountX = 0;
    if (ySideBelowMinimum({ amountY, ...ml })) amountY = 0;
    if (amountX <= 0 && amountY <= 0) continue;
    plan.push({ lo, hi, amountX, amountY });
    if (withMix) heldLegs.push({ fromOffset: l.fromOffset, toOffset: l.toOffset, xValueShare: l.xValueShare, yValueShare: l.yValueShare, ...(l.mirrored ? { mirrored: true } : {}) });
  }
  // leftover: what this batch withdraws (or is given) but doesn't put back, in raw base units. `keep` (a hair under 100%)
  // stays because the opens are planned from the positions' reported amounts before the withdraw lands: per-bin
  // rounding can free slightly less, and the SOL side is wrapped from the same wallet SOL that pays this batch's fees and
  // rent, so asking for every last unit could fail an open halfway. A side with no leg to take it stays too. The share
  // held back (holdBack, moved to another pool on purpose) and the fees kept (feeKeep) are not leftover.
  const rawOf = (v, d) => BigInt(toUnits(v, d).toString());
  let inX = 0n, inY = 0n;
  for (const p of plan) { inX += rawOf(p.amountX, decX); inY += rawOf(p.amountY, decY); }
  const lx = rawOf(X * (1 - hb), decX) - inX, ly = rawOf(Y * (1 - hb), decY) - inY;
  const leftover = { x: (lx > 0n ? lx : 0n).toString(), y: (ly > 0n ? ly : 0n).toString(), decX, decY, xIsSol: dlmm.tokenX.publicKey.toBase58() === SOL_MINT };
  // pdaPositions: a free program address per segment, picked up front (one account lookup). An old position this
  // batch closes still exists now, so a reopen on exactly the same bins is nudged instead of reusing its address.
  const picks = pdaPositions
    ? await pickPdaPositions(conn, { lbPair: dlmm.pubkey, owner, programId: dlmm.program.programId, activeId: activeBin.binId,
      legs: plan.map((p) => ({ lo: p.lo, hi: p.hi, needX: p.amountX > 0, needY: p.amountY > 0 })) })
    : null;
  for (const [k, { lo, hi, amountX, amountY }] of plan.entries()) {
    const pick = picks?.[k] ?? null;
    if (pick) {
      // wallet-only: the position is a program address, nothing else signs
      const tx = await openPdaPositionTx(dlmm, { pick, user: owner, totalXAmount: toUnits(amountX, decX), totalYAmount: toUnits(amountY, decY), strategyType: 0 /* Spot */, slippage: slippagePct });
      txs.push(tx); kinds.push("open"); signers.push(null);
      opened.push({ position: pick.position.toBase58(), fromBinId: pick.lo, toBinId: pick.hi, amountX, amountY, pda: true });
      continue;
    }
    // positionKeys: the browser made these keys and signs with them AFTER the wallet signs (Phantom wants to sign first).
    // Without them (keeper), a fresh key is made here and signs before the keeper's wallet does.
    const given = positionKeys?.[opened.length] ?? null;
    const position = given ? null : Keypair.generate();
    const positionPubKey = given ?? position.publicKey;
    const tx = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey, user: owner,
      totalXAmount: toUnits(amountX, decX), totalYAmount: toUnits(amountY, decY),
      strategy: { minBinId: lo, maxBinId: hi, strategyType: 0 /* Spot */ },
      slippage: slippagePct,
    });
    txs.push(tx); kinds.push("open"); signers.push(position);
    opened.push({ position: positionPubKey.toBase58(), fromBinId: lo, toBinId: hi, amountX, amountY, ...(pdaPositions ? { pda: false } : {}) });
  }

  // one fresh blockhash and fee payer for the whole batch, then the new position keys sign
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const micro = await livePriority(conn, [dlmm.pubkey]);
  txs.forEach((t, i) => {
    oneComputeBudget(t); // never two compute limits or prices in one transaction (SDK instructions bring their own)
    if (kinds[i] === "open") capCompute(t, Math.min(FIT_CAP, snapLimitUp(OPEN_CU + BIN_ARRAY_CU * newBinArrays(t))));
    if (kinds[i] === "withdraw") capCompute(t, WITHDRAW_CU);
    withPriority(t, micro);
    t.feePayer = owner; t.recentBlockhash = blockhash; t.lastValidBlockHeight = lastValidBlockHeight;
  });
  // the priority fee is charged on the compute-unit limit, so set each limit from a simulation of that transaction
  // (+15%) instead of the fixed caps. A transaction that can't be simulated yet (an open that needs the funds a
  // withdrawal earlier in the batch frees up) keeps its cap. Done before anything signs: signatures cover the limit.
  await Promise.all(txs.map((t, i) => fitCompute(conn, t, kinds[i] === "withdraw" || kinds[i] === "open" ? FIT_CAP : null)));
  txs.forEach((t, i) => { snapCompute(t); if (signers[i]) t.partialSign(signers[i]); });
  return { txs, kinds, activeBinId: activeBin.binId, price, before, swap, opened, volatility: noScale ? null : vol, heldBack: hb, compounded: { feeX: before.feeX - keptFees.x, feeY: before.feeY - keptFees.y }, keptFees, added: { x: addX, y: addY }, leftover, ...(withMix ? { mix, heldLegs } : {}) };
}

export const asPubkey = (s) => new PublicKey(s);
