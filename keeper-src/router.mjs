// Multi-pool Router (roadmap phase 4): one Morph position spread across a coin's pools, weighted by where the
// 24h volume actually trades, so liquidity stops sitting where nobody trades.
// OFF unless settings "router": { "enabled": true }. When off the keeper does exactly what it did before.
// What it moves: only the main pool <-> the Backstop's 2% pool, through the Fee Ladder's own guarded path
// (keeper-src/entry.mjs). Every other pool of the coin is report-only: the keeper may not touch it.
// Pure functions, plus one reader that takes its fetch from the caller. Tests: test/router.test.mjs.

const SOL = "So11111111111111111111111111111111111111112";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEAD = 0.01; // a pool with under 1% of the coin's volume counts as not trading
const MAX_EXTRA = 8;
// the Fee Ladder's default limits for the 2% pool (keeper-src/ladder.mjs ladderOpts): used when the caller passes none
const LADDER_LIMITS = { minShare: 0.05, maxShare: 0.5, seed: true };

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
  const rows = list.map((p) => ({ pool: p.pool, role: p.role || "extra", vol: vol(p), volShare: null, target: null }));
  const fail = (why) => ({ ok: false, targets: rows.map(({ pool, role, volShare }) => ({ pool, role, volShare, target: null })), reasons: [why] });
  if (!rows.some((r) => r.role === "main")) return fail("No main pool to weigh against.");
  const core = rows.filter((r) => r.role !== "extra");
  if (core.some((r) => r.vol == null)) return fail("Couldn't read 24h volume for the main or Backstop pool, so nothing moves.");
  const known = rows.filter((r) => r.vol != null);
  const totalVol = known.reduce((t, r) => t + r.vol, 0);
  if (!(totalVol > 0)) return fail("No volume traded in the last 24h in any of this coin's pools, so nothing moves.");
  for (const r of known) r.volShare = r.vol / totalVol;
  for (const r of rows) if (r.vol == null) reasons.push(`Pool ${short(r.pool)}: no volume reading, left out.`);

  // who gets a share: the main pool always, any other pool only while it keeps trading
  const elig = known.filter((r) => r.role === "main" || r.volShare >= DEAD);
  for (const r of known) if (!elig.includes(r)) { r.target = 0; reasons.push(`Pool ${short(r.pool)} (${r.role}): ${pct1(r.volShare)}% of the volume, too little to hold liquidity. Target 0%.`); }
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
    reasons.push(`Pool ${short(r.pool)} (${r.role}): ${pct1(r.volShare)}% of the volume. Target ${pct1(r.target)}%${why}.`);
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
  const pools = routerPools(vols, mainPool, bpPool, m, b);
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

/** Pool rows for the router from the last volume reading and what Morph holds now (extras: Morph holds nothing). */
export function routerPools(vols, mainPool, bpPool, mainValue, bpValue) {
  const byPool = new Map((Array.isArray(vols) ? vols : []).filter((v) => v && typeof v.pool === "string").map((v) => [v.pool, v]));
  const vv = (p) => { const x = byPool.get(p)?.vol24Usd; return typeof x === "number" && Number.isFinite(x) ? x : null; };
  const out = [{ pool: mainPool, role: "main", vol24Usd: vv(mainPool), valueSol: Math.max(0, Number(mainValue) || 0) }];
  if (bpPool && bpPool !== mainPool) out.push({ pool: bpPool, role: "backstop", vol24Usd: vv(bpPool), valueSol: Math.max(0, Number(bpValue) || 0) });
  for (const v of byPool.values()) if (v.pool !== mainPool && v.pool !== bpPool) out.push({ pool: v.pool, role: "extra", vol24Usd: vv(v.pool), valueSol: 0, name: v.name });
  return out;
}

/**
 * What the public report carries. pools from routerPools, targets from routerTargets.
 * { at, everyMinutes, moves: "main+backstop"|"report-only", pools: [{ pool, role, name, vol24Usd, volSharePct, ourSharePct, targetPct }],
 *   idle: [lines], reasons, readAt, why }
 */
export function routerReport(pools, targets, o, extra = {}) {
  const list = Array.isArray(pools) ? pools : [];
  const total = list.reduce((t, p) => t + val(p), 0);
  const tOf = new Map((targets?.targets || []).map((t) => [t.pool, t]));
  const rows = list.map((p) => {
    const t = tOf.get(p.pool);
    return { pool: p.pool, role: p.role, name: p.name ? String(p.name).slice(0, 40) : undefined, vol24Usd: vol(p) == null ? null : Math.round(vol(p)),
      volSharePct: t?.volShare == null ? null : pct1(t.volShare), ourSharePct: total > 0 ? pct1(val(p) / total) : 0,
      targetPct: t?.target == null ? null : pct1(t.target) };
  });
  return {
    at: extra.at || null, readAt: extra.readAt || null, everyMinutes: o?.everyMinutes ?? null,
    moves: list.some((p) => p.role === "backstop") ? "main+backstop" : "report-only",
    pools: rows.slice(0, 12), idle: routerIdle(pools, targets).slice(0, 8),
    reasons: (targets?.reasons || []).slice(0, 12).map((s) => String(s).slice(0, 240)),
    why: extra.why ? String(extra.why).slice(0, 200) : null,
  };
}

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
  out.push({ pool: main, role: "main", vol24Usd: m.v });
  if (backstop && backstop !== main) { const b = await one(backstop); out.push({ pool: backstop, role: "backstop", vol24Usd: b.v }); }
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
