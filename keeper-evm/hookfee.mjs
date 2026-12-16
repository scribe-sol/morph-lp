// Morph Hook dynamic fee: the swap fee follows how much the price is moving (Instinct / Fee Ladder style).
// Calm hours: a lower fee, so more trades come through. Volatile hours: a higher fee, so each trade pays more for the
// price risk it brings to the liquidity. The keeper samples the pool's price every check; this file turns the last
// hour of samples into 5-minute moves and the moves into a fee inside the vault's [minFee, maxFee].
//
// Fees are in Uniswap v4 "pips": 1,000,000 = 100%, so 2500 = 0.25%.
//
// The rules (settings "dynamicFee", all optional):
//   baseFee   2500   the fee at normal volatility (0.25%, the launchpads' flat fee)
//   refMovePct 1     "normal" volatility: a typical 5-minute move of 1%
//   minSamples 6     at least this many 5-minute moves in the last hour before the fee is changed at all
//   minChangePct 10  only change when the new fee is at least 10% away from the current one
//   minMinutes 5     at least 5 minutes between changes (the hook enforces this too)
// Each change is at most ×2 or ÷2 of the current fee (the hook enforces this too), so a big jump takes a few steps.
// Pure: no I/O. Unit-tested in test/evm-hook-keeper.test.mjs.

const MIN = 60_000, BUCKET = 5 * MIN, HOUR = 60 * MIN;
const num = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };

export function feeOpts(cfg) {
  const f = cfg?.dynamicFee || {};
  return {
    enabled: f.enabled !== false,
    baseFee: Math.round(num(f.baseFee, 2500, 100, 50000)),
    refMove: num(f.refMovePct, 1, 0.05, 20) / 100,
    minSamples: Math.round(num(f.minSamples, 6, 2, 12)),
    minChange: num(f.minChangePct, 10, 1, 100) / 100,
    minMinutes: num(f.minMinutes, 5, 5, 24 * 60),
  };
}

/** Plain-words percent for a fee in pips (2500 → "0.25%"). */
export const feePct = (pips) => `${(Number(pips) / 10000).toFixed(Number(pips) % 100 ? 3 : 2).replace(/0$/, "")}%`;

/** Keep the last two hours of price samples [{ at, price }], oldest first. */
export function addSample(samples, at, price, keepMs = 2 * HOUR) {
  const s = (Array.isArray(samples) ? samples : []).filter((x) => x && Number(x.price) > 0 && at - x.at < keepMs && x.at <= at);
  if (Number(price) > 0) s.push({ at, price: Number(price) });
  return s;
}

/**
 * How much the price moves per 5 minutes over the last hour: the last sample in each 5-minute bucket, log moves
 * between them (a gap of k buckets counts as k moves: its move is scaled by 1/sqrt(k)). Returns { move, samples }
 * (move: the typical 5-minute move as a fraction, e.g. 0.01 = 1%), or null when there are too few samples.
 */
export function volatility(samples, now, { window = HOUR } = {}) {
  const closes = new Map();
  for (const x of samples || []) {
    if (!(Number(x.price) > 0) || x.at > now || now - x.at > window) continue;
    const b = Math.floor(x.at / BUCKET), prev = closes.get(b);
    if (!prev || x.at >= prev.at) closes.set(b, x);
  }
  const keys = [...closes.keys()].sort((a, b) => a - b);
  const moves = [];
  for (let i = 1; i < keys.length; i++) {
    const gap = keys[i] - keys[i - 1];
    moves.push(Math.log(closes.get(keys[i]).price / closes.get(keys[i - 1]).price) / Math.sqrt(gap));
  }
  if (!moves.length) return null;
  // root mean square: a trend counts as movement too (an LP pays for it either way)
  const move = Math.sqrt(moves.reduce((t, m) => t + m * m, 0) / moves.length);
  return { move, samples: moves.length };
}

/** The fee volatility asks for, before the step limits: baseFee × (move / refMove), kept inside [minFee, maxFee]. */
export const FEE_FLOOR = 100; // the hook never accepts a fee below 0.01%
export function targetFee(move, vault, o = feeOpts({})) {
  const lo = Math.max(FEE_FLOOR, Number(vault.minFee)), hi = Number(vault.maxFee);
  const k = Math.min(8, Math.max(0.25, move / o.refMove));
  const raw = o.baseFee * k;
  const t = Math.round(Math.min(hi, Math.max(lo, raw)) / 10) * 10; // whole 0.001% steps
  return Math.min(hi, Math.max(lo, t));
}

const calmWord = (k) => (k < 0.6 ? "calm" : k < 1.4 ? "normal" : k < 3 ? "volatile" : "wild");

/**
 * What to do with the fee now. vault: { fee, minFee, maxFee, lastFeeChange (seconds) }; now in ms.
 * Returns { fee (the new fee, or null to keep it), target, move, mood, why } with `why` in plain words.
 */
export function decideFee(samples, vault, now, o = feeOpts({})) {
  const cur = Number(vault.fee), lo = Math.max(FEE_FLOOR, Number(vault.minFee)), hi = Number(vault.maxFee);
  if (!o.enabled) return { fee: null, why: "dynamic fee is off in settings; the fee stays where it is." };
  const v = volatility(samples, now);
  if (!v || v.samples < o.minSamples) return { fee: null, why: `still learning how the price moves (${v?.samples || 0} of ${o.minSamples} five-minute moves seen); the fee stays at ${feePct(cur)}.` };
  const mood = calmWord(v.move / o.refMove);
  const movePct = (v.move * 100).toFixed(2);
  const target = targetFee(v.move, vault, o);
  let next = target;
  // at most ×2 or ÷2 per change, always inside the vault's bounds
  next = Math.min(next, cur * 2, hi); next = Math.max(next, Math.ceil(cur / 2), lo);
  next = Math.round(next);
  const base = { target, move: v.move, mood };
  if (cur < lo || cur > hi) next = Math.min(hi, Math.max(lo, next)); // bounds were changed by the owner: come back inside
  else if (Math.abs(next / cur - 1) < o.minChange) return { ...base, fee: null, why: `the price is ${mood} (typical 5-minute move ${movePct}%); ${feePct(cur)} is close enough to the ${feePct(target)} it suggests.` };
  const since = (now - Number(vault.lastFeeChange || 0) * 1000) / MIN;
  if (Number(vault.lastFeeChange) > 0 && since < o.minMinutes) return { ...base, fee: null, why: `wants ${feePct(next)} but the fee changed ${Math.floor(since)} min ago (at least ${o.minMinutes} min between changes).` };
  const dir = next > cur ? "Raising" : "Lowering";
  const capped = next !== target ? ` (on the way to ${feePct(target)}; at most double or half per change)` : "";
  return { ...base, fee: next, why: `${dir} the swap fee from ${feePct(cur)} to ${feePct(next)}${capped}: the price is ${mood}, with a typical 5-minute move of ${movePct}% over the last hour.` };
}
