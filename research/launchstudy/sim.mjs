// One SOL-only deposit in its OWN new Meteora DLMM pool (bin step 100, we are the only LP), run against a coin's outside
// (PumpSwap) price path. Maths follow the earlier simulator (constant-sum bins, re-deposit as held, no swaps, SOL costs).
// Pool price follows the outside price by arbitrage only once it is more than the pool fee away, so what LPs lose to
// arbitrage and what they earn from it both come out of the same trades.
export const S = Math.log(1.01), PROT = 0.10; // protocol fee share, as Meteora lists for new bin-step-100 pools
export const COST = { openClose: 0.0015, remorph: 0.0005, posRent: 0.0575 * 3, binArray: 0.0715 };
const BANDS = { w: [16, 32, 32], m: [0.4, 0.35, 0.25] };
const shapes = new Map();
/** weight per bin on one side, distance 1..R from price; sums to 1 */
export function side(k) {
  const key = Math.round(k * 100); let s = shapes.get(key); if (s) return s;
  let w = BANDS.w.map((b) => Math.max(5, Math.round(b * k)));
  const sum = w[0] + w[1] + w[2]; if (sum > 200) w = w.map((b) => Math.floor((b * 200) / sum));
  s = []; w.forEach((n, i) => { for (let j = 0; j < n; j++) s.push(BANDS.m[i] / n); });
  shapes.set(key, s); return s;
}
export const armorK = (a, ageH) => (!a || ageH >= a.h ? 1 : ageH <= a.h / 2 ? a.w : 1 + (a.w - 1) * (1 - (ageH - a.h / 2) / (a.h / 2)));
const routedKeep = (f) => (f <= 0.011 ? 1 : f <= 0.021 ? 0.35 : f <= 0.031 ? 0.15 : 0.03); // of the flow a router could split, how much still comes at this fee (assumption)

/** bars: [[tSec,o,h,l,c,volSol]...] with trades only, all at/after startT; p0 = price at start.
 * cfg: {width, fee, armor:{w,h}|null}; env: {dep, route (share of PumpSwap volume a router could split), q0, pg (PumpSwap SOL and price at graduation), wick} */
export function run(bars, startT, endT, p0, cfg, env) {
  const N = 4096, Z = N >> 1, x = new Float64Array(N), y = new Float64Array(N); // bin k covers log price [k,k+1) in 1% bins; x in SOL value at the bin's price
  const D = env.dep, f = cfg.fee, band = Math.log(1 + f) / S, arrays = new Set();
  let q = 0, center = 0, R = 0, cash = COST.posRent - COST.openClose * 2, fees = 0, feesAt = 0, lastR = startT, outSince = null, reb = 0, arrPaid = 0;
  const times = []; let traded = 0;
  const pk = (k) => Math.exp((k + 0.5) * S);
  const place = (sol, coin, t) => { // coin in SOL value at price q
    const w = side(cfg.width * armorK(cfg.armor, (t - startT) / 3600)); R = w.length;
    const a = Math.floor(q), need = new Set(), fr = Math.max(0, q);
    if (sol > 0) for (let i = 0; i < R; i++) need.add(Math.floor((a - 1 - i + 35) / 70));
    if (coin > 0) for (let i = 0; i < R; i++) need.add(Math.floor((a + 1 + i + 35) / 70));
    let rent = 0; for (const n of need) if (!arrays.has(n)) { arrays.add(n); rent += COST.binArray; }
    arrPaid += rent; let s2 = sol - rent; if (s2 < 0) { coin = Math.max(0, coin + s2); s2 = 0; }
    const P = Math.exp(q * S);
    for (let i = 0; i < R; i++) { if (s2 > 0) y[Z + a - 1 - i] += s2 * w[i]; if (coin > 0) { const k = a + 1 + i; x[Z + k] += (coin * w[i] * pk(k)) / P; } }
    center = a; lo = Math.min(lo, a - R - 2); hi = Math.max(hi, a + R + 2);
  };
  let lo = 0, hi = 0;
  const lift = (coinP) => { let s = 0, c = 0; for (let k = lo; k <= hi; k++) { const i = Z + k; if (y[i]) s += y[i]; if (x[i]) c += (x[i] / pk(k)) * coinP; } return [s, c]; };
  place(D - COST.posRent, 0, startT);
  // move the pool price to `to` (bins), trading through our liquidity
  const move = (to) => {
    if (to === q) return; const n = Math.abs(to - q), ke = Math.min(15, n / 2), rate = (f + 7.5e-5 * ke * ke / 3) * (1 - PROT);
    let v = 0;
    if (to < q) { for (let k = Math.floor(q); k >= Math.floor(to); k--) { const i = Z + k; if (!y[i]) continue; const top = Math.min(q, k + 1), bot = Math.max(to, k), g = top - k > 1e-9 ? (top - bot) / (top - k) : 1, d = y[i] * g; y[i] -= d; x[i] += d; v += d; } }
    else for (let k = Math.floor(q); k <= Math.floor(to); k++) { const i = Z + k; if (!x[i]) continue; const bot = Math.max(q, k), top = Math.min(to, k + 1), g = k + 1 - bot > 1e-9 ? (top - bot) / (k + 1 - bot) : 1, d = x[i] * g; x[i] -= d; y[i] += d; v += d; }
    traded += v; fees += v * rate; q = to;
  };
  const to = (z) => { if (z > q + band) move(z - band); else if (z < q - band) move(z + band); };
  const L = (p) => Math.max(-1900, Math.min(1900, Math.log(p / p0) / S));
  let bi = 0, last = p0;
  const check = (t) => { // the keeper's look every 5 minutes
    const a = Math.floor(q), drift = Math.abs(a - center); // below: SOL side used up; above: SOL left behind
    if (drift <= 0.6 * R) { outSince = null; return; }
    const out = drift > R; if (out) outSince ??= t; else outSince = null;
    while (times.length && t - times[0] >= 86400) times.shift();
    const longOut = out && t - outSince >= 900;
    if (times.length >= (longOut ? 14 : 8)) return; // 8 a day, plus 6 Range Rescues
    if (!longOut) {
      if (t - lastR < 1800) return;
      const w = side(cfg.width * armorK(cfg.armor, (t - startT) / 3600)).length, need = new Set();
      for (let i = 1; i <= w; i++) need.add(Math.floor((a - i + 35) / 70));
      let c = COST.remorph; for (const n of need) if (!arrays.has(n)) c += COST.binArray;
      if (fees - feesAt < 1.5 * c) return;
    }
    const [s, c] = lift(Math.exp(q * S)); for (let k = lo; k <= hi; k++) x[Z + k] = y[Z + k] = 0;
    lo = hi = a; let s2 = s - COST.remorph, c2 = c; if (s2 < 0) { c2 = Math.max(0, c2 + s2); s2 = 0; }
    place(s2, c2, t); reb++; times.push(t); lastR = t; feesAt = fees; outSince = null;
  };
  for (let t = Math.floor(startT / 300) * 300; t < endT; t += 300) {
    let any = false;
    while (bi < bars.length && bars[bi][0] < t + 300) {
      const b = bars[bi++]; if (b[0] < startT || b[0] >= endT) continue; any = true;
      const z = [b[1], ...(env.wick === false ? [] : b[4] >= b[1] ? [b[3], b[2]] : [b[2], b[3]]), b[4]].map(L);
      for (const v of z) to(v);
      last = b[4];
      if (env.route > 0) {
        const ps = 0.005 * env.q0 * Math.sqrt(last / env.pg), a = Math.floor(q); // PumpSwap SOL per 1% of price
        const dn = (y[Z + a - 1] + y[Z + a - 2] + y[Z + a - 3]) / 3, up = (x[Z + a + 1] + x[Z + a + 2] + x[Z + a + 3]) / 3;
        const v = b[5] * env.route * routedKeep(f) * 0.5 * (dn / (dn + ps) + up / (up + ps));
        traded += v; fees += v * f * (1 - PROT);
      }
    }
    if (!any && Math.floor(q) === center && t !== startT) { // nothing happens until the next trade
      const nx = bi < bars.length ? bars[bi][0] : endT; if (nx > t + 600) t = Math.floor(nx / 300) * 300 - 300; continue;
    }
    check(t + 300);
  }
  const r = last / p0, [s, c] = lift(r), Qs = env.q0 * Math.sqrt(last / env.pg);
  const val = cash + s + c + fees, sold = cash + s + fees + (0.9875 * c) / (1 + c / Qs);
  return { ret: val / D - 1, sold: sold / D - 1, fees: fees / D, coin: c / D, reb, arr: arrPaid / D, traded: traded / D };
}

// self-test: node sim.mjs
if (process.argv[1]?.endsWith("sim.mjs")) {
  const env = { dep: 5, route: 0, q0: 67, pg: 1 }, c = { width: 1, fee: 0.01, armor: null }, bar = (t, o, k) => [t, o, Math.max(o, k), Math.min(o, k), k, 0];
  const show = (n, b, cc = c) => { const r = run(b, 0, 86400, 1, cc, env); console.log(n, Object.fromEntries(Object.entries(r).map(([k, v]) => [k, +v.toFixed(4)]))); };
  show("flat: only costs", []);
  show("falls 99.9% at once: all SOL turned to coin", [bar(0, 1, 0.001)]);
  show("falls 30% and back: fees only", [bar(0, 1, 0.7), bar(300, 0.7, 1)]);
  show("doubles: SOL untouched", [bar(0, 1, 2)]);
  show("falls 30%, 5% fee", [bar(0, 1, 0.7)], { ...c, fee: 0.05 });
}
