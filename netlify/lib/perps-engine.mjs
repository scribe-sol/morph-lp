// Morph Perps paper-trading engine. Pure functions, no dependencies, no I/O. All money is in SOL, times in ms.
//
// A trader rents the same share of every bin in a range next to the price:
//   short = bins below the price (they hold SOL),  long = bins above the price (they hold coin).
// The rented tokens sit in escrow. To close, every bin goes back as EITHER what was taken out OR what a trade through
// that bin would have left there (short: sol/p coin, long: coin*p SOL). The trader picks whichever is cheaper, bin by bin.
// So no price feed is needed for the principal, the LP never gets less than the bin would hold, and the trader's
// worst case is handing the escrow back: the prepaid budget is all that can be lost.
// Rent is metered: 1.25x the fees the rented slice would have earned in the pool, as they happen.
//
// pool = { step: 0.01,         bin step as a fraction
//          active: 123,        active bin id, counted so that a higher id = a higher SOL price (negate ids if SOL is token X)
//          fee: 0.01,          swap fee as a fraction
//          protocolFee: 0.1,   Meteora's part of the swap fee
//          depth: k => sol,    liquidity in bin k, coin valued at the bin's own price, INCLUDING what is rented out
//          rented: k => sol,   part of that already rented out (optional)
//          lpFeesDay,          fees all the pool's LPs earned in the last 24 h
//          price, ageDays, unit, locked }   exact price (optional), pool age, SOL price of bin 0 (default 1),
//                              locked: k => sol held in an Evolving Lock, never rentable (optional)
export const RULES = {
  rentMultiple: 1.25,    // rent = this x what the slice would have earned in fees
  minRentDay: 0.002,     // and never under 0.2% of size a day
  protocolCut: 0.1,      // Morph's part of the rent; the LP gets the rest
  maxShare: 0.1,         // of any bin, all renters together
  minHours: 1, maxHours: 72, // time limit
  minBudgetHours: 6,     // the budget must last this long at the last day's pace
  minWidth: 0.02, maxWidth: 0.5, maxGap: 0, // of price; ranges start right next to it
  minSize: 1, minBudget: 0.02,
  minSideDepth: 50,      // SOL of liquidity within 20% of price on the side being rented
  minAgeDays: 3,
};
const H = 3600e3, DAY = 24 * H;
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
const need = (ok, msg) => { if (!ok) throw new Error(msg); };
const amount = (x) => Number.isFinite(x) && x >= 0;
export const priceOf = (pool, k) => (pool.unit ?? 1) * (1 + pool.step) ** k;
const spot = (pool) => pool.price ?? priceOf(pool, pool.active);
const taken = (pool, k) => pool.rented?.(k) ?? 0;

/** Bins of a range `width` wide (fraction of price) starting `gap` away from the price. The active bin is never rented. */
export function rangeBins(pool, side, width, gap = 0) {
  const d = side === "short" ? -1 : 1, L = Math.log(1 + pool.step), n = (x) => (d < 0 ? -Math.log(1 - x) : Math.log(1 + x)) / L;
  const skip = Math.round(n(gap)), count = Math.max(1, Math.round(n(gap + width) - n(gap)));
  return Array.from({ length: count }, (_, i) => pool.active + d * (1 + skip + i));
}

/** The default width: one typical move of this coin over `hours`, from its closes `minutes` apart (use the last 3 days). */
export function typicalWidth(side, closes, minutes, hours = 24, r = RULES) {
  need(closes.length > 1 && closes.every((c) => c > 0), "needs prices");
  const x = Math.sqrt(closes.slice(1).reduce((s, c, i) => s + Math.log(c / closes[i]) ** 2, 0) / (closes.length - 1) * ((hours * 60) / minutes));
  return Math.min(r.maxWidth, Math.max(r.minWidth, side === "short" ? 1 - Math.exp(-x) : Math.exp(x) - 1));
}

/** The largest share at which an LP who owns the whole pool still loses money by trading with himself to burn a renter's budget. */
export const washSafeShare = (protocolFee, r = RULES) => protocolFee / ((1 - protocolFee) * r.rentMultiple * (1 - r.protocolCut));

/** Price an open. ask = { side: "short"|"long", size, budget, width, gap = 0, hours = 24 }: size = SOL value of the liquidity
 * rented, budget = rent paid up front = the most that can be lost, hours = time limit. `errors` lists every limit it breaks. */
export function quote(pool, ask, r = RULES) {
  const { side, size, budget, width, gap = 0, hours = 24 } = ask, errors = [];
  need(side === "short" || side === "long", "side must be short or long");
  for (const [n, v] of Object.entries({ size, budget, width, hours })) need(Number.isFinite(v) && v > 0, `${n} must be a positive number`);
  need(Number.isFinite(gap) && gap >= 0 && (side === "long" || gap + width < 1), "the range must stay above a price of zero");
  const cap = Math.min(r.maxShare, washSafeShare(pool.protocolFee ?? 0.1, r));
  const bins = rangeBins(pool, side, width, gap).map((k) => ({ k, p: priceOf(pool, k), all: pool.depth(k) })).filter((b) => b.all > 0);
  const inRange = sum(bins, (b) => b.all), share = inRange > 0 ? size / inRange : Infinity;
  // the most that may still be rented from every bin alike: under the cap, and never what is locked
  const room = bins.length ? Math.max(0, Math.min(...bins.map((b) => Math.min(cap - taken(pool, b.k) / b.all, 1 - (taken(pool, b.k) + (pool.locked?.(b.k) ?? 0)) / b.all)))) : 0;
  const maxSize = inRange * room, sideDepth = sum(rangeBins(pool, side, 0.2), pool.depth);
  const legs = bins.map(({ k, p, all }) => ({ k, p, sol: share * all }));
  const perHour = inRange > 0 ? Math.max(r.rentMultiple * share * (pool.lpFeesDay || 0), r.minRentDay * size) / 24 : 0; // while price is inside the range, at the last day's pace
  if (!(size <= maxSize * (1 + 1e-9))) errors.push(`size: at most ${maxSize.toFixed(2)} SOL can be rented here`);
  if (size < r.minSize) errors.push(`size: at least ${r.minSize} SOL`);
  if (budget < r.minBudget) errors.push(`budget: at least ${r.minBudget} SOL`);
  if (budget < perHour * r.minBudgetHours * (1 - 1e-9)) errors.push(`budget: at least ${(perHour * r.minBudgetHours).toFixed(4)} SOL, ${r.minBudgetHours} h at the current pace`);
  if (hours < r.minHours || hours > r.maxHours) errors.push(`time limit: ${r.minHours} to ${r.maxHours} hours`);
  if (width < r.minWidth || width > r.maxWidth) errors.push(`width: ${r.minWidth * 100}% to ${r.maxWidth * 100}%`);
  if (gap > r.maxGap) errors.push(`gap: at most ${r.maxGap * 100}%`);
  if (sideDepth < r.minSideDepth) errors.push(`pool too thin: ${sideDepth.toFixed(0)} of ${r.minSideDepth} SOL near the price`);
  if ((pool.ageDays ?? 0) < r.minAgeDays) errors.push(`pool too young: needs ${r.minAgeDays} days`);
  return { ok: !errors.length, errors, side, size, share, legs, budget, maxLoss: budget, hours, perHour, estHours: Math.min(hours, budget / perHour), maxSize,
    leverage: size / budget, entry: spot(pool), breakEven: legs.length ? breakEven(side, legs, budget, pool.fee) : null };
}

/** Price at which the profit covers the whole budget, before price impact. null = no price does. */
function breakEven(side, legs, budget, fee) {
  const gain = (P) => sum(legs, (l) => Math.max(0, side === "short" ? l.sol * (1 - P / l.p / (1 - fee)) : l.sol * ((P / l.p) * (1 - fee) - 1)));
  let good = side === "short" ? 0 : legs[0].p * 1e6, bad = legs[0].p;
  if (gain(good) < budget) return null;
  for (let i = 0; i < 80; i++) { const m = (good + bad) / 2; if (gain(m) >= budget) good = m; else bad = m; }
  return good;
}

export function open(q, now) {
  need(q.ok, q.errors.join("; "));
  const { side, size, share, legs, budget, hours, entry, breakEven, estHours } = q;
  return { side, size, share, legs, budget, entry, breakEven, estHours, openedAt: now, until: now + hours * H, meteredAt: now, rent: 0, rentOut: false };
}
export const maxLoss = (pos) => pos.budget;

/** Meter the rent up to `now`. fees = what ALL the pool's LPs earned since the last call, lo..hi = prices traded in that time.
 * Only the part of the move that ran through the rented bins counts. Returns the updated position. */
export function accrue(pos, { fees, lo, hi, now }, pool, r = RULES) {
  need(amount(fees) && lo > 0 && hi >= lo && Number.isFinite(hi) && now >= pos.meteredAt, "bad meter reading");
  const S = Math.log(1 + pool.step), ps = pos.legs.map((l) => l.p), a = Math.log(lo), b = Math.max(Math.log(hi), a + S);
  const inside = Math.max(0, Math.min(b, Math.log(Math.max(...ps)) + S) - Math.max(a, Math.log(Math.min(...ps)))) / (b - a);
  const due = Math.max(r.rentMultiple * pos.share * fees * inside, (r.minRentDay * pos.size * (now - pos.meteredAt)) / DAY);
  const rent = Math.min(pos.budget, pos.rent + due);
  return { ...pos, meteredAt: now, rent, rentOut: pos.rentOut || rent >= pos.budget };
}
export const isOver = (pos, now) => pos.rentOut || now >= pos.until;

/** Walks the un-rented bins. dir 1 = buy `coin` coins (returns SOL paid), -1 = sell them (returns SOL received). Mutates `at`. */
function trade(pool, at, coin, dir) {
  let sol = 0;
  for (let empty = 0; coin > 1e-15; ) {
    if (at.left === undefined) at.left = Math.max(0, pool.depth(at.k) - taken(pool, at.k)) * (at.k === pool.active ? 0.5 : 1); // active bin: half on each side
    const p = priceOf(pool, at.k), take = Math.min(coin, at.left / p);
    sol += take * p; coin -= take; at.left -= take * p; empty = take > 0 ? 0 : empty + 1;
    if (coin > 1e-15) { if (empty > 1500) return dir > 0 ? Infinity : sol * (1 - pool.fee); at.k += dir; at.left = undefined; }
  }
  return dir > 0 ? sol / (1 - pool.fee) : sol * (1 - pool.fee);
}

/** Best way to hand the range back now: which bins to convert, and the profit left after swapping through this pool only. */
export function settle(pos, pool) {
  const short = pos.side === "short", at = { k: pool.active }, legs = [...pos.legs].sort((a, b) => (short ? b.p - a.p : a.p - b.p));
  let profit = 0; const converted = [];
  for (const l of legs) { // the leg furthest in profit first; stop when the next one no longer pays
    const t = trade(pool, at, l.sol / l.p, short ? 1 : -1), g = short ? l.sol - t : t - l.sol;
    if (!(g > 0)) break;
    profit += g; converted.push(l.k);
  }
  return { profit, converted };
}
/** Profit at price P if closing cost nothing: the number to draw on a payoff chart. */
export const intrinsic = (pos, P) => sum(pos.legs, (l) => Math.max(0, pos.side === "short" ? l.sol * (1 - P / l.p) : l.sol * (P / l.p - 1)));

/** What closing right now would give. pnl can never be below -budget. */
export function value(pos, pool) {
  const s = settle(pos, pool);
  return { payoff: s.profit, beforeCosts: intrinsic(pos, spot(pool)), rent: pos.rent, rentLeft: pos.budget - pos.rent, pnl: s.profit - pos.rent };
}
/** Close (by the trader, or by anyone once isOver). Meter first. Unused budget is refunded. */
export function close(pos, pool, now, r = RULES) {
  need(pos.meteredAt === now, "meter the rent up to now before closing");
  const s = settle(pos, pool), cut = pos.rent * r.protocolCut;
  return { traderGets: s.profit + pos.budget - pos.rent, pnl: s.profit - pos.rent, rent: pos.rent, lpRent: pos.rent - cut, protocolGets: cut, converted: s.converted,
    reason: pos.rentOut ? "rent ran out" : now >= pos.until ? "time limit" : "closed" };
}
