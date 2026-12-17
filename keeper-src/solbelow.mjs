// SOL-only below price, bought coin re-offered once price is back above its cost ("B2"; settings policy.solBelow).
//
// Opt-in (settings.json): { "policy": { "mode": "coin", "solBelow": true, "reoffer": true, ... } }. Off (the default,
// and every keeper without solBelow: true) changes nothing anywhere.
//
// With it on, the main pool's shape is the same shape as before (Swarm, Memory, Evolution 2, economics, Launch Armor,
// minWidthBins, pump guard all apply to it first), but only its lower half is opened, and only with SOL: a buy-the-dip
// wall below price. The keeper never puts coin above price from the wallet's own coin (the dev bag, market-maker coin,
// the coin that sat in the pool before solBelow was turned on): that coin stays in the wallet ("parked"), it is never
// sold by this mode.
// Coin the wall buys on the way down is tracked with what it cost (the "bought-coin ledger", state.solBelow, average
// cost in SOL per coin). With reoffer: true, at each re-morph the ledger's coin goes back on offer above price (the
// shape's upper half), but only when price is at or above its average cost, so bought coin is never sold at a loss;
// below cost it waits in the wallet. reoffer: false (or missing) holds bought coin for good ("B1").
//
// How buys are measured: the keeper remembers what each open put in the pool (snap: SOL and coin). At the next re-morph
// the withdraw reading (/api/rebalance `before`) says what the pool holds now; while the pool held nothing but ledger
// coin (snap.ledger = snap.coin, "clean"), more coin and less SOL than was put in is coin bought by the wall for that SOL,
// less coin is ledger coin sold (average cost method). Coin LP fees join the ledger at the price they were claimed at.
// While the pool holds coin that wasn't bought by the wall (the first re-morph after turning solBelow on, or after a
// re-morph stopped halfway) nothing is measured and nothing is offered: that coin comes out once and is parked.
//
// A damaged ledger (not an object, a bad number) is read as no bought coin and no snap: nothing is offered (it starts
// over from the next SOL-only open); the keeper never crashes on it.
//
// Coin offered from the wallet is only ever coin proven to be the wall's bought coin in the wallet (ledger.wal): ledger
// coin taken out of the pool by a batch whose transactions all confirmed, less what later went back in. Ledger coin
// whose place isn't proven (a batch that stopped part-way, then price moved through the pool) is never offered from the
// wallet, however the ledger counts it, unless a re-read of the wallet's balance after that batch (proveWallet) shows it
// arrived. An offer is capped at min(proven bought coin in the wallet, the wallet's coin less the parked coin), so the
// dev's own coin (never bought by the wall) can never be offered in its place, even at or above average cost.
//
// Pure: no I/O. Unit-tested in test/keeper-solbelow.test.mjs.
import { legsForHeld } from "../netlify/lib/mix.mjs";

const r9 = (x) => Math.round(x * 1e9) / 1e9;
const pos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const okNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const tolOf = (x) => 1e-6 + Math.abs(x) * 1e-6; // rounding between what an open asked for and what the pool reads

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const clamp = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };

/**
 * settings → { on, reoffer, chaseBins, chasePct }. on: policy.solBelow === true (and the policy block not switched off).
 * chaseBins / chasePct (policy.chaseBins, policy.chasePct; default 10 bins and 5%): how far price must climb above the
 * wall's top before following it up is forced (out of range); closer than that, following it is an optional re-morph
 * that has to pay for itself. Refused (off, with refused: why) when the coin is SOL itself (settings coin = wrapped SOL):
 * the wall is SOL below price, which only means anything with the coin as token X.
 */
export function solBelowOpts(cfg) {
  const p = cfg?.policy && typeof cfg.policy === "object" && !Array.isArray(cfg.policy) ? cfg.policy : null;
  const on = !!p && p.enabled !== false && p.solBelow === true;
  if (!on) return { on: false, reoffer: false };
  if (cfg.coin === SOL_MINT) return { on: false, reoffer: false, refused: "the coin in settings is SOL itself (token X must be the coin)" };
  return { on, reoffer: p.reoffer === true, chaseBins: Math.round(clamp(p.chaseBins, 10, 2, 200)), chasePct: clamp(p.chasePct, 5, 0, 100) };
}

/**
 * Where price is against the wall (pure; null when off or the reading is missing). lo / hi: the positions' lowest and
 * highest bin; active: the active bin; price: SOL per coin now; ref: { bin, price } of the last re-morph (state.sbWall),
 * so a bin distance can be read as a % move without knowing the pool's bin step; anchorBin: the bin the last re-morph
 * was centred on (the wall's top: offered coin, if any, sits above it); ledger: state.solBelow. Only for a pool that is
 * a wall (the ledger's snap is clean): before the first SOL-only open has landed in full (the pool still holds coin the
 * wall didn't buy: the switch-over, a stopped re-morph) it returns null and the usual range rules apply. Returns
 *   above: bins price sits above the positions' top; pct: that as a price move (null if it can't be told);
 *   far: at least chaseBins AND chasePct above: out of range, re-morph as before (Range Rescue rules);
 *   near: 2+ bins above but not far: following price up is an optional re-morph (payback / exact-cost gate);
 *   intoWall: price inside the wall (at or below its top): the wall doing its job, never a re-morph by itself.
 */
export function chaseOf(o, { lo, hi, active, price, ref, anchorBin, ledger } = {}) {
  if (!o?.on || !Number.isInteger(lo) || !Number.isInteger(hi) || !Number.isInteger(active)) return null;
  if (ledger !== undefined && !isClean(initLedger(ledger).snap)) return null;
  const above = Math.max(0, active - hi);
  let pct = null;
  const px = pos(Number(price)), rp = pos(Number(ref?.price)), rb = Number(ref?.bin);
  if (above > 0 && px > 0 && rp > 0 && Number.isInteger(rb) && rb < active) pct = (px / rp) ** (above / (active - rb)) - 1;
  const far = above >= (o.chaseBins || 10) && (pct == null || pct * 100 >= (o.chasePct ?? 5));
  const top = Number.isInteger(anchorBin) ? Math.min(hi, anchorBin) : hi;
  return { above, pct, far, near: above >= 2 && !far, intoWall: active >= lo && active <= top };
}

/**
 * The wall is spent: price went through it, so it holds (almost) no SOL, only coin it bought. Withdrawing it then would
 * reopen ~0 SOL and leave the pool empty, so while that coin can't be offered (price below its average cost, reoffer
 * off, or a reading it can't trust) the keeper holds: no withdraw, no re-morph. As price climbs back through the coin's
 * bins it sells back at what it was bought at (plus the LP fee) and the wall refills with SOL by itself.
 * ledger: state.solBelow (its snap: what the last open put in); proj: the ledger brought up to this reading (absorb).
 * wallSol / poolCoin: SOL and coin in the main pool now. Returns { hold, avg, wallSol, why }.
 */
export function spentWall(ledger, proj, { wallSol = 0, poolCoin = 0, price = 0, reoffer = false } = {}) {
  const L = initLedger(ledger), P = initLedger(proj);
  const opened = L.snap ? L.snap.sol : 0;
  const ws = pos(Number(wallSol));
  const spent = ws < Math.max(0.01, opened * 0.02) && pos(Number(poolCoin)) > 1e-9;
  const plan = offerPlan(P, { price, reoffer, walletCoin: 0 });
  // (also when the reading isn't clean, e.g. the switch-over: withdrawing would park it all and leave the pool empty;
  // held, it comes out at the first re-morph once the pool holds SOL again, as before)
  return { hold: spent && !plan.offer, avg: avgCost(P), wallSol: ws, why: plan.why };
}

const COUNTERS = ["boughtCoin", "boughtSol", "soldCoin", "soldSol", "feeCoin", "offers", "waits"];

/** A fresh ledger. (wal / walPend: see initLedger; a fresh ledger has no bought coin, proven or not.) */
export function emptyLedger() {
  return { coin: 0, cost: 0, snap: null, parked: 0, boughtCoin: 0, boughtSol: 0, soldCoin: 0, soldSol: 0, feeCoin: 0, offers: 0, waits: 0 };
}

function readSnap(s) {
  if (s == null) return null;
  if (typeof s !== "object" || !okNum(s.sol) || !okNum(s.coin) || !okNum(s.ledger)) return null;
  // stale: the pool's split isn't known for sure (a re-morph stopped, or a reading the wall can't explain): never measured
  // against and never clean, until the next open that lands in full writes a fresh snap
  // price: SOL per coin when the snap was taken (the open's build price, or the reading's): no SOL of the wall sits above it
  // and no offered coin below it, so every buy since cost at most this and every sale fetched at least this
  // read: the snap is a reading of the pool (absorb), taken in by a batch whose first transaction landed: the ledger coin
  // it shows was in the pool when this keeper's own withdraws took it out. Not read: what an open put in, or what a
  // stopped batch may have left; ledger coin it shows isn't proven to have come out to the wallet.
  return { sol: s.sol, coin: s.coin, ledger: Math.min(s.ledger, s.coin), ...(pos(s.price) > 0 ? { price: s.price } : {}), ...(s.stale === true ? { stale: true } : {}), ...(s.read === true ? { read: true } : {}) };
}
// how far a reading may sit from what the wall can physically do (rounding, the active bin) before it isn't trusted
const PLAUSIBLE = 0.03, SLACK = 0.003;

/**
 * state.solBelow → a ledger. Missing → fresh. Anything damaged (not an object, coin / cost not plain non-negative
 * numbers) → no bought coin, no snap (so nothing is offered), damaged: true for the log. Never throws.
 */
export function initLedger(raw) {
  if (raw == null) return { ...emptyLedger(), wal: 0, walPend: 0 };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ...emptyLedger(), wal: 0, walPend: 0, damaged: true };
  const L = emptyLedger();
  const has = (k) => raw[k] !== undefined;
  // (a saved ledger carries its lifetime counters: it can never hold more coin than the wall bought plus coin fees;
  // and no ledger holds more than 1e15 coin or costs more than 1e9 SOL)
  const counted = has("boughtCoin") || has("feeCoin"), mostCoin = (okNum(raw.boughtCoin) ? raw.boughtCoin : 0) + (okNum(raw.feeCoin) ? raw.feeCoin : 0);
  const bad = (has("coin") && !okNum(raw.coin)) || (has("cost") && !okNum(raw.cost)) || (has("snap") && raw.snap !== null && readSnap(raw.snap) == null)
    || (pos(raw.coin) > 0 && !has("cost")) || pos(raw.coin) > 1e15 || pos(raw.cost) > 1e9
    || (counted && pos(raw.coin) > mostCoin + tolOf(mostCoin));
  for (const k of COUNTERS) L[k] = okNum(raw[k]) ? raw[k] : 0;
  L.parked = okNum(raw.parked) ? raw.parked : 0;
  if (Number.isFinite(Number(raw.at)) && Number(raw.at) > 0) L.at = Number(raw.at);
  if (bad) return { ...L, coin: 0, cost: 0, snap: null, wal: 0, walPend: 0, damaged: true };
  L.coin = pos(raw.coin);
  L.cost = L.coin > 0 ? pos(raw.cost) : 0;
  L.snap = readSnap(raw.snap);
  // wal: bought coin proven to be in the wallet (never more than the ledger's wallet part). A ledger saved without it
  // (before it was tracked) is taken at its wallet part here; the keeper sets that to 0 when it starts (strictWallet).
  // walPend: coin a wallet re-read after a stopped batch showed arriving, waiting for the next reading to say whether it
  // was ledger coin (used once, by the next absorb).
  L.wal = okNum(raw.wal) ? Math.min(raw.wal, walletPart(L)) : walletPart(L);
  L.walPend = okNum(raw.walPend) ? raw.walPend : 0;
  return L;
}
const walletPart = (L) => Math.max(0, L.coin - (L.snap ? L.snap.ledger : 0));
const clampWal = (L) => { L.wal = r9(Math.max(0, Math.min(pos(L.wal), walletPart(L)))); return L; };

/**
 * When the keeper starts: a ledger saved before proven wallet coin was tracked (no wal) has its wallet part unproven
 * (it may count coin that was sold while a stopped batch left the pool's split unknown). It is kept in the ledger, but
 * not offered from the wallet until proven again. Returns { L, unproven } (unproven: that coin, 0 if none).
 */
export function strictWallet(raw) {
  const L = initLedger(raw);
  if (raw && typeof raw === "object" && !Array.isArray(raw) && !okNum(raw.wal) && !L.damaged) {
    const unproven = L.wal;
    return { L: { ...L, wal: 0, walPend: 0 }, unproven };
  }
  return { L, unproven: 0 };
}

/** Average cost of the bought coin, SOL per coin (null: none held). */
export function avgCost(L) {
  const l = initLedger(L);
  return l.coin > 1e-12 ? l.cost / l.coin : null;
}

/** The pool holds only ledger coin (or none): what it reads can be measured, and offering can't sell anything else. */
export function isClean(snap) {
  const s = readSnap(snap);
  return !!s && !s.stale && s.ledger >= s.coin - tolOf(s.coin);
}

/**
 * The withdraw reading of the main pool (before: { amountX, amountY, feeX, feeY }, coin = X, SOL = Y) against the last
 * snap. price: SOL per coin now (books coin fees). feeKeep: share of LP fees the fee split keeps out of the pool.
 * Returns { L, bought: { coin, sol }, sold: { coin, sol }, feeCoin, measured }. L.snap becomes this reading (its
 * ledger part = all of it when measured, else whatever ledger coin it still holds at most).
 */
export function absorb(ledger, before, { price = 0, feeKeep = 0 } = {}) {
  const L = initLedger(ledger);
  const b = before || {};
  const C1 = pos(Number(b.amountX)), S1 = pos(Number(b.amountY));
  const fk = Math.min(1, Math.max(0, Number(feeKeep) || 0));
  const fee = pos(Number(b.feeX)) * (1 - fk);
  const px = pos(Number(price));
  const out = { ...L };
  const bought = { coin: 0, sol: 0 }, sold = { coin: 0, sol: 0 };
  let feeCoin = 0, measured = false, odd = null;
  if (isClean(L.snap)) {
    const s = L.snap, dC = C1 - s.coin, tol = tolOf(s.coin), ps = pos(s.price);
    // A real wall buy cost between today's price and the snap's (the coin sits in bins at or above price now, and the
    // wall's SOL sat at or below the snap's price); a real sale of offered coin fetched between the snap's price (or, for
    // an older snap, the average cost it was offered at) and today's. A reading that breaks this is an open, withdraw or
    // deposit the ledger didn't see (a "not confirmed" transaction that landed, the keeper stopped mid-batch, a manual
    // deposit): it is never booked as a buy or a sale.
    // (slack: an open into the active bin can pay Meteora's small composition fee, so a little SOL or coin goes missing)
    const spent = s.sol - S1, slackSol = s.sol * SLACK, slackCoin = s.coin * SLACK + tol;
    if (dC > tol && !(px > 0 && spent >= dC * px * (1 - PLAUSIBLE) && (!ps || spent <= dC * ps * (1 + PLAUSIBLE) + slackSol))) odd = "coin came in without the SOL a wall buy costs";
    else if (dC < -slackCoin) {
      const n = Math.min(-dC, out.coin), avg = out.coin > 0 ? out.cost / out.coin : 0, got = S1 - s.sol;
      if (n > 0 && !(got >= n * (ps || avg) * (1 - PLAUSIBLE) - slackSol && (!(px > 0) || got <= n * px * (1 + PLAUSIBLE)))) {
        // ledger coin left the pool without fetching its cost: it went to the wallet. Parked: counted, never offered.
        odd = "ledger coin left the pool without being sold";
        out.cost = Math.max(0, out.cost - avg * n); out.coin = Math.max(0, out.coin - n); out.parked = r9(out.parked + n);
      }
    }
  }
  if (isClean(L.snap) && !odd) {
    measured = true;
    const s = L.snap, dC = C1 - s.coin, tol = tolOf(s.coin);
    if (dC > tol) {
      bought.coin = dC; bought.sol = Math.max(0, s.sol - S1);
      out.coin += bought.coin; out.cost += bought.sol;
      out.boughtCoin += bought.coin; out.boughtSol += bought.sol;
    } else if (dC < -tol) {
      const n = Math.min(-dC, out.coin), avg = out.coin > 0 ? out.cost / out.coin : 0;
      sold.coin = n; sold.sol = Math.max(0, S1 - s.sol);
      out.cost = Math.max(0, out.cost - avg * n); out.coin = Math.max(0, out.coin - n);
      out.soldCoin += sold.coin; out.soldSol += sold.sol;
    }
    // coin LP fees: booked at the price they were claimed at (a coin fee is never "free" coin that could be sold under it)
    if (fee > 0 && px > 0) { feeCoin = fee; out.coin += fee; out.cost += fee * px; out.feeCoin += fee; }
    const inPool = C1 + feeCoin;
    out.snap = { sol: r9(S1), coin: r9(C1 + fee), ledger: r9(Math.min(inPool, C1 + fee)), ...(px > 0 ? { price: px } : {}), read: true };
  } else if (odd) {
    // only ledger coin is ever opened, so the pool's coin up to the ledger is ledger coin (none of it is counted twice);
    // anything past that is parked at the next open. Stale: nothing offered until an open lands in full.
    out.snap = { sol: r9(S1), coin: r9(C1 + fee), ledger: r9(Math.min(out.coin, C1)), stale: true, read: true };
  } else {
    // coin the wall didn't buy (or not known): measure nothing; whatever ledger coin it still holds stays counted.
    // Ledger coin the pool no longer holds either came out to the wallet (a withdraw of a stopped batch: still the
    // ledger's, now its wallet part) or was sold as price climbed through it (its SOL is in the pool now). It can't be
    // told apart exactly, so: if the pool's SOL went up since the snap, it is taken as sold and leaves the ledger (it is
    // nowhere in the wallet, and counting it there would later offer the wallet's own coin in its place); otherwise
    // (SOL went down or stayed: a withdraw) it stays the ledger's, in the wallet.
    // (the pool's coin counts as ledger coin only past the coin the snap knew wasn't the ledger's)
    const was = L.snap?.ledger || 0, other = L.snap ? Math.max(0, L.snap.coin - L.snap.ledger) : 0;
    const still = Math.min(was, Math.max(0, C1 + fee - other)), gone = was - still;
    if (L.snap && gone > tolOf(was) && S1 > L.snap.sol + tolOf(L.snap.sol)) {
      const n = Math.min(gone, out.coin), avg = out.coin > 0 ? out.cost / out.coin : 0;
      out.cost = Math.max(0, out.cost - avg * n); out.coin = Math.max(0, out.coin - n);
      out.soldCoin += n; out.soldSol += Math.max(0, S1 - L.snap.sol); // (lifetime counters: approximate, unmeasured)
    } else if (gone > 0) {
      // kept as the ledger's, in the wallet, but proven there only as far as a wallet re-read showed coin arriving
      // (walPend); the rest stays unproven: counted, never offered from the wallet
      out.wal = pos(out.wal) + Math.min(gone, pos(out.walPend));
    }
    out.snap = { sol: r9(S1), coin: r9(C1 + fee), ledger: r9(still), stale: true, read: true };
  }
  out.walPend = 0;
  if (out.coin <= 1e-12) { out.coin = 0; out.cost = 0; }
  out.coin = r9(out.coin); out.cost = r9(out.cost);
  clampWal(out);
  delete out.damaged;
  return { L: out, bought, sold, feeCoin, measured, odd };
}

/**
 * Re-offer or wait, for a ledger already brought up to date (absorb). price: SOL per coin now. walletCoin: the most
 * coin the wallet can give (its balance less dust and parked coin). Returns { offer, coin (to add from the wallet),
 * poolCoin (ledger coin already in the pool, goes above price with it), avg, why }. The coin from the wallet is at most
 * min(bought coin proven in the wallet (wal), walletCoin): never coin the ledger counts but can't prove is there.
 */
export function offerPlan(ledger, { price = 0, reoffer = false, walletCoin = 0 } = {}) {
  const L = initLedger(ledger);
  const avg = L.coin > 1e-12 ? L.cost / L.coin : null;
  const poolCoin = L.snap ? L.snap.ledger : 0;
  const no = (why, extra = {}) => ({ offer: false, coin: 0, poolCoin, avg, why, ...extra });
  if (!reoffer) return no("reoffer off");
  if (!(L.coin > 1e-9) || avg == null) return no("no bought coin");
  if (!(avg > 0)) return no("no cost basis"); // coin with no recorded cost is never sold: it can't be known to be above cost
  if (!isClean(L.snap)) return no("the pool still holds coin the wall didn't buy");
  const px = pos(Number(price));
  if (!(px > 0)) return no("no price");
  if (px < avg) return no("price below cost", { wait: true });
  const coin = Math.floor(Math.min(walletPart(L), pos(L.wal), pos(Number(walletCoin))) * 1e6) / 1e6;
  if (!(coin > 0) && !(poolCoin > 1e-9)) return no("no bought coin to hand");
  return { offer: true, coin, poolCoin, avg, why: "price at or above cost" };
}

/**
 * After the re-morph's opens landed: the snap is what they put in, and coin that came out of the pool without being
 * ledger coin (the reading's non-ledger part) is parked in the wallet. opened: /api/rebalance opened[] (amountX coin,
 * amountY SOL). withdrawn: the reading this batch withdrew was the snap's (false for an open into an empty pool).
 */
export function commitOpen(ledger, opened, { withdrawn = true, offered = false, waited = false, price = 0 } = {}) {
  const L = initLedger(ledger);
  const prev = L.snap;
  const inX = (opened || []).reduce((t, o) => t + pos(Number(o?.amountX)), 0), inY = (opened || []).reduce((t, o) => t + pos(Number(o?.amountY)), 0);
  if (withdrawn && prev) L.parked = r9(L.parked + Math.max(0, prev.coin - prev.ledger));
  // proven in the wallet: what was there, plus the ledger coin this (landed) batch withdrew, less the coin it opened. The
  // withdrawn ledger coin counts when the snap is a reading this batch took out (read); otherwise (putting liquidity back
  // into a pool found empty) only as far as a wallet re-read showed it arriving (walPend)
  const outLedger = withdrawn && prev ? (prev.read ? prev.ledger : Math.min(prev.ledger, pos(L.walPend))) : 0;
  L.wal = Math.max(0, pos(L.wal) + outLedger - inX);
  L.walPend = 0;
  // only ledger coin is ever opened: more than the ledger holds would mean coin it doesn't know about went in
  L.snap = { sol: r9(inY), coin: r9(inX), ledger: r9(Math.min(inX, L.coin)), ...(pos(Number(price)) > 0 ? { price: Number(price) } : {}) };
  clampWal(L);
  if (offered) L.offers++;
  if (waited) L.waits++;
  delete L.damaged;
  return L;
}

/**
 * A re-morph stopped (something landed). allWithdrawn: every withdraw of the batch landed; openedLanded: the opened[]
 * entries whose open landed; openedMaybe: the open that stopped it (it may have landed anyway). All withdrawn: like
 * commitOpen with what landed, then stale. None or some withdrawn: the reading's snap, stale. Stale: nothing measured
 * against it and nothing offered until an open lands in full.
 */
export function commitFailed(ledger, { anyWithdrawn = false, allWithdrawn = false, openedLanded = [], openedMaybe = null } = {}) {
  const L = initLedger(ledger);
  // The transaction that stopped it may still have landed ("not confirmed after 60s"), so the pool's split is never
  // taken as known after a stopped batch: the snap goes stale (never measured against, nothing offered) until an open
  // lands in full. Its ledger part is the most ledger coin the pool can hold, so no coin is counted twice: as parked
  // when it comes out and as bought coin in the wallet.
  if (allWithdrawn) {
    const C = commitOpen(L, openedLanded, { withdrawn: true });
    const mx = pos(Number(openedMaybe?.amountX)), my = pos(Number(openedMaybe?.amountY));
    const coin = r9(C.snap.coin + mx);
    // (the open that stopped it may have taken its coin from the wallet: not proven there any more)
    return clampWal({ ...C, wal: Math.max(0, pos(C.wal) - mx), snap: { sol: r9(C.snap.sol + my), coin, ledger: r9(Math.min(coin, C.coin)), stale: true } });
  }
  // none or some withdraws landed: the pool keeps all or part of what the last reading held (its ledger part stays
  // counted as ledger; its coin fees, booked from the reading but still unclaimed in the pool, aren't booked twice).
  // Coin the landed withdraws took out is not proven to be in the wallet (only a wallet re-read can show it: proveWallet).
  // (no longer a reading of what the pool holds: some of it came out)
  const { read, ...snap } = L.snap || {};
  return clampWal({ ...L, walPend: 0, snap: L.snap ? { ...snap, stale: true } : null });
}

/**
 * The wallet re-read after a batch (the keeper reads the wallet's coin balance before and after every main-pool batch
 * with the mode on). delta: the wallet's coin after − before. prevWal: bought coin proven in the wallet before the batch
 * (after its reading was taken in). other: coin that could have come out of the pool without being the wall's (the
 * reading's coin past its ledger part, coin fees kept out of the pool). At most prevWal + delta − other of the wallet's
 * coin can be the wall's bought coin now, so proven coin is capped there: a batch whose numbers say more never makes
 * more of the wallet's coin offerable. full: the batch landed in full; otherwise (a stopped batch) coin it showed arriving
 * past what's proven waits as walPend, and becomes proven only if the next reading shows ledger coin gone from the pool
 * that wasn't sold. delta not a number (the wallet couldn't be read): proven coin is left as it is, nothing pending.
 */
export function proveWallet(ledger, { delta, prevWal = 0, other = 0, full = true } = {}) {
  const L = initLedger(ledger);
  const d = Number(delta);
  if (!Number.isFinite(d)) return { ...L, walPend: 0 };
  const most = Math.max(0, pos(Number(prevWal)) + d - pos(Number(other)));
  const wal = Math.min(pos(L.wal), most);
  return clampWal({ ...L, wal, walPend: full ? 0 : r9(Math.max(0, most - wal)) });
}

/** Coin of this mode waiting in the wallet: parked (never offered) + the ledger's coin not in the pool. */
export function walletCoin(ledger) {
  const L = initLedger(ledger);
  return { parked: L.parked, bought: Math.max(0, L.coin - (L.snap ? L.snap.ledger : 0)), total: L.parked + Math.max(0, L.coin - (L.snap ? L.snap.ledger : 0)) };
}

/** Coin parked by a move outside the main pool's ledger (the Backstop pool's SOL-only re-centre, a finished restore). */
export function park(ledger, coin) {
  const L = initLedger(ledger);
  L.parked = r9(L.parked + pos(Number(coin)));
  return L;
}

/**
 * Never assume the coin is still there: the wallet's coin (less dust) caps what this mode counts in it. Parked coin
 * goes first (it is the owner's to spend or burn), then the ledger's wallet part (its cost goes down with it).
 * Returns { L, shrunk } (shrunk: null or { parked, bought }).
 */
export function reconcile(ledger, available) {
  const L = initLedger(ledger);
  const have = Number(available);
  if (!Number.isFinite(have)) return { L, shrunk: null };
  const w = walletCoin(L);
  let over = w.total - Math.max(0, have);
  if (!(over > tolOf(w.total))) return { L, shrunk: null };
  const p = Math.min(L.parked, over); L.parked = r9(L.parked - p); over -= p;
  let b = 0;
  if (over > 0 && w.bought > 0) {
    b = Math.min(w.bought, over);
    const avg = L.coin > 0 ? L.cost / L.coin : 0;
    L.coin = r9(Math.max(0, L.coin - b)); L.cost = L.coin > 0 ? r9(Math.max(0, L.cost - avg * b)) : 0;
  }
  return { L: clampWal(L), shrunk: { parked: p, bought: b } };
}

/**
 * The shape's lower half only, SOL only: legs that reach price or below, cut at price, with no coin share. Same SOL
 * shares as the full shape. A shape with nothing below price gets its upper half mirrored below (never no legs).
 */
export function solOnlyLegs(legs) {
  if (!Array.isArray(legs) || !legs.length) return legs;
  const below = legs.filter((l) => l.fromOffset <= 0 && (Number(l.yValueShare) || 0) > 0)
    .map((l) => ({ ...l, toOffset: Math.min(0, l.toOffset), xValueShare: 0 }));
  if (below.length) return below;
  const m = legsForHeld(legs, false, true);
  const mb = m.filter((l) => l.fromOffset <= 0 && (Number(l.yValueShare) || 0) > 0).map((l) => ({ ...l, toOffset: Math.min(0, l.toOffset), xValueShare: 0 }));
  return mb.length ? mb : legs.map((l) => ({ ...l, xValueShare: 0 }));
}

/** The legs to send: the full shape when the bought coin is on offer, the SOL-only half otherwise. Off: legs as given. */
export function sendLegs(legs, o, plan) {
  if (!o?.on) return legs;
  return plan?.offer ? legs : solOnlyLegs(legs);
}

/** What the wall opened: SOL and bins at or below price (opened[] from /api/rebalance or /api/build). */
export function wallOf(opened, activeBinId) {
  let sol = 0, bins = 0;
  for (const o of opened || []) {
    sol += pos(Number(o?.amountY));
    const lo = Number(o?.fromBinId), hi = Number(o?.toBinId);
    if (Number.isInteger(lo) && Number.isInteger(hi) && Number.isInteger(activeBinId)) bins += Math.max(0, Math.min(hi, activeBinId) - lo + 1);
  }
  return { sol, bins };
}

const fc = (x) => (x >= 1000 ? Math.round(x).toLocaleString("en-US") : x >= 1 ? x.toFixed(2) : x.toFixed(6));
// plain decimals, never scientific notation (memecoin prices in SOL are often 0.00000x)
const fp = (x) => {
  if (x == null || !Number.isFinite(x)) return "n/a";
  if (x >= 0.001 || x <= 0) return x.toFixed(6);
  const d = Math.min(20, Math.max(6, 4 - Math.floor(Math.log10(x))));
  return x.toFixed(d).replace(/0+$/, "").replace(/\.$/, "");
};

/** Log lines (plain numbers, no scientific notation). */
export const say = {
  wall: (w) => `SOL-only wall: ${w.sol.toFixed(4)} SOL in ${w.bins} bins below price.`,
  bought: (a, L) => `Bought on dips: ${fc(a.bought.coin)} coin for ${a.bought.sol.toFixed(4)} SOL this time; holding ${fc(L.coin)} bought coin at avg ${fp(avgCost(L))} SOL.`,
  sold: (a, L) => `Bought coin sold above price: ${fc(a.sold.coin)} coin for ${a.sold.sol.toFixed(4)} SOL; ${fc(L.coin)} left at avg ${fp(avgCost(L))} SOL.`,
  holding: (L) => `Bought on dips: ${fc(L.coin)} coin at avg ${fp(avgCost(L))} SOL.`,
  offer: (p, price) => `Re-offer: price ≥ cost (${fp(price)} ≥ ${fp(p.avg)} SOL), offering ${fc(p.coin + p.poolCoin)} bought coin above price${p.coin > 0 ? ` (${fc(p.coin)} from the wallet)` : ""}.`,
  wait: (p, price) => `Re-offer waiting: price below cost (${fp(price)} < ${fp(p.avg)} SOL). Bought coin stays in the wallet.`,
  odd: (a) => `SOL-only wall: this reading can't be explained by the wall (${a.odd}), so nothing was booked as bought or sold; nothing is offered until the next open lands in full.`,
  spent: (h, price) => `SOL-only wall: spent (price went through it; ${h.wallSol.toFixed(4)} SOL left, the rest is coin${h.avg != null ? `, bought at avg ${fp(h.avg)} SOL` : ""}). Holding: no withdraw or re-morph while ${h.why === "price below cost" ? `price (${fp(price)}) is below that cost` : `the coin can't be offered (${h.why})`}; as price climbs back through it the coin sells at what it was bought at and the wall refills.`,
  near: (c, o) => `SOL-only wall: price is ${c.above} bins${c.pct != null ? ` (${(c.pct * 100).toFixed(1)}%)` : ""} above the wall, which sits below price by design. Following it up is optional: only when the re-morph pays for itself, or once price is ${o.chaseBins}+ bins and ${o.chasePct}%+ above the wall.`,
  chase: (c) => `SOL-only wall: following price up (${c.above} bins above the wall); the re-morph pays for itself.`,
};

/** report.solBelow (only when on). */
export function solBelowReport(ledger, o) {
  if (!o?.on) return undefined;
  const L = initLedger(ledger), w = walletCoin(L);
  const r = (x) => Math.round(x * 1e6) / 1e6;
  return { reoffer: !!o.reoffer, boughtCoin: r(L.coin), avgCostSol: avgCost(L), costSol: r(L.cost), inPoolCoin: r(L.snap ? L.snap.ledger : 0), walletBoughtCoin: r(w.bought), provenWalletCoin: r(L.wal), parkedCoin: r(L.parked),
    lifetime: { boughtCoin: r(L.boughtCoin), boughtSol: r(L.boughtSol), soldCoin: r(L.soldCoin), soldSol: r(L.soldSol), feeCoin: r(L.feeCoin), offers: L.offers, waits: L.waits } };
}

/** The startup line. */
export function describeSolBelow(o) {
  if (!o?.on) return null;
  return `SOL-only wall (policy.solBelow): on. Only the lower half of the shape is opened, with SOL only: a buy-the-dip wall. The wallet's own coin is never put above price${o.reoffer ? "; coin the wall buys goes back on offer above price at a re-morph only once price is at or above its average cost" : "; coin the wall buys is held in the wallet (reoffer off)"}. Market-maker coin top-ups, the Fee Ladder and moving the Backstop to its 2% pool are paused while it is on. Price falling into the wall never re-morphs by itself; price climbing above it is followed only when the re-morph pays for itself, or once it is ${o.chaseBins}+ bins and ${o.chasePct}%+ above the wall (policy.chaseBins / chasePct); a wall price went all the way through is held, not withdrawn, while its coin can't be offered.`;
}
