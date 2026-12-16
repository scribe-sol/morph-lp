import { render, Shape } from "../core/genome.js";

/**
 * Turn an evolved shape into something Meteora can execute.
 *
 * Meteora DLMM positions accept liquidity by strategy (Spot / Curve / Bid-Ask)
 * over a bin range. Morph approximates any evolved curve as K contiguous
 * segments, each deployed as its own Spot position (flat within the segment),
 * so the stacked positions trace the evolved shape. Segment boundaries are
 * chosen by dynamic programming to minimise the squared error vs the true shape.
 */
export interface Segment {
  fromOffset: number; // bin offset from the active bin (inclusive)
  toOffset: number; // inclusive
  valueShare: number; // fraction of total value in this segment
  xValueShare: number; // part of valueShare held as token X (bins above price)
  yValueShare: number; // part held as token Y (bins at/below price)
}

export interface DeployPlan {
  halfWidth: number;
  segments: Segment[];
  fidelity: number; // 1 - normalised L1 error between plan and true shape (1 = exact)
  xValueShare: number;
  yValueShare: number;
}

export function planSegments(shape: Shape, maxSegments = 6): DeployPlan {
  const full = render(shape);
  const R = shape.halfWidth;
  // a SOL-only ladder has nothing at or above the price: plan only the bins below it;
  // a token sell wall has nothing at or below the price: plan only the bins above it (offsets shifted back below)
  const skip = shape.oneSided === "x" ? R + 1 : 0;
  const w = skip ? full.subarray(skip) : full;
  const n = shape.oneSided === "y" ? R : w.length;
  const K = Math.min(maxSegments, n);
  // prefix sums for O(1) segment SSE
  const S = new Float64Array(n + 1), S2 = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { S[i + 1] = S[i] + w[i]; S2[i + 1] = S2[i] + w[i] * w[i]; }
  const sse = (a: number, b: number) => { // [a, b)
    const len = b - a, s = S[b] - S[a];
    return S2[b] - S2[a] - (s * s) / len;
  };
  const MAX_LEN = 70; // bins per Meteora position (standard)
  const dp = Array.from({ length: K + 1 }, () => new Float64Array(n + 1).fill(Infinity));
  const cut = Array.from({ length: K + 1 }, () => new Int32Array(n + 1));
  dp[0][0] = 0;
  for (let k = 1; k <= K; k++)
    for (let b = 1; b <= n; b++)
      for (let a = Math.max(k - 1, b - MAX_LEN); a < b; a++) {
        const v = dp[k - 1][a] + sse(a, b);
        if (v < dp[k][b]) { dp[k][b] = v; cut[k][b] = a; }
      }
  let bestK = 1;
  for (let k = 1; k <= K; k++) if (dp[k][n] < dp[bestK][n] - 1e-12) bestK = k;

  const bounds: [number, number][] = [];
  for (let k = bestK, b = n; k > 0; k--) { const a = cut[k][b]; bounds.unshift([a, b]); b = a; }

  let err = 0, xs = 0, ys = 0;
  const segments: Segment[] = bounds.map(([a, b]) => {
    const share = S[b] - S[a];
    const flat = share / (b - a);
    let xv = 0, yv = 0;
    for (let i = a; i < b; i++) {
      err += Math.abs(w[i] - flat);
      const off = i + skip - R;
      if (off > 0) xv += flat; else if (off < 0) yv += flat; else { xv += flat / 2; yv += flat / 2; }
    }
    xs += xv; ys += yv;
    return { fromOffset: a + skip - R, toOffset: b - 1 + skip - R, valueShare: share, xValueShare: xv, yValueShare: yv };
  });
  return { halfWidth: R, segments, fidelity: 1 - err / 2, xValueShare: xs, yValueShare: ys };
}

/** Token amounts for a budget measured in token Y (quote), at price = Y per X. */
export function amountsFor(plan: DeployPlan, budgetY: number, price: number) {
  return plan.segments.map((s) => ({
    ...s,
    amountX: (s.xValueShare * budgetY) / price,
    amountY: s.yValueShare * budgetY,
  }));
}

/** Bins from the price to where "p% above (or below) the price" starts, for a pool with this bin step (e.g. 0.01). */
export function coinGapBins(pct: number, binStep: number): number {
  if (!(pct > 0) || !(binStep > 0)) return 0;
  return Math.ceil(Math.log(1 + pct / 100) / Math.log(1 + binStep) - 1e-9);
}

/**
 * Leave a gap between the price and the coin side of a planned shape, so the coin only starts selling once the price
 * has moved that far. `gap` is the bin where the first coin bin should sit (from coinGapBins); 0 leaves the plan as is.
 * coinSide "x": the coin is token X and sits above the price (the usual coin/SOL pool); "y": the coin is token Y and
 * sits below. The SOL side doesn't move. A piece that straddles the price is split, the active bin goes all to the SOL
 * side (its coin half moves out with the rest of the coin), and every piece keeps its share of the value.
 */
export function withCoinGap(segs: Segment[], gap: number, coinSide: "x" | "y" = "x"): Segment[] {
  if (!(gap > 0)) return segs;
  const g = Math.round(gap);
  if (coinSide === "y") {
    // mirror: flip offsets and sides, apply, flip back
    const flip = (s: Segment): Segment => ({ fromOffset: -s.toOffset, toOffset: -s.fromOffset, valueShare: s.valueShare, xValueShare: s.yValueShare, yValueShare: s.xValueShare });
    return withCoinGap(segs.map(flip).reverse(), g, "x").map(flip).reverse();
  }
  const sol: Segment[] = [], coin: Segment[] = [];
  let carry = 0; // coin value from pieces that hold no coin bins (the active bin's coin half)
  for (const s of segs) {
    if (s.toOffset <= 0) { sol.push({ ...s, xValueShare: 0, valueShare: s.yValueShare }); carry += s.xValueShare; continue; }
    if (s.fromOffset >= 1) { coin.push({ ...s, yValueShare: 0, valueShare: s.xValueShare }); continue; } // nothing but coin sits above the price
    sol.push({ fromOffset: s.fromOffset, toOffset: 0, valueShare: s.yValueShare, xValueShare: 0, yValueShare: s.yValueShare });
    coin.push({ fromOffset: 1, toOffset: s.toOffset, valueShare: s.xValueShare, xValueShare: s.xValueShare, yValueShare: 0 });
  }
  if (!coin.length && carry > 0) coin.push({ fromOffset: 1, toOffset: 1, valueShare: 0, xValueShare: 0, yValueShare: 0 });
  if (coin.length) { coin[0].xValueShare += carry; coin[0].valueShare += carry; }
  const shift = g - 1;
  return [...sol.filter((s) => s.valueShare > 0), ...coin.map((s) => ({ ...s, fromOffset: s.fromOffset + shift, toOffset: s.toOffset + shift }))];
}
