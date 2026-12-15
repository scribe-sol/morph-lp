// Regime: what the market is doing right now, read from the pool's own 5-minute candles. When it changes
// (say from chop to a pump), the Swarm doesn't wait for the hour to end: it evolves early, so the shape
// adapts to the new conditions instead of re-centring the old one.
//   pump / dump   big move in one direction over the last hour
//   trend up/down steady move in one direction
//   chop          price going back and forth
//   quiet         very little trading

export function regimeOpts(cfg) {
  const r = cfg?.regime || {};
  return { enabled: r.enabled !== false, everyMin: 5, confirm: 2, minGenMinutes: Math.max(10, Number(r.minGenerationMinutes) || 15) };
}

/** candles: [{ close, volume }] oldest first, 5-minute bars, ideally 24 (2 hours). */
export function readRegime(candles) {
  const c = (candles || []).filter((x) => Number(x.close) > 0);
  if (c.length < 8) return null;
  const last = c.slice(-12), prev = c.slice(-24, -12);
  const moves = [];
  for (let i = 1; i < last.length; i++) moves.push(Math.log(last[i].close / last[i - 1].close));
  const net = Math.log(last[last.length - 1].close / last[0].close);
  const path = moves.reduce((t, m) => t + Math.abs(m), 0);
  const efficiency = path > 0 ? Math.abs(net) / path : 0; // 1 = straight line, 0 = all back and forth
  const mean = moves.reduce((t, m) => t + m, 0) / (moves.length || 1);
  const vol = Math.sqrt(moves.reduce((t, m) => t + (m - mean) ** 2, 0) / (moves.length || 1)); // per 5 min
  const volNow = last.reduce((t, x) => t + (Number(x.volume) || 0), 0);
  const volBefore = prev.reduce((t, x) => t + (Number(x.volume) || 0), 0);
  const volumeRatio = volBefore > 0 ? volNow / volBefore : volNow > 0 ? 2 : 0;
  const movePct = (Math.exp(net) - 1) * 100;
  let name;
  if (volNow === 0 || (volBefore > 0 && volumeRatio < 0.25)) name = "quiet";
  else if (movePct >= 15 && efficiency >= 0.35) name = "pump";
  else if (movePct <= -15 && efficiency >= 0.35) name = "dump";
  else if (movePct >= 4 && efficiency >= 0.4) name = "trend up";
  else if (movePct <= -4 && efficiency >= 0.4) name = "trend down";
  else name = "chop";
  const r2 = (x) => Math.round(x * 100) / 100;
  return { name, movePct: r2(movePct), efficiency: r2(efficiency), volPct: r2(vol * 100), volumeRatio: r2(volumeRatio) };
}

/**
 * Track the regime over checks. A new regime only counts after `confirm` reads in a row, so one odd candle
 * doesn't shake the Swarm. Returns { r: new state, changed: { from, to } | null }.
 */
export function tickRegime(st, read, o, now = Date.now()) {
  const s = { name: st?.name || null, since: st?.since || null, pending: st?.pending || null, count: st?.count || 0, last: st?.last || null, at: now, changes: st?.changes || [] };
  if (!read) return { r: s, changed: null };
  s.last = read;
  if (!s.name) return { r: { ...s, name: read.name, since: now, pending: null, count: 0 }, changed: null };
  if (read.name === s.name) return { r: { ...s, pending: null, count: 0 }, changed: null };
  const count = s.pending === read.name ? s.count + 1 : 1;
  if (count < o.confirm) return { r: { ...s, pending: read.name, count }, changed: null };
  const changed = { from: s.name, to: read.name, at: now };
  return { r: { ...s, name: read.name, since: now, pending: null, count: 0, changes: [...s.changes, changed].slice(-12) }, changed };
}

export function regimeReport(st) {
  if (!st?.name) return null;
  return { name: st.name, since: st.since, last: st.last, changes: (st.changes || []).slice(-6) };
}
