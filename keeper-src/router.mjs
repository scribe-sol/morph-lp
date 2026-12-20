// Multi-pool Router (roadmap phase 4): one Morph position spread across a coin's pools, weighted by where the
// 24h volume actually trades, so liquidity stops sitting where nobody trades.
// OFF unless settings "router": { "enabled": true }. When off the keeper does exactly what it did before.
// What it moves: only the main pool <-> the Backstop's 2% pool, through the Fee Ladder's own guarded path
// (keeper-src/entry.mjs). Every other pool of the coin is report-only: the keeper may not touch it.
// Phase 10 "Everywhere": the pool list can also hold the coin's Raydium CLMM and Orca Whirlpool coin/SOL pools (role
// "venue", read by readRouterVenues). Targets by volume share as for Meteora pools; a move between the main pool and a
// venue pool is planned by routerVenuePlan, priced (fees, tick-array rent the pool keeps) and runs only through the
// venue keeper's hook for a pool turned on in settings "venues"; without the hook it's report-only.
// Pure functions, plus readers that take their fetch from the caller. Tests: test/router.test.mjs, test/router-venues.test.mjs.
import { raydiumUrl, raydiumPools, orcaUrl, orcaPools } from "../netlify/lib/venues.mjs";
import { KEEPER_REMORPH_SOL } from "../netlify/lib/profit.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEAD = 0.01; // a pool with under 1% of the coin's volume counts as not trading
const MAX_EXTRA = 8;
// the Fee Ladder's default limits for the 2% pool (keeper-src/ladder.mjs ladderOpts): used when the caller passes none
const LADDER_LIMITS = { minShare: 0.05, maxShare: 0.5, seed: true };
// Venue pools: what one move into them costs. Tick-array rent (lamports) as netlify/lib/venue-raydium.mjs and
// venue-orca.mjs build it (not imported: those pull in the Raydium SDK; test/router-venues.test.mjs checks they match).
// The rent stays with the pool when the position closes, so it's a real cost; position rent mostly comes back (left out).
export const VENUE_COST = Object.freeze({
  "raydium-clmm": { label: "Raydium CLMM", tickArrayRentSol: 72_161_280 / 1e9 },
  orca: { label: "Orca Whirlpool", tickArrayRentSol: 1_920_960 / 1e9 },
});
const NEW_TICK_ARRAYS = 2; // shortcut: assumes a shape opens 2 new tick arrays; read the pool's tick arrays once the venue keeper exposes them
const PAYBACK_DAYS = 7; // a venue move only happens when the extra fees pay its cost back within a week
const LP_SHARE = 0.8; // Raydium and Orca keep a protocol cut of the fees their APIs report (about 16% and 13%): count 80%
const MAX_VENUE = 3; // venue pools read per venue (the deepest)

function num(v, d, lo, hi) { const n = Number(v); return v != null && v !== "" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; }
const r3 = (x) => Math.round(x * 1000) / 1000;
const pct1 = (x) => Math.round(x * 1000) / 10; // 0.1234 -> 12.3
const vol = (p) => (typeof p?.vol24Usd === "number" && Number.isFinite(p.vol24Usd) && p.vol24Usd >= 0 ? p.vol24Usd : null);
const val = (p) => { const v = Number(p?.valueSol); return Number.isFinite(v) && v > 0 ? v : 0; };
const short = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : String(a));

export function routerOpts(cfg) {
  const r = cfg?.router || {};
  const minShare = num(r.minShare, 0.05, 0, 0.3);
  return {
    enabled: r.enabled === true,
    everyMinutes: num(r.everyMinutes, 60, 15, 24 * 60),
    band: num(r.bandPct ?? r.band, 10, 1, 50) / 100, // only move when a pool is this many points off its target
    minShare,
    maxShare: Math.max(minShare, num(r.maxShare, 0.95, 0.3, 1)),
    maxMovePerStep: num(r.maxMovePerStep, 0.25, 0.02, 0.5), // share of the total value moved in one step, at most
    discover: r.discover !== false, // also look up the coin's other Meteora pools (read-only)
    pools: Array.isArray(r.pools) ? [...new Set(r.pools.filter((x) => typeof x === "string" && B58.test(x)))].slice(0, MAX_EXTRA) : [],
  };
}

/**
 * Target share of value per pool, proportional to 24h volume.
 * pools: [{ pool, role: "main"|"backstop"|"extra", vol24Usd, valueSol }]
 * Rules: a pool under 1% of the volume gets 0 (the main pool never does); every pool that gets a share gets at
 * least minShare and at most maxShare (the cap gives way only when no other pool is trading); shares sum to 1.
 * Missing volume on the main or Backstop pool → ok: false (nothing moves). Missing volume on another pool → it's
 * left out. Returns { ok, targets: [{ pool, role, volShare, target }], reasons }.
 */
export function routerTargets(pools, opts) {
  const o = opts || routerOpts({});
  const list = (Array.isArray(pools) ? pools : []).filter((p) => p && typeof p.pool === "string");
  const reasons = [];
  const rows = list.map((p) => ({ pool: p.pool, role: p.role || "extra", venue: p.venue, vol: vol(p), volShare: null, target: null }));
  const tag = (r) => (r.role === "venue" ? VENUE_COST[r.venue]?.label || "venue" : r.role);
  const fail = (why) => ({ ok: false, targets: rows.map(({ pool, role, volShare }) => ({ pool, role, volShare, target: null })), reasons: [why] });
  if (!rows.some((r) => r.role === "main")) return fail("No main pool to weigh against.");
  const core = rows.filter((r) => r.role === "main" || r.role === "backstop");
  if (core.some((r) => r.vol == null)) return fail("Couldn't read 24h volume for the main or Backstop pool, so nothing moves.");
  const known = rows.filter((r) => r.vol != null);
  const totalVol = known.reduce((t, r) => t + r.vol, 0);
  if (!(totalVol > 0)) return fail("No volume traded in the last 24h in any of this coin's pools, so nothing moves.");
  for (const r of known) r.volShare = r.vol / totalVol;
  for (const r of rows) if (r.vol == null) reasons.push(`Pool ${short(r.pool)}: no volume reading, left out.`);

  // who gets a share: the main pool always, any other pool only while it keeps trading
  const elig = known.filter((r) => r.role === "main" || r.volShare >= DEAD);
  for (const r of known) if (!elig.includes(r)) { r.target = 0; reasons.push(`Pool ${short(r.pool)} (${tag(r)}): ${pct1(r.volShare)}% of the volume, too little to hold liquidity. Target 0%.`); }
  const n = elig.length;
  const floor = Math.min(o.minShare, 1 / n);
  // pools with no volume of their own (only the main pool can be one) sit at the floor; the rest share what's left
  const fixed = elig.filter((r) => !(r.volShare > 0)), free = elig.filter((r) => r.volShare > 0);
  for (const r of fixed) r.target = floor;
  const rem = 1 - floor * fixed.length;
  if (free.length) {
    const cap = Math.max(o.maxShare, rem / free.length); // the cap gives way when there's nowhere else to put it
    const f = Math.min(floor, rem / free.length);
    const at = (lam) => free.reduce((t, r) => t + Math.min(cap, Math.max(f, lam * r.volShare)), 0);
    let lo = 0, hi = 1;
    while (at(hi) < rem && hi < 1e9) hi *= 2;
    for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (at(mid) < rem) lo = mid; else hi = mid; }
    for (const r of free) r.target = Math.min(cap, Math.max(f, hi * r.volShare));
  } else if (fixed.length) fixed[0].target += rem; // only the main pool is left: it takes everything
  const sum = elig.reduce((t, r) => t + r.target, 0);
  for (const r of elig) r.target = sum > 0 ? r.target / sum : 0;
  for (const r of elig) {
    const why = r.volShare < r.target - 0.0005 ? ` (raised to the ${pct1(floor)}% floor)` : r.volShare > r.target + 0.0005 && r.target >= o.maxShare - 0.0005 ? ` (held to the ${pct1(o.maxShare)}% cap)` : "";
    reasons.push(`Pool ${short(r.pool)} (${tag(r)}): ${pct1(r.volShare)}% of the volume. Target ${pct1(r.target)}%${why}.`);
  }
  return { ok: true, targets: rows.map(({ pool, role, volShare, target }) => ({ pool, role, volShare, target })), reasons };
}

/**
 * The single move to make now, or null. Only pools with canMove !== false take part; their targets are rescaled to
 * sum to 1 among themselves. Waits everyMinutes after lastAt, moves only when a pool is band points off its target,
 * at most maxMovePerStep of the movable total. Returns { from, to, share, fromShare, toShare, fromTarget, toTarget }.
 */
export function routerPlan(pools, targets, opts, lastAt, now = Date.now()) {
  const o = opts;
  if (!o?.enabled || !targets?.ok) return null;
  if (lastAt && now - lastAt < o.everyMinutes * 60_000) return null;
  const tOf = new Map((targets.targets || []).map((t) => [t.pool, t.target]));
  const mv = (Array.isArray(pools) ? pools : []).filter((p) => p && p.canMove !== false && typeof tOf.get(p.pool) === "number");
  if (mv.length < 2) return null;
  const total = mv.reduce((t, p) => t + val(p), 0), tSum = mv.reduce((t, p) => t + tOf.get(p.pool), 0);
  if (!(total > 0) || !(tSum > 0)) return null;
  const rows = mv.map((p, i) => { const share = val(p) / total, target = tOf.get(p.pool) / tSum; return { i, pool: p.pool, share, target, gap: target - share }; });
  // most over target gives, most under target takes (ties: the earlier pool in the list)
  const from = rows.reduce((a, b) => (b.gap < a.gap ? b : a)), to = rows.reduce((a, b) => (b.gap > a.gap ? b : a));
  if (from === to || Math.max(-from.gap, to.gap) < o.band) return null;
  const share = r3(Math.min(-from.gap, to.gap, o.maxMovePerStep, from.share));
  if (!(share > 0)) return null;
  return { from: from.pool, to: to.pool, share, fromShare: r3(from.share), toShare: r3(to.share), fromTarget: r3(from.target), toTarget: r3(to.target) };
}

/**
 * The Fee Ladder's own plan format, from the router: lets the keeper move main <-> 2% pool through the ladder's
 * proven path. vols: [{ pool, role, vol24Usd }] (the last reading); mainPool/bpPool addresses; values in SOL.
 * lim: the Fee Ladder's limits ({ minShare, maxShare, seed }, from ladderOpts): the 2% pool's target is held inside
 * [minShare, maxShare] like the ladder's own, and with seed false an empty 2% pool is never filled.
 * No volume on the main pool (0 or no reading) counts as no reading: nothing moves.
 * Returns { t, plan, targets }: t = { rung: "router", k: 1, target, volTarget } (null when there's no volume data;
 * volTarget is the share by volume before the limits), plan = { dir: "up"|"down"|null, share, target, hold, line }
 * like ladderPlan (hold 0.02–0.5 of the pool it comes from). targets = the router's own (unlimited) targets.
 */
export function routerLadder(vols, mainPool, bpPool, mainValue, bpValue, o, lastAt, now = Date.now(), lim = LADDER_LIMITS) {
  const m = Math.max(0, Number(mainValue) || 0), b = Math.max(0, Number(bpValue) || 0), total = m + b;
  const share = total > 0 ? b / total : 0;
  // venue rows (Raydium CLMM / Orca) stay out: the main/2% split weighs only Meteora pools, as before venues existed
  const pools = routerPools((Array.isArray(vols) ? vols : []).filter((v) => v?.role !== "venue"), mainPool, bpPool, m, b);
  const targets = routerTargets(pools, o);
  const row = (pool) => targets.targets.find((t) => t.pool === pool);
  const tm = row(mainPool)?.target, tb = bpPool && bpPool !== mainPool ? row(bpPool)?.target : null;
  const mainVol = vol(pools.find((x) => x.role === "main"));
  const lo = num(lim?.minShare, LADDER_LIMITS.minShare, 0, 1), hi = Math.max(lo, num(lim?.maxShare, LADDER_LIMITS.maxShare, 0, 1));
  const raw = targets.ok && mainVol != null && mainVol > 0 && typeof tm === "number" && typeof tb === "number" && tm + tb > 0 ? tb / (tm + tb) : null;
  const t = raw == null ? null : { rung: "router", k: 1, target: r3(Math.min(hi, Math.max(lo, raw))), volTarget: r3(raw) };
  const plan = { dir: null, share, target: t ? t.target : null, hold: 0 };
  if (!o?.enabled || !t || total <= 0 || m <= 0) return { t, plan, targets };
  if (b <= 0 && lim?.seed === false) return { t, plan, targets }; // the Fee Ladder doesn't seed an empty 2% pool
  // the move aims at the limited target: a 2-pool target set built from it (main gets the rest)
  const two = { ok: true, targets: [{ pool: mainPool, role: "main", target: 1 - t.target }, { pool: bpPool, role: "backstop", target: t.target }] };
  const p = routerPlan(pools.filter((x) => x.role !== "extra").map((x) => ({ ...x, canMove: true })), two, o, lastAt, now);
  if (!p) return { t, plan, targets };
  const vs = (pool) => pct1(row(pool)?.volShare || 0);
  if (p.to === bpPool) plan.dir = "up", plan.hold = r3(Math.min(0.5, (p.share * total) / m));
  else plan.dir = "down", plan.hold = r3(Math.min(0.5, (p.share * total) / b));
  if (!(plan.hold >= 0.02)) return { t, plan: { ...plan, dir: null, hold: 0 }, targets }; // too small to be worth the transactions
  const held = Math.abs(t.volTarget - t.target) >= 0.0005 ? `; ${pct1(t.volTarget)}% by volume, held to the Fee Ladder's ${t.target >= hi ? "cap" : "floor"}` : "";
  plan.line = `Multi-pool Router: the 2% pool has ${vs(bpPool)}% of this pair's volume and ${pct1(share)}% of the liquidity (target ${pct1(t.target)}%${held}). ` +
    (plan.dir === "up" ? `Moving ${pct1(plan.hold)}% of the main pool there...` : `Moving ${pct1(plan.hold)}% of it back to the main pool...`);
  return { t, plan, targets };
}

/** A hosted Router wallet (cfg.hosted.routerPools): how far the other pool's price is from the main pool's, in bins, when
 * that is over ROUTER_MAX_OFF (else 0). The keeper places that pool's bands by the main pool's bin numbers (same bin step)
 * but each band's SOL or coin side follows that pool's own price: with the two apart it would sell coin below the market
 * or buy above it, so it doesn't move there that round. Self-run keepers (no cfg.hosted.routerPools): always 0. */
export const ROUTER_MAX_OFF = 3;
export function routerAwayBins(cfg, otherActive, mainActive) {
  if (!cfg?.hosted?.routerPools?.length || !Number.isInteger(otherActive) || !Number.isInteger(mainActive)) return 0;
  const n = Math.abs(otherActive - mainActive);
  return n > ROUTER_MAX_OFF ? n : 0;
}

/** Pool rows for the router from the last volume reading and what Morph holds now (extras: Morph holds nothing).
 * Venue rows (role "venue", from readRouterVenues) hold venueValue(pool) SOL (the venue keeper's reading; 0 without it).
 * Fee and TVL readings (tvlUsd, fees24hUsd, feePct) ride along where the reading has them: only routerVenuePlan uses them. */
export function routerPools(vols, mainPool, bpPool, mainValue, bpValue, venueValue = null) {
  const byPool = new Map((Array.isArray(vols) ? vols : []).filter((v) => v && typeof v.pool === "string").map((v) => [v.pool, v]));
  const vv = (p) => { const x = byPool.get(p)?.vol24Usd; return typeof x === "number" && Number.isFinite(x) ? x : null; };
  const out = [{ pool: mainPool, role: "main", vol24Usd: vv(mainPool), valueSol: Math.max(0, Number(mainValue) || 0), ...fy(byPool.get(mainPool)) }];
  if (bpPool && bpPool !== mainPool) out.push({ pool: bpPool, role: "backstop", vol24Usd: vv(bpPool), valueSol: Math.max(0, Number(bpValue) || 0), ...fy(byPool.get(bpPool)) });
  for (const v of byPool.values()) {
    if (v.pool === mainPool || v.pool === bpPool) continue;
    if (v.role === "venue" && VENUE_COST[v.venue] && B58.test(v.pool)) {
      let held = 0; try { held = Math.max(0, Number(venueValue?.(v.pool)) || 0); } catch { held = 0; }
      out.push({ pool: v.pool, role: "venue", venue: v.venue, vol24Usd: vv(v.pool), valueSol: held, name: v.name, ...fy(v) });
    } else out.push({ pool: v.pool, role: "extra", vol24Usd: vv(v.pool), valueSol: 0, name: v.name });
  }
  return out;
}
// fee / TVL readings, only the ones that are real numbers
const fy = (v) => Object.fromEntries(["tvlUsd", "fees24hUsd", "feePct"].filter((k) => typeof v?.[k] === "number" && Number.isFinite(v[k]) && v[k] >= 0).map((k) => [k, v[k]]));

/**
 * What the public report carries. pools from routerPools, targets from routerTargets.
 * { at, everyMinutes, moves: "main+backstop"|"report-only", pools: [{ pool, role, name, vol24Usd, volSharePct, ourSharePct, targetPct }],
 *   idle: [lines], reasons, readAt, why }
 */
export function routerReport(pools, targets, o, extra = {}) {
  const list = Array.isArray(pools) ? pools : [];
  const total = list.reduce((t, p) => t + val(p), 0);
  const tOf = new Map((targets?.targets || []).map((t) => [t.pool, t]));
  // with venue pools in the list every row also carries its value in SOL, and venue rows their venue's name
  const venues = list.some((p) => p.role === "venue");
  const rows = list.map((p) => {
    const t = tOf.get(p.pool);
    return { pool: p.pool, role: p.role, name: p.name ? String(p.name).slice(0, 40) : undefined, vol24Usd: vol(p) == null ? null : Math.round(vol(p)),
      volSharePct: t?.volShare == null ? null : pct1(t.volShare), ourSharePct: total > 0 ? pct1(val(p) / total) : 0,
      targetPct: t?.target == null ? null : pct1(t.target),
      ...(venues ? { valueSol: r3(val(p)), ...(p.role === "venue" ? { venue: VENUE_COST[p.venue]?.label || "Other" } : {}) } : {}) };
  });
  const vp = extra.venuePlan;
  return {
    at: extra.at || null, readAt: extra.readAt || null, everyMinutes: o?.everyMinutes ?? null,
    moves: list.some((p) => p.role === "backstop") ? "main+backstop" : "report-only",
    pools: rows.slice(0, 12), idle: routerIdle(pools, targets).slice(0, 8),
    reasons: (targets?.reasons || []).slice(0, 12).map((s) => String(s).slice(0, 240)),
    why: extra.why ? String(extra.why).slice(0, 200) : null,
    ...(venues ? { venue: vp ? { move: { from: vp.from, to: vp.to, valueSol: vp.valueSol, costSol: vp.costSol, gainSolDay: vp.gainSolDay, pays: vp.pays, live: vp.live }, line: vp.line.slice(0, 400) }
      : { move: null, line: `No move between venues now: each is inside its ${pct1(o?.band ?? 0)}-point band, or the last move was under ${o?.everyMinutes ?? "?"} min ago.` } } : {}),
  };
}

/**
 * The venue keeper's hook (the Raydium CLMM / Orca keeper, settings "venues": [{ pool, enabled }]); the Router never
 * builds or signs anything on those venues itself:
 *   valueSol(pool) → number   what Morph holds in that venue pool now, in SOL (sync, its last reading; 0 if none)
 *   move(pool, valueSol) → Promise<{ ok: boolean, movedSol?: number, why?: string }>
 *     valueSol > 0: take that much value (in SOL) out of the main pool and put it into the venue pool;
 *     valueSol < 0: take |valueSol| out of the venue pool and back into the main pool.
 *     The hook re-checks everything itself (pool on Solana, the owner's switch, its own guards) and may refuse.
 * routerLive(cfg, hook) → (pool) => bool (with .hook true when the hook is there): a venue pool takes part in real moves
 * only with the hook present and the pool listed in settings "venues" with enabled: true.
 */
export function routerLive(cfg, hook) {
  if (!hook || typeof hook.move !== "function") return () => false;
  const on = new Set((Array.isArray(cfg?.venues) ? cfg.venues : []).filter((v) => v && v.enabled === true && typeof v.pool === "string" && B58.test(v.pool)).map((v) => v.pool));
  return Object.assign((pool) => on.has(pool), { hook: true });
}

// a pool's fee yield per day (LPs' 24h fees ÷ TVL), or null when it can't be read
function yieldOf(p) {
  const tvl = p?.tvlUsd, v = vol(p);
  let fees = typeof p?.fees24hUsd === "number" ? p.fees24hUsd : v > 0 && p?.feePct > 0 ? (v * p.feePct) / 100 : null;
  if (!(tvl > 0) || fees == null || !Number.isFinite(fees)) return null;
  if (p.role === "venue") fees *= LP_SHARE;
  return fees / tvl;
}
const nameOf = (p) => (p.role === "main" ? "the main pool" : `${VENUE_COST[p.venue]?.label || "venue"} pool ${short(p.pool)}`);
const sol3 = (x) => `${(Math.round(x * 1000) / 1000).toFixed(3)} SOL`;

/**
 * The one move between the main pool and the venue pools to make now, priced, or null (no venue pools, router off, no
 * targets, band / cool-down not met: routerPlan's own rules on the same targets). Only the main pool and venue pools
 * take part (the 2% pool stays with the Fee Ladder's path); when any venue pool is live, only live ones do.
 * Cost: 2 keeper transactions, plus tick-array rent (the pool keeps it) when the move goes into a venue pool, plus a swap
 * of half the moved value at the receiving pool's fee (1% when unknown). Gain: the moved value × (receiving pool's fee
 * yield − giving pool's). It pays when gain × PAYBACK_DAYS ≥ cost; no fee or TVL reading for either side → it holds.
 * Returns { from, to, valueSol, share, costSol, cost: { txSol, rentSol, swapSol }, gainSolDay, pays, live, line }.
 * live: pays, one side is the main pool and the venue side is live(pool): only then may the keeper call the hook.
 */
export function routerVenuePlan(pools, targets, o, lastAt, now = Date.now(), live = () => false) {
  const list = (Array.isArray(pools) ? pools : []).filter((p) => p && typeof p.pool === "string");
  const vens = list.filter((p) => p.role === "venue");
  if (!vens.length || !o?.enabled || !targets?.ok) return null;
  const anyLive = vens.some((p) => live(p.pool));
  const mv = list.filter((p) => p.role === "main" || p.role === "venue").map((p) => ({ ...p, canMove: p.role === "main" || !anyLive || live(p.pool) }));
  const plan = routerPlan(mv, targets, o, lastAt, now);
  if (!plan) return null;
  const total = mv.filter((p) => p.canMove).reduce((t, p) => t + val(p), 0);
  const from = mv.find((p) => p.pool === plan.from), to = mv.find((p) => p.pool === plan.to);
  const valueSol = Math.round(plan.share * total * 1e6) / 1e6;
  const fee = to.feePct > 0 && to.feePct < 50 ? to.feePct / 100 : 0.01;
  const cost = { txSol: 2 * KEEPER_REMORPH_SOL, rentSol: to.role === "venue" ? NEW_TICK_ARRAYS * VENUE_COST[to.venue].tickArrayRentSol : 0, swapSol: valueSol * 0.5 * fee };
  const costSol = Math.round((cost.txSol + cost.rentSol + cost.swapSol) * 1e6) / 1e6;
  // shortcut: average fee yield, ignoring that Morph's own value dilutes a small pool's yield and the swap's price impact;
  // price both (needs SOL/USD and the pool's depth) before the venue keeper's hook goes live
  const yF = yieldOf(from), yT = yieldOf(to);
  const gainSolDay = yF == null || yT == null ? null : Math.round(valueSol * (yT - yF) * 1e6) / 1e6;
  const pays = gainSolDay != null && gainSolDay > 0 && gainSolDay * PAYBACK_DAYS >= costSol;
  const venue = from.role === "venue" ? from : to;
  const viaMain = from.role === "main" || to.role === "main";
  const isLive = pays && viaMain && live(venue.pool);
  const tv = targets.targets.find((t) => t.pool === to.pool);
  const what = `${sol3(valueSol)} from ${nameOf(from)} to ${nameOf(to)} (it has ${pct1(tv?.volShare || 0)}% of the coin's volume; Morph ${pct1(plan.toShare)}%, target ${pct1(plan.toTarget)}% of the value that can move)`;
  const costTxt = `about ${sol3(costSol)}${cost.rentSol ? ` (${sol3(cost.rentSol)} of it tick-array rent the pool keeps)` : ""}`;
  let line;
  if (gainSolDay == null) line = `Router: holding. Moving ${what} can't be priced: no fee or TVL reading for one of the pools.`;
  else if (!pays) line = `Router: holding. Moving ${what} would cost ${costTxt} and earn about ${sol3(Math.max(0, gainSolDay))} a day more, so it wouldn't pay back within ${PAYBACK_DAYS} days.`;
  else {
    const back = `Cost ${costTxt}; it should earn about ${sol3(gainSolDay)} a day more, paying back in about ${Math.max(1, Math.ceil(costSol / gainSolDay))} days.`;
    const label = VENUE_COST[venue.venue].label;
    const why = !viaMain ? "a move between two venues goes through the main pool, which the keeper doesn't do on its own"
      : live.hook ? `${label} moves are off for this pool (turn it on in settings "venues")` : `the keeper can't move liquidity on ${label} yet`;
    line = isLive ? `Router: moving ${what}. ${back}` : `Router: would move ${what}. ${back} Report only: ${why}.`;
  }
  return { from: from.pool, to: to.pool, valueSol, share: plan.share, costSol, cost: { txSol: r6(cost.txSol), rentSol: r6(cost.rentSol), swapSol: r6(cost.swapSol) }, gainSolDay, pays, live: isLive, line };
}
const r6 = (x) => Math.round(x * 1e6) / 1e6;

/** "x% of this coin's volume trades in pool Y where Morph holds 0%" for pools the keeper can't move into. */
export function routerIdle(pools, targets) {
  const tOf = new Map((targets?.targets || []).map((t) => [t.pool, t]));
  return (Array.isArray(pools) ? pools : [])
    .filter((p) => p.role === "extra" && val(p) === 0 && (tOf.get(p.pool)?.volShare || 0) >= 0.05)
    .sort((a, b) => tOf.get(b.pool).volShare - tOf.get(a.pool).volShare)
    .map((p) => `${pct1(tOf.get(p.pool).volShare)}% of this coin's volume trades in pool ${p.name ? `${p.name} ` : ""}${short(p.pool)} where Morph holds 0% (report only: the keeper doesn't move liquidity there).`);
}

/** Coin pools from Meteora's pool list ({ data: [...] } or [...]): any pool with the coin on one side, with its 24h volume. */
export function routerPoolsFromList(j, coin) {
  const data = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
  const out = [];
  for (const p of data) {
    if (!p || typeof p.address !== "string" || !B58.test(p.address)) continue;
    if (p.token_x?.address !== coin && p.token_y?.address !== coin) continue;
    const v = Number(p.volume?.["24h"]);
    out.push({ pool: p.address, vol24Usd: Number.isFinite(v) && v >= 0 ? v : null, name: typeof p.name === "string" ? p.name : undefined });
  }
  return out;
}

/**
 * Read 24h volume for the main pool, the Backstop pool, the user's listed pools and (discover on) the coin's other
 * Meteora pools. Read-only; never throws for one pool: a pool it can't read comes back with vol24Usd null.
 * Returns [{ pool, role, vol24Usd, name? }].
 */
export async function readRouterVolumes({ main, backstop, coin, o, fetchFn = fetch, base = "https://dlmm.datapi.meteora.ag" }) {
  const get = async (url) => { try { const r = await fetchFn(url); if (r && r.ok === false) return null; return await r.json(); } catch { return null; } };
  const one = async (pool) => { const j = await get(`${base}/pools/${pool}`); const v = Number(j?.volume?.["24h"]); return { j, v: j && Number.isFinite(v) && v >= 0 ? v : null }; };
  const out = [];
  const m = await one(main);
  out.push({ pool: main, role: "main", vol24Usd: m.v, ...meteoraFees(m.j) });
  if (backstop && backstop !== main) { const b = await one(backstop); out.push({ pool: backstop, role: "backstop", vol24Usd: b.v, ...meteoraFees(b.j) }); }
  const seen = new Set(out.map((x) => x.pool));
  for (const p of o?.pools || []) {
    if (seen.has(p) || out.length >= MAX_EXTRA + 2) continue;
    seen.add(p);
    const x = await one(p);
    // a listed pool counts only if it really is this coin's pool
    if (x.j && coin && x.j.token_x?.address !== coin && x.j.token_y?.address !== coin) continue;
    out.push({ pool: p, role: "extra", vol24Usd: x.v, name: typeof x.j?.name === "string" ? x.j.name : undefined });
  }
  if (o?.discover !== false && coin && coin !== SOL) {
    const list = routerPoolsFromList(await get(`${base}/pools?query=${coin}&sort_by=tvl:desc&page_size=10`), coin);
    for (const p of list) { if (seen.has(p.pool) || out.length >= MAX_EXTRA + 2) continue; seen.add(p.pool); out.push({ ...p, role: "extra" }); }
  }
  return out;
}

// Meteora's TVL, LPs' 24h fees (minus the protocol's cut, as netlify/lib/discover.mjs) and base fee, where they are real numbers
function meteoraFees(j) {
  const n = (x) => { const v = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(v) && v >= 0 ? v : null; };
  let fees = n(j?.fees?.["24h"]);
  const proto = n(j?.protocol_fees?.["24h"]);
  if (fees != null && proto != null && proto > 0 && proto < fees) fees -= proto;
  return fy({ tvlUsd: n(j?.tvl), fees24hUsd: fees, feePct: n(j?.pool_config?.base_fee_pct) });
}

/**
 * The coin's Raydium CLMM and Orca Whirlpool coin/SOL pools (the deepest MAX_VENUE of each), from the same public APIs
 * and parsers as /api/venues (netlify/lib/venues.mjs). Read-only; never throws: a venue that doesn't answer adds nothing.
 * A pool's volume counts only when the API gave a real number for it (else vol24Usd null: left out of the targets).
 * shortcut: pools come from the venues' APIs and aren't checked on Solana here (the Raydium rows' programId is checked);
 * the venue keeper reads each pool on-chain before any move. Check owners like netlify/lib/venues-read.mjs if the Router
 * ever moves without it.
 * Returns [{ pool, role: "venue", venue: "raydium-clmm"|"orca", vol24Usd, tvlUsd?, fees24hUsd?, feePct? }].
 */
export async function readRouterVenues({ coin, fetchFn = fetch }) {
  if (typeof coin !== "string" || !B58.test(coin) || coin === SOL) return [];
  // 8 s each, read side by side: a slow or hung venue API costs the keeper's round at most that, then adds nothing
  const get = async (url) => { try { const r = await fetchFn(url, { signal: AbortSignal.timeout(8_000) }); if (!r || r.ok === false) return null; return await r.json(); } catch { return null; } };
  const [ray, orca] = await Promise.all([get(raydiumUrl(coin)), get(orcaUrl(coin))]);
  const realNum = (x) => (typeof x === "number" || (typeof x === "string" && x.trim() !== "")) && Number.isFinite(Number(x)) && Number(x) >= 0;
  const rawRows = (a) => { const page = a?.data && typeof a.data === "object" && !Array.isArray(a.data) ? a.data : a; return Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : []; };
  const rayRaw = new Map(rawRows(ray).filter((r) => r && typeof r === "object").map((r) => [r.id, r]));
  const orcaRaw = new Map(rawRows(orca).filter((r) => r && typeof r === "object").map((r) => [r.address, r]));
  const row = (p, hasVol) => ({ pool: p.pool, role: "venue", venue: p.venue, vol24Usd: hasVol ? p.volume24hUsd : null,
    ...fy({ tvlUsd: p.tvlUsd > 0 ? p.tvlUsd : null, fees24hUsd: p.fees24hUsd, feePct: p.feePct }) });
  const out = [];
  for (const p of (ray ? raydiumPools(coin, ray) : []).filter((p) => p.venue === "raydium-clmm").slice(0, MAX_VENUE)) out.push(row(p, realNum(rayRaw.get(p.pool)?.day?.volume)));
  for (const p of (orca ? orcaPools(coin, orca) : []).slice(0, MAX_VENUE)) { const r = orcaRaw.get(p.pool); out.push(row(p, realNum(r?.stats?.["24h"]?.volume ?? r?.volume24hUsdc))); }
  return out;
}
