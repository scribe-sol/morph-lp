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
export function initTruth(t, { sol, coin, price, feesTotal, now = Date.now() }) {
  if (t && t.startAt) return t;
  return { startAt: now, startPrice: price, baseSol: sol, baseCoin: coin, addedSol: 0, addedCoin: 0, creatorFeesSol: 0, outSol: 0, feesAtStart: feesTotal || 0, compounds: 0, compoundedSol: 0 };
}
export function truthAdd(t, { sol = 0, coin = 0, creatorFees = 0 }) {
  if (!t) return t;
  t.addedSol += Math.max(0, sol); t.addedCoin += Math.max(0, coin); t.creatorFeesSol += Math.max(0, creatorFees);
  return t;
}
export function truthOut(t, sol) { if (t) t.outSol += Math.max(0, sol); return t; }
export function truthCompound(t, sol) { if (t) { t.compounds++; t.compoundedSol += Math.max(0, sol); } return t; }

/** The card: value now (pools, with unclaimed fees) plus anything taken out, against holding everything put in. */
export function truthCard(t, { sol, coin, price, feesTotal, now = Date.now() }) {
  if (!t || !(price > 0)) return null;
  const inSol = t.baseSol + t.addedSol + t.creatorFeesSol, inCoin = t.baseCoin + t.addedCoin;
  const hold = inSol + inCoin * price;
  const value = sol + coin * price;
  const total = value + t.outSol;
  const r = (x, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
  return {
    since: t.startAt, days: r((now - t.startAt) / 86_400_000, 2),
    valueSol: r(value), holdSol: r(hold), outSol: r(t.outSol),
    vsHoldSol: r(total - hold), vsHoldPct: hold > 0 ? r(((total - hold) / hold) * 100, 2) : null,
    feesSol: r(Math.max(0, (feesTotal || 0) - t.feesAtStart)),
    putInSol: r(t.addedSol), putInCoin: Math.round(t.addedCoin), creatorFeesSol: r(t.creatorFeesSol),
    priceChangePct: t.startPrice > 0 ? r(((price - t.startPrice) / t.startPrice) * 100, 2) : null,
    compounds: t.compounds, compoundedSol: r(t.compoundedSol),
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
