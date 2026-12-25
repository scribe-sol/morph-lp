// Morph Perps, paper version: what the page (site/perps.ts) and the server (netlify/functions/perps.mjs) share. Pure. The maths is
// all in perps-engine.mjs; this turns a pool reading into the engine's pool, and brings a saved position up to date.
//
// A position is only its opening: what was rented, when, and what the pool held then. Everything else is worked out again on every
// visit from Meteora's 5-minute candles since the opening, so rent is right after days away and nothing has to run meanwhile.
// Meteora sends a candle for every 5 minutes, with zero volume when nothing traded (22 pools, 45 days: data/candles), so a missing
// one is a hole in the data. Rules for what can't be known, always against the trader:
//   - a hole is charged the pool's usual pace, at the prices known on its two sides, and said on the position;
//   - a position that ended while nobody was looking is closed at the worst price traded in those 5 minutes, through the pool
//     as it was at the opening (nobody recorded what it held in between): see `then`.
// The result of a position that ends by itself never depends on when its owner looks: the fee rate, SOL's dollar price, the swap
// fee and the depth are the opening's, and it is only final once Meteora has the whole 5 minutes it ended in.
//
// reading = { pool, coin, symbol, name, at, step, active, unit, price, fee, protocolFee, lpFeesDay, lpPerVol, ageDays,
//             solUsd, lo, depth: [], locked: [], closes: [], blocked: [] }
//   ids count up with the coin's price in SOL. depth[i]: SOL value of bin lo + i. locked: the part in Evolving Locks and Bonds.
//   closes: every 30 minutes, last 3 days. lpPerVol: LP fees per 1 SOL traded. blocked: why this coin can't be opened, in words.
import * as E from "./perps-engine.mjs";

export const SLOT = 5 * 60e3, HOUR = 3600e3, START_SOL = 10, MAX_OPEN = 10, MAX_CLOSED = 200;
const finite = Number.isFinite, up = (x, d) => Math.ceil(x * 10 ** d - 1e-9) / 10 ** d, down = (x, d) => Math.floor(x * 10 ** d + 1e-9) / 10 ** d;

/** A reading → the engine's pool. at: { price: another price than now's, depth: k => SOL, legs: what is rented out of it }. */
export function poolOf(r, { price = r.price, depth = (k) => r.depth[k - r.lo] ?? 0, legs = [] } = {}) {
  const mine = new Map(); for (const l of legs) mine.set(l.k, (mine.get(l.k) ?? 0) + l.sol);
  return { step: r.step, unit: r.unit, price, active: price === r.price ? r.active : Math.floor(Math.log(price / r.unit) / Math.log(1 + r.step) + 1e-6), fee: r.fee, protocolFee: r.protocolFee,
    lpFeesDay: r.lpFeesDay, ageDays: r.ageDays, depth, rented: (k) => mine.get(k) ?? 0, locked: (k) => r.locked?.[k - r.lo] ?? 0 };
}

/** Prices more than 3 times apart: the candles and the pool don't agree (wrong way up, or broken), so nothing is opened or worked out. */
const apart = (a, b) => !(a / b < 3 && b / a < 3), ODD = "The pool's price and its price history don't agree right now.";
export const isOdd = (r) => r.closes?.length > 0 && apart(r.closes.at(-1), r.price);

/** What a trade would be, with everything left out filled in: { q, hours, width, why }. q: the engine's quote. why: what stops it, in words.
 *  legs: what this person already rents in this pool. */
export function plan(r, side, { size, budget, hours = 24, width } = {}, legs = []) {
  const stop = (...why) => ({ q: null, hours, width: 0, why });
  if (r.blocked?.length) return stop(...r.blocked);
  if (!(r.closes?.length > 1)) return stop("There isn't enough price history for this pool yet.");
  if (isOdd(r)) return stop(`${ODD} It can't be opened here.`);
  if (!(hours >= E.RULES.minHours && hours <= E.RULES.maxHours)) return stop(`The time limit can be ${E.RULES.minHours} to ${E.RULES.maxHours} hours.`);
  const pool = poolOf(r, { legs }), edge = r.unit * (1 + r.step) ** (side === "short" ? r.lo : r.lo + r.depth.length - 1); // (no wider than what was read)
  width ??= Math.min(E.typicalWidth(side, r.closes, 30, hours), Math.abs(edge / r.price - 1));
  if (!(width >= E.RULES.minWidth && width <= E.RULES.maxWidth)) return stop(`The range can be ${E.RULES.minWidth * 100}% to ${E.RULES.maxWidth * 100}% wide.`);
  const ask = (s, b) => E.quote(pool, { side, size: s, budget: b, width, hours }), most = ask(1, 1).maxSize;
  size ??= Math.max(E.RULES.minSize, Math.min(5, down(most, 2)));
  if (!(size > 0 && finite(size))) return stop("Type a size.");
  budget ??= up(Math.max(E.RULES.minBudget, ask(size, 1).perHour * Math.max(E.RULES.minBudgetHours, Math.min(24, hours))), 3);
  if (!(budget > 0 && finite(budget))) return stop("Type a rent budget.");
  const q = ask(size, budget);
  const why = q.errors.map(words), thin = why.some((x) => /too thin/.test(x));
  return { q, hours, width, why: why.filter((x) => !(thin && /too little liquidity/.test(x))) }; // (the same thing twice)
}
/** The engine's rule breaks, for people. */
export function words(e) {
  const n = e.match(/[\d.]+/g) ?? [];
  return /^pool too thin/.test(e) ? `This pool is too thin: ${n[0]} SOL near the price on this side, and it needs ${n[1]}.`
    : /^pool too young/.test(e) ? `This pool is too new. It has to be ${n[0]} days old.`
      : /^size: at most/.test(e) ? (Number(n[0]) < E.RULES.minSize ? "There is too little liquidity here to rent right now." : `The most you can rent here is ${n[0]} SOL.`)
        : /^size/.test(e) ? `The smallest size is ${n[0]} SOL.`
          : /^budget/.test(e) ? `The rent budget has to be at least ${n[0]} SOL${n[1] ? `, enough for ${n[1]} hours` : ""}.` : e;
}
/** What closing at `price` would pay before rent, through what the pool holds now. */
export const payoffAt = (r, legs, side, price) => E.settle({ side, legs }, poolOf(r, { price, legs })).profit;
/** How far the price has to move, as a fraction, before closing pays back the whole budget. null: no move does. */
export function needed(r, q) {
  const pays = (m) => payoffAt(r, q.legs, q.side, r.price * (q.side === "short" ? 1 - m : 1 + m)) >= q.budget;
  let good = Math.abs((r.unit * (1 + r.step) ** (q.side === "short" ? r.lo : r.lo + r.depth.length - 1)) / r.price - 1); // as far as the bins were read
  while (!pays(good)) { if (q.side === "short" || good > 50) return null; good *= 2; }
  let bad = 0; for (let i = 0; i < 40; i++) { const m = (good + bad) / 2; if (pays(m)) good = m; else bad = m; }
  return good;
}

/** Open: what to keep. The opening's own depth, fees and SOL price are kept, so that a close nobody watches is the same whenever it is looked at. */
export const openAt = (r, q) => ({ id: `${r.at}-${Math.random().toString(36).slice(2, 10)}`, coin: r.coin, pool: r.pool, symbol: r.symbol, name: r.name, was: { lo: r.lo, depth: r.depth.map((x) => Number(x.toPrecision(4))), fee: r.fee, protocolFee: r.protocolFee, lpFeesDay: r.lpFeesDay, lpPerVol: r.lpPerVol, solUsd: r.solUsd }, pos: E.open(q, r.at) });

/** The pool at the end of a position nobody watched, from its opening: what each bin held then, and no more than was held as far
 *  from the price as it is now. Past what was read, only the second. */
function then(p, r, price) {
  const { lo, depth, fee, protocolFee } = p.was, id = (x) => Math.floor(Math.log(x / r.unit) / Math.log(1 + r.step) + 1e-6), moved = id(price) - id(p.pos.entry);
  return { ...poolOf(r, { price, legs: p.pos.legs, depth: (k) => { const a = depth[k - lo], b = depth[k - moved - lo]; return Math.min(a ?? b ?? 0, b ?? a ?? 0); } }), active: id(price), fee, protocolFee };
}
/** Bring a saved position up to `r.at`. candles: 5-minute ones, { t (seconds), o, h, l, c, v (SOL) }, covering it.
 *  → { pos, missing (ms without data), ending (it has ended, but the last prices aren't all in), end: null or the engine's close + { at, price } }. */
export function catchUp(p, r, candles) {
  const at = new Map(candles.map((c) => [c.t * 1000, c])), now = Math.max(r.at, p.pos.openedAt), stop = Math.min(now, p.pos.until);
  const first = at.get(Math.floor(p.pos.openedAt / SLOT) * SLOT);
  if (isOdd(r) || (first && apart(first.c, p.pos.entry) && apart(first.o, p.pos.entry))) throw new Error(`${ODD} Nothing was changed. Try again later.`);
  let pos = p.pos, last = pos.entry, missing = 0;
  const after = (t) => { for (; t < now; t += SLOT) if (at.has(t)) return at.get(t).o; return r.price; }; // the next price there is
  for (let s = Math.floor(pos.openedAt / SLOT) * SLOT; s < stop; s += SLOT) {
    const from = Math.max(s, pos.openedAt), to = Math.min(s + SLOT, stop), c = at.get(s), next = c ? c.c : after(s + SLOT);
    if (to <= from) continue;
    if (!c) missing += to - from;
    const lo = Math.min(last, c ? c.l : next), hi = Math.max(last, c ? c.h : next);
    const fees = c ? (((c.v * r.solUsd) / p.was.solUsd) * p.was.lpPerVol * (to - from)) / (Math.min(s + SLOT, now) - s) : (p.was.lpFeesDay * (to - from)) / 86400e3;
    pos = E.accrue(pos, { fees, lo, hi, now: to }, poolOf(r));
    if (E.isOver(pos, to)) {
      if (now < s + SLOT + (c ? 60e3 : 30 * 60e3)) return { pos, missing, ending: true, end: null }; // (a late candle gets half an hour)
      const price = pos.side === "short" ? hi : lo;
      return { pos, missing, end: { ...E.close(pos, then(p, r, price), to), at: to, price } };
    }
    last = next;
  }
  return { pos, missing, end: null };
}
/** What it is worth now, and closing it now. x: from catchUp, still open. legs: everything this person rents in the pool, this one included. */
export const worth = (x, r, legs = x.pos.legs) => E.value(x.pos, poolOf(r, { legs }));
export const closeNow = (x, r, legs = x.pos.legs) => ({ ...E.close(x.pos, poolOf(r, { legs }), x.pos.meteredAt), at: x.pos.meteredAt, price: r.price });

/** A position whose price history is gone (over 60 days old): nobody can say how it ended, so it closes as a full loss, with no price. */
export const tooOld = (p) => ({ missing: 0, end: { traderGets: 0, pnl: -p.pos.budget, rent: p.pos.budget, reason: "too old", at: p.pos.until, price: 0 } });

// ---- what this browser remembers. Anything odd in it is dropped: it can only change what its own owner sees.
const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, text = (s, n) => (typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").slice(0, n) : "");
const nums = (o, keys, ok = (v) => v >= 0) => !!o && typeof o === "object" && keys.every((k) => finite(o[k]) && ok(o[k])), who = (p) => ({ coin: p.coin, pool: p.pool, symbol: text(p.symbol, 20), name: text(p.name, 40), id: text(p.id, 60) });
const goodOpen = (p) => p && ADDR.test(p.coin) && ADDR.test(p.pool) && nums(p.pos, ["size", "share", "budget", "entry", "openedAt", "until", "meteredAt"], (v) => v > 0) && nums(p.pos, ["rent"]) && ["short", "long"].includes(p.pos.side) && p.pos.rent === 0 && p.pos.meteredAt === p.pos.openedAt
  && p.pos.until > p.pos.openedAt && p.pos.until - p.pos.openedAt <= E.RULES.maxHours * HOUR && Array.isArray(p.pos.legs) && p.pos.legs.length > 0 && p.pos.legs.length <= 3000 && p.pos.legs.every((l) => Number.isInteger(l?.k) && nums(l, ["p", "sol"], (v) => v > 0))
  && Number.isInteger(p.was?.lo) && Array.isArray(p.was.depth) && p.was.depth.length <= 3001 && nums(p.was, ["fee", "protocolFee", "lpFeesDay", "lpPerVol"]) && p.was.fee < 1 && nums(p.was, ["solUsd"], (v) => v > 0) && p.was.depth.every((v) => finite(v) && v >= 0);
const goodClosed = (c) => c && ADDR.test(c.coin) && ADDR.test(c.pool) && ["short", "long"].includes(c.side) && nums(c, ["size", "budget", "entry", "openedAt", "closedAt"], (v) => v > 0) && nums(c, ["price", "rent", "missing"]) && finite(c.pnl) && c.pnl >= -c.budget * (1 + 1e-9);
export const fresh = () => ({ v: 1, balance: START_SOL, result: 0, trades: 0, won: 0, open: [], closed: [] });
export function load(raw) {
  let s; try { s = JSON.parse(raw); } catch { return fresh(); }
  if (s?.v !== 1 || !nums(s, ["balance", "trades", "won"]) || !finite(s.result)) return fresh();
  const list = (a, ok, n) => (Array.isArray(a) ? a.filter(ok).slice(0, n) : []);
  return { v: 1, balance: s.balance, result: s.result, trades: s.trades, won: s.won, open: list(s.open, goodOpen, MAX_OPEN).map((p) => ({ ...p, ...who(p) })), closed: list(s.closed, goodClosed, MAX_CLOSED).map((c) => ({ ...c, ...who(c), reason: text(c.reason, 20) })) };
}
export function addOpen(s, p) {
  if (s.open.length >= MAX_OPEN) throw new Error(`You can have ${MAX_OPEN} positions open. Close one first.`);
  if (p.pos.budget > s.balance + 1e-9) throw new Error(`You have ${down(s.balance, 3)} pretend SOL left.`);
  return { ...s, balance: Math.max(0, s.balance - p.pos.budget), open: [p, ...s.open] };
}
/** Closed: the unused rent and any profit go back to the balance. A position that isn't there any more (another tab closed it) changes nothing. */
export function addClosed(s, id, x) {
  const p = s.open.find((o) => o.id === id); if (!p) return s;
  const { side, size, budget, entry, openedAt } = p.pos, e = x.end;
  const c = { ...who(p), side, size, budget, entry, openedAt, closedAt: e.at, price: e.price, rent: e.rent, pnl: e.pnl, reason: e.reason, missing: x.missing };
  return { ...s, balance: s.balance + e.traderGets, result: s.result + e.pnl, trades: s.trades + 1, won: s.won + (e.pnl > 0 ? 1 : 0), open: s.open.filter((o) => o.id !== id), closed: [c, ...s.closed].slice(0, MAX_CLOSED) };
}
