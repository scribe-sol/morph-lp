import { Rng } from "./rng.js";

/**
 * A market path: log price and swap volume per step. Volume is expressed as a
 * fraction of total pool TVL (turnover), so the same path works for any pool size.
 */
export interface MarketPath {
  logp: Float64Array;
  vol: Float64Array;
  label: string;
}

export type Regime = "range" | "trendUp" | "trendDown" | "chop" | "jump";
export const REGIMES: Regime[] = ["range", "trendUp", "trendDown", "chop", "jump"];

export interface SynthOpts {
  steps: number; // e.g. 2016 = one week of 5-minute candles
  baseTurnover: number; // per-step volume / TVL in a quiet market
  volScale: number; // multiplies all volatilities
}

export const DEFAULT_SYNTH: SynthOpts = { steps: 2016, baseTurnover: 0.012, volScale: 1 };

export function synthPath(rng: Rng, regime: Regime, o: SynthOpts = DEFAULT_SYNTH): MarketPath {
  const n = o.steps;
  const logp = new Float64Array(n);
  const vol = new Float64Array(n);
  const s = o.volScale;
  let x = 0;
  let anchor = 0;
  // per-step volatility & drift by regime (5-minute scale)
  const sig = { range: 0.0035, trendUp: 0.004, trendDown: 0.004, chop: 0.009, jump: 0.004 }[regime] * s;
  const drift = { range: 0, trendUp: 0.00015, trendDown: -0.00015, chop: 0, jump: 0 }[regime];
  const revert = { range: 0.01, trendUp: 0, trendDown: 0, chop: 0.02, jump: 0.003 }[regime];
  let volRegime = 1;
  for (let t = 0; t < n; t++) {
    // slow stochastic volatility so paths have calm & busy stretches
    volRegime = Math.max(0.3, Math.min(3, volRegime * Math.exp(0.05 * rng.normal()) + 0.01 * (1 - volRegime)));
    let r = drift + sig * volRegime * rng.normal() - revert * (x - anchor);
    if (regime === "jump" && rng.next() < 0.003) r += 0.07 * rng.normal();
    x += r;
    if (regime === "range" && rng.next() < 0.0015) anchor = x; // occasional range shift
    logp[t] = x;
    // volume reacts to price movement (traders chase moves) with lognormal noise
    vol[t] = o.baseTurnover * (0.4 + 60 * Math.abs(r)) * volRegime * Math.exp(0.5 * rng.normal() - 0.125);
  }
  return { logp, vol, label: regime };
}

/**
 * A set of synthetic markets. With `mirror`, every path is paired with its
 * price-inverted twin (same volume), so a shape can't win by accidentally
 * betting on direction — it has to earn its edge from fees vs. IL.
 */
export function synthSet(rng: Rng, count: number, o: SynthOpts = DEFAULT_SYNTH, mirror = true): MarketPath[] {
  const out: MarketPath[] = [];
  for (let i = 0; out.length < count; i++) {
    const p = synthPath(rng, REGIMES[i % REGIMES.length], o);
    out.push(p);
    if (mirror && out.length < count) out.push(mirrorPath(p));
  }
  return out;
}

export function mirrorPath(p: MarketPath): MarketPath {
  const logp = new Float64Array(p.logp.length);
  for (let i = 0; i < logp.length; i++) logp[i] = -p.logp[i];
  return { logp, vol: p.vol, label: p.label + "~" };
}

/** Candle series from real data (see data/geckoterminal.ts) */
export interface Candles {
  close: number[];
  volumeUsd: number[];
  reserveUsd: number; // pool TVL, used to turn volume into turnover
}

/**
 * Cut real history into overlapping windows. Each window becomes one market
 * the population is tested against, so shapes are scored on what actually happened.
 */
export function windowsFromCandles(c: Candles, windowLen: number, count: number, rng: Rng): MarketPath[] {
  const n = c.close.length;
  if (n < windowLen) throw new Error(`need ≥${windowLen} candles, got ${n}`);
  const out: MarketPath[] = [];
  for (let i = 0; i < count; i++) {
    const start = count === 1 ? n - windowLen : rng.int(n - windowLen + 1);
    const p0 = Math.log(c.close[start]);
    const logp = new Float64Array(windowLen);
    const vol = new Float64Array(windowLen);
    for (let t = 0; t < windowLen; t++) {
      logp[t] = Math.log(c.close[start + t]) - p0;
      vol[t] = c.volumeUsd[start + t] / Math.max(1, c.reserveUsd);
    }
    out.push({ logp, vol, label: `real@${start}` });
  }
  return out;
}

/** Split before sampling so no training candle can enter a validation path. */
export function candleMarkets(c: Candles, maxLen: number, nTrain: number, nTest: number, trainRng: Rng, testRng: Rng) {
  const split = Math.floor(c.close.length * 0.7);
  const early = { ...c, close: c.close.slice(0, split), volumeUsd: c.volumeUsd.slice(0, split) };
  const late = { ...c, close: c.close.slice(split), volumeUsd: c.volumeUsd.slice(split) };
  const len = Math.min(Math.floor(maxLen), early.close.length, late.close.length);
  if (!(len >= 2)) throw new Error("need at least two candles per window");
  return {
    train: windowsFromCandles(early, len, nTrain, trainRng),
    // An exact fit has only one possible path.
    test: windowsFromCandles(late, len, late.close.length === len ? 1 : nTest, testRng),
  };
}
