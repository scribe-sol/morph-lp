// Pool economics in the keeper: every few hours (settings "economicsEveryHours", default 6) the keeper re-reads
// "will this pool pay a position this size, what position type fits, and how wide?" (netlify/lib/economics.mjs,
// the same model the website shows) and applies the answer to its next natural re-morph:
//   - widthFactor   scales the shape it deploys (clamped to the shape limits, changed only on a >10% move)
//   - sol-bid-ask   no market-maker coin top-ups: only the SOL side grows; coin already in the position stays put
//   - sit-out       logged as a warning, idle-SOL sweeps into the pool pause. Never withdraws by itself.
// It never adds a transaction of its own and never forces a re-morph: it only changes the amounts and ranges of the
// moves the keeper already makes. Off with "economics": { "enabled": false }.
// The decision logic is pure and unit-tested in test/keeper-economics.test.mjs.
import { readStats } from "./autotune.mjs";
import { scaleLegs } from "./memory.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const MIN_WF = 0.5, MAX_WF = 2, HYSTERESIS = 0.1;
// shape limits: one Meteora position per leg (69 bins), the Swarm's widest half-width (120 bins, well inside the
// 200-bin offsets /api/rebalance accepts even after Launch Armor widens it), and a few bins either side of price
const MAX_LEG_BINS = 69, MAX_OFFSET = 120, MIN_HALF = 5;

const fix2 = (x) => { const s = (Math.round(x * 100) / 100).toFixed(2); return s === "-0.00" ? "0.00" : s; };
const xs = (x) => `${fix2(x)}x`;
const fin = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);

export function econOpts(cfg) {
  const e = cfg?.economics || {};
  const h = Number(cfg?.economicsEveryHours ?? e.everyHours);
  return { enabled: e.enabled !== false, everyHours: Number.isFinite(h) && h > 0 ? Math.min(48, Math.max(1, h)) : 6 };
}

/**
 * poolEconomics input from what the keeper reads: Meteora's pool info (/pools/<pool>), its hourly candles (oldest
 * first), the keeper's position summary (/api/positions) and price (token Y per token X).
 */
export function econInputs({ info, candles, summary, price, now = Date.now() }) {
  const sx = info?.token_x?.address === SOL, sy = info?.token_y?.address === SOL;
  const solUsd = Number(sx ? info?.token_x?.price : sy ? info?.token_y?.price : NaN);
  // hourly closes as the coin's price (candles are Y per X: when SOL is X the coin's price is the inverse)
  const hourly = (Array.isArray(candles) ? candles : []).filter((d) => Number(d?.close) > 0)
    .sort((a, b) => a.timestamp - b.timestamp).map((d) => (sx ? 1 / Number(d.close) : Number(d.close)));
  const st = readStats({ hourly });
  const ch6 = hourly.length >= 7 ? (hourly[hourly.length - 1] / hourly[hourly.length - 7] - 1) * 100 : null;
  // the keeper's own position in SOL (liquidity + unclaimed fees)
  let solIn = null;
  const px = Number(price);
  if (summary && px > 0) {
    const x = (Number(summary.amountX) || 0) + (Number(summary.feeX) || 0), y = (Number(summary.amountY) || 0) + (Number(summary.feeY) || 0);
    solIn = sx ? x + y / px : y + x * px;
  }
  const width = Number.isInteger(summary?.lowerBinId) && Number.isInteger(summary?.upperBinId) ? summary.upperBinId - summary.lowerBinId + 1
    : Number(summary?.halfWidth) > 0 ? 2 * summary.halfWidth + 1 : null;
  const created = Number(info?.created_at);
  return {
    vol24Usd: Number(info?.volume?.["24h"]), poolLiqUsd: Number(info?.tvl), feePct: Number(info?.pool_config?.base_fee_pct),
    solIn, solUsd: Number.isFinite(solUsd) ? solUsd : null,
    hourlyVolPct: st.hourlyVolPct, change24Pct: st.change24Pct, change6Pct: ch6,
    widthBins: width, binStepBps: Number(info?.pool_config?.bin_step),
    ageHours: created > 0 ? (now - created) / 3_600_000 : null,
  };
}

const VERDICT = { pays: "this pool pays", thin: "this pool pays thinly", "no-fees": "this pool isn't paying" };
const SIT_WHY = { dead: "dead pool, hardly any trading", dump: "price is dumping" };

/**
 * What the keeper does with a fresh poolEconomics() result.
 * prev: the last decision ({ widthFactor, positionType }) or null. locked: settings keys the user locked
 * ("widthFactor", "positionType"). Returns { widthFactor, positionType, solOnly, sitOut, verdict, netDayPct, regime,
 * changed, log }: widthFactor is what the next re-morph multiplies the shape by.
 */
export function econDecision(prev, econ, { locked } = {}) {
  const lk = locked instanceof Set ? locked : new Set(Array.isArray(locked) ? locked : []);
  const was = { widthFactor: fin(prev?.widthFactor) ?? 1, positionType: prev?.positionType || "default" };
  const known = ["sol-bid-ask", "two-sided-narrow", "sit-out", "default"];
  const positionType = lk.has("positionType") || !known.includes(econ?.positionType) ? "default" : econ.positionType;
  const sitOut = positionType === "sit-out", solOnly = positionType === "sol-bid-ask";
  const want = Math.min(MAX_WF, Math.max(MIN_WF, fin(econ?.widthFactor) ?? 1));
  let widthFactor = was.widthFactor;
  if (lk.has("widthFactor")) widthFactor = 1;
  // sitting out: the width doesn't matter, so it isn't touched (no flapping on the way in and out)
  else if (!sitOut && Math.abs(want / was.widthFactor - 1) > HYSTERESIS) widthFactor = want;
  widthFactor = Math.round(widthFactor * 100) / 100;

  const net = fin(econ?.netDayPct);
  const perDay = net == null ? "% per day unknown (not enough data)" : `about ${fix2(net)}% a day net of impermanent loss`;
  const changes = [];
  if (widthFactor !== was.widthFactor) changes.push(`next shape ${xs(widthFactor)} the usual width (was ${xs(was.widthFactor)})`);
  if (solOnly && was.positionType !== "sol-bid-ask") changes.push("next re-morph grows the SOL side only, no coin top-ups (coin already in the position stays)");
  if (!solOnly && was.positionType === "sol-bid-ask") changes.push("back to a two-sided shape");
  if (sitOut && was.positionType !== "sit-out") changes.push("idle SOL top-ups paused");
  if (!sitOut && was.positionType === "sit-out") changes.push("idle SOL top-ups back on");
  if (positionType === "two-sided-narrow" && was.positionType !== "two-sided-narrow") changes.push("two-sided around price");
  const what = changes.length ? `Changed: ${changes.join("; ")}.` : "Nothing changed.";
  const log = sitOut
    ? `Pool economics: this pool isn't paying right now (${SIT_WHY[econ?.regime] || "no fees to earn"}, ${perDay}). Consider withdrawing. The keeper won't withdraw on its own. ${what}`
    : `Pool economics: ${VERDICT[econ?.verdict] || "no clear verdict"} (${perDay}${econ?.regime && econ.regime !== "unknown" ? `, ${econ.regime}` : ""}). ${what}`;
  return { widthFactor, positionType, solOnly, sitOut, verdict: econ?.verdict || null, netDayPct: net, regime: econ?.regime || null, changed: changes.length > 0, log };
}

/** A decision still in force: fresh enough (at most 3 re-reads or 24h old) and economics switched on. */
export function econActive(e, opt, now = Date.now()) {
  if (!opt?.enabled || !e?.at) return null;
  return now - e.at <= Math.max(24, 3 * opt.everyHours) * 3_600_000 ? e : null;
}

/**
 * Scale a shape's legs by widthFactor k, clamped so every leg stays one position (69 bins), the shape stays within
 * 120 bins of price (it never shrinks a wider one) and at least 5 bins either side, and no leg disappears.
 * Returns { legs, k } with the k really used (1 = unchanged).
 */
export function econWidthLegs(legs, k) {
  if (!Array.isArray(legs) || !legs.length || !(k > 0) || Math.abs(k - 1) < 0.01) return { legs, k: 1 };
  const widest = Math.max(...legs.map((l) => l.toOffset - l.fromOffset + 1));
  const reach = Math.max(1, ...legs.map((l) => Math.max(Math.abs(l.fromOffset), Math.abs(l.toOffset))));
  const hi = Math.max(1, Math.min(MAX_LEG_BINS / widest, MAX_OFFSET / reach)), lo = Math.min(1, MIN_HALF / reach);
  let kk = Math.min(hi, Math.max(lo, k));
  // a leg that rounds away would drop its share: step back toward 1 until every leg survives
  for (let i = 0; i < 40 && Math.abs(kk - 1) >= 0.01; i++) {
    const out = scaleLegs(legs, kk);
    if (out.length === legs.length && out.every((l) => l.toOffset >= l.fromOffset && l.toOffset - l.fromOffset < 70)) return { legs: out, k: Math.round(kk * 100) / 100 };
    kk = kk > 1 ? Math.max(1, kk - 0.05) : Math.min(1, kk + 0.05);
  }
  return { legs, k: 1 };
}

/** What the dashboard report carries. */
export function econReport(e) {
  if (!e) return null;
  return { at: e.at || null, verdict: e.verdict || null, regime: e.regime || null, netDayPct: fin(e.netDayPct), positionType: e.positionType || "default",
    widthFactor: fin(e.widthFactor) ?? 1, sitOut: !!e.sitOut, solOnly: !!e.solOnly, line: e.log ? String(e.log).slice(0, 300) : null,
    reasons: Array.isArray(e.reasons) ? e.reasons.slice(0, 8).map((s) => String(s).slice(0, 240)) : [],
    failedAt: e.failedAt || null, why: e.failedAt && (!e.at || e.failedAt > e.at) ? String(e.why || "").slice(0, 200) : null };
}
