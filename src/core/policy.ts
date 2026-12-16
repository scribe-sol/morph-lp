import { decode, GENE_COUNT, Genes, render, Shape } from "./genome.js";
import { DEFAULT_SIM, SimParams, solCosts } from "./sim.js";

/**
 * Evolution 2: the genome no longer just draws a shape. It also decides how much of the coin to hold, when to get
 * out, when to come back, and how to behave in each kind of market. Not being in the pool is a move it can make.
 *
 * Genome = the 15 shape genes (genome.ts) + the risk genes below, all in [0,1].
 *
 * Two modes:
 *   "lp"   – any LP on anyone's coin. Every move is allowed: exit to SOL, sit out holding 50/50, SOL-only, coin-only.
 *   "coin" – the coin's own pool, run by its dev. The liquidity always stays in the pool (pulling it on a dip looks
 *            like a rug), and the keeper never swaps coin away (that would be the dev selling). Market rules there
 *            only change the shape's width and how often it re-morphs.
 *
 * Every number is in units of the starting capital, valued in SOL. The benchmark is the same capital split 50/50 at
 * the start and never touched.
 */

export const RISK_GENES = [
  "exitDrawdown", // 0–80%: price fall from the peak since entering that makes it exit (lp mode)
  "reenterCooldown", // 1–72 h out of the pool before it may come back
  "reenterCalm", // how calm the market must be before re-entering (max 30-min move, 0.5%–8%)
  "coinCap", // 0–100%: the most of the position that may sit in the coin
  "trendTilt", // −1..+1: how hard the coin share leans with the trend (+) or against it (−)
  "deriskSpeed", // 1–10 re-morphs to bring the coin share to zero in a dump (lp mode)
  "pumpWidth", // 1–3× wider shape in a pump
  "pumpSlow", // 0–90% fewer re-morphs in a pump
  "pumpCoinCap", // 0–100%: coin cap while pumping
  "quietMove", // in a dead market: stay / SOL-only / sit out 50/50
  "exitTo", // when it exits: all SOL or 50/50
] as const;
export const RISK_COUNT = RISK_GENES.length;
export const POLICY_GENE_COUNT = GENE_COUNT + RISK_COUNT;

export interface Risk {
  exitDrawdown: number; // fraction, 0 = never
  reenterCooldownSteps: number;
  reenterCalm: number; // max |30-min log move| over the cooldown window
  coinCap: number;
  trendTilt: number;
  deriskSpeed: number;
  pumpWidth: number;
  pumpSlow: number;
  pumpCoinCap: number;
  quietMove: "stay" | "sol" | "out";
  exitTo: "sol" | "half";
}

export interface Policy { shape: Shape; risk: Risk }
export type Mode = "lp" | "coin";

const c01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** stepsPerHour: 2 for 30-minute candles */
export function decodePolicy(g: Genes, stepsPerHour = 2): Policy {
  const shape = decode(g.slice(0, GENE_COUNT));
  const r = g.slice(GENE_COUNT);
  const ex = c01(r[0]) * 0.8;
  return {
    shape,
    risk: {
      exitDrawdown: ex < 0.04 ? 0 : ex,
      reenterCooldownSteps: Math.round((1 + 71 * c01(r[1])) * stepsPerHour),
      reenterCalm: 0.005 * Math.pow(16, c01(r[2])),
      coinCap: c01(r[3]),
      trendTilt: -1 + 2 * c01(r[4]),
      deriskSpeed: 1 + Math.round(9 * c01(r[5])),
      pumpWidth: 1 + 2 * c01(r[6]),
      pumpSlow: 0.9 * c01(r[7]),
      pumpCoinCap: c01(r[8]),
      quietMove: r[9] < 1 / 3 ? "stay" : r[9] < 2 / 3 ? "sol" : "out",
      exitTo: r[10] < 0.5 ? "sol" : "half",
    },
  };
}

/** Prometheus's starting rules, as genes: pump = cap coin at 40%, 2× wider, 75% fewer re-morphs; dump = de-risk over
 * 4 re-morphs or exit at a 35% drawdown; dead market = SOL-only. */
export function starterRiskGenes(): number[] {
  return [35 / 80, (24 - 1) / 71, Math.log(0.03 / 0.005) / Math.log(16), 1, 0.5, 3 / 9, 0.5, 0.75 / 0.9, 0.4, 0.5, 0];
}
/** The old Morph: shape only, no risk rules (always in the pool, natural coin share, no market rules). */
export function neutralRiskGenes(): number[] {
  return [0, 0, 1, 1, 0.5, 1, 0, 0, 1, 0, 0];
}

export type Regime = "pump" | "dump" | "trendUp" | "trendDown" | "chop" | "quiet";

/** The same reading the live keeper uses (keeper-src/regime.mjs), over the last `look` candles. */
export function regimeAt(logp: Float64Array, vol: Float64Array, t: number, look: number): Regime {
  if (t < look) return "chop";
  const a = t - look;
  let path = 0, vNow = 0, vBefore = 0;
  for (let i = a + 1; i <= t; i++) { path += Math.abs(logp[i] - logp[i - 1]); vNow += vol[i]; }
  for (let i = Math.max(0, a - look); i < a; i++) vBefore += vol[i];
  const net = logp[t] - logp[a];
  const eff = path > 0 ? Math.abs(net) / path : 0;
  const move = Math.exp(net) - 1;
  // quiet: trading dried up compared with the window before, or with the last two days
  let vLong = 0; const L = Math.min(t, look * 8);
  for (let i = t - L + 1; i <= t; i++) vLong += vol[i];
  const longPer = L > 0 ? vLong / L : 0;
  if (vNow === 0 || (vBefore > 0 && vNow / vBefore < 0.25) || (L >= look * 4 && vNow / look < 0.25 * longPer) || vNow / look < 0.0003) return "quiet"; // under ~1.4% of the pool a day
  if (move >= 0.15 && eff >= 0.35) return "pump";
  if (move <= -0.15 && eff >= 0.35) return "dump";
  if (move >= 0.04 && eff >= 0.4) return "trendUp";
  if (move <= -0.04 && eff >= 0.4) return "trendDown";
  return "chop";
}

export interface PolicyResult {
  finalValue: number; // LP (or what it holds while out) + fees, capital units in SOL
  hodlValue: number; // 50/50 benchmark
  excess: number; // finalValue / hodlValue − 1
  fees: number;
  remorphs: number;
  exits: number;
  outShare: number; // share of time out of the pool
  maxDrawdown: number; // worst fall of (value / benchmark) from its peak
  regimeTime: Record<Regime, number>;
}

export interface PolicyOpts { mode: Mode; look?: number; sim?: Partial<SimParams> }

export function simulatePolicy(pol: Policy, logp: Float64Array, vol: Float64Array, o: PolicyOpts): PolicyResult {
  const p = { ...DEFAULT_SIM, ...(o.sim ?? {}) };
  const look = o.look ?? 12;
  const { shape, risk } = pol;
  const lpMode = o.mode === "lp";
  const ln1s = Math.log(1 + p.binStep);
  const binOf = (lp: number) => Math.floor(lp / ln1s);
  const binPrice = (k: number) => Math.exp(k * ln1s);
  const swapCost = p.baseFee + p.slippage;
  // costs in capital units: network + priority fees per move (exit, re-entry, re-morph), opening/closing, and the
  // refundable position rent that sits outside the pool (sim.ts SimParams; all zero unless a deposit size is given)
  const sc = solCosts(p);
  const perMove = sc.perRemorph;

  const baseW = render(shape);
  let liveBins = 0; for (const v of baseW) if (v > 0) liveBins++;
  const rent = sc.rentPerPosition * (p.positions && p.positions > 0 ? p.positions : Math.max(1, Math.ceil(liveBins / (p.binsPerPosition || 70))));
  const R0 = shape.halfWidth;
  // the live shape can be wider than the genome's (pump width); weights are stretched to the new width
  let R = R0, w = baseW, n = 2 * R + 1;
  const widthFor = (mult: number) => {
    const Rn = Math.min(200, Math.max(R0, Math.round(R0 * mult)));
    if (Rn === R) return;
    const nn = 2 * Rn + 1, ww = new Float64Array(nn);
    let s = 0;
    for (let i = 0; i < nn; i++) { const src = Math.round(((i - Rn) / Rn) * R0) + R0; ww[i] = baseW[src]; s += ww[i]; }
    for (let i = 0; i < nn; i++) ww[i] /= s;
    R = Rn; w = ww; n = nn;
  };
  let x = new Float64Array(2 * 200 + 1), y = new Float64Array(2 * 200 + 1);
  let center = 0, active = binOf(logp[0]);
  let inPool = true, outX = 0, outY = 0; // what it holds while out of the pool
  let fees = 0, remorphs = 0, exits = 0, outSteps = 0;
  let entryPeak = logp[0], outSince = -1, deriskLeft = 0, coinShare = -1;
  const regimeTime: Record<Regime, number> = { pump: 0, dump: 0, trendUp: 0, trendDown: 0, chop: 0, quiet: 0 };

  const positionValue = (P: number) => { let v = 0; for (let i = 0; i < n; i++) v += x[i] * P + y[i]; return v; };
  const positionCoin = (P: number) => { let v = 0; for (let i = 0; i < n; i++) v += x[i] * P; return v; };

  // Put `value` into the shape around bin c with `f` of it in the coin. The shape's natural split around price is
  // kept when f is the natural share; otherwise the weight above price (coin) and below (SOL) is rescaled.
  const deposit = (value: number, lp: number, f: number | null) => {
    const a = binOf(lp), frac = lp / ln1s - a, P = Math.exp(lp);
    center = a;
    let up = 0, dn = 0;
    for (let i = 0; i < n; i++) { const k = a + i - R; if (k > a) up += w[i]; else if (k < a) dn += w[i]; else { up += w[i] * (1 - frac); dn += w[i] * frac; } }
    const nat = up;
    const target = f == null ? nat : Math.min(1, Math.max(0, f));
    const su = up > 1e-12 ? target / up : 0, sd = dn > 1e-12 ? (1 - target) / dn : 0;
    x.fill(0); y.fill(0);
    for (let i = 0; i < n; i++) {
      const k = a + i - R;
      if (k > a) x[i] = (value * w[i] * su) / P;
      else if (k < a) y[i] = value * w[i] * sd;
      else { y[i] = value * w[i] * frac * sd; x[i] = (value * w[i] * (1 - frac) * su) / P; }
    }
    // single-sided target on a shape with no room on that side: put it all in the active bin
    if (target > 0 && up <= 1e-12) { x[R] += (value * target) / P; }
    if (target < 1 && dn <= 1e-12) { y[R] += value * (1 - target); }
    coinShare = target;
    return nat;
  };
  const naturalShare = (lp: number) => {
    const a = binOf(lp), frac = lp / ln1s - a;
    let up = 0;
    for (let i = 0; i < n; i++) { const k = i - R; if (k > 0) up += w[i]; else if (k === 0) up += w[i] * (1 - frac); }
    return up;
  };

  // the coin share it wants right now (lp mode); null = the shape's natural split
  const targetShare = (reg: Regime, lp: number, t: number): number | null => {
    if (!lpMode) return null;
    let f = naturalShare(lp);
    // trend tilt: lean with (or against) the last `look` candles' direction
    const mom = t >= look ? Math.max(-1, Math.min(1, (logp[t] - logp[t - look]) / 0.15)) : 0;
    f = f * (1 + risk.trendTilt * mom);
    let cap = risk.coinCap;
    if (reg === "pump") cap = Math.min(cap, risk.pumpCoinCap);
    if (reg === "quiet" && risk.quietMove === "sol") cap = 0;
    if (deriskLeft > 0) { const cur = coinShare < 0 ? f : coinShare; cap = Math.min(cap, cur * (1 - 1 / deriskLeft)); deriskLeft--; }
    return Math.max(0, Math.min(1, Math.min(f, cap)));
  };

  // start: the capital arrives 50/50 (same as the benchmark) and is swapped into the first deposit
  const lp0 = logp[0], P0 = Math.exp(lp0);
  {
    const f = lpMode ? targetShare("chop", lp0, 0) : null;
    const want = f == null ? naturalShare(lp0) : f;
    deposit(1 - Math.abs(want - 0.5) * swapCost - sc.openClose - rent, lp0, f);
  }

  let peakRatio = 1, maxDD = 0;
  const T = logp.length;
  for (let t = 1; t < T; t++) {
    const lp = logp[t], P = Math.exp(lp);
    const reg = regimeAt(logp, vol, t, look);
    regimeTime[reg]++;

    if (inPool) {
      // 1) fees on the bins price crossed (same model as sim.ts)
      const newActive = binOf(lp), frac = lp / ln1s - newActive;
      const lo = Math.min(active, newActive), hi = Math.max(active, newActive);
      const r = lp - logp[t - 1];
      const feeRate = p.baseFee + Math.min(p.baseFee, p.variableFeeK * Math.abs(r));
      let mine = 0, total = 0;
      const extNorm = 1 / (Math.sqrt(2 * Math.PI) * p.extSigmaBins);
      for (let k = lo; k <= hi; k++) {
        const i = k - center + R;
        const m = i >= 0 && i < n ? (x[i] * binPrice(k) + y[i]) * p.myShare : 0;
        mine += m; total += m + extNorm * Math.exp(-((k - newActive) ** 2) / (2 * p.extSigmaBins ** 2)) + 1e-5;
      }
      if (mine > 0) fees += (feeRate * vol[t] * (mine / total)) / p.myShare;
      // 2) bins price crossed swap between coin and SOL at their own price
      for (let k = lo; k <= hi; k++) {
        const i = k - center + R;
        if (i < 0 || i >= n) continue;
        const pk = binPrice(k), v = x[i] * pk + y[i];
        if (k > newActive) { x[i] = v / pk; y[i] = 0; } else if (k < newActive) { x[i] = 0; y[i] = v; } else { y[i] = v * frac; x[i] = (v * (1 - frac)) / pk; }
      }
      active = newActive;
      entryPeak = Math.max(entryPeak, lp);

      // 3) moves
      const value = positionValue(P);
      const drawdown = 1 - Math.exp(lp - entryPeak);
      if (lpMode && risk.exitDrawdown > 0 && drawdown >= risk.exitDrawdown) {
        // exit: pull everything; swap to SOL, or to 50/50
        const coinV = positionCoin(P);
        const wantCoin = risk.exitTo === "sol" ? 0 : (value - perMove) / 2;
        const v = value - Math.abs(coinV - wantCoin) * swapCost - perMove;
        outX = risk.exitTo === "sol" ? 0 : v / 2 / P; outY = risk.exitTo === "sol" ? v : v / 2;
        inPool = false; outSince = t; exits++; x.fill(0); y.fill(0);
      } else if (lpMode && reg === "quiet" && risk.quietMove === "out") {
        const coinV = positionCoin(P), v = value - Math.abs(coinV - value / 2) * swapCost - perMove;
        outX = v / 2 / P; outY = v / 2; inPool = false; outSince = t; exits++; x.fill(0); y.fill(0);
      } else {
        if (lpMode && reg === "dump" && deriskLeft === 0 && coinShare > 0.02) deriskLeft = risk.deriskSpeed;
        const slow = reg === "pump" ? 1 / (1 - risk.pumpSlow) : 1;
        widthFor(reg === "pump" ? risk.pumpWidth : 1);
        const trigger = shape.rebalanceTrigger * R * slow;
        const quietSol = lpMode && reg === "quiet" && risk.quietMove === "sol" && coinShare > 0.02;
        if (Math.abs(active - center) > trigger || quietSol || (deriskLeft > 0 && reg === "dump" && Math.abs(active - center) > trigger / 2)) {
          const coinV = positionCoin(P);
          const f = targetShare(reg, lp, t);
          const want = (f == null ? naturalShare(lp) : f) * value;
          // coin mode never sells coin by swapping: it only re-centres what the pool holds
          const cost = lpMode ? Math.abs(want - coinV) * swapCost : 0;
          deposit(Math.max(0, value - cost - perMove), lp, lpMode ? f : coinV / Math.max(1e-12, value));
          remorphs++;
        }
      }
    } else {
      outSteps++;
      active = binOf(lp);
      // re-enter after the cooldown, once the market has been calm enough and isn't dumping
      if (t - outSince >= risk.reenterCooldownSteps && reg !== "dump" && !(reg === "quiet" && risk.quietMove === "out")) {
        let calm = true;
        for (let i = Math.max(1, t - risk.reenterCooldownSteps); i <= t && calm; i++) if (Math.abs(logp[i] - logp[i - 1]) > risk.reenterCalm) calm = false;
        if (calm) {
          const value = outX * P + outY;
          const f = targetShare(reg, lp, t);
          const want = (f == null ? naturalShare(lp) : f) * value;
          deposit(Math.max(0, value - Math.abs(want - outX * P) * swapCost - perMove), lp, f);
          inPool = true; entryPeak = lp; outX = 0; outY = 0; deriskLeft = 0; remorphs++;
        }
      }
    }
    // track the worst fall vs the benchmark
    const cur = (inPool ? positionValue(P) : outX * P + outY) + fees + rent - sc.openClose;
    const hold = 0.5 * (P / P0) + 0.5;
    const ratio = cur / hold;
    if (ratio > peakRatio) peakRatio = ratio;
    maxDD = Math.max(maxDD, 1 - ratio / peakRatio);
  }
  const Pend = Math.exp(logp[T - 1]);
  const finalValue = (inPool ? positionValue(Pend) : outX * Pend + outY) + fees + rent - sc.openClose;
  const hodlValue = 0.5 * (Pend / P0) + 0.5;
  for (const k of Object.keys(regimeTime) as Regime[]) regimeTime[k] /= Math.max(1, T - 1);
  return { finalValue, hodlValue, excess: finalValue / hodlValue - 1, fees, remorphs, exits, outShare: outSteps / Math.max(1, T - 1), maxDrawdown: maxDD, regimeTime };
}

// ---------- scoring ----------

export interface Window { logp: Float64Array; vol: Float64Array; coin: string; start: number; move: number; crash: boolean; sim: Partial<SimParams> }

export interface PolicyScore {
  fitness: number;
  median: number; // median excess return vs holding 50/50
  spread: number; // std of the excess returns
  breakEven: number; // share of windows at or above holding
  worst: number;
  crashWorst: number; // worst excess on crash windows (stage 1)
  survives: boolean;
}

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };

/** Fitness = median excess − λ · spread. A genome "survives" if it never trails holding by more than `crashFloor` on a crash window. */
export function scorePolicy(genes: Genes, wins: Window[], mode: Mode, lambda = 0.5, crashFloor = -0.1): PolicyScore {
  const pol = decodePolicy(genes);
  const ex: number[] = [];
  let crashWorst = Infinity;
  for (const w of wins) {
    const r = simulatePolicy(pol, w.logp, w.vol, { mode, sim: w.sim });
    ex.push(r.excess);
    if (w.crash) crashWorst = Math.min(crashWorst, r.excess);
  }
  const m = median(ex);
  const mean = ex.reduce((a, b) => a + b, 0) / (ex.length || 1);
  const sd = Math.sqrt(ex.reduce((a, b) => a + (b - mean) ** 2, 0) / (ex.length || 1));
  if (crashWorst === Infinity) crashWorst = 0;
  return { fitness: m - lambda * sd, median: m, spread: sd, breakEven: ex.filter((e) => e >= 0).length / (ex.length || 1), worst: Math.min(...ex), crashWorst, survives: crashWorst >= crashFloor };
}
export { median };
