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

/**
 * One-sided token Bid-Ask, the mirror image of bidAskSol: all coin, from just above the price up to `depthPct` above,
 * heaviest at the top — a sell wall that turns coin into SOL as the price climbs. Placed once and left alone, so it never
 * sells below the entry price. Its half-width is in bins, so it depends on the pool's bin step.
 */
export function bidAskToken(depthPct: number, binStep: number): Shape {
  const R = Math.max(3, Math.min(200, Math.round(Math.log(1 + depthPct / 100) / Math.log(1 + binStep))));
  return { kernels: [{ mu: 1, sigma: 0.45, p: 2, amp: 1 }, off, off], floor: 0.01, halfWidth: R, rebalanceTrigger: 1e9, oneSided: "x" };
}

export const SOL_DEPTHS = [10, 20, 25, 35];
export const TOKEN_DEPTHS = [10, 20, 25, 35];

/** Row-name prefixes for the one-sided setups: `solbid-<depth>` (SOL bid wall below price), `tokask-<depth>` (token sell wall above). */
export const ONE_SIDED_PREFIX = { y: "solbid", x: "tokask" } as const;

export interface OneSidedRow { name: string; side: "y" | "x"; depth: number; shape: Shape }

/**
 * Build the one-sided setup a row name stands for: `solbid-25` → bidAskSol(25), `tokask-20` → bidAskToken(20).
 * Older spellings are accepted too (`solbid25`, `tokask20`, `bidAskSol-25`, `bidAskToken-25`). Unknown names → null.
 */
export function oneSidedByName(name: string, binStep: number): OneSidedRow | null {
  const m = /^(solbid|tokask|bidasksol|bidasktoken)-?(\d+(?:\.\d+)?)$/i.exec(String(name).trim());
  if (!m) return null;
  const depth = Number(m[2]);
  if (!(depth > 0 && depth < 100)) return null;
  const side: "y" | "x" = /^(solbid|bidasksol)$/i.test(m[1]) ? "y" : "x";
  return { name: `${ONE_SIDED_PREFIX[side]}-${depth}`, side, depth, shape: side === "y" ? bidAskSol(depth, binStep) : bidAskToken(depth, binStep) };
}

/** Every one-sided setup Morph offers by default: the SOL walls, then the token walls. */
export function oneSidedGrid(binStep: number): OneSidedRow[] {
  return [
    ...SOL_DEPTHS.map((d) => oneSidedByName(`solbid-${d}`, binStep)!),
    ...TOKEN_DEPTHS.map((d) => oneSidedByName(`tokask-${d}`, binStep)!),
  ];
}
