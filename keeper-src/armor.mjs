// Armor (roadmap phase 1): keeps every Morph position earning, compounding, and honest about whether it beats holding.
//  - Range: how much of the time price sits inside the shape (24h / 7d / 30d), and Range Rescue when it leaves.
//  - Compound: claim LP fees and put them back in once they're worth more than the transactions cost.
//  - Truth: value now vs simply holding what went in, fees earned, money added and taken out, since the keeper started tracking.
//  - Alerts: a short feed of what happened (published with the swarm report) and, if set up, Telegram messages.

const HOUR = 3_600_000;

export function armorOpts(cfg) {
  const a = cfg.armor || {};
  return {
    enabled: a.enabled !== false,
    rescue: a.rangeRescue !== false,
    rescuePerDay: Math.max(0, Number(a.rescuePerDay ?? 6)), // re-morphs allowed past the daily cap, only to get back in range
    compound: a.autoCompound !== false,
    compoundAtSol: Math.max(0.005, Number(a.compoundAtSol) || 0.03), // unclaimed LP fees worth at least this
    compoundEveryHours: Math.max(0.5, Number(a.compoundEveryHours) || 3), // and no re-morph for this long
    telegram: a.telegram && typeof a.telegram.botToken === "string" && /^\d+:[\w-]{20,}$/.test(a.telegram.botToken) && a.telegram.chatId != null
      ? { botToken: a.telegram.botToken, chatId: String(a.telegram.chatId) } : null,
  };
}

// ---------- Range ----------
// One bucket per hour: [hourStart, minutesInRange, minutesChecked]. 30 days kept.
export function initRange(r) {
  return r && Array.isArray(r.hours) ? r : { hours: [], outSince: null, lastCheck: 0, rescues: 0, rescueTimes: [], episodes: 0 };
}

/** Record one check. inRange: price is inside the shape. Minutes since the last check count toward this hour (max 10). */
export function tickRange(r, inRange, now = Date.now()) {
  r = initRange(r);
  const mins = r.lastCheck ? Math.min(10, Math.max(0, (now - r.lastCheck) / 60_000)) : 1;
  const h = Math.floor(now / HOUR) * HOUR;
  let b = r.hours[r.hours.length - 1];
  if (!b || b[0] !== h) { b = [h, 0, 0]; r.hours.push(b); }
  b[2] = Math.round((b[2] + mins) * 100) / 100;
  if (inRange) b[1] = Math.round((b[1] + mins) * 100) / 100;
  const cut = now - 30 * 24 * HOUR;
  while (r.hours.length && r.hours[0][0] < cut) r.hours.shift();
  let event = null;
  if (!inRange && !r.outSince) { r.outSince = now; r.episodes++; event = "out"; }
  else if (inRange && r.outSince) { event = { back: true, minutes: Math.round((now - r.outSince) / 60_000) }; r.outSince = null; }
  r.lastCheck = now;
  return { r, event };
}

export function rangePct(r, hours, now = Date.now()) {
  r = initRange(r);
  let a = 0, t = 0;
  for (const [h, i, c] of r.hours) if (h >= now - hours * HOUR) { a += i; t += c; }
  return t >= 5 ? Math.round((a / t) * 1000) / 10 : null; // under 5 checked minutes: not enough to say
}

/** Range Rescue may re-morph past the daily cap, a few times a day, only when price is fully outside the shape. */
export function rescueAllowed(r, opts, now = Date.now()) {
  r = initRange(r);
  if (!opts.rescue) return false;
  return (r.rescueTimes || []).filter((t) => now - t < 24 * HOUR).length < opts.rescuePerDay;
}
export function recordRescue(r, now = Date.now()) {
  r = initRange(r);
  r.rescues = (r.rescues || 0) + 1;
  r.rescueTimes = [...(r.rescueTimes || []).filter((t) => now - t < 24 * HOUR), now];
  return r;
}

// ---------- Compound ----------
/** Unclaimed LP fees are worth putting back once they pass the threshold and nothing has re-morphed for a while. */
export function compoundDue(unclaimedSol, lastRemorphAt, opts, now = Date.now()) {
  if (!opts.compound || !(unclaimedSol >= opts.compoundAtSol)) return false;
  return now - (lastRemorphAt || 0) >= opts.compoundEveryHours * HOUR;
}

// ---------- Truth ----------
// The baseline is what sat in the pool(s) when tracking started; after that every SOL or coin the keeper adds from the
// wallet counts as "put in", and every share of fees sent out counts as "taken out". Holding = everything put in, never
// touched, valued at today's price.
export function initTruth(t, { sol, coin, price, feesTotal, now = Date.now(), holdBasis, deposit }) {
  if (t && t.startAt) return t;
  const v = sol + coin * price;
  const out = { startAt: now, startPrice: price, baseSol: sol, baseCoin: coin, addedSol: 0, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: feesTotal || 0, compounds: 0, compoundedSol: 0,
    inAtTimeSol: 0, // everything put in after the start, each part valued in SOL at its own price when it went in
    h50Sol: v / 2, h50Coin: price > 0 ? v / 2 / price : 0, h50Since: now };
  return setBasis(out, holdBasis, price, deposit, now);
}

// ---------- Truth basis: scored against the mix the user chose ----------
// holdBasis "sol": everything put in, kept as SOL (valued in SOL when it went in). "token": kept as the coin (bought at
// that moment's price). "mix": kept exactly as it went in (SOL as SOL, coin as coin), which is what holdSol already is.
// The basis is held as hbSol + hbCoin and valued at today's price. Settings mix "both" or missing means "mix".
export function holdBasisFor(mix) { return mix === "sol" ? "sol" : mix === "token" ? "token" : "mix"; }
const normBasis = (b) => (b === "sol" || b === "token" ? b : "mix");
// what one deposit adds to the basis. Without a price SOL can't become coin (or coin SOL), so that part is kept as it went in.
function basisPart(basis, sol, coin, price) {
  if (basis === "sol" && (price > 0 || !coin)) return [sol + (coin ? coin * price : 0), 0];
  if (basis === "token" && price > 0) return [0, coin + sol / price];
  return [sol, coin];
}
function validDeposit(d, now) {
  if (!d || typeof d !== "object") return null;
  const sol = Number(d.sol) || 0, coin = Number(d.coin) || 0, price = Number(d.price), at = Number(d.at);
  if (!(sol >= 0) || !(coin >= 0) || sol + coin <= 0 || !(price > 0) || !Number.isFinite(at) || at <= 0 || at > now) return null;
  return { sol, coin, price, at };
}
// the deposit (what the user put in at deploy) is used when it's older than tracking; else what sat in the pool(s) then.
function setBasis(t, basis, price, deposit, now) {
  basis = normBasis(basis);
  const d = validDeposit(deposit, t.startAt);
  const [s, c] = d ? basisPart(basis, d.sol, d.coin, d.price) : basisPart(basis, t.baseSol, t.baseCoin, t.startPrice > 0 ? t.startPrice : price);
  t.holdBasis = basis; t.hbSol = s; t.hbCoin = c; t.basisSource = d ? "deposit" : "tracking"; t.hbLegacy = false;
  if (d) t.basisDepositAt = d.at;
  return t;
}
/** Cards made before the basis existed get it on their next update, like truth50: the starting point at the starting
 * price (or the deposit, if older than tracking), and what was added since valued at this update's price (flag hbLegacy;
 * "mix" needs no price, so it's exact). A card that already has a basis is left alone. */
export function truthBasis(t, basis, price, { deposit, now = Date.now() } = {}) {
  if (!t || !t.startAt || t.holdBasis) return t;
  basis = normBasis(basis);
  if (basis !== "mix" && !(price > 0)) return t;
  setBasis(t, basis, price, deposit, now);
  const [s, c] = basisPart(basis, (t.addedSol || 0) + (t.creatorFeesSol || 0), t.addedCoin || 0, price);
  t.hbSol += s; t.hbCoin += c;
  t.hbLegacy = basis !== "mix" && (t.addedSol || 0) + (t.creatorFeesSol || 0) + (t.addedCoin || 0) > 0;
  t.hbSince = now;
  return t;
}

// The 50/50 benchmark: every SOL's worth that goes in is split half SOL, half coin at that moment's price and then
// left alone. The starting deposit is split at the starting price. Cards made before the benchmark existed get it on
// their next update: the starting deposit at the starting price, and what was added since at the price of that update
// (so earlier additions neither help nor hurt it).
export function truth50(t, price, now = Date.now()) {
  if (!t || t.h50Sol != null || !(price > 0) || !(t.startPrice > 0)) return t;
  const v0 = t.baseSol + t.baseCoin * t.startPrice;
  const later = t.addedSol + t.creatorFeesSol + t.addedCoin * price;
  t.h50Sol = v0 / 2 + later / 2; t.h50Coin = v0 / 2 / t.startPrice + later / 2 / price; t.h50Since = now; t.h50Legacy = later > 0;
  return t;
}
export function truthAdd(t, { sol = 0, coin = 0, creatorFees = 0, price = 0 }) {
  if (!t) return t;
  sol = Math.max(0, sol); coin = Math.max(0, coin); creatorFees = Math.max(0, creatorFees);
  // what went in, at its own price. A card from before this was tracked starts from what it already holds when that is
  // all SOL (exact); coin added earlier at an unknown price leaves it unknown (null) for good.
  if (t.inAtTimeSol === undefined) t.inAtTimeSol = (t.addedCoin || 0) > 0 ? null : (t.addedSol || 0) + (t.creatorFeesSol || 0);
  if (t.inAtTimeSol != null) t.inAtTimeSol = coin > 0 && !(price > 0) ? null : t.inAtTimeSol + sol + creatorFees + (coin > 0 ? coin * price : 0);
  t.addedSol += sol; t.addedCoin += coin; t.creatorFeesSol += creatorFees;
  if (t.h50Sol != null && price > 0) { const v = sol + creatorFees + coin * price; t.h50Sol += v / 2; t.h50Coin += v / 2 / price; }
  if (t.holdBasis) { const [s, c] = basisPart(t.holdBasis, sol + creatorFees, coin, price); t.hbSol += s; t.hbCoin += c; }
  return t;
}
export function truthOut(t, sol) { if (t) t.outSol += Math.max(0, sol); return t; }
export function truthCompound(t, sol) { if (t) { t.compounds++; t.compoundedSol += Math.max(0, sol); } return t; }

/** The card: value now (pools, with unclaimed fees) plus anything taken out, against holding everything put in.
 * sol / coin already include the pool's money waiting in the wallet (state.restore, and the re-morph dust `dust`):
 * `dust` here is only reported (dustSol / dustCoin), never added a second time. `burned` (Last Stand's burns from the
 * wallet's own coin, { coin, sol }) is reported on its own line and never enters the gap: that coin was never in the pool. */
export function truthCard(t, { sol, coin, price, feesTotal, now = Date.now(), dust = null, burned = null }) {
  if (!t || !(price > 0)) return null;
  const inSol = t.baseSol + t.addedSol + t.creatorFeesSol, inCoin = t.baseCoin + t.addedCoin;
  const hold = inSol + inCoin * price;
  const value = sol + coin * price;
  // network fees come out of the wallet, not the pool, so they're taken off here: the card shows the result after every cost
  const costs = Math.max(0, t.networkFeesSol || 0);
  const total = value + t.outSol - costs;
  const r = (x, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
  // vs the mix the user chose. A card without a basis yet is scored as "mix" (= holdSol), exactly as before.
  const hb = t.holdBasis ? t.hbSol + t.hbCoin * price : hold;
  return {
    since: t.startAt, days: r((now - t.startAt) / 86_400_000, 2),
    valueSol: r(value), holdSol: r(hold), outSol: r(t.outSol), networkFeesSol: r(costs, 6),
    vsHoldSol: r(total - hold), vsHoldPct: hold > 0 ? r(((total - hold) / hold) * 100, 2) : null,
    feesSol: r(Math.max(0, (feesTotal || 0) - t.feesAtStart)),
    putInSol: r(t.addedSol), putInCoin: Math.round(t.addedCoin), creatorFeesSol: r(t.creatorFeesSol),
    priceChangePct: t.startPrice > 0 ? r(((price - t.startPrice) / t.startPrice) * 100, 2) : null,
    compounds: t.compounds, compoundedSol: r(t.compoundedSol),
    // breakdown: pool money waiting in the wallet (counted in value), market-maker coin and creator fees counted in,
    // and coin Last Stand burned from the wallet (kept apart from the gap)
    dustSol: r(Math.max(0, Number(dust?.sol) || 0), 6), dustCoin: Math.round(Math.max(0, Number(dust?.coin) || 0)),
    mmCoin: Math.round(t.addedCoin), cfSol: r(t.creatorFeesSol),
    burnedFromWallet: { coin: Math.round(Math.max(0, Number(burned?.coin) || 0)), sol: r(Math.max(0, Number(burned?.sol) || 0)) },
    // the starting point, at its own price: what sat in the pool(s) when the card started (baseSol + baseCoin at
    // startPrice = startValueSol), and putInAtTimeSol = everything put in later, each part at its own price (null when a
    // card from before this was tracked had coin added at a price nobody kept). depositedSol = the two together.
    baseSol: r(t.baseSol, 6), baseCoin: r(t.baseCoin, 4), startPrice: t.startPrice > 0 ? t.startPrice : null,
    startValueSol: t.startPrice > 0 ? r(t.baseSol + t.baseCoin * t.startPrice) : null,
    ...(() => { const at = t.inAtTimeSol === undefined ? ((t.addedCoin || 0) > 0 ? null : (t.addedSol || 0) + (t.creatorFeesSol || 0)) : t.inAtTimeSol;
      return { putInAtTimeSol: at == null ? null : r(at), depositedSol: at == null || !(t.startPrice > 0) ? null : r(t.baseSol + t.baseCoin * t.startPrice + at) }; })(),
    holdBasis: t.holdBasis || "mix", holdBasisSol: r(hb), vsBasisSol: r(total - hb), vsBasisPct: hb > 0 ? r(((total - hb) / hb) * 100, 2) : null,
    basisSource: t.basisSource || "tracking", hbLegacy: !!t.hbLegacy, ...(t.hbSince ? { hbSince: t.hbSince } : {}),
    // vs a 50/50 hold: value now + everything taken out, against every deposit split half SOL / half coin when it went in
    ...(t.h50Sol != null ? (() => { const h = t.h50Sol + t.h50Coin * price; return { hold5050Sol: r(h), vs5050Sol: r(total - h), vs5050Pct: h > 0 ? r(((total - h) / h) * 100, 2) : null, h50Legacy: !!t.h50Legacy, h50Since: t.h50Since }; })() : {}),
  };
}

// ---------- Alerts ----------
export function pushEvent(list, kind, text, now = Date.now()) {
  const out = [...(list || []), { at: now, kind, text: String(text).slice(0, 280) }];
  return out.slice(-25);
}

/** Telegram, if the owner set a bot token and chat id. Never throws; a failed alert never stops the keeper. */
export async function telegram(opts, text, fetcher = fetch) {
  if (!opts?.telegram) return false;
  try {
    const r = await fetcher(`https://api.telegram.org/bot${opts.telegram.botToken}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: opts.telegram.chatId, text: String(text).slice(0, 3500), disable_web_page_preview: true }),
    });
    return r.ok;
  } catch { return false; }
}

export function armorReport(st, card, now = Date.now()) {
  const r = initRange(st.range);
  return {
    range: { pct24h: rangePct(r, 24, now), pct7d: rangePct(r, 24 * 7, now), pct30d: rangePct(r, 24 * 30, now), trackedHours: r.hours.length,
      outSince: r.outSince || null, episodes: r.episodes || 0, rescues: r.rescues || 0 },
    truth: card,
    events: (st.armorEvents || []).slice(-12),
  };
}
