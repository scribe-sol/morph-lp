// Quiet mode: when trading volume falls well below normal, the keeper pulls the Scalper (and a little of the Flank)
// in tight around price, so the few trades that do happen meet deeper liquidity and the shape keeps earning.
// When volume comes back, the next check switches back to the full Swarm shape.

export const QUIET_DEFAULTS = {
  enabled: true,
  enterPct: 0.4,          // quiet when the last hour's volume is under 40% of a normal hour (median of the last 24h)
  exitPct: 0.7,           // back to normal once it is over 70%
  scalperK: 0.6,          // Scalper width × 0.6 while quiet (same liquidity in fewer bins = deeper)
  flankK: 0.8,            // Flank width × 0.8
  minScalper: 6,          // never tighter than 6 bins either side
  minMinutesBetween: 30,  // at most one switch per 30 minutes
  checkMinutes: 10,       // read volume every 10 minutes
  minHours: 6,            // need at least 6 full hours of history to judge
};

export const quietOpts = (cfg) => ({ ...QUIET_DEFAULTS, ...(cfg?.quiet || {}) });

/** Last hour's volume (from 5-minute candles) and a normal hour (median of the last 24 full hours). Meteora reports USD. */
export async function readVolume(pool, base = "https://dlmm.datapi.meteora.ag", fetchFn = fetch, nowMs = Date.now()) {
  const now = Math.floor(nowMs / 1000);
  const get = async (tf, from) => {
    const r = await fetchFn(`${base}/pools/${pool}/ohlcv?timeframe=${tf}&start_time=${from}&end_time=${now}`);
    if (!r.ok) throw new Error(`volume feed ${r.status}`);
    return (await r.json()).data || [];
  };
  const [hours, mins] = await Promise.all([get("1h", now - 25 * 3600), get("5m", now - 3600)]);
  const full = hours.filter((d) => d.timestamp + 3600 <= now).slice(-24).map((d) => Number(d.volume) || 0);
  const lastHour = mins.filter((d) => d.timestamp >= now - 3600).reduce((t, d) => t + (Number(d.volume) || 0), 0);
  const sorted = [...full].sort((a, b) => a - b);
  const normal = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : 0;
  return { lastHour, normal, hours: full.length };
}

/** Decide quiet on/off with hysteresis and a minimum time between switches. Returns the new quiet state. */
export function judgeQuiet(prev, vol, opt, now = Date.now()) {
  const q = { on: false, since: 0, lastSwitch: 0, ...(prev || {}) };
  const out = { ...q, checkedAt: now, lastHour: Math.round(vol.lastHour), normal: Math.round(vol.normal), hours: vol.hours };
  if (!(vol.normal > 0) || vol.hours < opt.minHours) return { ...out, ratio: null, why: "not enough volume history yet" };
  const ratio = vol.lastHour / vol.normal;
  out.ratio = Math.round(ratio * 100) / 100;
  let on = q.on;
  if (!q.on && ratio < opt.enterPct) on = true;
  else if (q.on && ratio > opt.exitPct) on = false;
  if (on !== q.on && now - (q.lastSwitch || 0) < opt.minMinutesBetween * 60_000) return { ...out, why: "holding: switched less than " + opt.minMinutesBetween + " min ago" };
  if (on !== q.on) { out.on = on; out.lastSwitch = now; out.since = on ? now : 0; }
  out.why = `last hour ${Math.round(ratio * 100)}% of a normal hour`;
  return out;
}

/** The Swarm's widths, tightened for quiet mode. */
export function quietWidths(w, opt) {
  return { ...w, scalper: Math.max(opt.minScalper, Math.round(w.scalper * opt.scalperK)), flank: Math.max(2, Math.round(w.flank * opt.flankK)) };
}

/** For the public report. */
export function quietReport(q, liveWidths) {
  if (!q) return null;
  return { on: !!q.on, since: q.since || null, ratio: q.ratio ?? null, lastHour: q.lastHour ?? null, normal: q.normal ?? null, checkedAt: q.checkedAt || null, why: q.why || null, widths: q.on ? liveWidths || null : null };
}
