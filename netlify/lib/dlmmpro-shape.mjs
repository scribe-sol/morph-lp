// Morph shapes on Meteora DLMM Pro (beta). Pure maths only: no Solana, no SDK, nothing sent anywhere.
//
// DLMM Pro is a tick-based CLMM. Ticks are 0.01% apart (price = 1.0001^tick, the raw price of token X in token Y
// atomic units). A position is one NFT holding 1–45 ranges ("slots"), each [tickLowerId, tickUpperId) on multiples of
// the pool's tick spacing (1–256), each with one constant liquidity L. Facts and limits here come from
// @meteora-ag/dlmm-pro-sdk 0.2.0 (its IDL constants and docs.md): POSITION_MAX_RANGE 45, MAX_TICK_SPACING 256,
// MAX_TICKS_PER_ARRAY 128, MIN/MAX_TICK_ID ±443636, add_liquidity_by_weight weights 1..=255.
//
// A Morph shape is a list of value shares per DLMM bin around the active bin (src/core/genome.ts render(): index i is
// bin offset i - R, weights sum to 1; src/deploy/plan.ts treats them as value). compileShape() turns that into at most
// 45 non-overlapping, spacing-aligned ranges whose liquidity traces the same value distribution, and says how closely.
//
// How: each bin's value is spread evenly over the ticks the bin spans (a bin of step b bps is ln(1+b/10000)/ln(1.0001)
// ticks wide, centred so the active bin straddles the price), summed into spacing-wide columns, and then cut into at
// most 45 runs by dynamic programming (least squares, the same idea as plan.ts's DLMM legs). Inside a run the range
// holds one L, so its value per tick follows the CLMM curve (value per unit L grows with sqrt(price)); each run's L is
// set so the run keeps exactly the value it covers, so total value is conserved range by range.

export const TICK_BASE = 1.0001;
export const LN_TICK = Math.log(TICK_BASE);
export const MIN_TICK = -443636;
export const MAX_TICK = 443636;
export const MAX_RANGES = 45;
export const MAX_TICK_SPACING = 256;
export const MAX_WEIGHT = 255;
export const TICKS_PER_ARRAY = 128;
export const LIMIT_ORDER_MAX_TICKS = 25;

const MAX_COLUMNS = 2_000_000;
const MAX_ATOMS = 2000; // keeps the search well inside a Netlify function's time limit // memory guard: a shape this wide in ticks is a mistake upstream
const isInt = Number.isInteger;

function checkSpacing(sp) {
  if (!isInt(sp) || sp < 1 || sp > MAX_TICK_SPACING) throw new Error(`tick spacing must be a whole number from 1 to ${MAX_TICK_SPACING}`);
}
function checkTick(t, name = "tick") {
  if (!isInt(t) || t < MIN_TICK || t > MAX_TICK) throw new Error(`${name} must be a whole number from ${MIN_TICK} to ${MAX_TICK}`);
}

// ---------- price <-> tick ----------

/** Raw price (token Y atomic units per token X atomic unit) at a tick: 1.0001^tick. */
export function priceFromTick(tick) {
  if (!Number.isFinite(tick)) throw new Error("tick must be a number");
  return Math.exp(tick * LN_TICK);
}
/** The highest tick whose price is at or below `price` (raw units). Matches the program's floor rounding. */
export function tickFromPrice(price) {
  if (!(price > 0) || !Number.isFinite(price)) throw new Error("price must be a positive number");
  let t = Math.floor(Math.log(price) / LN_TICK);
  // float guard: land on the true floor even when log() rounds across a tick boundary
  if (priceFromTick(t + 1) <= price) t += 1;
  else if (priceFromTick(t) > price) t -= 1;
  if (t < MIN_TICK || t > MAX_TICK) throw new Error("price is outside DLMM Pro's tick range");
  return t;
}
/** Human price (whole token Y per whole token X) at a tick, like the SDK's tickUiPrice. */
export const uiPriceFromTick = (tick, decimalsX, decimalsY) => priceFromTick(tick) * 10 ** (decimalsX - decimalsY);
/** The tick at or below a human price. */
export const tickFromUiPrice = (uiPrice, decimalsX, decimalsY) => tickFromPrice(uiPrice / 10 ** (decimalsX - decimalsY));
/** Exact (fractional) tick of a price, for placing a shape's centre. */
export const exactTickFromPrice = (price) => Math.log(price) / LN_TICK;
/** sqrt(price) as a Q64.64 BigInt, float precision (about 15 digits). For display and checks; use the SDK for exact on-chain values. */
export function sqrtPriceX64FromTickApprox(tick) {
  const s = Math.exp((tick * LN_TICK) / 2);
  const [m, e] = s.toExponential(15).split("e");
  const digits = BigInt(m.replace(".", "").replace("-", ""));
  const exp10 = Number(e) - 15;
  const Q = 1n << 64n;
  return exp10 >= 0 ? digits * 10n ** BigInt(exp10) * Q : (digits * Q) / 10n ** BigInt(-exp10);
}
export const alignTickDown = (tick, spacing) => Math.floor(tick / spacing) * spacing + 0; // + 0 turns -0 into 0
export const alignTickUp = (tick, spacing) => Math.ceil(tick / spacing) * spacing + 0;
export const isUsableTick = (tick, spacing) => isInt(tick) && tick >= MIN_TICK && tick <= MAX_TICK && tick % spacing === 0;
/** How many 0.01% ticks one DLMM bin of `binStepBps` spans (100 bps -> about 99.5 ticks). */
export function ticksPerBin(binStepBps) {
  if (!(binStepBps > 0) || !Number.isFinite(binStepBps)) throw new Error("bin step must be a positive number of basis points");
  return Math.log(1 + binStepBps / 10_000) / LN_TICK;
}
/** The tick array holding a tick, as the SDK's tickIndexFromId: floor(floor(tick / spacing) / 128). */
export const tickArrayIndex = (tick, spacing) => Math.floor(Math.floor(tick / spacing) / TICKS_PER_ARRAY) + 0;
/** Distinct tick arrays a set of ranges' endpoints touch (each is one account in a position transaction). */
export function tickArraysOf(ranges, spacing) {
  const s = new Set();
  for (const r of ranges) { s.add(tickArrayIndex(r.tickLowerId, spacing)); s.add(tickArrayIndex(r.tickUpperId, spacing)); }
  return [...s].sort((a, b) => a - b);
}
/** Same rule as the SDK's sideOfTick: "ask" holds only token X, "bid" only token Y, "active" both. */
export const sideOfRange = (lo, hi, currentTick) => (currentTick < lo ? "ask" : currentTick >= hi ? "bid" : "active");

/**
 * Value (in token Y at the current price, relative units: price 1, sqrt price 1 at `center`) that one unit of
 * liquidity holds over ticks [a, b). Below the price a range holds Y: L(√pb − √pa). Above it holds X:
 * L(1/√pa − 1/√pb), worth P times that in Y. Straddling, both parts.
 */
export function valuePerLiquidity(a, b, center) {
  const s = (t) => Math.exp(((t - center) * LN_TICK) / 2);
  if (b <= center) return s(b) - s(a);
  if (a >= center) return 1 / s(a) - 1 / s(b);
  return 1 - s(a) + (1 - 1 / s(b));
}

// ---------- the compiler ----------

/**
 * Compile a Morph shape into DLMM Pro ranges.
 *   weights      value share per bin (any non-negative numbers; normalised here). index i <-> bin offset firstOffset + i
 *   binStepBps   the bin step the shape was evolved for (its bins' width); DLMM Pro itself has no bins
 *   tickSpacing  the DLMM Pro pool's tick spacing (1..256)
 *   currentTick  the pool's tick_current_id
 * options:
 *   firstOffset    offset of weights[0] (default -floor(n/2): weights from render() of a 2R+1 shape)
 *   centerTick     exact fractional tick of the price (default currentTick + 0.5); the active bin is centred on it
 *   maxRanges      1..45 (default 45)
 *   mergeTolerance adjacent ranges whose liquidity differs by at most this fraction become one (default 0.01; 0 = off)
 *   oneSided       "auto" (default: a shape with nothing at or above the price stays token-Y-only, nothing at or below
 *                  stays token-X-only), "x", "y" or "none"
 *   maxAtoms       work cap for the search (default 1200 cut points; more are pre-merged, cheapest first)
 *   errorTolerance use the fewest ranges whose squared error is within this fraction of the shape's own sum of
 *                  squares of the best found (default 1e-9: only drop ranges that change nothing). Raise it (e.g.
 *                  0.001) to skip thin sliver ranges at bin edges and save slots.
 * Returns { ranges, fidelity, binFidelity, quantizedFidelity, fitError, ... }. Fidelity is 1 − half the L1 distance
 * between the shape and what the ranges hold (1 = exact), the same measure plan.ts reports for DLMM legs.
 */
export function compileShape({ weights, binStepBps, tickSpacing, currentTick, ...o } = {}) {
  if (!Array.isArray(weights) && !ArrayBuffer.isView(weights)) throw new Error("weights must be an array of numbers");
  const w0 = Array.from(weights, Number);
  if (!w0.length) throw new Error("weights is empty");
  if (w0.some((v) => !Number.isFinite(v) || v < 0)) throw new Error("weights must be finite and not negative");
  const total = w0.reduce((a, b) => a + b, 0);
  if (!(total > 0)) throw new Error("weights add up to zero");
  checkSpacing(tickSpacing);
  checkTick(currentTick, "currentTick");
  const tpb = ticksPerBin(binStepBps);
  const sp = tickSpacing;
  const maxRanges = o.maxRanges ?? MAX_RANGES;
  if (!isInt(maxRanges) || maxRanges < 1 || maxRanges > MAX_RANGES) throw new Error(`maxRanges must be 1..${MAX_RANGES}`);
  const mergeTol = o.mergeTolerance ?? 0.01;
  if (!(mergeTol >= 0)) throw new Error("mergeTolerance must be 0 or more");
  const firstOffset = o.firstOffset ?? -Math.floor(w0.length / 2);
  if (!isInt(firstOffset)) throw new Error("firstOffset must be a whole number");
  const center = o.centerTick ?? currentTick + 0.5;
  if (!Number.isFinite(center) || center < currentTick || center >= currentTick + 1) throw new Error("centerTick must lie inside the current tick");
  const maxAtoms = o.maxAtoms ?? 1200; // the search is O(45 * maxAtoms^2): 1200 ~0.5 s, 5000 ~8 s
  if (!isInt(maxAtoms) || maxAtoms < MAX_RANGES * 2 || maxAtoms > MAX_ATOMS) throw new Error(`maxAtoms must be ${MAX_RANGES * 2}..${MAX_ATOMS}`);
  const errTol = o.errorTolerance ?? 1e-9;
  if (!(errTol >= 0)) throw new Error("errorTolerance must be 0 or more");

  const w = w0.map((v) => v / total);
  const offs = w.map((_, i) => firstOffset + i);

  // one-sided: which side of the price the shape may use
  let oneSided = o.oneSided ?? "auto";
  if (!["auto", "x", "y", "none"].includes(oneSided)) throw new Error('oneSided must be "auto", "x", "y" or "none"');
  if (oneSided === "auto") {
    const above = w.some((v, i) => v > 0 && offs[i] >= 0), below = w.some((v, i) => v > 0 && offs[i] <= 0);
    oneSided = !above ? "y" : !below ? "x" : "none";
  }

  // bins with value, as tick intervals
  let kLo = w.findIndex((v) => v > 0), kHi = w.length - 1;
  while (w[kHi] <= 0) kHi--;
  const binLo = (k) => center + (offs[k] - 0.5) * tpb, binHi = (k) => center + (offs[k] + 0.5) * tpb;
  let jLo = Math.floor(binLo(kLo) / sp), jHi = Math.ceil(binHi(kHi) / sp) - 1;
  // one-sided shapes may need a column on their own side that the bins don't reach (mass is moved there below)
  const yLast = Math.floor(currentTick / sp) - 1; // last column whose upper edge is at or below the current tick
  const xFirst = Math.floor(currentTick / sp) + 1; // first column whose lower edge is above the current tick
  if (oneSided === "y") { jHi = Math.min(jHi, yLast); jLo = Math.min(jLo, jHi); }
  if (oneSided === "x") { jLo = Math.max(jLo, xFirst); jHi = Math.max(jHi, jLo); }
  if (jLo * sp < MIN_TICK || (jHi + 1) * sp > MAX_TICK) throw new Error("the shape reaches past DLMM Pro's tick range at this price");
  const m = jHi - jLo + 1;
  if (m > MAX_COLUMNS) throw new Error("the shape is too wide in ticks for this tick spacing");

  // value per column: each bin's value spread evenly over its ticks
  const v = new Float64Array(m);
  let spill = 0; // value that falls in columns the one-sided rule forbids, or outside [jLo, jHi]
  for (let k = kLo; k <= kHi; k++) {
    if (!(w[k] > 0)) continue;
    const a = binLo(k), b = binHi(k), dens = w[k] / tpb;
    const c0 = Math.floor(a / sp), c1 = Math.ceil(b / sp) - 1;
    for (let c = c0; c <= c1; c++) {
      const ov = Math.min(b, (c + 1) * sp) - Math.max(a, c * sp);
      if (ov <= 0) continue;
      const j = c - jLo;
      if (j < 0 || j >= m) spill += dens * ov; // only one-sided clipping gets here
      else v[j] += dens * ov;
    }
  }
  // one-sided: value that fell past the price goes into the nearest column on the shape's own side
  if (oneSided === "y") v[m - 1] += spill;
  else if (oneSided === "x") v[0] += spill;
  else if (spill > 0) throw new Error("internal: value outside the shape's columns");
  spill = 0;
  const u = new Float64Array(m);
  for (let j = 0; j < m; j++) u[j] = valuePerLiquidity((jLo + j) * sp, (jLo + j + 1) * sp, center);

  // atoms: runs of columns with the same value (cuts only fall between atoms)
  let atoms = [];
  for (let j = 0; j < m; j++) {
    const last = atoms[atoms.length - 1];
    if (last && Math.abs(v[j] - last.v) <= 1e-12 * Math.max(v[j], last.v)) addCol(last, j);
    else { const at = { start: j, end: j, v: v[j], sv: 0, svv: 0, su: 0, suu: 0, svu: 0 }; addCol(at, j, true); atoms.push(at); }
  }
  function addCol(at, j, first = false) {
    if (!first) at.end = j;
    at.sv += v[j]; at.svv += v[j] * v[j]; at.su += u[j]; at.suu += u[j] * u[j]; at.svu += v[j] * u[j];
  }
  const sseOf = (sv, su, svv, suu, svu) => {
    if (!(sv > 0)) return 0;
    const l = sv / su;
    return Math.max(0, svv - 2 * l * svu + l * l * suu);
  };
  const merge2 = (x, y) => ({ start: x.start, end: y.end, v: NaN, sv: x.sv + y.sv, svv: x.svv + y.svv, su: x.su + y.su, suu: x.suu + y.suu, svu: x.svu + y.svu });
  const atomSse = (at) => sseOf(at.sv, at.su, at.svv, at.suu, at.svu);
  // too many cut points for the search: merge the neighbours that cost least, until it fits
  while (atoms.length > maxAtoms) {
    const need = atoms.length - maxAtoms;
    const costs = [];
    for (let i = 0; i + 1 < atoms.length; i++) costs.push([atomSse(merge2(atoms[i], atoms[i + 1])) - atomSse(atoms[i]) - atomSse(atoms[i + 1]), i]);
    costs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const take = new Set(), used = new Set();
    for (const [, i] of costs) {
      if (take.size >= need) break;
      if (used.has(i) || used.has(i + 1)) continue;
      take.add(i); used.add(i); used.add(i + 1);
    }
    const next = [];
    for (let i = 0; i < atoms.length; i++) {
      if (take.has(i)) { next.push(merge2(atoms[i], atoms[i + 1])); i++; } else next.push(atoms[i]);
    }
    atoms = next;
  }

  // dynamic programme over atoms: dp[k][b] = least squared error covering atoms [0, b) with k funded ranges.
  // A run of empty atoms costs nothing and uses no range (gaps between ranges are allowed).
  const n = atoms.length;
  const P = { sv: new Float64Array(n + 1), su: new Float64Array(n + 1), svv: new Float64Array(n + 1), suu: new Float64Array(n + 1), svu: new Float64Array(n + 1), nz: new Int32Array(n + 1) };
  for (let i = 0; i < n; i++) {
    const at = atoms[i];
    P.sv[i + 1] = P.sv[i] + at.sv; P.su[i + 1] = P.su[i] + at.su; P.svv[i + 1] = P.svv[i] + at.svv;
    P.suu[i + 1] = P.suu[i] + at.suu; P.svu[i + 1] = P.svu[i] + at.svu; P.nz[i + 1] = P.nz[i] + (at.sv > 0 ? 1 : 0);
  }
  const seg = (a, b) => sseOf(P.sv[b] - P.sv[a], P.su[b] - P.su[a], P.svv[b] - P.svv[a], P.suu[b] - P.suu[a], P.svu[b] - P.svu[a]);
  const K = Math.min(maxRanges, P.nz[n]);
  const W = n + 1;
  const dp = new Float64Array((K + 1) * W).fill(Infinity);
  const cut = new Int32Array((K + 1) * W).fill(-1);
  const zero = new Uint8Array((K + 1) * W);
  dp[0] = 0;
  for (let k = 0; k <= K; k++) {
    for (let b = 1; b <= n; b++) {
      let best = Infinity, bestA = -1, bestZ = 0;
      for (let a = b - 1; a >= 0; a--) {
        if (P.nz[b] - P.nz[a] === 0) { // all empty: free, same k
          const c = dp[k * W + a];
          if (c < best) { best = c; bestA = a; bestZ = 1; }
        } else if (k >= 1) {
          const prev = dp[(k - 1) * W + a];
          if (prev === Infinity) continue;
          const c = prev + seg(a, b);
          if (c < best) { best = c; bestA = a; bestZ = 0; }
        }
      }
      dp[k * W + b] = best; cut[k * W + b] = bestA; zero[k * W + b] = bestZ;
    }
  }
  // fewest ranges whose error is (numerically) as good as the best
  const bestErr = Math.min(...Array.from({ length: K + 1 }, (_, k) => dp[k * W + n]));
  const eps = errTol * Math.max(P.svv[n], 1e-300);
  let kStar = K;
  for (let k = 1; k <= K; k++) if (dp[k * W + n] <= bestErr + eps) { kStar = k; break; }

  const segs = [];
  for (let k = kStar, b = n; b > 0;) {
    const a = cut[k * W + b], z = zero[k * W + b];
    if (a < 0) throw new Error("internal: no cut found");
    if (!z) segs.unshift({ a, b });
    if (!z) k -= 1;
    b = a;
  }

  // ranges, then merge touching neighbours of near-equal liquidity
  let ranges = segs.map(({ a, b }) => ({
    c0: atoms[a].start, c1: atoms[b - 1].end, sv: P.sv[b] - P.sv[a], su: P.su[b] - P.su[a],
  }));
  if (mergeTol > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i + 1 < ranges.length; i++) {
        const x = ranges[i], y = ranges[i + 1];
        if (x.c1 + 1 !== y.c0) continue;
        const lx = x.sv / x.su, ly = y.sv / y.su;
        if (Math.abs(lx - ly) <= mergeTol * Math.max(lx, ly)) {
          ranges.splice(i, 2, { c0: x.c0, c1: y.c1, sv: x.sv + y.sv, su: x.su + y.su });
          changed = true; break;
        }
      }
    }
  }

  const liq = ranges.map((r) => r.sv / r.su);
  const maxL = Math.max(...liq);
  const out = ranges.map((r, i) => {
    const lo = (jLo + r.c0) * sp + 0, hi = (jLo + r.c1 + 1) * sp + 0;
    return {
      tickLowerId: lo, tickUpperId: hi,
      weight: Math.min(MAX_WEIGHT, Math.max(1, Math.round((MAX_WEIGHT * liq[i]) / maxL))),
      liquidity: liq[i] / maxL, // relative: the deepest range is 1
      valueShare: r.sv,
      side: sideOfRange(lo, hi, currentTick),
    };
  });

  // what the ranges hold, per column, exact L and u8-quantised L
  const fit = new Float64Array(m), fitQ = new Float64Array(m);
  let qTotal = 0;
  ranges.forEach((r, i) => { for (let j = r.c0; j <= r.c1; j++) { fit[j] = liq[i] * u[j]; fitQ[j] = out[i].weight * u[j]; qTotal += fitQ[j]; } });
  for (let j = 0; j < m; j++) fitQ[j] /= qTotal;
  let l1 = 0, l1q = 0;
  for (let j = 0; j < m; j++) { l1 += Math.abs(v[j] - fit[j]); l1q += Math.abs(v[j] - fitQ[j]); }

  // back in bin space against the original weights (column value spread evenly over the column's ticks)
  const back = new Float64Array(w.length);
  let outside = 0;
  for (let j = 0; j < m; j++) {
    if (!(fit[j] > 0)) continue;
    const a = (jLo + j) * sp, b = a + sp, dens = fit[j] / sp;
    let placed = 0;
    const k0 = Math.max(0, Math.floor((a - center) / tpb + 0.5) - firstOffset), k1 = Math.min(w.length - 1, Math.ceil((b - center) / tpb + 0.5) - firstOffset);
    for (let k = k0; k <= k1; k++) {
      const ov = Math.min(b, binHi(k)) - Math.max(a, binLo(k));
      if (ov > 0) { back[k] += dens * ov; placed += dens * ov; }
    }
    outside += fit[j] - placed;
  }
  let l1b = Math.max(0, outside);
  for (let k = 0; k < w.length; k++) l1b += Math.abs(w[k] - back[k]);

  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return {
    tickSpacing: sp, currentTick, centerTick: center, binStepBps, ticksPerBin: tpb, oneSided,
    ranges: out,
    fidelity: r6(1 - l1 / 2), // in tick space, after the one-sided rule
    binFidelity: r6(1 - l1b / 2), // against the original bins
    quantizedFidelity: r6(1 - l1q / 2), // tick space, with the 1..255 weights the program takes
    fitError: r6(l1b / 2),
    columns: m, atoms: n,
    tickArrays: tickArraysOf(out, sp).length,
  };
}

/** Ranges as the SDK's LiquidityRange (tickLowerId, tickUpperId, weight), for encodeAddLiquidityByWeight / multiplierFromAmounts. */
export const sdkRanges = (compiled) => compiled.ranges.map(({ tickLowerId, tickUpperId, weight }) => ({ tickLowerId, tickUpperId, weight }));
/** Ranges as plain TickRange, for openPosition / expandPosition. */
export const tickRanges = (compiled) => compiled.ranges.map(({ tickLowerId, tickUpperId }) => ({ tickLowerId, tickUpperId }));

/**
 * Checks a range list the way the program will (SDK validateTickRanges) plus Morph's own rules: 1..45 ranges,
 * usable ticks on `spacing`, lower < upper, sorted and non-overlapping, weights 1..255 when present. Throws on the first problem.
 */
export function validateRanges(ranges, spacing) {
  checkSpacing(spacing);
  if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > MAX_RANGES) throw new Error(`need 1 to ${MAX_RANGES} ranges`);
  let prevHi = -Infinity;
  for (const r of ranges) {
    if (!isUsableTick(r.tickLowerId, spacing) || !isUsableTick(r.tickUpperId, spacing)) throw new Error("range ends must be whole ticks on the pool's tick spacing");
    if (r.tickLowerId >= r.tickUpperId) throw new Error("a range must be wider than zero");
    if (r.tickLowerId < prevHi) throw new Error("ranges must be sorted and must not overlap");
    if (r.weight !== undefined && (!isInt(r.weight) || r.weight < 1 || r.weight > MAX_WEIGHT)) throw new Error(`weights must be whole numbers 1..${MAX_WEIGHT}`);
    prevHi = r.tickUpperId;
  }
  return true;
}
