import { encode, Genes, Shape } from "./genome.js";

/**
 * Meteora's three built-in strategies, expressed as points in Morph's genome
 * space. They seed the first generation and serve as the baseline every
 * evolved shape must beat on held-out markets.
 */
const off = { mu: 0, sigma: 0.5, p: 2, amp: 0 };

export function spot(halfWidth = 34, trigger = 1.0): Shape {
  return { kernels: [{ mu: 0, sigma: 1.5, p: 8, amp: 1 }, off, off], floor: 0.02, halfWidth, rebalanceTrigger: trigger };
}

export function curve(halfWidth = 34, trigger = 1.0): Shape {
  return { kernels: [{ mu: 0, sigma: 0.4, p: 2, amp: 1 }, off, off], floor: 0, halfWidth, rebalanceTrigger: trigger };
}

export function bidAsk(halfWidth = 34, trigger = 1.0): Shape {
  return {
    kernels: [
      { mu: -1, sigma: 0.45, p: 2, amp: 1 },
      { mu: 1, sigma: 0.45, p: 2, amp: 1 },
      off,
    ],
    floor: 0.01,
    halfWidth,
    rebalanceTrigger: trigger,
  };
}

export const PRESETS: Record<string, (R?: number, t?: number) => Shape> = { spot, curve, bidAsk };

/** Preset variants across several widths, used for seeding + a fair baseline sweep. */
export function presetGrid(): { name: string; genes: Genes }[] {
  const out: { name: string; genes: Genes }[] = [];
  for (const [name, f] of Object.entries(PRESETS)) {
    for (const R of [10, 20, 34, 50, 69]) {
      out.push({ name: `${name}-R${R}`, genes: encode(f(R, 1.0)) });
    }
  }
  return out;
}

/**
 * One-sided SOL Bid-Ask: all SOL, from just under the price down to `depthPct` below, heaviest at the bottom.
 * Placed once and left alone (it never rebalances), so it never buys above the entry price.
 * Its half-width is in bins, so it depends on the pool's bin step.
 */
export function bidAskSol(depthPct: number, binStep: number): Shape {
  const R = Math.max(3, Math.min(200, Math.round(-Math.log(1 - depthPct / 100) / Math.log(1 + binStep))));
  return { kernels: [{ mu: -1, sigma: 0.45, p: 2, amp: 1 }, off, off], floor: 0.01, halfWidth: R, rebalanceTrigger: 1e9, oneSided: "y" };
}

export const SOL_DEPTHS = [10, 20, 25, 35];
