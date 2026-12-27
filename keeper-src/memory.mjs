// Memory: every shape the keeper puts in the pool is remembered with how it did, and later shapes
// lean toward what worked.
//
// For each shape (one re-morph to the next) it records: the agents' widths and split, how long it
// lived, the fees it earned per SOL per hour, how much of that time the price stayed in the
// Scalper's band, and why it ended (price escaped, creator fees, evolution, top-up).
//
// It uses that in two ways:
//  1. When the Swarm mutates its weakest agent, it tries several widths and picks the one that the
//     remembered shapes say earns most (with some exploring, so it keeps learning).
//  2. Between generations: if price keeps escaping the Scalper's band within minutes, the Scalper
//     widens a little; if shapes sit calm and in range for a long time, it tightens a little.
//
// Scoring is vs just holding, for every keeper: a shape's window runs from the first check it is live to its last.
//   vsHold    = (end value of its positions, LP fees included) − (what they held at the start), both at END prices
//   holdScore = vsHold per SOL of starting value per hour
// Fees alone flatter narrow shapes in a trend: each re-centre locks in the coin the pool sold on the way up. Coin sold
// into a pump and not bought back is charged here at what it is worth at the end. Memory picks widths and leans the
// shape on holdScore only; remembered shapes from before this (fee score only) are left out, so Memory relearns
// (exploring, no lean) instead of mixing the two. `score` (fees per SOL per hour) is still kept for the report.
// minWidthBins (settings): the calm-market nudge never tightens a genome below it.

const KEEP = 200;
const LIMITS = { scalper: [5, 40], flank: [10, 60], backstop: [10, 60] };

export function initMemory() {
  return { shapes: [], current: null, lessons: [], lastNudge: 0, lastLean: null };
}

/** A new shape went into the pool. Ends the previous one first. */
export function openShape(m, { widths, weights, volFactor, active, value, halfWidth, lean }, reason) {
  closeShape(m, reason);
  m.current = { at: Date.now(), widths: { ...widths }, weights: { ...weights }, volFactor: Number(volFactor) || 1,
    hour: localHour(), halfWidth: Number(halfWidth) || null, lean: Number(lean) || 1,
    active, value: Math.max(0, Number(value) || 0), fees: 0, checks: 0, inRange: 0, maxDrift: 0 };
}

/** Called on every check while a shape is live. held: { x, y, price } = what the shape's positions hold now (coin, SOL,
 * unclaimed LP fees included) and the price; the first reading is the shape's start, the latest its end. */
export function tickShape(m, { added, drift, scalperBins, held = null }) {
  const c = m.current; if (!c) return;
  c.fees += Math.max(0, Number(added) || 0);
  const hx = Number(held?.x), hy = Number(held?.y), hp = Number(held?.price);
  if (Number.isFinite(hx) && Number.isFinite(hy) && hp > 0 && hx >= 0 && hy >= 0) {
    if (!c.h0) c.h0 = [hx, hy, hp];
    c.h1 = [hx, hy, hp];
  }
  c.checks += 1;
  const d = Math.abs(Number(drift) || 0);
  if (d <= scalperBins) c.inRange += 1;
  c.maxDrift = Math.max(c.maxDrift, d);
}

export function closeShape(m, reason) {
  const c = m.current; if (!c) return null;
  m.current = null;
  const minutes = (Date.now() - c.at) / 60_000;
  if (minutes < 1 || !c.checks) return null;
  const score = c.value > 0 ? c.fees / c.value / (minutes / 60) : 0; // SOL earned per SOL per hour
  // vs just holding (the top of this file): end holdings vs start holdings, both at the end price
  const hv = vsHoldShape(c);
  const shape = { at: c.at, minutes: Math.round(minutes * 10) / 10, widths: c.widths, weights: c.weights, volFactor: c.volFactor,
    fees: c.fees, value: c.value, score, ...(hv ? { vsHold: hv.vsHold, holdScore: hv.vsHold / hv.start / (minutes / 60) } : {}), inRangePct: Math.round((100 * c.inRange) / c.checks), maxDrift: c.maxDrift,
    ended: reason || "other", escapedFast: reason === "price moved" && minutes < 8, hour: c.hour, halfWidth: c.halfWidth, lean: c.lean };
  m.shapes = [...m.shapes, shape].slice(-KEEP);
  return shape;
}

/** A live or closed window's vs-hold: { vsHold (SOL), start (SOL at the start price) } or null without two readings. */
export function vsHoldShape(c) {
  const a = c?.h0, z = c?.h1;
  if (!a || !z || !(z[2] > 0)) return null;
  const start = a[0] * a[2] + a[1];
  if (!(start > 0)) return null;
  return { vsHold: (z[0] - a[0]) * z[2] + (z[1] - a[1]), start };
}
const ranked = (m) => m.shapes.filter((s) => Number.isFinite(s.holdScore));

export const lesson = (m, text) => { m.lessons = [...(m.lessons || []), { at: Date.now(), text }].slice(-20); return text; };

/** What the remembered shapes predict for an agent at a given width (holdScore: vs just holding per SOL per hour):
 * recency-weighted, near widths count most. Only shapes scored vs holding count. */
export function predict(m, agent, width) {
  const list = ranked(m), n = list.length; let num = 0, den = 0;
  list.forEach((s, i) => {
    const w = s.widths?.[agent]; if (!w) return;
    const near = Math.exp(-(((w - width) / Math.max(2, width * 0.15)) ** 2));
    const recent = 0.98 ** (n - 1 - i);
    const k = near * recent * Math.min(1, s.minutes / 10); // short-lived shapes say less
    num += k * s.holdScore; den += k;
  });
  return den > 0.3 ? { score: num / den, weight: den } : null;
}

/** Pick a new width for the agent being mutated: try a few, take the one memory rates best. hive (hive.mjs hiveRate): width →
 * the Hive's score, or null; it decides only while this memory can't (fewer than 5 shapes scored, or none near). */
export function pickWidth(m, agent, current, rand = Math.random, hive = null) {
  const [lo, hi] = LIMITS[agent];
  const clamp = (w) => Math.max(lo, Math.min(hi, Math.round(w)));
  const tries = [...new Set(Array.from({ length: 6 }, () => clamp(current * (0.8 + 0.4 * rand()))))];
  const askHive = () => {
    // the width it has now is on the list too, and wins a tie: no change for nothing
    const best = hive ? [clamp(current), ...tries].reduce((b, w) => { const s = hive(w); return Number.isFinite(s) && (!b || s > b.s) ? { w, s } : b; }, null) : null;
    if (!best) return { width: tries[0], why: "exploring" };
    if (best.w !== current) lesson(m, `${agent} width ${current} → ${best.w}: what the Hive saw work on other coins, until this pool has enough shapes of its own`);
    return { width: best.w, why: "hive" };
  };
  if (rand() < 0.2) return { width: tries[0], why: "exploring" };
  if (ranked(m).length < 5) return askHive();
  let best = null;
  for (const w of tries) { const p = predict(m, agent, w); if (p && (!best || p.score > best.score)) best = { width: w, score: p.score }; }
  if (!best) return askHive();
  lesson(m, `${agent} width ${current} → ${best.width}: remembered shapes near that width did best vs just holding`);
  return { width: best.width, why: "memory" };
}

/** Between generations: widen the Scalper if price keeps escaping fast, tighten it if things stay calm. minWidthBins
 * (settings): never tightens a genome whose full shape (2 × (Scalper + Flank + Backstop) + 1 bins) would end up narrower. */
export function nudge(m, g, { minWidthBins = null } = {}) {
  if (Date.now() - (m.lastNudge || 0) < 20 * 60_000) return null;
  const last = m.shapes.slice(-6); if (last.length < 6) return null;
  const [lo, hi] = LIMITS.scalper, w = g.widths.scalper;
  let to = w, text = null;
  if (last.filter((s) => s.escapedFast).length >= 4 && w < hi) {
    to = Math.min(hi, w + Math.max(1, Math.round(w * 0.1)));
    text = `Price escaped the Scalper's band within minutes in ${last.filter((s) => s.escapedFast).length} of the last 6 shapes. Scalper widens ${w} → ${to}.`;
  } else if (last.every((s) => s.minutes >= 45 && s.inRangePct >= 90) && w > lo) {
    to = Math.max(lo, w - Math.max(1, Math.round(w * 0.1)));
    const full = (sc) => 2 * (sc + (Number(g.widths.flank) || 0) + (Number(g.widths.backstop) || 0)) + 1;
    if (minWidthBins && full(to) < minWidthBins) return null; // the floor in settings: don't tighten past it
    text = `The last 6 shapes stayed calm and in range. Scalper tightens ${w} → ${to} to sit denser on price.`;
  }
  if (to === w) return null;
  g.widths.scalper = to; m.lastNudge = Date.now();
  return lesson(m, text);
}

// --- whole-shape memory: wider or tighter, by time of day ---------------------------------
const localHour = () => Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: "America/New_York" }).format(new Date())) % 24;
const BLOCKS = [[0, 6, "night"], [6, 12, "morning"], [12, 18, "afternoon"], [18, 24, "evening"]];
const blockOf = (h) => BLOCKS.find(([a, b]) => h >= a && h < b);

/**
 * How much wider (>1) or tighter (<1) the whole shape should be right now, from shapes that lived in this
 * same part of the day: split them into the wider and tighter half, and lean toward whichever did better vs just
 * holding per SOL per hour (holdScore; it can be negative). Needs at least 4 shapes on each side; moves at most ±20%,
 * in 5% steps. Only shapes scored vs holding count.
 */
export function widthLean(m, hour = localHour()) {
  const [a, b, name] = blockOf(hour);
  const pool = ranked(m).filter((s) => s.halfWidth && s.minutes >= 5 && s.hour != null && s.hour >= a && s.hour < b);
  if (pool.length < 8) return { k: 1, block: name, why: `learning (${pool.length} of 8 shapes this ${name})` };
  const byW = [...pool].sort((x, y) => x.halfWidth - y.halfWidth), half = Math.floor(byW.length / 2);
  const tight = byW.slice(0, half), wide = byW.slice(byW.length - half);
  const aw = (x) => x.reduce((t, s) => t + s.halfWidth, 0) / x.length;
  if (aw(wide) < aw(tight) * 1.1) return { k: 1, block: name, why: `shapes this ${name} have all been about the same width` };
  const avg = (x) => x.reduce((t, s) => t + s.holdScore, 0) / x.length;
  const sw = avg(wide), st = avg(tight);
  // scores can be negative (both lost to holding in a trend): measure the edge against the larger size, so the sign
  // still says which side did better
  const edge = (sw - st) / Math.max(1e-9, Math.abs(sw), Math.abs(st));
  if (Math.abs(edge) < 0.2) return { k: 1, block: name, why: `wide and tight did about the same vs holding this ${name}` };
  const k = Math.round((1 + Math.sign(edge) * Math.min(0.2, Math.abs(edge) * 0.25)) * 20) / 20;
  return { k, block: name, why: `${edge > 0 ? "wider" : "tighter"} shapes did ${Math.round(Math.abs(edge) * 100)}% better vs just holding this ${name}` };
}

/** Scale a shape's legs around price by k, keeping them back to back and within one position each (69 bins).
 * Offsets within one bin of price (-1, 0, +1) stay where they are: a one-sided wall's near edge (a SOL wall ending at
 * -1, a token wall starting at +1) keeps sitting right next to price, so a wider wall only reaches further out. */
export function scaleLegs(legs, k) {
  if (!legs?.length || k === 1) return legs;
  const widest = Math.max(...legs.map((l) => l.toOffset - l.fromOffset + 1));
  k = Math.min(k, 69 / widest);
  const sc = (x) => (Math.abs(x) <= 1 ? x : Math.round(x * k));
  const sorted = [...legs].sort((x, y) => x.fromOffset - y.fromOffset);
  const out = sorted.map((l) => ({ ...l, fromOffset: sc(l.fromOffset) }));
  for (let i = 0; i < out.length; i++) out[i].toOffset = i < out.length - 1 ? out[i + 1].fromOffset - 1 : sc(sorted[i].toOffset);
  return out.filter((l) => l.toOffset >= l.fromOffset);
}

/** For the public report. */
export function memoryReport(m) {
  const s = m.shapes, scored = s.filter((x) => x.minutes >= 5), rk = scored.filter((x) => Number.isFinite(x.holdScore));
  const avg = (a) => (a.length ? a.reduce((t, x) => t + x.score, 0) / a.length : 0);
  const avgH = (a) => (a.length ? a.reduce((t, x) => t + x.holdScore, 0) / a.length : null);
  // best = best vs holding (fees alone never win); a memory with no shape scored that way yet shows its best by fees
  const best = rk.length ? rk.reduce((b, x) => (!b || x.holdScore > b.holdScore ? x : b), null) : scored.reduce((b, x) => (!b || x.score > b.score ? x : b), null);
  return {
    remembered: s.length, scoredOn: "vsHold", scoredVsHold: rk.length,
    avgScore: avg(scored), recentScore: avg(scored.slice(-10)), avgHoldScore: avgH(rk), recentHoldScore: avgH(rk.slice(-10)),
    escapedFastPct: s.length ? Math.round((100 * s.filter((x) => x.escapedFast).length) / s.length) : 0,
    best: best ? { at: best.at, widths: best.widths, score: best.score, ...(Number.isFinite(best.holdScore) ? { holdScore: best.holdScore, vsHold: best.vsHold } : {}), minutes: best.minutes } : null,
    current: m.current ? { at: m.current.at, widths: m.current.widths, fees: m.current.fees,
      inRangePct: m.current.checks ? Math.round((100 * m.current.inRange) / m.current.checks) : null,
      ...(vsHoldShape(m.current) ? { vsHold: vsHoldShape(m.current).vsHold } : {}) } : null,
    recent: s.slice(-12).map((x) => ({ at: x.at, minutes: x.minutes, halfWidth: x.halfWidth, lean: x.lean, fees: x.fees, score: x.score, ...(Number.isFinite(x.holdScore) ? { vsHold: x.vsHold, holdScore: x.holdScore } : {}), inRangePct: x.inRangePct, ended: x.ended, scalper: x.widths?.scalper, flank: x.widths?.flank })),
    lessons: (m.lessons || []).slice(-6),
    lean: m.lastLean || null,
  };
}
