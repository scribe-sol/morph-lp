// Meteora DLMM program 0.13.1 (mainnet Dec 23 2026, 11:00 UTC+8) raises MINIMUM_LIQUIDITY from 1,000,000 to 2^64 shares
// per position per bin: a deposit that leaves a position with a non-zero share under that in any bin fails with
// InvalidMinimumLiquidity, and the whole open transaction with it. (Withdrawing a bin's whole share is always allowed,
// so Guardian pulls and 100% re-morph withdrawals are not affected.)
//
// A deposit's liquidity in a bin is amountX * price (Q64.64, Y raw units per X raw unit) + (amountY << 64), so the floor
// is "one raw unit of Y worth" per bin. Into a bin that already holds liquidity the share is that liquidity times the
// bin's supply over the bin's liquidity, rounded down, and every swap through a bin rounds in the bin's favour (its
// liquidity grows a hair past its supply): so exactly 1 raw Y into a traded bin is already UNDER the floor. Both sides
// therefore need a margin:
//  - X (coin above price): a few thousand raw units of a cheap coin spread over 30 bins is under a lamport per bin. That
//    is the residue a re-morph finds after a pump (the partly-crossed bin's leftover coin).
//  - Y (SOL below price): Spot puts the same raw amount in every bin, so a few dozen lamports over 30 bins is 1 lamport
//    a bin. That is the residue a re-morph finds after a dump (the partly-crossed bin's leftover SOL).
// Such a side is left in the wallet (it becomes the batch's leftover / dust) instead of failing the open. Under program
// 0.12 the same dust earned nothing, so this is safe before and after the upgrade and needs no version switch.
//
// The check is conservative: X is valued at the active bin's price (the cheapest bin that can hold X) and Y counted over
// every bin that can hold it, both as if the active bin had moved the most the open's slippage allows (slipBins) in the
// direction that spreads that side thinnest; the margin then covers rounding, Token-2022 transfer fees and bins whose
// liquidity has grown past their supply. Spot (add_liquidity_by_strategy2, SpotImBalanced) gives every X bin the same
// value and every Y bin the same amount, so the average per bin is the smallest bin, not just the mean.

/** Smallest average value of a leg's X side per bin, in raw units of Y, that this code will deposit (program floor: 1). */
export const MIN_X_BIN_VALUE_RAW_Y = 4;
/** Smallest raw Y per bin (a leg's Y side, spread evenly) that this code will deposit (program floor: 1, but see above). */
export const MIN_Y_BIN_RAW = 4;
/** The SDK's active-bin slippage when none is given (MAX_ACTIVE_BIN_SLIPPAGE). */
const SDK_DEFAULT_SLIP_BINS = 3;

/**
 * How many bins the active bin may move before the open lands, as the Meteora SDK sets it for the deposit
 * (initializePositionAndAddLiquidityByStrategy: ceil(slippage% / (binStep / 100)), 3 when no slippage is given).
 * No bin step known: 0 (judged at the active bin as read).
 */
export function activeBinSlippage(slippagePct, binStep) {
  const bs = Number(binStep);
  if (!(bs > 0)) return 0;
  const s = Number(slippagePct);
  return s > 0 ? Math.ceil(s / (bs / 100)) : SDK_DEFAULT_SLIP_BINS;
}

/**
 * True when a leg's X side is so small that some bin would get a non-zero share under the program's minimum.
 * amountX: UI units of X; price: Y per X in UI units (activeBin.pricePerToken); lo/hi: the leg's bins; activeId: active bin.
 * binStep / slipBins (optional): the active bin may fall slipBins before the open lands (X then spreads lower and wider).
 */
export function xSideBelowMinimum({ amountX, decX, decY, price, lo, hi, activeId, binStep = 0, slipBins = 0 }) {
  const ax = Number(amountX), p = Number(price);
  if (!(ax > 0) || !(p > 0)) return false; // nothing to deposit, or no price to judge by: leave it to the program
  const rawX = Math.floor(ax * 10 ** decX);
  if (rawX <= 0) return false; // rounds to nothing: no X goes in anyway
  if (hi < activeId) return false; // leg entirely below price: holds no X
  const k = Number(binStep) > 0 && slipBins > 0 ? Math.floor(slipBins) : 0;
  const bins = hi - Math.max(lo, activeId - k) + 1; // bins that can take X: the (lowest possible) active bin and above
  const pLow = p * (1 + Number(binStep || 0) / 10_000) ** -k; // price of that lowest bin
  const perBinValueRawY = (rawX * pLow * 10 ** (decY - decX)) / bins;
  return perBinValueRawY < MIN_X_BIN_VALUE_RAW_Y;
}

/**
 * True when a leg's Y side is so small that its bins would get a non-zero share under the program's minimum.
 * amountY: UI units of Y; lo/hi: the leg's bins; activeId: active bin; slipBins (optional): the active bin may rise that
 * many bins before the open lands (Y then spreads over more bins).
 */
export function ySideBelowMinimum({ amountY, decY, lo, hi, activeId, slipBins = 0 }) {
  const ay = Number(amountY);
  if (!(ay > 0)) return false;
  const rawY = Math.floor(ay * 10 ** decY);
  if (rawY <= 0) return false; // rounds to nothing: no Y goes in anyway
  if (lo > activeId) return false; // leg entirely above price: holds no Y
  const k = slipBins > 0 ? Math.floor(slipBins) : 0;
  const bins = Math.min(hi, activeId + k) - lo + 1; // bins that can take Y: the (highest possible) active bin and below
  return rawY / bins < MIN_Y_BIN_RAW;
}
