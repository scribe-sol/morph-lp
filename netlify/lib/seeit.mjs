// "See it on your coin": replay Morph on a coin's real recent trading, fairly, before anything is deposited.
// Used by GET /api/see-it (netlify/functions/see-it.mjs) and the "See it on your coin" card on /app.
// Pure: no I/O here (the function fetches the candles). Unit-tested with canned candles in test/replay.test.mjs.
//
// What it does, in order:
//   1. Takes the pool's real 1-hour candles (Meteora's data API: open, high, low, close, volume) for the last 3-7 days.
//      Inside each hour price is walked open → low → high → close (or open → high → low → close on a down hour), and the
//      hour's volume is split over those three moves by how many bins each one crossed.
//   2. Splits the days in two: the EARLIER days pick the shape, the LATER days (never seen by the pick) are the test.
//      Nothing from the test days is used to choose anything. The verdict is only ever about the test days.
//   3. On the earlier days, scores the same standard shapes the /app deploy step scores for a SOL deposit (SOL bid walls
//      10/20/25/35% deep, Meteora Spot / Curve / Bid-Ask at ±10, 20, 34, 50, 69 bins; a SOL deposit fills only the
//      bins at and below price), each run with the keeper's real re-morph rules, and keeps the best one.
//   4. Runs that shape on the test days with the keeper's re-morph rules (keeper-src/remorph.mjs, the same code the
//      keeper runs: re-morph when price drifts 60% of the way to the edge or leaves the shape; at least 30 min between
//      re-morphs, at most 8 a day, each must be paid back 1.5× by fees earned since the last one, unless price has been
//      out of range 15 min; re-morphs bunched together draw the next shape wider). A re-morph puts back what the
//      position holds, no swap (SOL below price, coin above), and costs 0.003 SOL.
//   5. Compares it with holding the SOL (the Truth Card's basis for a SOL deposit) and with a plain set-once range
//      (Meteora Spot ±34 bins with the same SOL, never moved).
//
// The position model (the same idea as src/core/sim.ts, Morph's shape simulator): bins are constant-sum at their own
// price (1 + binStep)^k; bins above price hold the coin, bins below hold SOL. When price crosses a bin it swaps at that
// bin's price, which is where impermanent loss comes from. Fees: each move's volume × the pool's base fee × the LP share
// (80% unless the pool's 24h numbers say otherwise, never above 90%), times our share of the liquidity in the bins the
// move crossed. Other LPs' liquidity is the pool's real liquidity around price today (read on-chain), kept centred on the
// active bin at every step (they're assumed to follow price at once: the cautious choice for our share). Without that
// reading there is no replay. A cautious second run doubles the other LPs' liquidity; "would have beaten holding" is only
// said when both runs beat it. Each hour's USD volume is turned into SOL at that hour's SOL price (a SOL/USDC Meteora
// pool's candles) where known. Fees are paid in the token traders put in (coin on the way down, SOL on the way up) and
// valued at the end price. Fees are not re-invested.
//
// Left out, on purpose, and said on the card / in the docs: Meteora's variable (volatility) fee (so fees are a floor),
// extra volume that new liquidity can attract, the in-browser shape evolution and pool-economics width factor that a
// real deploy adds, Range Rescue's extra re-morphs past the daily limit, bin-array rent, slippage on our own moves.

import bs58 from "bs58";
import { remorphOpts, remorphGate, recordRemorph, tickOut, shapeGeometry, anchorFrom, remorphWiden } from "../../keeper-src/remorph.mjs";

export const SOL = "So11111111111111111111111111111111111111112";
const HOUR = 3600, DAY = 24 * HOUR;

export const SEEIT = Object.freeze({
  minDays: 3, maxDays: 7, defaultDays: 7,
  minSol: 0.01, maxSol: 10_000,
  minHours: 48,          // at least two days of trading in the window
  minCoverage: 0.5,      // at least half the hours in the window must have a candle
  minTrainHours: 24, minTestHours: 24, minCandlesPerPart: 12,
  trigger: 0.6,          // the keeper's default: re-morph at 60% of the way to the edge
  remorphCostSol: 0.003, // keeper-src/remorph.mjs COSTS.defaultRemorphSol (and profit.mjs KEEPER_REMORPH_SOL)
  openCostSol: 0.003, closeCostSol: 0.003,
  lpFrac: 0.8,           // share of the fee LPs keep when the pool doesn't say (Meteora: 90% standard, 80% launch pools)
  maxLpFrac: 0.9,        // never more than this, even when the pool's 24h numbers suggest it
  cautiousExtScale: 2,   // the cautious run: other LPs hold twice the liquidity read
  maxCandleBins: 2000,   // an hour that moves more bins than this can't be replayed fairly
  setOnceHalfWidth: 34,
  maxHalfWidth: 200,
});

// ---------------------------------------------------------------- input checks -----------------------------------------
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** A real Solana address: base58 that decodes to exactly 32 bytes. */
export function isAddress(s) {
  if (typeof s !== "string" || !B58.test(s)) return false;
  try { return bs58.decode(s).length === 32; } catch { return false; }
}

/** URLSearchParams → { coin, pool, sol, days } or { error }. Strict: anything odd is refused, never guessed. */
export function parseSeeItQuery(q) {
  const get = (k) => (typeof q?.get === "function" ? q.get(k) : q?.[k]) ?? "";
  const coin = String(get("coin")).trim(), pool = String(get("pool")).trim();
  const solRaw = String(get("sol")).trim(), daysRaw = String(get("days")).trim();
  if (!isAddress(coin)) return { error: "That doesn't look like a Solana coin address." };
  if (coin === SOL) return { error: "Paste the coin's address, not SOL's." };
  if (pool && !isAddress(pool)) return { error: "That pool address isn't valid." };
  if (!/^\d+(\.\d+)?$/.test(solRaw)) return { error: "Type how much SOL, as a plain number." };
  const sol = Math.round(Number(solRaw) * 1e4) / 1e4; // rounded here, so 0.5 and 0.50001 are the same replay
  if (!(sol >= SEEIT.minSol && sol <= SEEIT.maxSol)) return { error: `Type an amount between ${SEEIT.minSol} and ${SEEIT.maxSol.toLocaleString("en-US")} SOL.` };
  let days = SEEIT.defaultDays;
  if (daysRaw) {
    if (!/^\d$/.test(daysRaw)) return { error: `days must be ${SEEIT.minDays} to ${SEEIT.maxDays}.` };
    days = Number(daysRaw);
    if (days < SEEIT.minDays || days > SEEIT.maxDays) return { error: `days must be ${SEEIT.minDays} to ${SEEIT.maxDays}.` };
  }
  // cf: creator fees as a % of trading (optional, 0–1): the replay adds them as they're earned (see runStrategy)
  const cfRaw = String(get("cf")).trim();
  if (cfRaw && !(/^\d+(\.\d+)?$/.test(cfRaw) && Number(cfRaw) <= 1)) return { error: "cf must be a % from 0 to 1." };
  // full=1: the whole chart (up to maxDays) with one fixed shape (see seeItReplay)
  const full = String(get("full")).trim() === "1";
  return { coin, pool: pool || null, sol, days, ...(cfRaw ? { cfRate: Math.round(Number(cfRaw) * 1e4) / 1e6 } : {}), ...(full ? { full } : {}) };
}

// ---------------------------------------------------------------- Meteora answers --------------------------------------
const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
const pos = (x) => { const n = num(x); return n != null && n > 0 ? n : null; };

/** Is a Meteora pool row this coin's coin/SOL pool? */
export const isCoinSolRow = (row, coin) => !!row && typeof row === "object" && row.is_blacklisted !== true && isAddress(row.address)
  && ((row.token_x?.address === coin && row.token_y?.address === SOL) || (row.token_y?.address === coin && row.token_x?.address === SOL));

/** Pick the pool the way the profit check does: the linked pool if it really is this coin's coin/SOL pool, else the deepest. */
export function pickPoolRow(coin, rows, want = null) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => isCoinSolRow(r, coin));
  if (want) { const w = list.find((r) => r.address === want); if (w) return w; }
  return list.sort((a, b) => (num(b.tvl) ?? 0) - (num(a.tvl) ?? 0))[0] || null;
}

/** A Meteora pool row → what the replay needs, or { error }. Prices of the SOL side come from the row (USD). */
export function poolFacts(row, coin) {
  if (!isCoinSolRow(row, coin)) return { error: "No Meteora coin/SOL pool for this coin yet." };
  const coinIsX = row.token_x.address === coin;
  const solTok = coinIsX ? row.token_y : row.token_x, coinTok = coinIsX ? row.token_x : row.token_y;
  const binStep = pos(row.pool_config?.bin_step ?? row.bin_step);
  const baseFeePct = pos(row.pool_config?.base_fee_pct ?? row.base_fee_percentage);
  const solUsd = pos(solTok?.price);
  const tvlUsd = num(row.tvl);
  if (!binStep || !baseFeePct) return { error: "Meteora didn't give this pool's bin step or fee." };
  if (!solUsd) return { error: "Couldn't read the SOL price for this pool." };
  const f24 = num(row.fees?.["24h"]), p24 = num(row.protocol_fees?.["24h"]);
  const lpFrac = f24 > 0 && p24 != null && p24 >= 0 && p24 < f24 ? Math.min(SEEIT.maxLpFrac, 1 - p24 / f24) : SEEIT.lpFrac;
  return { pool: row.address, coinIsX, binStep, baseFeePct, solUsd, tvlSol: Math.max(0, (tvlUsd ?? 0) / solUsd), lpFrac,
    symbol: typeof coinTok?.symbol === "string" ? coinTok.symbol.replace(/[^\w.\- ]/g, "").slice(0, 16) : "", name: typeof row.name === "string" ? row.name.slice(0, 60) : "" };
}

/** Is there a usable reading of where the pool's liquidity sits? */
export const hasProfile = (pool) => Array.isArray(pool?.extProfile) && pool.extProfile.length % 2 === 1 && pool.extProfile.some((v) => Number.isFinite(v) && v > 0);

/**
 * /api/pool-style liquidity (depthY: each bin's value in token Y, offsets -H..H from the active bin; price: Y per X) →
 * SOL per bin offset in coin-price order (offset +1 = one bin above the coin's price). null if it can't be read.
 */
export function profileSol({ depthY, price } = {}, coinIsX = true) {
  if (!Array.isArray(depthY) || depthY.length % 2 !== 1 || !depthY.length) return null;
  const vals = depthY.map((v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0));
  if (coinIsX) return vals.some((v) => v > 0) ? vals : null;
  // SOL is X: Y is the coin, so value in SOL = value in coin / (coin per SOL); bins above in the pool are below in coin price
  const px = Number(price);
  if (!(px > 0)) return null;
  const out = vals.map((v) => v / px).reverse();
  return out.some((v) => v > 0) ? out : null;
}

/**
 * Meteora's /pools/<pool>/ohlcv answer → candles priced in SOL per coin with volume in SOL, oldest first, one per hour.
 * coinIsX: the pool's prices are Y per X, so a SOL/coin pool (coin is Y) is inverted (high and low swap).
 */
export function parseCandles(answer, { coinIsX = true, solUsd, solUsdAt = null } = {}) {
  const rows = Array.isArray(answer?.data) ? answer.data : Array.isArray(answer) ? answer : [];
  const out = new Map();
  for (const c of rows) {
    const t = num(c?.timestamp), o = pos(c?.open), h = pos(c?.high), l = pos(c?.low), cl = pos(c?.close), v = num(c?.volume);
    if (t == null || !o || !h || !l || !cl || v == null || v < 0) continue;
    const inv = (x) => (coinIsX ? x : 1 / x);
    const O = inv(o), C = inv(cl), H = Math.max(inv(h), inv(l), O, C), L = Math.min(inv(h), inv(l), O, C);
    const ts = Math.floor(t > 1e12 ? t / 1000 : t);
    // USD volume → SOL at that hour's SOL price when known (solUsdAt: hour → USD per SOL), else today's
    const hourly = solUsdAt ? solUsdAt.get(ts) ?? solUsdAt.get(ts - HOUR) ?? solUsdAt.get(ts + HOUR) : undefined;
    const px = hourly > 0 ? hourly : solUsd;
    out.set(ts, { t: ts, o: O, h: H, l: L, c: C, v: px > 0 ? v / px : v, ...(hourly > 0 ? { hourlySol: true } : {}) });
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

/**
 * A SOL/USDC Meteora pool's info + 1-hour candles → Map(hour start → USD per SOL), or null if the pool isn't SOL/USDC.
 * Used to turn each hour's USD volume into SOL at that hour's price.
 */
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export function solUsdSeries(info, answer) {
  const x = info?.token_x?.address, y = info?.token_y?.address;
  const solIsX = x === SOL && y === USDC, solIsY = y === SOL && x === USDC;
  if (!solIsX && !solIsY) return null;
  const rows = Array.isArray(answer?.data) ? answer.data : [];
  const m = new Map();
  for (const c of rows) {
    const t = num(c?.timestamp), cl = pos(c?.close);
    if (t == null || !cl) continue;
    const usd = solIsX ? cl : 1 / cl;
    if (usd > 1 && usd < 100_000) m.set(Math.floor(t > 1e12 ? t / 1000 : t), usd);
  }
  return m.size ? m : null;
}

// ---------------------------------------------------------------- shapes ------------------------------------------------
// A port of src/core/genome.ts render() and src/core/presets.ts (the shapes /app scores), as plain weights per offset.
const SHAPE = {
  spot: { kernels: [{ mu: 0, sigma: 1.5, p: 8, amp: 1 }], floor: 0.02 },
  curve: { kernels: [{ mu: 0, sigma: 0.4, p: 2, amp: 1 }], floor: 0 },
  bidAsk: { kernels: [{ mu: -1, sigma: 0.45, p: 2, amp: 1 }, { mu: 1, sigma: 0.45, p: 2, amp: 1 }], floor: 0.01 },
  solWall: { kernels: [{ mu: -1, sigma: 0.45, p: 2, amp: 1 }], floor: 0.01, oneSided: "below" },
};

/** Weights for offsets -R..R (index i ↔ offset i - R), summing to 1. */
export function shapeWeights(kind, R) {
  const s = SHAPE[kind]; if (!s) throw new Error(`unknown shape ${kind}`);
  const n = 2 * R + 1, w = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = (i - R) / R;
    let v = s.floor;
    for (const k of s.kernels) v += k.amp * Math.exp(-Math.pow(Math.abs((x - k.mu) / k.sigma), k.p));
    if (s.oneSided === "below" && i >= R) v = 0;
    w[i] = v; sum += v;
  }
  for (let i = 0; i < n; i++) w[i] /= sum;
  return w;
}

const LABEL = { spot: "Meteora Spot", curve: "Meteora Curve", bidAsk: "Meteora Bid-Ask" };
/** The shapes /app's deploy scores for a SOL deposit: SOL bid walls and Meteora's three presets at five widths. */
export function candidateShapes(binStepBps) {
  const s = binStepBps / 1e4;
  const walls = [10, 20, 25, 35].map((d) => ({ id: `solbid-${d}`, kind: "solWall", R: Math.max(3, Math.min(SEEIT.maxHalfWidth, Math.round(-Math.log(1 - d / 100) / Math.log(1 + s)))),
    label: `SOL bid wall below the price, ${d}% deep` }));
  const presets = [];
  for (const kind of ["spot", "curve", "bidAsk"]) for (const R of [10, 20, 34, 50, 69]) presets.push({ id: `${kind}-R${R}`, kind, R, label: `${LABEL[kind]} ±${R} bins` });
  return [...walls, ...presets];
}

// ---------------------------------------------------------------- the path ----------------------------------------------
/**
 * Candles → points { t, p, v } (v: volume of the move that ends at this point). Each hour: open (the jump from the last
 * close carries no volume), then low and high in the order that ends at the close, then the close.
 */
export function pathOf(candles, binStepBps) {
  const ln = Math.log(1 + binStepBps / 1e4);
  const bin = (p) => Math.floor(Math.log(p) / ln + 1e-9);
  const pts = [];
  for (const c of candles) {
    const mid = c.c >= c.o ? [c.l, c.h] : [c.h, c.l];
    const seq = [c.o, mid[0], mid[1], c.c];
    const d = [1, 2, 3].map((k) => Math.abs(bin(seq[k]) - bin(seq[k - 1])) + 1);
    const D = d[0] + d[1] + d[2];
    pts.push({ t: c.t, p: seq[0], v: 0 });
    for (let k = 1; k <= 3; k++) pts.push({ t: c.t + (k * HOUR) / 3 - (k === 3 ? 1 : 0), p: seq[k], v: (c.v * d[k - 1]) / D, close: k === 3 });
  }
  return pts;
}

// ---------------------------------------------------------------- one run -----------------------------------------------
/**
 * One strategy over one stretch of the path.
 *   shape     { kind, R, id, label }
 *   keeper    true = the keeper's re-morph rules; false = set once and never moved
 *   pool      { binStep (bps), baseFeePct (%), tvlSol, lpFrac }
 *   depositSol  the SOL that goes in (a SOL deposit fills the bins at and below price)
 * Returns the numbers and an hourly series of the position's value (SOL, before the closing cost).
 */
//   cfRate    creator fees as a share of each move's volume (0 = none), added once an hour into the SOL bins at and below
//             price (the creator-fee wall), the same rule for the keeper and set-once; kept aside while there are none (the
//             keeper puts that back at its next re-morph). It is money put in, so holding gets the same SOL and vsHold counts it.
export function runStrategy(points, { shape, keeper = true, pool, depositSol, trigger = SEEIT.trigger, remorphCostSol = SEEIT.remorphCostSol, series = false, cfRate = 0 } = {}) {
  const s = pool.binStep / 1e4, ln = Math.log(1 + s);
  const binOf = (p) => Math.floor(Math.log(p) / ln + 1e-9);
  const P = (k) => Math.exp(k * ln);
  const feeRate = (pool.baseFeePct / 100) * Math.min(SEEIT.maxLpFrac, pool.lpFrac ?? SEEIT.lpFrac);
  const scale = pool.extScale > 0 ? pool.extScale : 1;
  // other LPs: the pool's real liquidity around price today (SOL per bin offset), centred on the active bin at every step
  // (they are assumed to follow price at once, the cautious assumption for our share). No profile = nobody else (only
  // tests use that; seeItReplay refuses to run without a profile).
  const prof = hasProfile(pool) ? pool.extProfile : null;
  const half = prof ? (prof.length - 1) / 2 : 0;
  // the other LPs' liquidity in bins kLo..kHi, centred on c (only the profile's bins can hold any: bounded work)
  const extSum = (kLo, kHi, c) => {
    if (!prof) return 0;
    let t = 0;
    for (let k = Math.max(kLo, c - half); k <= Math.min(kHi, c + half); k++) t += Math.max(0, prof[k - c + half]);
    return t * scale;
  };
  const o = remorphOpts({});

  const bins = new Map(); // bin → { x: coin, y: SOL }
  let lo = 0, hi = 0, anchor = null, R = shape.R;
  // put back `sol` and `coin` around active bin `a`: SOL in the shape's bins at and below price, coin in the bins above;
  // a side the shape doesn't have is mirrored from the other one (netlify/lib/mix.mjs legsForHeld)
  const place = (a, sol, coin, halfWidth) => {
    bins.clear();
    const w = shapeWeights(shape.kind, halfWidth), Rw = halfWidth;
    const below = [], above = [];
    for (let i = 0; i < w.length; i++) { const off = i - Rw; if (w[i] > 0) (off <= 0 ? below : above).push([off, w[i]]); }
    const solW = below.length ? below : above.map(([off, v]) => [-off, v]);
    const coinW = above.length ? above : below.map(([off, v]) => [Math.max(1, -off), v]);
    const add = (list, amt, key) => {
      if (!(amt > 0)) return;
      const tot = list.reduce((t, [, v]) => t + v, 0);
      for (const [off, v] of list) { const b = bins.get(a + off) || { x: 0, y: 0 }; b[key] += (amt * v) / tot; bins.set(a + off, b); }
    };
    add(solW, sol, "y"); add(coinW, coin, "x");
    const ks = [...bins.keys()];
    lo = Math.min(...ks); hi = Math.max(...ks);
    anchor = anchorFrom(a, [{ fromBinId: lo, toBinId: hi }]);
  };
  // SOL counts as itself, coin at the price now
  const valueAt = (p) => { let v = 0; for (const b of bins.values()) v += b.y + b.x * p; return v; };

  let a = binOf(points[0].p), prevP = points[0].p;
  place(a, depositSol, 0, R);
  let feeSol = 0, feeCoin = 0, costSol = SEEIT.openCostSol, remorphs = 0, blocked = 0, blockedNow = false;
  let inRange = 0, steps = 0, feeSolAt = 0, feeCoinAt = 0, cfIn = 0, cfIdle = 0, cfDue = 0;
  let st = { times: [], lastAt: points[0].t * 1000 };
  const out = [], events = [];
  const t0 = points[0].t;
  for (let j = 1; j < points.length; j++) {
    const pt = points[j], p = pt.p, na = binOf(p);
    // fees: our share of the liquidity in the bins this move crossed
    if (pt.v > 0) {
      const kLo = Math.min(a, na), kHi = Math.max(a, na);
      let mine = 0;
      for (const [k, b] of bins) if (k >= kLo && k <= kHi) mine += b.y + b.x * P(k);
      if (mine > 0) {
        const fee = pt.v * feeRate * (mine / (mine + extSum(kLo, kHi, a) + 1e-12));
        // traders pay in what they put in: coin when price falls, SOL when it rises
        if (p < prevP) feeCoin += fee / p; else if (p > prevP) feeSol += fee; else { feeSol += fee / 2; feeCoin += fee / 2 / p; }
      }
    }
    // the swap: bins price moved through change token at their own price
    // (only our own bins are visited, so a big jump costs nothing extra)
    if (na > a) { for (const [k, b] of bins) if (k >= a && k < na && b.x > 0) { b.y += b.x * P(k); b.x = 0; } }
    else if (na < a) { for (const [k, b] of bins) if (k > na && k <= a && b.y > 0) { b.x += b.y / P(k); b.y = 0; } }
    a = na; prevP = p;
    if (cfRate > 0 && pt.v > 0) { cfDue += pt.v * cfRate; cfIn += pt.v * cfRate; }
    if (cfDue > 0 && (pt.close || j === points.length - 1)) {
      let solIn = 0; for (const [k, b] of bins) if (k <= a) solIn += b.y;
      if (solIn > 0) { for (const [k, b] of bins) if (k <= a && b.y > 0) b.y += (cfDue * b.y) / solIn; } else cfIdle += cfDue;
      cfDue = 0;
    }

    const now = pt.t * 1000;
    const geo = shapeGeometry({ lowerBinId: lo, upperBinId: hi }, a, anchor);
    steps++; if (!geo.out) inRange++;
    if (keeper) {
      const ot = tickOut(st, geo.out, now); st = ot.st;
      const drifted = Math.abs(geo.drift) > trigger * geo.half;
      if (drifted || geo.out) {
        const feesSince = (feeSol - feeSolAt) + (feeCoin - feeCoinAt) * p;
        const gate = remorphGate(st, { reason: geo.out ? "out-of-range" : "drift", outOfRange: geo.out, minutesOut: ot.minutesOut, feesSinceLastSol: feesSince, estCostSol: remorphCostSol, now }, o);
        if (gate.ok) {
          let sol = 0, coin = 0;
          for (const b of bins.values()) { sol += b.y; coin += b.x; }
          sol += cfIdle; cfIdle = 0;
          const widen = remorphWiden(st, now, o, { next: true });
          st = recordRemorph(st, { now, costSol: remorphCostSol, feesSol: feesSince, reason: geo.out ? "out-of-range" : "drift", widen }, o);
          R = Math.min(SEEIT.maxHalfWidth, Math.max(3, Math.round(shape.R * widen)));
          place(a, sol, coin, R);
          costSol += remorphCostSol; remorphs++; blockedNow = false; events.push({ t: pt.t, reason: geo.out ? "out-of-range" : "drift" });
          feeSolAt = feeSol; feeCoinAt = feeCoin;
        } else if (!blockedNow) { blocked++; blockedNow = true; }
      }
    }
    // what you'd walk away with if you closed here (the closing cost included)
    if (series && pt.close) out.push({ t: pt.t + 1 - t0, p, v: valueAt(p) + feeSol + feeCoin * p + cfIdle + cfDue - costSol - SEEIT.closeCostSol, hold: depositSol + cfIn });
  }
  const pEnd = points[points.length - 1].p;
  costSol += SEEIT.closeCostSol;
  const posValue = valueAt(pEnd), fees = feeSol + feeCoin * pEnd;
  const endValue = posValue + fees + cfIdle + cfDue - costSol, held = depositSol + cfIn;
  return {
    feesSol: fees, positionSol: posValue, costSol, endValueSol: endValue, cfInSol: cfIn,
    vsHoldSol: endValue - held, vsHoldPct: held > 0 ? ((endValue - held) / held) * 100 : 0,
    inRangePct: steps ? (inRange / steps) * 100 : 0, remorphs, blockedRemorphs: blocked, events,
    ...(series ? { series: out } : {}),
  };
}

// ---------------------------------------------------------------- the whole replay --------------------------------------
const r = (x, d = 6) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const r2 = (x) => r(x, 2);

/** Plain number for a sentence: never scientific notation. */
export function plain(v, max = 4) {
  if (v == null || !Number.isFinite(v)) return "?";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 100) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a >= 1) return v.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const d = Math.min(12, Math.max(max, 2 - Math.floor(Math.log10(a))));
  return v.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
const sgn = (v) => (v > 0 ? "+" : v < 0 ? "−" : "");
const pctTxt = (v) => { const a = Math.abs(v); return a < 10 ? a.toFixed(2) : a < 1000 ? a.toFixed(1) : a.toLocaleString("en-US", { maximumFractionDigits: 0 }); };
const fmtDay = (t) => new Date(t * 1000).toISOString().slice(0, 10);

/** The thin-history answer: never a guess. */
const thin = (why, coverage) => ({ ok: false, reason: "thin", message: `Not enough trade history to test fairly yet: ${why}`, coverage });

/**
 * The full replay. candles: parseCandles(...) output (any order); pool: poolFacts(...); depositSol; days (window).
 * nowSec: the end of the window (defaults to the last candle's end). Returns { ok: true, ... } or { ok: false, message }.
 */
export const NO_LIQUIDITY = "Can't test this fairly: couldn't read the pool's liquidity.";
export const LIQUIDITY_READ_FAILED = "Couldn't read where the pool's liquidity sits; try again in a minute.";

// full: replay the whole window (the coin's whole chart, up to maxDays) with one fixed shape, the SOL bid wall 20% deep,
// not picked on this data (so nothing to hold back for a fair test), instead of picking on the earlier days.
export function seeItReplay({ candles, pool, depositSol, days = SEEIT.defaultDays, nowSec = null, cfRate = 0, full = false } = {}) {
  // our share of the fees depends on where everyone else's liquidity sits: without that reading there's no fair test
  if (!hasProfile(pool)) {
    return pool?.tvlSol > 0 ? { ok: false, reason: "liquidity-read", retry: true, message: LIQUIDITY_READ_FAILED } : { ok: false, reason: "no-liquidity", message: NO_LIQUIDITY };
  }
  const clean = (Array.isArray(candles) ? candles : []).filter((c) => c && Number.isFinite(c.t) && c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0 && c.v >= 0)
    .sort((x, y) => x.t - y.t).filter((c, i, arr) => i === 0 || c.t !== arr[i - 1].t);
  if (!clean.length) return thin("Meteora has no candles for this pool in the last few days.", null);
  const end = nowSec ?? clean[clean.length - 1].t + HOUR;
  const start = end - days * DAY;
  const win = clean.filter((c) => c.t >= start && c.t + HOUR <= end + 1);
  const firstT = win.length ? win[0].t : end;
  const spanHours = Math.max(0, Math.round((end - firstT) / HOUR));
  const coverage = { candles: win.length, hours: spanHours, coveragePct: spanHours ? r2((win.length / spanHours) * 100) : 0,
    from: win.length ? fmtDay(firstT) : null, to: fmtDay(end - 1), source: "Meteora data API, this pool's 1-hour candles" };
  if (spanHours < SEEIT.minHours) return thin(`this pool has ${spanHours} hours of trading in the window, and a fair test needs at least ${SEEIT.minHours}.`, coverage);
  if (win.length / spanHours < SEEIT.minCoverage) return thin(`only ${win.length} of the last ${spanHours} hours have any trades.`, coverage);
  const fullDays = Math.floor(spanHours / 24);
  const testDays = full ? r2(spanHours / 24) : Math.max(1, Math.floor(fullDays / 2));
  const testStart = full ? firstT : end - testDays * DAY;
  const train = win.filter((c) => c.t + HOUR <= testStart), test = win.filter((c) => c.t >= testStart);
  const trainHours = Math.round((testStart - firstT) / HOUR);
  if (!full && (trainHours < SEEIT.minTrainHours || train.length < SEEIT.minCandlesPerPart)) return thin("too little trading before the test days to pick a shape on.", coverage);
  if (test.length < SEEIT.minCandlesPerPart || testDays * 24 < SEEIT.minTestHours) return thin("too little trading in the test days.", coverage);
  if (!(test.reduce((t, c) => t + c.v, 0) > 0)) return thin("nothing traded in the test days.", coverage);
  const lnS = Math.log(1 + pool.binStep / 1e4);
  if (win.some((c) => Math.log(c.h / c.l) / lnS > SEEIT.maxCandleBins)) return { ok: false, reason: "jumpy", message: "Can't test this fairly: price moved too far inside a single hour to replay it.", coverage };

  // 1) pick on the earlier days only
  const best = full ? { shape: candidateShapes(pool.binStep).find((x) => x.id === "solbid-20"), res: null } : (() => {
    const trainPts = pathOf(train, pool.binStep);
    const cands = candidateShapes(pool.binStep).map((shape) => ({ shape, res: runStrategy(trainPts, { shape, keeper: true, pool, depositSol }) }));
    return cands.reduce((x, y) => (y.res.vsHoldSol > x.res.vsHoldSol ? y : x));
  })();

  // 2) test on the later days it never saw
  const testPts = pathOf(test, pool.binStep);
  const morph = runStrategy(testPts, { shape: best.shape, keeper: true, pool, depositSol, series: true, cfRate });
  // the cautious run: the same shape on the same days, with other LPs holding twice the liquidity read
  const cautious = runStrategy(testPts, { shape: best.shape, keeper: true, pool: { ...pool, extScale: SEEIT.cautiousExtScale }, depositSol, cfRate });
  const setOnceShape = { id: `spot-R${SEEIT.setOnceHalfWidth}`, kind: "spot", R: SEEIT.setOnceHalfWidth, label: `Meteora Spot ±${SEEIT.setOnceHalfWidth} bins, set once` };
  const setOnce = runStrategy(testPts, { shape: setOnceShape, keeper: false, pool, depositSol, series: true, cfRate });
  const p0 = test[0].o, p1 = test[test.length - 1].c;

  const pack = (x) => ({ feesSol: r(x.feesSol), endValueSol: r(x.endValueSol), vsHoldSol: r(x.vsHoldSol), vsHoldPct: r2(x.vsHoldPct),
    inRangePct: r2(x.inRangePct), remorphs: x.remorphs, costSol: r(x.costSol) });
  // "beat" only when the cautious run beats holding too; ahead only as read = too close to call
  const call = morph.vsHoldSol > 0 ? (cautious.vsHoldSol > 0 ? "beat" : "close") : "behind";
  const beatHold = call === "beat", beatSetOnce = morph.endValueSol > setOnce.endValueSol;
  const daysTxt = `${testDays} day${testDays === 1 ? "" : "s"}`;
  const heldTxt = cfRate > 0 ? "your SOL plus the creator fees" : "your SOL";
  const seen = full ? `over the whole ${daysTxt} replayed, with one fixed shape not picked on this data` : `on the last ${daysTxt}, which the pick never saw`;
  const Seen = seen[0].toUpperCase() + seen.slice(1);
  const verdict = call === "close"
    ? `Too close to call on this data: ${seen}, Morph ends ${plain(morph.vsHoldSol)} SOL ahead of holding with the pool's liquidity as read, but ${cautious.vsHoldSol < 0 ? `${plain(Math.abs(cautious.vsHoldSol))} SOL behind` : "level"} if other LPs had twice as much.`
    : beatHold
    ? `${Seen}, Morph would have beaten holding ${heldTxt} by ${plain(morph.vsHoldSol)} SOL (${sgn(morph.vsHoldPct)}${pctTxt(morph.vsHoldPct)}%)${beatSetOnce ? ", and done better than a set-once range" : ", but a plain set-once range would have done better"}.`
    : `${Seen}, Morph would not have beaten holding: it ends ${plain(Math.abs(morph.vsHoldSol))} SOL (${pctTxt(morph.vsHoldPct)}%) below just keeping ${heldTxt}${setOnce.vsHoldSol > morph.vsHoldSol ? ", and a set-once range would have done better" : ""}.`;
  const series = morph.series.map((m, i) => ({ t: m.t, price: r(m.p / p0, 6), morph: r(m.v, 6), setOnce: r(setOnce.series[i]?.v, 6), ...(cfRate > 0 ? { hold: r(m.hold, 6) } : {}) }));
  return {
    ok: true,
    deposit: { sol: depositSol, mix: "sol" },
    verdict, call, beatHold, beatSetOnce,
    cautious: { vsHoldSol: r(cautious.vsHoldSol), vsHoldPct: r2(cautious.vsHoldPct), feesSol: r(cautious.feesSol), otherLiquidityTimes: SEEIT.cautiousExtScale },
    picked: full ? { id: best.shape.id, label: best.shape.label, fixed: true }
      : { id: best.shape.id, label: best.shape.label, trainVsHoldPct: r2(best.res.vsHoldPct), trainDays: r2(trainHours / 24), from: fmtDay(firstT), to: fmtDay(testStart - 1), untilSec: Math.max(...train.map((c) => c.t + HOUR)) },
    tested: { days: testDays, from: fmtDay(testStart), to: fmtDay(end - 1), fromSec: test[0].t, priceChangePct: r2((p1 / p0 - 1) * 100) },
    morph: { ...pack(morph), blockedRemorphs: morph.blockedRemorphs },
    setOnce: { ...pack(setOnce), label: setOnceShape.label },
    hold: { endValueSol: r(depositSol + morph.cfInSol), vsHoldSol: 0 },
    ...(cfRate > 0 ? { creatorFees: { ratePct: r(cfRate * 100, 4), inSol: r(morph.cfInSol), note: "Creator fees assumed as this share of this pool's trading, added once an hour with no transaction cost. Every line gets the same SOL: Morph and set-once put it into their SOL bins below price, holding keeps it." } } : {}),
    series,
    coverage: { ...coverage, trainCandles: train.length, testCandles: test.length },
    assumptions: {
      feeTierPct: pool.baseFeePct, binStep: pool.binStep, lpSharePct: r2(Math.min(SEEIT.maxLpFrac, pool.lpFrac ?? SEEIT.lpFrac) * 100), poolLiquiditySol: r(pool.tvlSol, 2),
      otherLiquidity: "the pool's real liquidity around price today, read on-chain, kept centred on price",
      volumeInSol: win.every((c) => c.hourlySol) ? "each hour's USD volume at that hour's SOL price" : win.some((c) => c.hourlySol) ? "each hour's USD volume at that hour's SOL price where known, else today's" : "USD volume at today's SOL price (the hourly SOL price couldn't be read)",
      remorphCostSol: SEEIT.remorphCostSol, openCloseCostSol: SEEIT.openCostSol + SEEIT.closeCostSol, trigger: SEEIT.trigger,
    },
    notes: [
      "A replay of past days, not a promise: the next days can go very differently.",
      "Fees use the pool's base fee only. Meteora's extra fee when price is jumpy is left out, so real fees can be higher.",
      "Other LPs' liquidity is the pool's real liquidity around price today, assumed to follow price at once; on past days it may have sat differently. \"Would have beaten holding\" is only said when it also holds with twice that liquidity.",
      "Bin-array rent (about 0.07 SOL, not refunded) isn't counted; on deposits under 1 SOL it can flip the result.",
      "Tested as a SOL deposit. Your Deploy runs its own shape search in your browser and may pick a different shape.",
      "Price inside each hour is rebuilt from the hour's open, high, low and close.",
    ],
  };
}
