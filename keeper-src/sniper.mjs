// Sniper (roadmap Phase 8 "Atlas"): a fourth Swarm agent that places buy-the-dip and take-profit ladders as Meteora
// DLMM limit orders (place_limit_order / cancel_limit_order, @meteora-ag/dlmm 1.9.14+), next to the LP shape.
//
//   Dip ladder    SOL-only limit orders a few rungs below price. When price falls through them they buy coin at the
//                 order's own bin price (a limit order fills at its bin, plus a share of the swap fee).
//   Take-profit   coin-only limit orders above price, made ONLY from coin the dip ladder itself bought (the "bought-coin
//                 ledger", state.sniper), each at or above that coin's average cost plus minProfitPct.
//
// What it never does (each one is enforced here and covered by test/keeper-sniper.test.mjs):
//   - sell the owner's own coin (the dev bag, coin in the LP, coin bought by any other mode). A take-profit offer is
//     capped at min(bought coin proven to be in the wallet (ledger.wal), wallet coin above the owner's baseline
//     (ledger.ownerFloor, the wallet's coin when the Sniper started), bought coin not already on offer). With no bought
//     coin, or no baseline on record, it offers nothing, however much coin the wallet holds.
//   - sell bought coin under its average cost (+ minProfitPct), or place a take-profit at or below the active bin.
//   - put more SOL at risk than budgetSol: SOL in dip orders + cost of bought coin still held + SOL whose fate a closed
//     order didn't show (ledger.stuck).
//   - touch the last reserveSol of the wallet (fees, rent).
//   - act on a reading it can't trust: no complete fresh reading of its own orders, an order the reading lost track of,
//     a damaged ledger, another pool, a fill that doesn't add up.
//   - act at all when it is off (the default): planSniper returns no actions and touches nothing.
//
// Proof of what came back: bought coin only becomes offerable (ledger.wal) from a CANCEL TRANSACTION'S OWN RECEIPT
// (cancelReceipt: that confirmed transaction's pre/post balances of this wallet's coin account, wallet and wrapped-SOL
// lamports), never from wallet reads taken around it, which can catch unrelated coin (the LP, the owner) arriving in the
// same window. The receipt also books fills that happened after the last reading. A cancel or a closed order with no
// receipt proves nothing: its coin stays counted but unproven, and a dip order's unfilled SOL goes to ledger.stuck
// (still counted against the budget) until the owner reconciles it (reconcileSniper; never automatic).
//
// Wiring contract (for keeper-src/entry.mjs, later):
//   - each check reads the pool, the wallet and the Sniper's orders fresh, then absorbOrders, plans and acts;
//   - `gone` comes from a direct getAccountInfo of each missing order, commitment "confirmed", minContextSlot ≥ the
//     order's place slot (pass that fetch's context slot as goneSlot, and the current block height as blockHeight);
//   - commitPlace gets the place's lastValidBlockHeight (and its slot once confirmed);
//   - commitCancel gets cancelReceipt(getTransaction(cancel signature)) with this wallet's wrapped-SOL account, and the
//     market of the check; before cancelling a take-profit, re-read that order (actions carry reread: true);
//   - Sniper transactions never share a transaction, or a check, with any other coin-moving action (re-morphs, top-ups,
//     claims): walletCoin must be read while nothing else is moving coin;
//   - every Sniper transaction goes through keeper-src/sniperguard.mjs#sniperMessage, and the keeper signs the message
//     bytes it returns (never the transaction object again).
//
// Pure: no I/O, no SDK (bs58 only, to read a receipt's instruction data). Amounts are UI units (SOL, coin); the transaction layer (netlify/lib/sniper-tx.mjs) floors them
// to base units, so it can only ever send less than planned. Not wired into the keeper yet.

import bs58 from "bs58";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const CANCEL_DISC = "849c841f4328e861"; // cancel_limit_order (lb_clmm IDL); its account 6 is the limit order
export const MAX_BINS_PER_ORDER = 50; // Meteora MAX_BIN_PER_LIMIT_ORDER
const MIN = 60_000;
const DUST = 1e-8; // rounding leftovers: below this the ledger holds no coin
const PLAUSIBLE = 0.03; // a fill's price may sit this far outside its bins' prices (rounding, fee) before it isn't trusted

const fin = (v) => typeof v === "number" && Number.isFinite(v);
const nn = (v) => fin(v) && v >= 0;
const pos = (v) => (fin(v) && v > 0 ? v : 0);
const tol = (x) => 1e-9 + Math.abs(x) * 1e-6;
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const clamp = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const iclamp = (v, d, lo, hi) => Math.round(clamp(v, d, lo, hi));
const str = (v) => (typeof v === "string" && v.length >= 32 && v.length <= 44 ? v : null);
function list(v, d, lo, hi, max = 6) {
  if (!Array.isArray(v) || !v.length || v.length > max || !v.every((x) => Number.isFinite(Number(x)))) return d;
  return [...new Set(v.map((x) => Math.min(hi, Math.max(lo, Number(x)))))].sort((a, b) => a - b);
}
function weights(v, n, fallback) {
  if (Array.isArray(v) && v.length === n && v.every((x) => Number.isFinite(Number(x)) && Number(x) >= 0)) {
    const s = v.reduce((a, x) => a + Number(x), 0);
    if (s > 0) return v.map((x) => Number(x) / s);
  }
  const s = fallback.reduce((a, x) => a + x, 0);
  return fallback.map((x) => x / s);
}

/**
 * settings.sniper → options. Off unless sniper.enabled === true. Refused (off, refused: why) when the coin is SOL itself,
 * or when policy.solBelow already runs a dip wall on the same wallet (two bought-coin ledgers would claim the same coin).
 * sniper.reconcile: { id, releaseStuckSol, proveCoin, forgetUnproven }: an owner's one-off request (reconcileSniper).
 */
export function sniperOpts(cfg) {
  const s = cfg?.sniper && typeof cfg.sniper === "object" && !Array.isArray(cfg.sniper) ? cfg.sniper : null;
  if (!s || s.enabled !== true) return { on: false };
  if (cfg.coin === SOL_MINT) return { on: false, refused: "the coin in settings is SOL itself (token X must be the coin)" };
  // (winding down is still allowed next to it: it only cancels the Sniper's own orders back into the wallet)
  if (cfg?.policy && typeof cfg.policy === "object" && cfg.policy.enabled !== false && cfg.policy.solBelow === true && s.windDown !== true)
    return { on: false, refused: "policy.solBelow is on: its SOL wall already buys dips with its own ledger" };
  const dipPcts = list(s.dipPcts, [5, 10, 20], 0.5, 90);
  const tpPcts = list(s.tpPcts, [10, 25, 50], 1, 1000);
  const rc = s.reconcile && typeof s.reconcile === "object" && typeof s.reconcile.id === "string" && s.reconcile.id ? s.reconcile : null;
  return {
    on: true,
    windDown: s.windDown === true, // cancel every Sniper order, place nothing
    budgetSol: clamp(s.budgetSol, 0.25, 0, 1000), // most SOL at risk (committedSol)
    reserveSol: clamp(s.reserveSol, 0.05, 0.01, 100), // never spent: fees and rent
    dipPcts, dipWeights: weights(s.dipWeights, dipPcts.length, dipPcts), // deeper rungs get more by default
    tpPcts, tpWeights: weights(s.tpWeights, tpPcts.length, tpPcts.map(() => 1)),
    minProfitPct: clamp(s.minProfitPct, 3, 1, 100), // never offer bought coin under average cost + this
    binsPerRung: iclamp(s.binsPerRung, 3, 1, 10),
    gapBins: iclamp(s.gapBins, 2, 1, 50), // bids start at least this many bins below the active bin, asks above it
    maxDepthBins: iclamp(s.maxDepthBins, 140, 10, 400), // no order further than this from the active bin (either side)
    maxOpenOrders: iclamp(s.maxOpenOrders, 6, 1, 12),
    minOrderSol: clamp(s.minOrderSol, 0.01, 0.001, 10), // smallest order, valued in SOL
    refreshPct: clamp(s.refreshPct, 8, 1, 100), // price this far above where a dip order was drawn: re-draw the ladder
    maxAgeMin: clamp(s.maxAgeMin, 1440, 30, 10080), // an unfilled dip order older than this is re-drawn
    cooldownMin: clamp(s.cooldownMin, 30, 1, 1440), // between placements (and between re-draws)
    maxDrawdownPct: clamp(s.maxDrawdownPct, 60, 10, 95), // price this far under the recent high: no new dip orders
    buyInDump: s.buyInDump === true, // new dip orders in a "dump" regime (default: wait)
    ...(rc ? { reconcile: { id: rc.id.slice(0, 80), releaseStuckSol: rc.releaseStuckSol === true, proveCoin: pos(Number(rc.proveCoin)), forgetUnproven: rc.forgetUnproven === true } } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Ledger (state.sniper)
//   pool          the one Meteora pool this ledger belongs to; anything about another pool is ignored.
//   coin / cost   bought coin not sold yet (inside a filled dip order, in the wallet, on a take-profit, or unproven) and
//                 what it cost in SOL. Coin fees join at the price they were booked at.
//   wal           bought coin PROVEN to be in the wallet (by a cancel receipt): the only coin a take-profit may use.
//   stuck         SOL that was in a dip order that closed without a receipt: maybe spent, maybe back. Counted against
//                 the budget until the owner reconciles it.
//   ownerFloor    the wallet's coin when the Sniper started: the owner's; the Sniper never takes the wallet below it.
//   orders        { [order pubkey]: { side: "bid"|"ask", rung, bins: [ids], deposit, ref, floor, at, status, booked, miss } }
//                 deposit: SOL (bid) or coin (ask) put in; booked: { filled, swapped, feeX, feeY } read so far;
//                 miss: readings in a row that didn't show it (it is only dropped once a direct fetch shows it gone).
// ---------------------------------------------------------------------------------------------------------------------
const COUNTERS = ["boughtCoin", "boughtSol", "soldCoin", "soldSol", "feeCoin", "feeSol", "places", "cancels"];
const STATUS = ["pending", "open", "cancelling"];

export function emptySniper(ownerFloor = null, pool = null) {
  return { pool: str(pool), coin: 0, cost: 0, wal: 0, stuck: 0, ownerFloor: nn(ownerFloor) ? ownerFloor : null, orders: {}, lastPlaceAt: 0, lastRedrawAt: 0,
    boughtCoin: 0, boughtSol: 0, soldCoin: 0, soldSol: 0, feeCoin: 0, feeSol: 0, places: 0, cancels: 0, reconciled: [] };
}

function readOrder(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  if (o.side !== "bid" && o.side !== "ask") return null;
  if (!Array.isArray(o.bins) || !o.bins.length || o.bins.length > MAX_BINS_PER_ORDER || !o.bins.every(Number.isInteger)) return null;
  for (let i = 1; i < o.bins.length; i++) if (o.bins[i] <= o.bins[i - 1]) return null;
  if (!(pos(o.deposit) > 0) || !STATUS.includes(o.status)) return null;
  const b = o.booked && typeof o.booked === "object" ? o.booked : {};
  const booked = { filled: 0, swapped: 0, feeX: 0, feeY: 0 };
  for (const k of Object.keys(booked)) { if (b[k] !== undefined && !nn(b[k])) return null; booked[k] = nn(b[k]) ? b[k] : 0; }
  if (booked.filled > o.deposit + tol(o.deposit)) return null;
  return { side: o.side, rung: Number.isInteger(o.rung) ? o.rung : null, bins: [...o.bins], deposit: o.deposit, ref: pos(o.ref), ...(pos(o.floor) > 0 ? { floor: o.floor } : {}),
    at: nn(o.at) ? o.at : 0, status: o.status, booked, miss: Number.isInteger(o.miss) && o.miss > 0 ? o.miss : 0, ...(o.suspect === true ? { suspect: true } : {}),
    ...(Number.isInteger(o.lvbh) && o.lvbh > 0 ? { lvbh: o.lvbh } : {}), ...(Number.isInteger(o.slot) && o.slot > 0 ? { slot: o.slot } : {}) };
}

/**
 * state.sniper → a ledger. Missing → fresh (ownerFloor from walletCoin, pool from pool, if given). Anything damaged →
 * damaged: true, no bought coin, nothing proven, and planSniper does nothing with it; it stays damaged. Never throws.
 */
export function initSniper(raw, { walletCoin, pool } = {}) {
  if (raw == null) return emptySniper(nn(walletCoin) ? walletCoin : null, pool);
  const dead = () => ({ ...emptySniper(null), damaged: true });
  if (typeof raw !== "object" || Array.isArray(raw) || raw.damaged === true) return dead();
  const L = emptySniper(null);
  for (const k of ["coin", "cost", "wal", "stuck", ...COUNTERS]) { if (raw[k] !== undefined && !nn(raw[k])) return dead(); L[k] = nn(raw[k]) ? raw[k] : 0; }
  if (raw.ownerFloor != null && !nn(raw.ownerFloor)) return dead();
  if (raw.pool != null && !str(raw.pool)) return dead();
  L.pool = str(raw.pool);
  L.ownerFloor = nn(raw.ownerFloor) ? raw.ownerFloor : nn(walletCoin) ? walletCoin : null;
  L.lastPlaceAt = nn(raw.lastPlaceAt) ? raw.lastPlaceAt : 0;
  L.lastRedrawAt = nn(raw.lastRedrawAt) ? raw.lastRedrawAt : 0;
  // every reconcile id ever applied (a saved single id from before is read as a list of one)
  L.reconciled = (typeof raw.reconciled === "string" ? [raw.reconciled] : Array.isArray(raw.reconciled) ? raw.reconciled : []).filter((x) => typeof x === "string").slice(-200);
  if (L.coin > DUST && !(L.cost > 0)) return dead(); // bought coin with no cost can't be proven above cost: never sold
  // it can never hold more coin than it bought plus coin fees, nor prove more in the wallet than it holds
  if (L.coin > L.boughtCoin + L.feeCoin + tol(L.boughtCoin + L.feeCoin)) return dead();
  if (L.wal > L.coin + tol(L.coin)) return dead();
  if (raw.orders != null && (typeof raw.orders !== "object" || Array.isArray(raw.orders))) return dead();
  for (const [id, o] of Object.entries(raw.orders || {})) { const r = readOrder(o); if (!r) return dead(); L.orders[id] = r; }
  // a ledger with orders must say which pool they are on
  if (!L.pool && Object.keys(L.orders).length) return dead();
  if (!L.pool && str(pool)) L.pool = str(pool);
  return L;
}

export function avgCost(L) { return L.coin > 1e-12 && L.cost > 0 ? L.cost / L.coin : null; }

/** Coin on take-profit orders not yet sold. */
export function coinOnAsks(L) {
  let t = 0;
  for (const o of Object.values(L.orders)) if (o.side === "ask") t += Math.max(0, o.deposit - o.booked.filled);
  return t;
}
/** SOL still waiting in dip orders (not yet spent on coin). */
export function solInBids(L) {
  let t = 0;
  for (const o of Object.values(L.orders)) if (o.side === "bid") t += Math.max(0, o.deposit - o.booked.filled);
  return t;
}
/** Coin bought by dip orders that still sits inside them (comes out on cancel). */
function coinInBids(L) {
  let t = 0;
  for (const o of Object.values(L.orders)) if (o.side === "bid") t += o.booked.swapped + o.booked.feeX;
  return t;
}
/** Bought coin the ledger counts but can't place: not proven in the wallet, not in an order. Never offered. */
export function unproven(L) { return Math.max(0, L.coin - L.wal - coinOnAsks(L) - coinInBids(L)); }

/** SOL at risk: SOL in dip orders + what the bought coin still held cost + stuck SOL. budgetSol caps this. */
export function committedSol(L) { return solInBids(L) + L.cost + (L.stuck || 0); }

/**
 * The most coin a take-profit may offer now: min(proven bought coin in the wallet, wallet coin above the owner's
 * baseline, bought coin not already on offer). 0 without a baseline on record.
 */
export function sellableCoin(L, walletCoin) {
  if (!nn(L.ownerFloor) || !nn(walletCoin)) return 0;
  return Math.max(0, Math.min(L.wal, walletCoin - L.ownerFloor, L.coin - coinOnAsks(L)));
}

// ---------------------------------------------------------------------------------------------------------------------
// Bins
// ---------------------------------------------------------------------------------------------------------------------
const step = (m) => 1 + m.binStep / 10_000;
export function binPrice(m, bin) { return m.price * step(m) ** (bin - m.activeBin); }
const binBelow = (m, p) => m.activeBin + Math.floor(Math.log(p / m.price) / Math.log(step(m)) + 1e-9); // highest bin at or under p
const binAbove = (m, p) => m.activeBin + Math.ceil(Math.log(p / m.price) / Math.log(step(m)) - 1e-9); // lowest bin at or over p
const priced = (m) => !!m && Number.isInteger(m.activeBin) && pos(m.price) > 0 && pos(m.binStep) > 0 && m.binStep <= 1000;

function marketOk(m) {
  return priced(m) && nn(m.walletSol) && nn(m.walletCoin) && m.read === true && !!str(m.pool);
}

/** Rent of a limit-order account with n bins (8 + 112 + 32n bytes, rent-exempt), SOL. Comes back on close. */
export function orderRentSol(n) { return ((128 + 8 + 112 + 32 * n) * 6960) / 1e9; }

// ---------------------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------------------
/**
 * One check. ledger: state.sniper (as saved, after absorbOrders this check); m (market): { now, pool, activeBin, price
 * (SOL per coin at the active bin), binStep (bps), high, low (recent window, before now), regime, walletSol, walletCoin,
 * read: true (the Sniper's orders were read in full this check) }; o = sniperOpts(cfg).
 *
 * Returns { actions, why, off?, paused? }. actions, in order:
 *   { type: "cancel", id, side, bins, why, safety, reread }   reread: re-read this order right before cancelling it
 *   { type: "place", side, rung, bins: [{ id, amount }], total, ref, floor?, priceLo, priceHi, why }
 *     side "bid": SOL into bins strictly below the active bin; side "ask": bought coin into bins strictly above it,
 *     floor: the lowest SOL per coin it may sell at (the builder re-checks the bins against it with the SDK's prices).
 * Cancels and placements never share a check. No placements while any order is unaccounted for (miss > 0).
 * Pure: never mutates the ledger.
 */
export function planSniper(ledger, m, o) {
  if (!o?.on) return { actions: [], why: [], off: true };
  const L = initSniper(ledger);
  const none = (why) => ({ actions: [], why: [why], paused: true });
  if (L.damaged) return none("the Sniper's ledger is damaged: no orders placed or cancelled until it is reset");
  if (!marketOk(m)) return none("no fresh reading of price, wallet and the Sniper's orders: nothing done");
  if (!L.pool || L.pool !== m.pool) return none("this reading is for another pool than the Sniper's ledger: nothing done");
  const now = nn(m.now) ? m.now : Date.now();
  const why = [];
  const actions = [];
  const avg = avgCost(L);
  const floorPx = avg != null ? avg * (1 + o.minProfitPct / 100) : null;

  // ---- 1. cancels ----------------------------------------------------------------------------------------------
  const redrawOk = now - L.lastRedrawAt >= o.cooldownMin * MIN;
  const ids = Object.keys(L.orders);
  const cancel = (id, why, safety) => { const x = L.orders[id]; actions.push({ type: "cancel", id, side: x.side, bins: [...x.bins], why, safety, reread: x.side === "ask" }); };
  // pending / cancelling wait for the next reading; an order the last reading didn't show isn't touched
  const live = ids.filter((id) => L.orders[id].status === "open" && !L.orders[id].miss);
  for (const id of live) {
    const x = L.orders[id], left = x.deposit - x.booked.filled;
    if (o.windDown) { cancel(id, "wind-down: every Sniper order is cancelled", true); continue; }
    if (x.suspect) { cancel(id, "its reading didn't add up: cancelled, nothing more is placed from it", true); continue; }
    const done = left <= Math.max(tol(x.deposit), x.deposit * 0.01);
    if (x.side === "bid") {
      if (done) { cancel(id, "dip order filled: collect the coin it bought", true); continue; }
      const up = x.ref > 0 ? m.price / x.ref - 1 : 0;
      if (redrawOk && up * 100 >= o.refreshPct) { cancel(id, `price is ${Math.round(up * 100)}% above where this dip order was drawn: re-drawn`, false); continue; }
      if (redrawOk && x.booked.filled <= tol(x.deposit) && now - x.at >= o.maxAgeMin * MIN) { cancel(id, `unfilled for ${Math.round((now - x.at) / 3_600_000)} h: re-drawn`, false); continue; }
    } else {
      if (done) { cancel(id, "take-profit filled: collect the SOL", true); continue; }
      if (avg == null) { cancel(id, "take-profit with no bought coin behind it", true); continue; }
      // a take-profit under the cost floor (more coin was bought higher since) would sell bought coin under its cost
      if (binPrice(m, x.bins[0]) < floorPx * (1 - 1e-9) - tol(floorPx)) { cancel(id, "take-profit sits under the bought coin's cost + minProfitPct: re-drawn", true); continue; }
    }
  }
  // budget lowered under what's already committed: cancel unfilled dip orders, deepest first, until it fits
  if (!o.windDown) {
    let over = committedSol(L) - o.budgetSol;
    const bids = live.filter((id) => L.orders[id].side === "bid" && !actions.some((a) => a.id === id))
      .sort((a, b) => L.orders[a].bins[0] - L.orders[b].bins[0]);
    for (const id of bids) {
      if (!(over > tol(o.budgetSol))) break;
      const x = L.orders[id];
      cancel(id, `over budget (${r9(committedSol(L))} SOL committed, budgetSol ${o.budgetSol}): dip order cancelled`, true);
      over -= x.deposit - x.booked.filled;
    }
  }
  if (actions.length) {
    why.push(`${actions.length} order${actions.length > 1 ? "s" : ""} to cancel; new orders wait for the next check`);
    return { actions, why };
  }
  if (o.windDown) return { actions, why: ["wind-down: nothing open, nothing placed"] };
  const lost = ids.filter((id) => L.orders[id].miss > 0);
  if (lost.length) return { actions, why: [`${lost.length} Sniper order${lost.length > 1 ? "s" : ""} not in the last reading and not shown gone: nothing new until it is accounted for`] };
  if (now - L.lastPlaceAt < o.cooldownMin * MIN) return { actions, why: [`cooldown: last placement ${Math.round((now - L.lastPlaceAt) / MIN)} min ago (cooldownMin ${o.cooldownMin})`] };

  // ---- 2. placements -------------------------------------------------------------------------------------------
  let slots = o.maxOpenOrders - ids.length;
  const used = new Set(Object.values(L.orders).flatMap((x) => x.bins));
  const free = (bins) => bins.every((b) => !used.has(b));
  let solLeft = Math.max(0, m.walletSol - o.reserveSol);

  // take-profit first: it lowers what is at risk
  const sellable = sellableCoin(L, m.walletCoin);
  if (L.ownerFloor == null) why.push("no owner baseline on record: no take-profit");
  else if (sellable > 0 && floorPx != null && slots > 0) {
    let carry = 0;
    for (let j = 0; j < o.tpPcts.length && slots > 0; j++) {
      const want = sellable * o.tpWeights[j] + carry;
      const target = Math.max(avg * (1 + o.tpPcts[j] / 100), floorPx);
      let lo = Math.max(binAbove(m, target), m.activeBin + o.gapBins);
      for (let k = 0; k < 5 && binPrice(m, lo) < floorPx; k++) lo++;
      if (binPrice(m, lo) < floorPx) continue;
      let bins = range(lo, o.binsPerRung);
      let guard = 0;
      while (!free(bins) && guard++ < 200) bins = range(bins[0] + 1, o.binsPerRung);
      if (bins[bins.length - 1] > m.activeBin + o.maxDepthBins) { why.push(`take-profit +${o.tpPcts[j]}% is more than maxDepthBins ${o.maxDepthBins} above price: waits`); carry = 0; continue; }
      const value = want * binPrice(m, bins[0]);
      const rent = orderRentSol(bins.length);
      if (value < o.minOrderSol || rent > solLeft) { carry = want; continue; }
      carry = 0;
      const per = Math.floor((want / bins.length) * 1e9) / 1e9;
      if (!(per > 0)) continue;
      actions.push({ type: "place", side: "ask", rung: j, bins: bins.map((id) => ({ id, amount: per })), total: r9(per * bins.length), ref: m.price, floor: floorPx,
        priceLo: binPrice(m, bins[0]), priceHi: binPrice(m, bins[bins.length - 1]),
        why: `take-profit +${o.tpPcts[j]}% over the bought coin's average cost (${plain(avg)} SOL per coin)` });
      bins.forEach((b) => used.add(b)); slots--; solLeft -= rent;
    }
  } else if (L.coin > 0 && sellable <= 0) why.push("bought coin isn't proven to be in the wallet yet: no take-profit");

  // dip ladder
  const high = pos(m.high), low = pos(m.low);
  const dd = high > 0 ? 1 - m.price / high : 0;
  const reg = typeof m.regime === "string" ? m.regime : m.regime?.name;
  let pause = null;
  if (dd * 100 >= o.maxDrawdownPct) pause = `price is ${Math.round(dd * 100)}% under its recent high (maxDrawdownPct ${o.maxDrawdownPct}): no new dip orders`;
  else if (low > 0 && m.price < low * 0.99) pause = "price is making a new low: no new dip orders until it stops";
  else if (reg === "dump" && !o.buyInDump) pause = "dump: no new dip orders (buyInDump off)";
  if (pause) why.push(pause);
  else {
    const covered = new Set(Object.values(L.orders).filter((x) => x.side === "bid").map((x) => x.rung));
    let room = o.budgetSol - committedSol(L);
    for (let i = 0; i < o.dipPcts.length && slots > 0; i++) {
      if (covered.has(i)) continue;
      const rent = orderRentSol(o.binsPerRung);
      const size = Math.min(o.budgetSol * o.dipWeights[i], room, solLeft - rent);
      if (!(size >= o.minOrderSol)) { if (room < o.minOrderSol) { why.push("budget fully committed"); break; } continue; }
      const target = m.price * (1 - o.dipPcts[i] / 100);
      const hi = Math.min(binBelow(m, target), m.activeBin - o.gapBins);
      let bins = range(hi - o.binsPerRung + 1, o.binsPerRung);
      let guard = 0;
      while (!free(bins) && guard++ < 200) bins = range(bins[0] - 1, o.binsPerRung);
      if (bins[0] < m.activeBin - o.maxDepthBins) { why.push(`dip -${o.dipPcts[i]}% is deeper than maxDepthBins ${o.maxDepthBins}: skipped`); continue; }
      const per = Math.floor((size / bins.length) * 1e9) / 1e9;
      if (!(per > 0)) continue;
      const total = r9(per * bins.length);
      actions.push({ type: "place", side: "bid", rung: i, bins: bins.map((id) => ({ id, amount: per })), total, ref: m.price,
        priceLo: binPrice(m, bins[0]), priceHi: binPrice(m, bins[bins.length - 1]), why: `buy the dip: -${o.dipPcts[i]}% from ${plain(m.price)}` });
      bins.forEach((b) => used.add(b)); slots--; room -= total; solLeft -= total + rent;
    }
  }
  if (slots <= 0 && !actions.length) why.push(`maxOpenOrders ${o.maxOpenOrders} reached`);
  return { actions, why };
}
const range = (from, n) => Array.from({ length: n }, (_, k) => from + k);
/** A number for a log line: plain decimals, never scientific notation (0.00000018, not 1.8e-7), 6 significant digits. */
export const plain = (x) => (Number.isFinite(x) ? x.toLocaleString("en-US", { maximumSignificantDigits: 6, useGrouping: false }) : String(x));

// ---------------------------------------------------------------------------------------------------------------------
// Readings and commits (all pure: each returns a new ledger)
// ---------------------------------------------------------------------------------------------------------------------
/** after every change: rounding dust cleared, proven coin never more than the coin held */
function settle(L) {
  L.coin = r9(L.coin); L.cost = r9(L.cost); L.stuck = r9(L.stuck || 0);
  if (L.coin <= DUST) { L.coin = 0; L.cost = 0; }
  L.wal = r9(Math.max(0, Math.min(L.wal, L.coin)));
  return L;
}
const clone = (L) => ({ ...L, orders: Object.fromEntries(Object.entries(L.orders).map(([k, v]) => [k, { ...v, bins: [...v.bins], booked: { ...v.booked } }])) });

/**
 * SDK reading → plain numbers. parsed: ParsedLimitOrderWithPubkey[] (DLMM.getLimitOrderByUserAndLbPair). Each order:
 * { id, bins: [{ bin, ask, deposit, filled, swapped, feeX, feeY }] } where for a bid deposit/filled are SOL and swapped
 * is coin, for an ask deposit/filled are coin and swapped is SOL. A field that isn't a number makes the order null.
 */
export function readOrders(parsed) {
  if (!Array.isArray(parsed)) return null;
  return parsed.map((p) => {
    const d = p?.limitOrderData, id = typeof p?.publicKey === "string" ? p.publicKey : p?.publicKey?.toBase58?.();
    if (!id || !Array.isArray(d?.limitOrderBinData)) return { id: id || null, bad: true };
    const bins = d.limitOrderBinData.map((b) => {
      const ask = b.isAskSide === true, n = (v) => Number(v);
      return { bin: b.binId, ask, deposit: n(ask ? b.depositAmountX : b.depositAmountY), filled: n(ask ? b.filledAmountX : b.filledAmountY),
        swapped: n(ask ? b.swappedAmountY : b.swappedAmountX), feeX: n(b.feeAmountX), feeY: n(b.feeAmountY) };
    });
    return { id, bins };
  });
}

/** An order closed with no receipt: its proceeds aren't proven. A dip order's unfilled SOL may have been spent: stuck. */
function closedBlind(L, x) {
  if (x.side === "bid") L.stuck = (L.stuck || 0) + Math.max(0, x.deposit - x.booked.filled);
  // (an ask's coin stays in L.coin, already out of wal: unproven, never offered)
}

/**
 * Book what the Sniper's own orders did since the last reading. readings: readOrders(...) for this wallet on this pool
 * (null = couldn't read: nothing changes). m: { pool, activeBin, price, binStep } — without them (or for another pool)
 * the reading is treated as unread. An order missing from the reading is kept (miss + 1): a lagging or partial reading
 * never drops one. It is dropped only when it is in opts.gone AND:
 *   gone      Set of order ids whose account a DIRECT fetch (getAccountInfo, commitment "confirmed", minContextSlot at
 *             least the order's place slot) showed doesn't exist;
 *   goneSlot  that fetch's context slot: an order placed at a known slot (order.slot) is only dropped when goneSlot ≥ it;
 *   blockHeight  the current block height: a pending place (never confirmed) is only dropped once its transaction's
 *             lastValidBlockHeight (order.lvbh) has passed, so it can't still land; without lvbh it is never dropped.
 * Orders in the reading that aren't the Sniper's are left alone. Returns { L, foreign, unread?, booked }.
 */
export function absorbOrders(ledger, readings, m = {}, { gone = null, goneSlot = null, blockHeight = null } = {}) {
  const L = clone(initSniper(ledger));
  const out = { L, foreign: [], booked: { bought: { coin: 0, sol: 0 }, sold: { coin: 0, sol: 0 }, feeCoin: 0, feeSol: 0 } };
  if (L.damaged || !Array.isArray(readings)) return out;
  if (!priced(m) || !L.pool || m.pool !== L.pool) return { ...out, unread: true };
  const px = m.price;
  const seen = new Set();
  for (const r of readings) {
    if (!r?.id) continue;
    const x = L.orders[r.id];
    if (!x) { out.foreign.push(r.id); continue; }
    seen.add(r.id);
    if (x.status !== "open") x.status = "open"; // a pending place landed; a cancel that didn't land: open again
    x.miss = 0;
    const ok = !r.bad && Array.isArray(r.bins) && r.bins.length === x.bins.length
      && r.bins.every((b, k) => b.bin === x.bins[k] && b.ask === (x.side === "ask") && [b.deposit, b.filled, b.swapped, b.feeX, b.feeY].every(nn));
    if (!ok) { x.suspect = true; continue; }
    const t = r.bins.reduce((a, b) => ({ deposit: a.deposit + b.deposit, filled: a.filled + b.filled, swapped: a.swapped + b.swapped, feeX: a.feeX + b.feeX, feeY: a.feeY + b.feeY }),
      { deposit: 0, filled: 0, swapped: 0, feeX: 0, feeY: 0 });
    const d = { filled: t.filled - x.booked.filled, swapped: t.swapped - x.booked.swapped, feeX: t.feeX - x.booked.feeX, feeY: t.feeY - x.booked.feeY };
    // never backwards, never more than was put in; the chain holds what the transaction floored to the coin's
    // decimals: never more than planned, a hair less at most
    const back = Object.entries(d).some(([k, v]) => v < -tol(x.booked[k]));
    const depOk = t.deposit <= x.deposit + tol(x.deposit) && t.deposit >= x.deposit * (1 - 1e-3) - x.bins.length * 1e-6 - tol(x.deposit);
    const over = !depOk || t.filled > t.deposit + tol(t.deposit);
    // a limit order fills at its own bins' prices: the fill's SOL per coin must sit inside them
    let priceOff = false;
    if (d.filled > tol(x.booked.filled)) {
      if (!(d.swapped > 0)) priceOff = true; // filled for nothing
      else {
        const implied = x.side === "bid" ? d.filled / d.swapped : d.swapped / d.filled;
        const lo = binPrice(m, x.bins[0]), hi = binPrice(m, x.bins[x.bins.length - 1]);
        priceOff = implied < lo * (1 - PLAUSIBLE) || implied > hi * (1 + PLAUSIBLE);
      }
    }
    if (back || over || priceOff) { x.suspect = true; continue; }
    if (x.side === "bid") {
      const coin = Math.max(0, d.swapped), sol = Math.max(0, d.filled);
      if (coin > 0) { L.coin += coin; L.cost += sol; L.boughtCoin += coin; L.boughtSol += sol; out.booked.bought.coin += coin; out.booked.bought.sol += sol; }
    } else {
      const avg = avgCost(L) ?? 0, n = Math.min(Math.max(0, d.filled), L.coin), sol = Math.max(0, d.swapped);
      if (n > 0) { L.cost = Math.max(0, L.cost - avg * n); L.coin = Math.max(0, L.coin - n); L.soldCoin += n; L.soldSol += sol; out.booked.sold.coin += n; out.booked.sold.sol += sol; }
    }
    // fees: coin fees join the bought coin at today's price (never "free" coin to sell under its value); SOL fees counted
    if (d.feeX > 0) { L.coin += d.feeX; L.cost += d.feeX * px; L.feeCoin += d.feeX; out.booked.feeCoin += d.feeX; }
    if (d.feeY > 0) { L.feeSol += d.feeY; out.booked.feeSol += d.feeY; }
    x.booked = { filled: t.filled, swapped: t.swapped, feeX: t.feeX, feeY: t.feeY };
    x.deposit = t.deposit; // from now on, what the chain holds
  }
  // the Sniper's orders missing from the reading: dropped only when a direct fetch showed the account gone
  for (const [id, x] of Object.entries(L.orders)) {
    if (seen.has(id)) continue;
    const shown = gone instanceof Set && gone.has(id) && (!x.slot || (Number.isInteger(goneSlot) && goneSlot >= x.slot));
    const expired = x.status !== "pending" || (Number.isInteger(x.lvbh) && Number.isInteger(blockHeight) && blockHeight > x.lvbh);
    if (shown && expired) {
      // closed (a cancel landed without a receipt being booked, or the owner cancelled by hand): proceeds unproven.
      // A place that never landed (pending, past its last valid block height) put nothing in.
      if (x.status !== "pending") closedBlind(L, x);
      delete L.orders[id];
    } else x.miss = (x.miss || 0) + 1;
  }
  settle(L);
  return out;
}

/**
 * A placement was sent. res: { id (the new order's pubkey), confirmed, now, sent (UI total the transaction put in),
 * lastValidBlockHeight (of its blockhash: until then an unconfirmed place may still land), slot (where it confirmed) }.
 * Not confirmed: "pending" (it counts against every cap until a reading settles it). A take-profit's coin leaves the
 * proven wallet coin at once either way, so an unconfirmed offer can never be offered twice.
 */
export function commitPlace(ledger, a, { id, confirmed = false, now = Date.now(), sent = null, lastValidBlockHeight = null, slot = null } = {}) {
  const L = clone(initSniper(ledger));
  if (L.damaged || !id || !a || a.type !== "place" || L.orders[id]) return L;
  const planned = a.bins.reduce((t, b) => t + b.amount, 0);
  // sent: what the transaction actually put in (floored to the coin's decimals), never more than planned
  const bins = a.bins.map((b) => b.id), deposit = nn(sent) && sent > 0 ? Math.min(sent, planned) : planned;
  if (a.side === "ask") L.wal = r9(Math.max(0, L.wal - deposit));
  L.orders[id] = { side: a.side, rung: a.rung ?? null, bins, deposit: r9(deposit), ref: a.ref, ...(pos(a.floor) > 0 ? { floor: a.floor } : {}), at: now,
    status: confirmed ? "open" : "pending", booked: { filled: 0, swapped: 0, feeX: 0, feeY: 0 }, miss: 0,
    ...(Number.isInteger(lastValidBlockHeight) && lastValidBlockHeight > 0 ? { lvbh: lastValidBlockHeight } : {}), ...(Number.isInteger(slot) && slot > 0 ? { slot } : {}) };
  L.lastPlaceAt = now; L.places++;
  return settle(L);
}

/**
 * What a confirmed cancel transaction moved, from ITS OWN balances (getTransaction(sig)), nothing else:
 *   coinIn  this wallet's coin account (owner = wallet, mint = coinMint): post − pre token amount
 *   solIn   wallet lamports + its wrapped-SOL account's lamports, + the fee it paid, − the order account's rent it reclaimed
 * tx: { accountKeys: [base58], instructions: [{ programIdIndex, accounts: [index], data (base58 or bytes) }],
 *       meta: { err, fee, preBalances, postBalances, preTokenBalances, postTokenBalances } }.
 * wsolAccount (this wallet's wrapped-SOL account) is required: an unwrap closes it into the wallet, and what it held
 * before the cancel must not count as returned. The transaction must be paid by this wallet and hold exactly one
 * cancel_limit_order, for this order. Returns { coinIn, solIn } (UI units), or null for anything else.
 */
export function cancelReceipt(tx, { wallet, coinMint, coinDecimals, order, wsolAccount } = {}) {
  try {
    const meta = tx?.meta, keys = tx?.accountKeys, ixs = tx?.instructions;
    if (!meta || meta.err != null || !Array.isArray(keys) || !Array.isArray(ixs) || !Number.isInteger(coinDecimals) || !str(wsolAccount)) return null;
    if (keys[0] !== wallet) return null; // fee payer
    const cancels = ixs.filter((ix) => {
      if (keys[ix.programIdIndex] !== DLMM_PROGRAM) return false;
      const d = typeof ix.data === "string" ? Buffer.from(bs58.decode(ix.data)) : Buffer.from(ix.data);
      return d.subarray(0, 8).toString("hex") === CANCEL_DISC;
    });
    if (cancels.length !== 1 || keys[cancels[0].accounts?.[6]] !== order) return null;
    const ix = (k) => keys.indexOf(k);
    const w = ix(wallet), o = ix(order), ws = ix(wsolAccount);
    if (w < 0 || o < 0) return null;
    const amt = (list) => {
      let t = 0n;
      for (const b of list || []) if (b.owner === wallet && b.mint === coinMint) t += BigInt(b.uiTokenAmount?.amount ?? "0");
      return t;
    };
    const dCoin = amt(meta.postTokenBalances) - amt(meta.preTokenBalances);
    if (dCoin < 0n) return null; // a cancel never takes coin out
    const lam = (i) => (i >= 0 ? meta.postBalances[i] - meta.preBalances[i] : 0);
    const rent = Math.max(0, meta.preBalances[o] - meta.postBalances[o]);
    const sol = lam(w) + (ws >= 0 && ws !== w ? lam(ws) : 0) + (Number(meta.fee) || 0) - rent;
    return { coinIn: Number(dCoin) / 10 ** coinDecimals, solIn: Math.max(0, sol) / 1e9 };
  } catch { return null; }
}

/**
 * A cancel was sent. res: { confirmed, receipt (cancelReceipt of that confirmed transaction), market ({ activeBin, price,
 * binStep } of this check, to price the order's bins), now, price }.
 * Confirmed with a receipt: the order is gone. Fills after the last reading are booked from the receipt, within what
 * the order could physically do:
 *   dip order   SOL spent since the reading = unfilled + booked SOL fees − SOL back. Coin beyond what was booked inside
 *               is only accepted up to spent / (lowest bin price) × 1.03 and costs `spent` (at least its bins' price);
 *               anything past that is not the Sniper's (never proven, never counted). SOL spent with no coin: stuck.
 *   take-profit coin back below unsold = sold since the reading (for the receipt's extra SOL). A take-profit never
 *               earns coin fees, so coin above unsold isn't counted.
 * Proven (wal) only grows by what the order itself accounts for, capped at the receipt's coinIn.
 * Confirmed without a receipt (or without a market to price it): closed blind (nothing proven, a dip order's unfilled
 * SOL stuck). Not confirmed: "cancelling" until the next reading. A wallet before/after reading (coinIn / solIn outside
 * a receipt) is ignored.
 */
export function commitCancel(ledger, id, { confirmed = false, receipt = null, market = null, now = Date.now(), price = 0 } = {}) {
  const L = clone(initSniper(ledger));
  const x = L.orders[id];
  if (L.damaged || !x) return L;
  if (!confirmed) { x.status = "cancelling"; return L; }
  const rc = receipt && nn(receipt.coinIn) && nn(receipt.solIn) ? receipt : null;
  const avg0 = avgCost(L); // before anything changes
  if (!rc) closedBlind(L, x);
  else if (x.side === "bid") {
    const unfilled = Math.max(0, x.deposit - x.booked.filled), inside = x.booked.swapped + x.booked.feeX;
    const spent = Math.max(0, unfilled + x.booked.feeY - rc.solIn);
    const lo = priced(market) ? binPrice(market, x.bins[0]) : 0, hi = priced(market) ? binPrice(market, x.bins[x.bins.length - 1]) : 0;
    const px = Math.max(pos(price), avg0 || 0, hi, pos(x.ref));
    let extra = 0;
    if (rc.coinIn > inside + tol(inside) && lo > 0 && px > 0) extra = Math.min(rc.coinIn - inside, (spent / lo) * (1 + PLAUSIBLE));
    if (extra > tol(inside)) { L.coin += extra; L.cost += spent > 0 ? spent : extra * px; L.boughtCoin += extra; L.boughtSol += spent; }
    else { extra = 0; if (spent > tol(unfilled)) L.stuck += spent; } // SOL gone with no coin shown for it: counted until reconciled
    L.wal += Math.min(rc.coinIn, inside + extra);
  } else {
    const unsold = Math.max(0, x.deposit - x.booked.filled), back = unsold + x.booked.feeX;
    const d = rc.coinIn - back;
    if (d < -tol(back)) { // sold more after the last reading
      const n = Math.min(-d, L.coin);
      L.cost = Math.max(0, L.cost - (avg0 || 0) * n); L.coin = Math.max(0, L.coin - n); L.soldCoin += n;
      L.soldSol += Math.max(0, rc.solIn - x.booked.swapped - x.booked.feeY);
    }
    L.wal += Math.min(rc.coinIn, back);
  }
  delete L.orders[id];
  L.cancels++;
  if (x.side === "bid") L.lastRedrawAt = now;
  return settle(L);
}

/**
 * The owner's one-off reconcile (settings sniper.reconcile, by id: each id applied once, ever). Never automatic.
 *   releaseStuckSol  the owner checked the wallet: stuck SOL is no longer counted against the budget.
 *   proveCoin: n     the owner checked: n of the unproven bought coin is in the wallet. Capped at the unproven coin and at
 *                    the wallet's coin above the baseline and the proven coin.
 *   forgetUnproven   the unproven coin stops being the Sniper's (it is then the owner's: never offered).
 */
export function reconcileSniper(ledger, req, { walletCoin } = {}) {
  const L = clone(initSniper(ledger));
  if (L.damaged || !req?.id || L.reconciled.includes(req.id)) return L;
  if (req.releaseStuckSol) L.stuck = 0;
  if (pos(req.proveCoin) > 0 && nn(walletCoin) && nn(L.ownerFloor)) L.wal += Math.max(0, Math.min(req.proveCoin, unproven(L), walletCoin - L.ownerFloor - L.wal));
  if (req.forgetUnproven) {
    const n = unproven(L), avg = avgCost(L) ?? 0;
    L.cost = Math.max(0, L.cost - avg * n); L.coin = Math.max(0, L.coin - n);
  }
  L.reconciled = [...L.reconciled, req.id].slice(-200);
  return settle(L);
}

/** Vs not running the Sniper (keeping the SOL): SOL got back + fees + bought coin at today's price − SOL spent. */
export function sniperPnl(L, price) {
  const l = initSniper(L);
  return r9(l.soldSol + l.feeSol + l.coin * pos(price) - l.boughtSol - (l.stuck || 0));
}

/** report.sniper */
export function sniperReport(ledger, o, price = 0) {
  if (!o?.on) return null;
  const L = initSniper(ledger);
  const orders = Object.entries(L.orders).map(([id, x]) => ({ id, side: x.side, rung: x.rung, bins: [x.bins[0], x.bins[x.bins.length - 1]], deposit: x.deposit,
    filled: x.booked.filled, status: x.status, ...(x.miss ? { missing: x.miss } : {}), ...(x.suspect ? { suspect: true } : {}) }));
  return { pool: L.pool, windDown: !!o.windDown, budgetSol: o.budgetSol, committedSol: r9(committedSol(L)), boughtCoin: r9(L.coin), avgCost: avgCost(L), provenCoin: r9(L.wal),
    unprovenCoin: r9(unproven(L)), stuckSol: r9(L.stuck || 0), soldCoin: r9(L.soldCoin), soldSol: r9(L.soldSol), feeSol: r9(L.feeSol), pnlSol: sniperPnl(L, price),
    orders, damaged: !!L.damaged };
}

export function describeSniper(o) {
  if (o?.refused) return `Sniper: off (${o.refused}).`;
  if (!o?.on) return "Sniper: off. Turn on with sniper.enabled: true.";
  if (o.windDown) return "Sniper: winding down: cancels its own orders, places none.";
  return `Sniper: dip orders at -${o.dipPcts.join("%, -")}% with at most ${o.budgetSol} SOL at risk; take-profits at +${o.tpPcts.join("%, +")}% over cost, `
    + `only from coin the dip orders bought (never the owner's coin, never under cost + ${o.minProfitPct}%). Up to ${o.maxOpenOrders} orders open.`;
}
