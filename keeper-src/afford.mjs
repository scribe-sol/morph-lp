// Can the wallet pay for the opens? Checked before a re-morph withdraws anything (keeper-src/entry.mjs), so a wallet with
// little spare SOL never ends up with its liquidity pulled and not reopened.
// A re-morph gets back the SOL it withdraws and the closed positions' rent; the opens take the SOL they deposit, rent per
// position (refunded when it closes), rent for new bin arrays (never refunded) and network fees. Pure: no I/O.
import { COSTS } from "./remorph.mjs";

/** Rent of one DLMM position: 0.05740608 SOL. Counted a hair up going out and a hair down coming back. */
export const POSITION_RENT = 0.0575, RENT_BACK = 0.0574;
/** Small deposits that pass through while opening (a wrapped-SOL account, the wallet's own minimum balance). */
export const HEADROOM = 0.005;
const TINY_SIDE = 0.01; // a side worth less than this share of the value gets no position of its own (as netlify/lib/rebalance.mjs)
const MAX_BINS = 69;
const sum = (a, f) => (a || []).reduce((t, x) => t + (Number(f(x)) || 0), 0);

/**
 * wallet: SOL in it now; solIn: SOL the withdraws and claims bring; closes: positions closed; opens: positions opened;
 * solOut: SOL the opens deposit. → { ok, short, add (what to tell the owner, rounded up), fits (positions it can pay for) }.
 */
export function affordOpens({ wallet, solIn = 0, closes = 0, opens = 0, binArrays = 0, solOut = 0, feesSol = 0 }) {
  const left = wallet + solIn + closes * RENT_BACK - solOut - binArrays * COSTS.binArrayRentSol - feesSol - HEADROOM;
  const short = Math.max(0, opens * POSITION_RENT - left);
  return { ok: Number.isFinite(left) && short <= 0, short, add: Math.ceil(short * 100) / 100, fits: Math.max(0, Math.min(opens, Math.floor(left / POSITION_RENT))) };
}

const takesX = (l) => l.toOffset >= 0 && l.xValueShare > 0, takesY = (l) => l.fromOffset <= 0 && l.yValueShare > 0;

/** Drop the legs that would only hold a side worth under 1% of the value (it stays in the wallet, counted as dust). x / y: value in SOL. */
export function skipTinySide(legs, x, y) {
  const v = x + y, keep = x > 0 && x < v * TINY_SIDE ? takesY : y > 0 && y < v * TINY_SIDE ? takesX : null;
  const out = keep ? legs.filter(keep) : legs;
  return out.length && out.length < legs.length ? out : legs;
}

/** The same bins in at most `max` positions where they fit: neighbours are merged, narrowest first. x / y: is each side held.
 * factor: how much wider the site may draw the legs. Can return more than `max` when the shape is too wide. */
export function fewerLegs(legs, max, { x = true, y = true, factor = 1 } = {}) {
  const used = legs.filter((l) => (x && takesX(l)) || (y && takesY(l)));
  const out = (used.length ? used : legs).map((l) => ({ ...l })).sort((a, b) => a.fromOffset - b.fromOffset);
  const widest = Math.floor(MAX_BINS / Math.max(1, factor));
  while (out.length > max) {
    let at = -1, best = Infinity;
    for (let i = 0; i + 1 < out.length; i++) {
      const span = out[i + 1].toOffset - out[i].fromOffset + 1;
      if (out[i + 1].fromOffset === out[i].toOffset + 1 && span <= widest && span < best) { best = span; at = i; }
    }
    if (at < 0) break;
    const [a, b] = out.splice(at, 2);
    out.splice(at, 0, { ...a, toOffset: b.toOffset, xValueShare: a.xValueShare + b.xValueShare, yValueShare: a.yValueShare + b.yValueShare });
  }
  return out;
}

/** Putting liquidity back into an empty pool: the legs and SOL the wallet can pay for with the positions' rent on top.
 * Unchanged when it all fits; else fewer positions; else less SOL. add > 0: not even that fits, nothing should be sent. */
export function fitPutBack(legs, { sol, coin, wallet }) {
  const o = { x: coin > 0, y: sol > 0 };
  let best = fewerLegs(legs, Infinity, o);
  const room = (n) => wallet - n * POSITION_RENT - HEADROOM - 0.002; // 0.002: network fees
  if (room(best.length) >= sol * 0.995) return { legs, sol, add: 0 };
  const full = Math.ceil((sol * 0.995 - room(best.length)) * 100) / 100;
  for (let n = best.length - 1; n >= 1; n--) {
    const l = fewerLegs(best, n, o);
    if (l.length > n) break;
    best = l;
    if (room(n) >= sol * 0.995) return { legs: best, sol, add: 0 };
  }
  const s = Math.min(sol, room(best.length));
  return s < 0 || (s <= 0.001 && sol > 0.001) ? { legs: best, sol: 0, add: full } : { legs: best, sol: s, add: 0 };
}

/** A put-back saved before its first open (state.restore.plan) → { sol, coin } still to put back, or null when it's too little to
 * matter. An open counts as in when it was seen landing (r.landed: how many) or its position is in the pool (a send whose
 * answer was lost, a crash); a build without position addresses: at most one more than was seen, if the pool has that many.
 * Positions opened by hand never count. Never more than the wallet can still hold of that money, so the owner's own SOL
 * never goes in twice. bal: /api/balance now; pool: the addresses of the positions there. */
export function putBackLeft(r, bal, pool, price = 0) {
  const n = Number(r.landed) || 0, rest = r.plan.filter((l, i) => i >= n && !(l.at ? pool.includes(l.at) : i < Math.min(pool.length, n + 1)));
  const opened = r.plan.length - rest.length, sol = sum(rest, (l) => l.sol) / 0.995, coin = sum(rest, (l) => l.coin) / 0.995;
  const had = Number(r.wallet.token) || 0, has = Number(bal.token) || 0;
  const left = { sol: Math.max(0, Math.min(sol, r.put.sol - (r.wallet.sol - bal.sol) + opened * RENT_BACK)),
    // (no coin at all after there was some: more likely a failed read than the truth; the plan's own number)
    coin: had > 0 && !has ? coin : Math.max(0, Math.min(coin, r.put.coin - (had - has))) };
  return left.sol >= 0.01 || left.coin >= 10_000 || left.coin * price >= 0.01 ? left : null;
}

const MAX_WAIT = 15 * 60_000;
/** Putting funds back failed: wait 1, 2, 4, 8, then 15 minutes between tries (state.putBack, cleared once it works). */
export function putBackFailed(st, now = Date.now()) {
  const fails = (Number(st?.fails) || 0) + 1;
  return { fails, until: now + Math.min(MAX_WAIT, 2 ** (fails - 1) * 60_000) };
}
/** Still waiting? (further ahead than any wait can be: the computer's clock was changed, so it's over) */
export const putBackWaits = (st, now = Date.now()) => Number(st?.until) > now && st.until - now <= MAX_WAIT;
/** A hold for too little SOL ({ wallet, at }) lasts until the wallet has more, at most 30 minutes. */
export const shortHolds = (h, bal, now = Date.now()) => Number(h?.at) > 0 && !(bal && bal.sol > h.wallet + 0.005) && Math.abs(now - h.at) < 30 * 60_000;
