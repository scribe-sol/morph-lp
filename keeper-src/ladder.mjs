// Fee Ladder (roadmap phase 2): how much of the liquidity sits in the Backstop's higher-fee pool follows volatility.
// Calm markets: more in the main pool, where most trades happen. Wild markets: more in the 2% pool, where each
// trade that reaches it pays more for the price risk it brings. Pure functions; the keeper does the moving.

export function ladderOpts(cfg) {
  const l = cfg?.feeLadder || {};
  return {
    enabled: l.enabled !== false,
    seed: l.seed !== false, // fill an empty 2% pool up to the target
    minShare: num(l.minShare, 0.05, 0, 0.5),
    maxShare: num(l.maxShare, 0.5, 0.05, 0.5),
    band: num(l.bandPct, 5, 1, 25) / 100, // only move when the share is this many points off target
    everyMin: num(l.everyMinutes, 60, 15, 24 * 60),
  };
}
function num(v, d, lo, hi) { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; }

// volFactor is how much wider the keeper made the shape for current volatility on its last re-morph (1 = normal)
export const RUNGS = [
  { name: "calm", upTo: 0.9, k: 0.6 },
  { name: "normal", upTo: 1.25, k: 1 },
  { name: "volatile", upTo: 1.6, k: 1.5 },
  { name: "wild", upTo: Infinity, k: 2 },
];
export function rungOf(volFactor) {
  const v = Number(volFactor) > 0 ? Number(volFactor) : 1;
  return RUNGS.find((r) => v < r.upTo) || RUNGS[RUNGS.length - 1];
}

/** Target share of total value for the 2% pool: the evolved Backstop weight, leaned by the volatility rung. */
export function ladderTarget(backstopWeight, volFactor, o) {
  const rung = rungOf(volFactor);
  const w = Number(backstopWeight) > 0 ? Number(backstopWeight) : 0;
  const target = Math.round(Math.min(o.maxShare, Math.max(o.minShare, w * rung.k)) * 1000) / 1000;
  return { rung: rung.name, k: rung.k, target };
}

/**
 * What to do now. mainValue / bpValue in SOL. Returns { dir: "up" | "down" | null, share, target, hold }:
 *  up   → hold back `hold` (0–0.5) of the main pool on its next re-morph and put it in the 2% pool
 *  down → pull `hold` (0–0.5) of the 2% pool out and put it back in the main pool
 */
export function ladderPlan(mainValue, bpValue, t, o, lastAt, now = Date.now()) {
  const m = Math.max(0, Number(mainValue) || 0), b = Math.max(0, Number(bpValue) || 0), total = m + b;
  const share = total > 0 ? b / total : 0;
  const out = { dir: null, share, target: t.target, hold: 0 };
  if (!o.enabled || total <= 0 || m <= 0) return out;
  // an empty 2% pool (the Backstop's share came back to the main pool) is seeded up to the target, unless seed is off
  if (b <= 0 && o.seed === false) return out;
  if (lastAt && now - lastAt < o.everyMin * 60_000) return out;
  const gap = t.target - share;
  if (Math.abs(gap) < o.band) return out;
  if (gap > 0) out.dir = "up", out.hold = round(Math.min(0.5, (gap * total) / m));
  else out.dir = "down", out.hold = round(Math.min(0.5, (-gap * total) / b));
  if (!(out.hold >= 0.02)) return { ...out, dir: null, hold: 0 }; // too small to be worth the transactions
  return out;
}
const round = (x) => Math.round(x * 1000) / 1000;

// switches: every move between the main pool and the 2% pool, all time. A keeper that ran the ladder before this
// counter existed starts from the moves it still remembers (the last 20): exact below 20, a lower bound at 20
// (switchesLowerBound), and counted from there on.
export function initLadder(prev) {
  const moves = prev?.moves || [];
  const has = Number.isFinite(Number(prev?.switches)) && prev?.switches != null;
  return { lastAt: prev?.lastAt || 0, moves, last: prev?.last || null,
    switches: has ? Math.max(0, Math.floor(Number(prev.switches))) : moves.length,
    switchesLowerBound: has ? !!prev.switchesLowerBound : moves.length >= 20 };
}
export function recordLadder(l, dir, fromShare, toTarget, rung, now = Date.now()) {
  const base = initLadder(l);
  const moves = [...(base.moves || []), { at: now, dir, from: round(fromShare), to: round(toTarget), rung }].slice(-20);
  return { ...l, lastAt: now, moves, switches: base.switches + 1, switchesLowerBound: base.switchesLowerBound };
}
export function ladderReport(l, plan, t) {
  const b = initLadder(l);
  return {
    rung: t?.rung || null, target: t ? round(t.target) : null, share: plan ? round(plan.share) : null,
    lastAt: l?.lastAt || null, moves: (l?.moves || []).slice(-6),
    switches: b.switches, switchesLowerBound: b.switchesLowerBound,
  };
}
