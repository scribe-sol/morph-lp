/**
 * A Morph genome is a vector of genes in [0,1]. It decodes into a liquidity
 * *shape*: a mathematical distribution of liquidity across DLMM bins.
 *
 *   w(x) = floor + Σ_k  a_k · exp( -| (x - μ_k) / σ_k |^p_k ),   x ∈ [-1, 1]
 *
 * x is a bin's offset from the active bin, divided by the half-width R.
 * Each kernel is a generalized Gaussian: p < 2 is spiky, p = 2 is a bell,
 * p ≫ 2 is a flat-top block. Mixing three of them can express Meteora's
 * Spot, Curve and Bid-Ask presets — and a huge space of shapes between them.
 */

export const KERNELS = 3;
export const GENES_PER_KERNEL = 4; // mu, sigma, p, amplitude
export const GENE_COUNT = KERNELS * GENES_PER_KERNEL + 3; // + floor, halfWidth, rebalanceTrigger

export const MIN_HALF_WIDTH = 5;
export const MAX_HALF_WIDTH = 69;

export type Genes = number[];

export interface Kernel {
  mu: number; // centre, fraction of R, [-1, 1]
  sigma: number; // width, fraction of R, [0.03, 1.5]
  p: number; // shape exponent, [0.5, 8]
  amp: number; // amplitude, [0, 1]
}

export interface Shape {
  kernels: Kernel[];
  floor: number; // baseline weight in every bin, [0, 0.3]
  halfWidth: number; // R: bins on each side of the active bin
  rebalanceTrigger: number; // recentre when |drift| > trigger · R, [0.2, 1.5]
  /**
   * One-sided setups (not part of the genome):
   *  "y": SOL side only — every bin at and above the price is left empty (a SOL bid wall below price, a Bid-Ask buy ladder).
   *  "x": token side only — every bin at and below the price is left empty (a token sell wall above price).
   */
  oneSided?: "y" | "x";
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

export function decode(g: Genes): Shape {
  const kernels: Kernel[] = [];
  for (let k = 0; k < KERNELS; k++) {
    const o = k * GENES_PER_KERNEL;
    kernels.push({
      mu: -1 + 2 * clamp01(g[o]),
      sigma: 0.03 * Math.pow(1.5 / 0.03, clamp01(g[o + 1])),
      p: 0.5 * Math.pow(16, clamp01(g[o + 2])),
      amp: clamp01(g[o + 3]),
    });
  }
  const t = KERNELS * GENES_PER_KERNEL;
  return {
    kernels,
    floor: 0.3 * clamp01(g[t]) ** 2,
    halfWidth: Math.round(MIN_HALF_WIDTH + (MAX_HALF_WIDTH - MIN_HALF_WIDTH) * clamp01(g[t + 1])),
    rebalanceTrigger: 0.2 + 1.3 * clamp01(g[t + 2]),
  };
}

/** Inverse of decode, for writing presets by hand. */
export function encode(s: Shape): Genes {
  const g: Genes = [];
  for (let k = 0; k < KERNELS; k++) {
    const kn = s.kernels[k] ?? { mu: 0, sigma: 0.5, p: 2, amp: 0 };
    g.push(
      clamp01((kn.mu + 1) / 2),
      clamp01(Math.log(kn.sigma / 0.03) / Math.log(1.5 / 0.03)),
      clamp01(Math.log(kn.p / 0.5) / Math.log(16)),
      clamp01(kn.amp),
    );
  }
  g.push(
    clamp01(Math.sqrt(s.floor / 0.3)),
    clamp01((s.halfWidth - MIN_HALF_WIDTH) / (MAX_HALF_WIDTH - MIN_HALF_WIDTH)),
    clamp01((s.rebalanceTrigger - 0.2) / 1.3),
  );
  return g;
}

/**
 * Render a shape into normalised weights for bins at offsets -R..R
 * (index i ↔ offset i - R). Weights sum to 1.
 */
export function render(s: Shape): Float64Array {
  const R = s.halfWidth;
  const n = 2 * R + 1;
  const w = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = (i - R) / R;
    let v = s.floor;
    for (const k of s.kernels) {
      if (k.amp <= 0) continue;
      v += k.amp * Math.exp(-Math.pow(Math.abs((x - k.mu) / k.sigma), k.p));
    }
    if (s.oneSided === "y" && i >= R) v = 0;
    else if (s.oneSided === "x" && i <= R) v = 0;
    w[i] = v;
    sum += v;
  }
  if (sum <= 1e-12) {
    // flat fallback, kept on the shape's own side when it is one-sided
    const lo = s.oneSided === "x" && R > 0 ? R + 1 : 0, hi = s.oneSided === "y" && R > 0 ? R - 1 : n - 1;
    for (let i = lo; i <= hi; i++) w[i] = 1 / (hi - lo + 1);
  } else {
    for (let i = 0; i < n; i++) w[i] /= sum;
  }
  return w;
}

export function describe(s: Shape): string {
  const ks = s.kernels
    .filter((k) => k.amp > 0.05)
    .map((k) => `μ=${k.mu.toFixed(2)} σ=${k.sigma.toFixed(2)} p=${k.p.toFixed(1)} a=${k.amp.toFixed(2)}`)
    .join(" | ");
  return `R=${s.halfWidth} bins, floor=${s.floor.toFixed(3)}, rebalance at ${(s.rebalanceTrigger * 100).toFixed(0)}% drift :: ${ks || "flat"}`;
}
