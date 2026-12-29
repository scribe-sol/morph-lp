// Big coins (Phase 20): which SOL pool suits each one, how deep its calm wall should be (calmwall.mjs), and how that did
// lately. Pure. The study behind the rule: research/everything/results.txt.
import { pathOf, hasProfile, isCoinSolRow } from "./seeit.mjs";
import { CALM_BINS, calmDeepPct } from "./calmwall.mjs";

/** Fixed list, by exact address: known coins with a known issuer. by: who stands behind the Solana version. */
export const BIG = Object.freeze([
  { id: "btc", name: "Bitcoin", symbol: "cbBTC", mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", by: "Coinbase" },
  { id: "wbtc", name: "Bitcoin", symbol: "WBTC", mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", by: "Wormhole" },
  { id: "eth", name: "Ethereum", symbol: "ETH", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", by: "Wormhole" },
  { id: "hype", name: "Hyperliquid", symbol: "HYPE", mint: "98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g", by: "Wormhole" },
  { id: "zec", name: "Zcash", symbol: "ZEC", mint: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS", by: "OmniBridge" },
  { id: "doge", name: "Dogecoin", symbol: "DOGE", mint: "DoGEV7LASBkQbibMc5k5vKnTZoMg423GpJ5QtJEGfm7R", by: "Wormhole" },
  { id: "jup", name: "Jupiter", symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", by: null },
]);
export const MIN_TVL = 30_000, MIN_VOL = 5_000, DEEP = 3, LEAST = 2; // USD in the pool, USD traded a day, daily swings deep (wanted, needed)
const DAY = 86400, num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0), stepOf = (r) => num(r.pool_config?.bin_step ?? r.bin_step);

/** The coin's usual day: median of ln(high / low) per UTC day (days with at least 12 hourly candles); null under 5 days. */
export function swing(candles) {
  const d = new Map(); for (const c of candles) { const k = Math.floor(c.t / DAY), x = d.get(k) || { h: 0, l: Infinity, n: 0 }; x.h = Math.max(x.h, c.h); x.l = Math.min(x.l, c.l); x.n++; d.set(k, x); }
  const s = [...d.values()].filter((x) => x.n >= 12).map((x) => Math.log(x.h / x.l)).sort((a, b) => a - b);
  return s.length >= 5 ? s[Math.floor(s.length / 2)] : null;
}
/** How many bins deep the wall is in a pool with this bin step, or null when its steps are too small to hold LEAST swings. */
export function depthFor(sw, binStep) {
  if (!(sw > 0) || !(binStep > 0)) return null;
  const one = sw / Math.log(1 + binStep / 1e4), most = CALM_BINS[1];
  return one * LEAST > most ? null : Math.min(most, Math.max(CALM_BINS[0], Math.round(one * DEEP)));
}
const open = (rows, mint) => (Array.isArray(rows) ? rows : []).filter((r) => isCoinSolRow(r, mint) && r.token_x.address === mint && num(r.tvl) >= MIN_TVL && num(r.volume?.["24h"]) >= MIN_VOL && stepOf(r) > 0).sort((a, b) => num(b.tvl) - num(a.tvl));
// (coin / SOL only: the keeper can't run a pool that lists SOL first)
/** The deepest pool with trading in it, whatever its steps: where the coin's price is read. */
export const pricePool = (rows, mint) => open(rows, mint)[0] || null;
/** The deepest pool with trading in it whose steps fit the wall. */
export const pickPool = (rows, mint, sw) => open(rows, mint).find((r) => depthFor(sw, stepOf(r))) || null;
/** Every pool pickPool would take, deepest first: what a new One Deposit keeper wallet may use, once checked on chain (bigcoins-tick.mjs). */
export const fitPools = (rows, mint, sw) => open(rows, mint).filter((r) => depthFor(sw, stepOf(r))).map((r) => r.address);

/**
 * The calm wall over past hours, in SOL: the bands calmwall.mjs sets, SOL only below price, coin it buys back above price only
 * when price is at or over its average cost; it follows price up once that's 10 bins and 5% above it, at most once a day, and
 * a spent wall waits. pool: poolFacts() + extProfile. → { pct (vs holding SOL), feePct, moves }
 */
export function replayWall(candles, { bins, pool, sol = 10, others = 1, costSol = 0.003 }) {
  const ln = Math.log(1 + pool.binStep / 1e4), B = (p) => Math.floor(Math.log(p) / ln + 1e-9), P = (k) => Math.exp(k * ln), pts = pathOf(candles, pool.binStep);
  const prof = hasProfile(pool) ? pool.extProfile : [], half = (prof.length - 1) / 2, band = Math.floor(bins / 3), last3 = bins - 2 * band;
  const w = (d) => (d <= band ? 0.1 / band : d <= 2 * band ? 0.15 / band : 0.75 / last3); // d: bins from price, 1..bins
  const theirs = (lo, hi, c) => { let t = 0; for (let k = Math.max(lo, c - half); k <= Math.min(hi, c + half); k++) t += Math.max(0, prof[k - c + half]); return t * others; };
  const rate = (pool.baseFeePct / 100) * Math.min(0.9, pool.lpFrac ?? 0.8), led = { x: 0, c: 0 };
  let at = new Map(), idle = 0, a = B(pts[0].p), mid = a, midP = pts[0].p, prev = pts[0].p, last = pts[0].t, feeSol = 0, feeCoin = 0, moves = 0;
  const place = (y, x, p) => {
    at = new Map(); idle = 0; mid = a; midP = p;
    for (let d = 1; d <= bins; d++) at.set(a - d, { y: y * w(d), x: 0 });
    if (x > 0 && p >= led.c) for (let d = 1; d <= bins; d++) at.set(a + d, { y: 0, x: x * w(d) }); else idle = x;
  };
  place(sol, 0, prev);
  for (const q of pts.slice(1)) {
    const p = q.p, n = B(p), lo = Math.min(a, n), hi = Math.max(a, n);
    if (q.v > 0) {
      let mine = 0; for (const [k, b] of at) if (k >= lo && k <= hi) mine += b.y + b.x * P(k);
      if (mine > 0) { const f = (q.v * rate * mine) / (mine + theirs(lo, hi, a)); if (p < prev) feeCoin += f / p; else feeSol += f; }
    }
    if (n < a) { for (const [k, b] of at) if (k > n && k <= a && b.y > 0) { const x = b.y / P(k); led.c = (led.c * led.x + b.y) / (led.x + x); led.x += x; b.x += x; b.y = 0; } }
    else if (n > a) { for (const [k, b] of at) if (k >= a && k < n && b.x > 0) { b.y += b.x * P(k); led.x = Math.max(0, led.x - b.x); b.x = 0; } }
    a = n; prev = p;
    if (a - mid >= 10 && p >= midP * 1.05 && q.t - last >= DAY) {
      let y = 0, x = idle; for (const b of at.values()) { y += b.y; x += b.x; }
      place(y, x, p); moves++; last = q.t;
    }
  }
  let v = feeSol + (feeCoin + idle) * prev - (moves + 2) * costSol; for (const b of at.values()) v += b.y + b.x * prev;
  return { pct: (v / sol - 1) * 100, feePct: ((feeSol + feeCoin * prev) / sol) * 100, moves };
}

const r1 = (x) => Math.round(x * 10) / 10;
/** One coin's card. candles: hourly, oldest first, about four weeks: the first week sets the depth, the rest is the test. */
export function cardFor(coin, { row, facts, candles, now = Date.now() }) {
  const base = { id: coin.id, at: now }, t0 = candles[0]?.t ?? 0, day = candles.filter((c) => c.t >= (candles.at(-1)?.t ?? 0) - 14 * DAY), sw = swing(day);
  const bins = sw && facts ? depthFor(sw, facts.binStep) : null; if (!bins) return { ...base, pool: null };
  const out = { ...base, pool: facts.pool, binStep: facts.binStep, feePct: facts.baseFeePct, tvlUsd: Math.round(num(row?.tvl)), volUsd: Math.round(num(row?.volume?.["24h"])), swingPct: r1((Math.exp(sw) - 1) * 100), bins, deepPct: calmDeepPct(bins, facts.binStep) };
  // One Deposit's score (onedeposit.mjs wanted): today's wall over the last 14 days, 3 SOL, others with twice the liquidity
  if (hasProfile(facts) && day.length > 250) out.score = Math.round(replayWall(day, { bins, pool: facts, others: 2, sol: 3 }).pct * 1000) / 1000;
  const d0 = depthFor(swing(candles.filter((c) => c.t < t0 + 7 * DAY)), facts.binStep), test = candles.filter((c) => c.t >= t0 + 7 * DAY), days = test.length ? Math.round((test.at(-1).t - test[0].t) / DAY) : 0;
  if (!d0 || !hasProfile(facts) || days < 14 || test.length < days * 18) return out;
  const one = replayWall(test, { bins: d0, pool: facts }), two = replayWall(test, { bins: d0, pool: facts, others: 2 });
  return { ...out, replay: { days, pct: r1(one.pct), feePct: r1(one.feePct), moves: one.moves, coinPct: r1((test.at(-1).c / test[0].o - 1) * 100), call: one.pct > 0.5 && two.pct > 0.5 ? "ahead" : one.pct < -0.5 ? "behind" : "level" } };
}
