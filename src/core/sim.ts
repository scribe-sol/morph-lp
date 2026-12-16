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
   *  "sol": the depositor brings only SOL. Buying the shape's coin side is charged (pool fee + slippage) and the result
   *    is compared with keeping the SOL. This is what "beat the SOL Bid-Ask placed once" needs: both start from SOL.
   */
  benchmark?: "deposit" | "fifty" | "sol";

  // ---- Costs a real wallet pays, in SOL. All optional and off by default (0 / undefined), so existing callers
  // (the site's Evolve button and the keeper's site engine) see exactly the same numbers as before. LIVE_COSTS has
  // the live keeper's values; costed() turns them on for a deposit of a given size.
  /** Size of the deposit in SOL. SOL-denominated costs below are divided by it; without it they are ignored. */
  depositSol?: number;
  /** Network (signature) fees for one re-morph: close + reopen + add, several transactions. */
  remorphFeeSol?: number;
  /** Priority fees for one re-morph (all its transactions). remorphFeeSol + priorityFeeSol = the keeper's remorphCostSol. */
  priorityFeeSol?: number;
  /** Network + priority fees to open the position at the start, and again to close it at the end (charged twice). */
  openCloseFeeSol?: number;
  /** Refundable rent per position account. It sits outside the pool (earning nothing) and comes back on close. */
  positionRentSol?: number;
  /** Positions the shape needs (each holds up to binsPerPosition bins). Default: ceil(bins with liquidity / binsPerPosition). */
  positions?: number;
  binsPerPosition?: number;
  /**
   * Rent for a bin array (70 bins) nobody has opened yet. Not refundable: the first depositor pays it and it stays
   * with the pool. Charged for each bin array our liquidity reaches that price has not been in (see visitedLog) and
   * that we have not paid for already in this run.
   */
  binArrayRentSol?: number;
  /** Log-price range (relative to the path's start) the pool traded at before the path, so its bin arrays exist. */
  visitedLog?: [number, number];
  /**
   * false = the live keeper's re-morph: it withdraws and re-deposits what it holds around the new price and never swaps
   * (coin goes in the bins above, SOL in the bins below). true (default) = swap back into the shape's own mix, paying
   * pool fee + slippage on the swap.
   */
  remorphSwaps?: boolean;
  /** The live keeper's re-morph gate (keeper-src/entry.mjs). Undefined = re-morph whenever drift passes the trigger. */
  remorphRule?: RemorphRule;
}

export interface RemorphRule {
  /** Still in range, a re-morph goes ahead only if fees it should win back ≥ gainMultiple × its network cost (keeper: 3). */
  gainMultiple: number;
  /** Over how many steps those fees are counted (keeper: 6 hours). */
  horizonSteps: number;
  /** Steps per hour of the path (2 for 30-minute candles, 12 for 5-minute). */
  stepsPerHour: number;
  /** Most re-morphs in any 24 hours (keeper default 24). Out of range still re-morphs only within this cap. */
  maxPerDay?: number;
}

/** What the live keeper pays, in SOL (keeper-src/entry.mjs, keeper-src/txguard.mjs, netlify/lib/dlmm.mjs). */
export const LIVE_COSTS = {
  // state.remorphCostSol starts at 0.003 SOL a re-morph (then tracks what re-morphs really cost); about 0.001 of that is
  // signatures across the re-morph's transactions and the rest priority fees (each transaction is capped at 0.002).
  remorphFeeSol: 0.001,
  priorityFeeSol: 0.002,
  openCloseFeeSol: 0.0015,
  positionRentSol: 0.0575, // the keeper reserves 0.0575 SOL per position leg; it comes back when the position closes
  binArrayRentSol: 0.0715, // the keeper reserves 0.0715 SOL per bin array it might have to open; never refunded
  binsPerPosition: 70,
  slippage: 0.0005,
  rebalanceFixedCost: 0, // replaced by the SOL fees above
} as const;

/** The live keeper's re-morph rules for candles of `stepsPerHour` (keeper defaults: 3× gain over 6h, 24 a day, no swaps). */
export const keeperRule = (stepsPerHour: number): RemorphRule => ({ gainMultiple: 3, horizonSteps: 6 * stepsPerHour, stepsPerHour, maxPerDay: 24 });

/** `base` with every live cost turned on for a deposit of `depositSol` SOL, judged against keeping the SOL. */
export function costed(base: SimParams, depositSol: number, extra: Partial<SimParams> = {}): SimParams {
  return { ...base, ...LIVE_COSTS, depositSol, benchmark: "sol", ...extra };
}

/** SOL costs in capital units (fractions of the deposit). */
export function solCosts(p: SimParams) {
  const d = p.depositSol && p.depositSol > 0 ? p.depositSol : 0;
  const f = (v?: number) => (d > 0 && v && v > 0 ? v / d : 0);
  return {
    perRemorph: (p.rebalanceFixedCost || 0) + f(p.remorphFeeSol) + f(p.priorityFeeSol),
    openClose: f(p.openCloseFeeSol),
    rentPerPosition: f(p.positionRentSol),
    binArray: f(p.binArrayRentSol),
  };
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

export interface SimCosts {
  swap: number; // pool fee + slippage on swaps (into the shape at the start, and on re-morphs that swap)
  network: number; // signature + priority fees: opening, every re-morph, closing
  binArrayRent: number; // rent for bin arrays we had to open (not refundable)
  rentLocked: number; // refundable position rent held outside the pool (already given back in finalValue)
  skippedRemorphs: number; // re-morphs the rule held back (gain too small or daily cap)
}

export interface SimResult {
  costs: SimCosts;
  finalValue: number; // position + fees + rent given back − every cost, capital units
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
  const sc = solCosts(p);
  const swapsOnRemorph = p.remorphSwaps !== false;
  const rule = p.remorphRule;
  const costs: SimCosts = { swap: 0, network: 0, binArrayRent: 0, rentLocked: 0, skippedRemorphs: 0 };

  const x = new Float64Array(n); // token X per bin
  const y = new Float64Array(n); // token Y per bin
  let center = 0; // bin id of our shape's centre
  const trigger = shape.rebalanceTrigger * R;

  const lp0 = path.logp[0];
  let active = binOf(lp0);

  // --- bin arrays: the ones price has been in exist already; any other one our liquidity reaches costs rent, once
  const BA = 70; // a DLMM bin array is 70 bins
  const known = new Set<number>();
  const vis = p.visitedLog;
  const knownLo = Math.floor(binOf(vis ? Math.min(vis[0], lp0) : lp0) / BA), knownHi = Math.floor(binOf(vis ? Math.max(vis[1], lp0) : lp0) / BA);
  const isKnown = (a: number) => (a >= knownLo && a <= knownHi) || known.has(a);
  const payBinArrays = () => {
    if (!(sc.binArray > 0)) return 0;
    let paid = 0;
    for (let i = 0; i < n; i++) {
      if (!(x[i] > 0 || y[i] > 0)) continue;
      const a = Math.floor((center + i - R) / BA);
      if (!isKnown(a)) { known.add(a); paid += sc.binArray; }
    }
    return paid;
  };
  const markVisited = (k: number) => known.add(Math.floor(k / BA));

  // --- refundable position rent: held outside the pool while positions are open, back at the end
  let liveBins = 0;
  for (let i = 0; i < n; i++) if (w[i] > 0) liveBins++;
  const positions = p.positions && p.positions > 0 ? p.positions : Math.max(1, Math.ceil(liveBins / (p.binsPerPosition && p.binsPerPosition > 0 ? p.binsPerPosition : 70)));
  const rent = sc.rentPerPosition * positions;
  costs.rentLocked = rent;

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
  // --- the live keeper's re-morph: re-deposit the coin (value xv) and SOL (yv) it holds, no swap. Coin goes in the
  // shape's bins above price, SOL in the bins below, each rescaled; a side with no bins left sits in the active bin.
  const depositAsHeld = (xv: number, yv: number, c: number, lp: number) => {
    center = c;
    const a = binOf(lp), frac = lp / ln1s - a, P = Math.exp(lp);
    let up = 0, dn = 0;
    for (let i = 0; i < n; i++) { const k = c + i - R; if (k > a) up += w[i]; else if (k < a) dn += w[i]; else { up += w[i] * (1 - frac); dn += w[i] * frac; } }
    const su = up > 1e-12 ? xv / up : 0, sd = dn > 1e-12 ? yv / dn : 0;
    for (let i = 0; i < n; i++) {
      const k = c + i - R;
      if (k > a) { x[i] = (w[i] * su) / P; y[i] = 0; }
      else if (k < a) { x[i] = 0; y[i] = w[i] * sd; }
      else { y[i] = w[i] * frac * sd; x[i] = (w[i] * (1 - frac) * su) / P; }
    }
    if (up <= 1e-12 && xv > 0) x[R] += xv / P;
    if (dn <= 1e-12 && yv > 0) y[R] += yv;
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
  // with "fifty" it is 50/50, swapped into the shape's ratio; with "sol" it is all SOL, swapped into the coin side.
  const frac0 = lp0 / ln1s - active;
  const swapCost = p.baseFee + p.slippage;
  const holdX = p.benchmark === "fifty" ? 0.5 : p.benchmark === "sol" ? 0 : xFractionOfShape(frac0);
  const startSwap = Math.abs(xFractionOfShape(frac0) - holdX) * swapCost;
  costs.swap += startSwap;
  costs.network += sc.openClose;
  let capital = 1 - startSwap - sc.openClose - rent;
  deposit(capital, active, lp0);
  const ba0 = payBinArrays();
  if (ba0 > 0) {
    // the bin-array rent comes out of what goes in: scale the deposit down
    costs.binArrayRent += ba0;
    const keep = Math.max(0, capital - ba0) / Math.max(1e-12, capital);
    for (let i = 0; i < n; i++) { x[i] *= keep; y[i] *= keep; }
  }

  let fees = 0;
  let rebalances = 0;
  let inRangeSteps = 0;
  let extCenter = active;
  let feesAtRemorph = 0, lastRemorphT = 0;
  const remorphTimes: number[] = [];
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
    if (sc.binArray > 0) { markVisited(lo); markVisited(hi); }

    active = newActive;
    extCenter += p.extEmaAlpha * (active - extCenter);
    const drift = Math.abs(active - center);
    if (drift <= R) inRangeSteps++;

    // 3) rebalance if the shape has drifted too far from price (and, with the keeper's rule, if it pays)
    if (drift > trigger) {
      let go = true;
      if (rule) {
        const inRange = drift <= R;
        const since = Math.max(0.5 * rule.stepsPerHour, t - lastRemorphT);
        const gain = ((fees - feesAtRemorph) / since) * rule.horizonSteps * Math.min(1, drift / Math.max(1, R));
        if (inRange && gain < rule.gainMultiple * sc.perRemorph) go = false;
        if (go && rule.maxPerDay != null) {
          const day = 24 * rule.stepsPerHour;
          while (remorphTimes.length && t - remorphTimes[0] >= day) remorphTimes.shift();
          if (remorphTimes.length >= rule.maxPerDay) go = false;
        }
        if (!go) costs.skippedRemorphs++;
      }
      if (go) {
        const P = Math.exp(lp);
        let value = 0, xValue = 0;
        for (let i = 0; i < n; i++) { value += x[i] * P + y[i]; xValue += x[i] * P; }
        costs.network += sc.perRemorph;
        if (swapsOnRemorph) {
          const need = xFractionOfShape(frac) * value;
          const sw = Math.abs(need - xValue) * swapCost;
          costs.swap += sw;
          value -= sw + sc.perRemorph;
          deposit(Math.max(0, value), active, lp);
        } else {
          // the fee comes out of the SOL side first (that is what pays it in the wallet)
          let yv = value - xValue - sc.perRemorph, xv = xValue;
          if (yv < 0) { xv = Math.max(0, xv + yv); yv = 0; }
          depositAsHeld(xv, yv, active, lp);
        }
        const ba = payBinArrays();
        if (ba > 0) {
          costs.binArrayRent += ba;
          let v = 0; for (let i = 0; i < n; i++) v += x[i] * P + y[i];
          const keep = Math.max(0, v - ba) / Math.max(1e-12, v);
          for (let i = 0; i < n; i++) { x[i] *= keep; y[i] *= keep; }
        }
        rebalances++;
        feesAtRemorph = fees; lastRemorphT = t; remorphTimes.push(t);
      }
    }
    prevLp = lp;
  }

  const Pend = Math.exp(path.logp[T - 1]);
  let pos = 0;
  for (let i = 0; i < n; i++) pos += x[i] * Pend + y[i];
  const P0 = Math.exp(lp0);
  const hodlValue = holdX * (Pend / P0) + (1 - holdX);
  costs.network += sc.openClose; // closing at the end
  const finalValue = pos + fees + rent - sc.openClose;
  return {
    costs,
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
