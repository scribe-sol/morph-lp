import { render, Shape } from "./genome.js";
import { MarketPath } from "./market.js";

/**
 * A bin-level simulator of a Meteora DLMM position.
 *
 * - Bins are constant-sum: each bin trades at its own fixed price p_k = (1+s)^k.
 *   Bins above the active bin hold token X, bins below hold token Y (quote),
 *   and the active bin holds a mix. As price crosses a bin the position sells
 *   X for Y (or the reverse) at that bin's price — which is exactly where
 *   impermanent loss comes from.
 * - Fees: each step's swap volume is spread over the bins it crossed. In each
 *   bin our position earns a pro-rata share against other LPs' liquidity,
 *   modelled as a bell around a slow-moving average of price.
 * - Rebalancing: when price drifts past the shape's trigger, the position is
 *   withdrawn, swapped back into the shape's ratio (paying swap fee + slippage)
 *   and redeposited around the new active bin.
 *
 * All values are in units of the starting capital (1.0 = what you deposited).
 */
export interface SimParams {
  binStep: number; // e.g. 0.0025 for a 25 bps pool
  baseFee: number; // pool base fee rate
  variableFeeK: number; // extra fee per unit |return| (Meteora's volatility fee, simplified)
  myShare: number; // our capital as a fraction of pool TVL
  extSigmaBins: number; // spread of other LPs' liquidity
  extEmaAlpha: number; // how fast other LPs follow price
  slippage: number; // extra cost on rebalancing swaps
  rebalanceFixedCost: number; // tx fees etc., in capital units
  extProfile?: number[]; // optional real depth per bin offset (fraction of pool TVL), centred; replaces the modelled bell
  /**
   * What the result is judged against.
   *  "deposit" (default): holding exactly what went in. A two-sided shape is funded with coin + SOL in its own mix,
   *    so it starts with no swap and is compared with holding that mix; a SOL-only shape is compared with holding SOL.
   *  "fifty": the old yardstick, holding 50/50 (a SOL-only depositor never held that, so it flatters swaps).
   */
  benchmark?: "deposit" | "fifty";
}

export const DEFAULT_SIM: SimParams = {
  binStep: 0.0025,
  baseFee: 0.0025,
  variableFeeK: 0.5,
  myShare: 0.02,
  extSigmaBins: 18,
  extEmaAlpha: 0.01,
  slippage: 0.0005,
  rebalanceFixedCost: 0.00005,
};

export interface SimResult {
  finalValue: number; // position + fees, capital units
  fees: number;
  hodlValue: number; // value of just holding what went in (see SimParams.benchmark)
  holdX: number; // share of the starting value that was the coin
  excess: number; // finalValue / hodlValue - 1
  rebalances: number;
  inRange: number; // fraction of steps price sat inside our bins
}

export function simulate(shape: Shape, path: MarketPath, p: SimParams = DEFAULT_SIM, weights?: Float64Array): SimResult {
  const w = weights ?? render(shape);
  const R = shape.halfWidth;
  const n = 2 * R + 1;
  const ln1s = Math.log(1 + p.binStep);
  const binOf = (lp: number) => Math.floor(lp / ln1s);
  const binPrice = (k: number) => Math.exp(k * ln1s);

  const x = new Float64Array(n); // token X per bin
  const y = new Float64Array(n); // token Y per bin
  let center = 0; // bin id of our shape's centre
  const trigger = shape.rebalanceTrigger * R;

  const lp0 = path.logp[0];
  let active = binOf(lp0);

  // --- deposit `value` (capital units) into the shape around bin `c` at log price lp
  const deposit = (value: number, c: number, lp: number) => {
    center = c;
    const a = binOf(lp);
    const frac = lp / ln1s - a; // position inside the active bin
    const P = Math.exp(lp); // tokens are bought at market price, then sit in bins
    for (let i = 0; i < n; i++) {
      const k = c + i - R;
      const v = value * w[i];
      if (k > a) { x[i] = v / P; y[i] = 0; }
      else if (k < a) { x[i] = 0; y[i] = v; }
      else { y[i] = v * frac; x[i] = (v * (1 - frac)) / P; }
    }
  };
  // value currently required in X for the shape centred at the active bin
  const xFractionOfShape = (frac: number) => {
    let xf = 0;
    for (let i = 0; i < n; i++) {
      if (i > R) xf += w[i];
      else if (i === R) xf += w[i] * (1 - frac);
    }
    return xf;
  };

  // Start from what was deposited. With the "deposit" yardstick that is the shape's own mix (no swap);
  // with "fifty" it is 50/50, swapped into the shape's ratio.
  const frac0 = lp0 / ln1s - active;
  const swapCost = p.baseFee + p.slippage;
  const holdX = p.benchmark === "fifty" ? 0.5 : xFractionOfShape(frac0);
  let capital = 1 - Math.abs(xFractionOfShape(frac0) - holdX) * swapCost;
  deposit(capital, active, lp0);

  let fees = 0;
  let rebalances = 0;
  let inRangeSteps = 0;
  let extCenter = active;
  const extNorm = 1 / (Math.sqrt(2 * Math.PI) * p.extSigmaBins);
  const prof = p.extProfile, half = prof ? (prof.length - 1) / 2 : 0;
  const extDepth = prof
    ? (k: number) => { const j = Math.round(k - extCenter) + half; return (j >= 0 && j < prof.length ? prof[j] : 0) + 1e-5; }
    : (k: number) => extNorm * Math.exp(-((k - extCenter) ** 2) / (2 * p.extSigmaBins ** 2)) + 1e-5;

  let prevLp = lp0;
  const T = path.logp.length;
  for (let t = 1; t < T; t++) {
    const lp = path.logp[t];
    const r = lp - prevLp;
    const newActive = binOf(lp);
    const frac = lp / ln1s - newActive;
    const lo = Math.min(active, newActive);
    const hi = Math.max(active, newActive);

    // 1) fees: the step's volume is filled by the liquidity it passed through,
    //    so our cut is our share of all liquidity in the crossed bins
    const feeRate = p.baseFee + Math.min(p.baseFee, p.variableFeeK * Math.abs(r)); // volatility fee, capped at the base fee
    let mineSum = 0, totalSum = 0;
    for (let k = lo; k <= hi; k++) {
      const i = k - center + R;
      const mine = i >= 0 && i < n ? (x[i] * binPrice(k) + y[i]) * p.myShare : 0; // pool units
      mineSum += mine;
      totalSum += mine + extDepth(k);
    }
    if (mineSum > 0) fees += (feeRate * path.vol[t] * (mineSum / totalSum)) / p.myShare; // back to capital units

    // 2) recompose crossed bins (constant-sum swap at each bin's price)
    for (let k = lo; k <= hi; k++) {
      const i = k - center + R;
      if (i < 0 || i >= n) continue;
      const pk = binPrice(k);
      const v = x[i] * pk + y[i];
      if (k > newActive) { x[i] = v / pk; y[i] = 0; }
      else if (k < newActive) { x[i] = 0; y[i] = v; }
      else { y[i] = v * frac; x[i] = (v * (1 - frac)) / pk; }
    }

    active = newActive;
    extCenter += p.extEmaAlpha * (active - extCenter);
    if (Math.abs(active - center) <= R) inRangeSteps++;

    // 3) rebalance if the shape has drifted too far from price
    if (Math.abs(active - center) > trigger) {
      const P = Math.exp(lp);
      let value = 0, xValue = 0;
      for (let i = 0; i < n; i++) { value += x[i] * P + y[i]; xValue += x[i] * P; }
      const need = xFractionOfShape(frac) * value;
      value -= Math.abs(need - xValue) * swapCost + p.rebalanceFixedCost;
      deposit(Math.max(0, value), active, lp);
      rebalances++;
    }
    prevLp = lp;
  }

  const Pend = Math.exp(path.logp[T - 1]);
  let pos = 0;
  for (let i = 0; i < n; i++) pos += x[i] * Pend + y[i];
  const P0 = Math.exp(lp0);
  const hodlValue = holdX * (Pend / P0) + (1 - holdX);
  const finalValue = pos + fees;
  return {
    finalValue,
    fees,
    hodlValue,
    holdX,
    excess: finalValue / hodlValue - 1,
    rebalances,
    inRange: inRangeSteps / (T - 1),
  };
}

export interface Score {
  fitness: number;
  meanExcess: number;
  stdExcess: number;
  worst: number;
  meanFees: number;
  meanRebalances: number;
  inRange: number;
}

/** Robust fitness: average edge over HODL, penalised for inconsistency across markets. */
export function score(shape: Shape, paths: MarketPath[], p: SimParams = DEFAULT_SIM, riskAversion = 0.5): Score {
  const w = render(shape);
  const ex: number[] = [];
  let fees = 0, reb = 0, inr = 0;
  for (const path of paths) {
    const r = simulate(shape, path, p, w);
    ex.push(r.excess);
    fees += r.fees;
    reb += r.rebalances;
    inr += r.inRange;
  }
  const m = ex.reduce((a, b) => a + b, 0) / ex.length;
  const sd = Math.sqrt(ex.reduce((a, b) => a + (b - m) ** 2, 0) / ex.length);
  return {
    fitness: m - riskAversion * sd,
    meanExcess: m,
    stdExcess: sd,
    worst: Math.min(...ex),
    meanFees: fees / paths.length,
    meanRebalances: reb / paths.length,
    inRange: inr / paths.length,
  };
}
