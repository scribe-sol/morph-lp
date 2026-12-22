// Volatility shape (settings swarm.volShape: true; off otherwise): the Swarm's shape follows how wild the market is.
//
// Calm market: narrower. Wild market: wider. In both, most of the money sits on the outer bands. The Swarm keeps evolving
// as before (widths, split, generations, Jarvis, Memory); this keeps its split inside the range that did better on past
// prices and scales the shape it is about to open to the last 12 hours' volatility. It never causes a re-morph by itself,
// except the one that moves a running Swarm to the new split when it is first turned on.
//
// It takes the place of the other two readings of the same thing: pool economics' width factor and the site's own
// volatility factor (the shape is sent as is). Memory's lean is left out too. If the candles can't be read, all three
// work as they did before.
//
// Backstop in its own 2% pool (separate): the main pool holds only the Scalper and the Flank, so the shape there is
// never narrowed, and the Backstop's share is left to the Swarm (that pool wasn't part of the price test).
//
// Numbers: past prices of 119 pools, 3-day stretches, half of the coins kept aside to judge on.
//
// Pure but for fetchVol. Unit-tested in test/keeper-volshape.test.mjs.

export const VOL = Object.freeze({ calm: 0.1, wild: 0.4, kCalm: 0.56, kWild: 1.5, hours: 12, everyMin: 30, staleHours: 3, retryMin: 5, timeoutMs: 8000, reach: 120, siteMax: 1.4, maxCentre: 0.25, minOuter: 0.3 });
const BORN = { scalper: 0.1, flank: 0.3, backstop: 0.6 }, BORN_SEPARATE = { scalper: 0.1, flank: 0.65, backstop: 0.25 };
const r3 = (x) => Math.round(x * 1000) / 1000;

export const volShapeOn = (cfg) => cfg?.swarm?.volShape === true;

/** Volatility as a daily move (0.2 = 20% a day) from 30-minute closes, oldest first; null with under 6 hours of them. */
export function dayVol(closes) {
  const c = (closes || []).map(Number).filter((x) => Number.isFinite(x) && x > 0);
  if (c.length < 13) return null;
  let v = 0;
  for (let i = 1; i < c.length; i++) v += Math.log(c[i] / c[i - 1]) ** 2;
  return Math.sqrt((v * 48) / (c.length - 1));
}

/** Closes on an even 30-minute grid over the last `hours`: a half hour with no trade keeps the price before it. */
export function gridCloses(candles, nowS, hours = VOL.hours) {
  const rows = (candles || []).map((c) => [Number(c?.timestamp), Number(c?.close)]).filter(([t, p]) => t > 0 && Number.isFinite(p) && p > 0).sort((a, b) => a[0] - b[0]);
  if (!rows.length) return [];
  const end = Math.floor(nowS / 1800) * 1800, out = [];
  let i = 0, p = null;
  for (let t = end - hours * 3600; t <= end; t += 1800) {
    while (i < rows.length && rows[i][0] <= t) p = rows[i++][1];
    if (p != null) out.push(p);
  }
  return out;
}

/** How wide the shape is opened, as a multiple of the Swarm's own: 0.56 at 10% a day or less, up to 1.5 at 40% or more. */
export function widthFor(vol, { separate = false } = {}) {
  if (typeof vol !== "number" || !Number.isFinite(vol) || vol < 0) return null;
  const L = Math.log, x = Math.min(1, Math.max(0, (L(Math.max(1e-6, vol)) - L(VOL.calm)) / (L(VOL.wild) - L(VOL.calm))));
  const k = Math.exp(L(VOL.kCalm) + x * (L(VOL.kWild) - L(VOL.kCalm)));
  return Math.round((separate ? Math.max(1, k) : k) * 100) / 100;
}

/** The same reading on the site's own scale (0.8 calm to 1.4 wild), for the Fee Ladder's rungs; null when there is none. */
export function ladderFactor(vol) {
  const k = widthFor(vol);
  return k == null ? null : Math.round((0.8 + (0.6 * Math.log(k / VOL.kCalm)) / Math.log(VOL.kWild / VOL.kCalm)) * 100) / 100;
}

/**
 * Scale a shape by k: a leg wider than one position (69 bins) is split, as the site does it. Wider goes to 120 bins from
 * price (as far as the price test went), and for a Swarm that is wide already to 1.4 times its own, the site's most.
 * Kept to what the site takes (8 legs, 200 bins from price) and at least 5 bins either side.
 * max: at most this many legs (never under what it came with); it opens less wide instead.
 * Returns { legs, k } with the k really used; 1 = the very same legs.
 */
export function volLegs(legs, k, max = 8) {
  if (!Array.isArray(legs) || !legs.length || !(k > 0)) return { legs, k: 1 };
  const reach = Math.max(1, ...legs.map((l) => Math.max(Math.abs(l.fromOffset), Math.abs(l.toOffset))));
  let kk = Math.max(Math.min(1, 5 / reach), Math.min(k, Math.max(VOL.reach / reach, VOL.siteMax), Math.max(1, 200 / reach)));
  for (let i = 0; i < 60 && Math.abs(kk - 1) >= 0.01; i++) {
    const out = split(legs, kk);
    if (out && out.length <= Math.min(8, Math.max(max, legs.length))) return { legs: out, k: Math.round(kk * 100) / 100 };
    kk = kk > 1 ? Math.max(1, kk - 0.02) : Math.min(1, kk + 0.02);
  }
  return { legs, k: 1 };
}
function split(legs, k) {
  const sc = (x) => (Math.abs(x) <= 1 ? x : Math.round(x * k)), s = [...legs].sort((a, b) => a.fromOffset - b.fromOffset), out = [];
  for (let i = 0; i < s.length; i++) {
    // legs that touch keep touching
    const from = sc(s[i].fromOffset), to = i < s.length - 1 && s[i + 1].fromOffset === s[i].toOffset + 1 ? sc(s[i + 1].fromOffset) - 1 : sc(s[i].toOffset);
    const width = to - from + 1; if (width < 1) return null; // a leg that rounds away would lose its share
    const parts = Math.ceil(width / 69);
    // each part takes its share of the bins above price (coin) and below it (SOL), as legsOf splits them
    const up = (a, b) => Math.max(0, b - Math.max(0, a) + 1), down = (a, b) => Math.max(0, Math.min(0, b) - a + 1), U = up(from, to), D = down(from, to);
    for (let p = 0, at = from; p < parts; p++) {
      const end = p === parts - 1 ? to : at + Math.ceil(width / parts) - 1, w = (end - at + 1) / width;
      out.push(parts === 1 ? { ...s[i], fromOffset: from, toOffset: to } : { ...s[i], fromOffset: at, toOffset: end, xValueShare: s[i].xValueShare * (U ? up(at, end) / U : w), yValueShare: s[i].yValueShare * (D ? down(at, end) / D : w) });
      at = end + 1;
    }
  }
  return out;
}

/** The Swarm's split, kept in range: the Scalper at most 25% of the main pool, the Backstop at least 30% of the shape
 * (not when it has its own pool). What moves goes to, or comes from, the others in proportion. */
export function holdSplit(w, { separate = false } = {}) {
  let s = Number(w?.scalper), f = Number(w?.flank), b = Number(w?.backstop);
  if (![s, f, b].every((x) => Number.isFinite(x) && x >= 0) || !(s + f + b > 0)) return { ...(separate ? BORN_SEPARATE : BORN) };
  const sum = s + f + b; s /= sum; f /= sum; b /= sum;
  const cap = VOL.maxCentre * (separate ? s + f : 1);
  if (s > cap) { // the Scalper's excess: to the Flank (and the Backstop, when it is in the same pool)
    const x = s - cap, o = separate ? f : f + b;
    if (separate || !(o > 0)) f += x; else { f += (x * f) / o; b += (x * b) / o; }
    s = cap;
  }
  if (!separate && b < VOL.minOuter) { const k = (1 - VOL.minOuter) / (s + f); s *= k; f *= k; b = VOL.minOuter; }
  s = r3(s); b = r3(b);
  return { scalper: s, flank: r3(1 - s - b), backstop: b };
}

/** The split a Swarm starts from (a new one, or a running one when this is first turned on). */
export const bornSplit = ({ separate = false, backstop = null } = {}) => {
  if (!separate) return { ...BORN };
  const b = Number(backstop) >= 0.1 && Number(backstop) <= 0.75 && backstop != null ? r3(Number(backstop)) : BORN_SEPARATE.backstop; // its own pool keeps its share
  const s = r3((1 - b) * 0.14);
  return { scalper: s, flank: r3(1 - b - s), backstop: b };
};

/** The pool's volatility now from Meteora's 30-minute candles, or null when it can't be read. */
export async function fetchVol(pool, { fetchFn = fetch, nowS = Math.floor(Date.now() / 1000) } = {}) {
  try {
    // (a few hours more than needed, so a pool that trades rarely still has a price to start from)
    const r = await fetchFn(`https://dlmm.datapi.meteora.ag/pools/${pool}/ohlcv?timeframe=30m&start_time=${nowS - 34 * 3600}&end_time=${nowS}`, { signal: AbortSignal.timeout(VOL.timeoutMs) });
    if (!r.ok) return null;
    return dayVol(gridCloses((await r.json())?.data, nowS));
  } catch { return null; }
}

/** Is it time to read the candles again? Every 30 minutes; 5 after a failed try; at once when the last time makes no sense. */
export function volDue(st, now = Date.now()) {
  const ago = (t, min) => typeof t === "number" && t <= now && now - t < min * 60_000;
  return !ago(st?.failedAt, VOL.retryMin) && !(typeof st?.vol === "number" && ago(st?.at, VOL.everyMin));
}

/** state.volShape → the volatility to use, or null when there is none or it is too old. */
export const freshVol = (st, now = Date.now()) => (st && typeof st.vol === "number" && st.vol >= 0 && now - st.at < VOL.staleHours * 3_600_000 && now >= st.at ? st.vol : null);
