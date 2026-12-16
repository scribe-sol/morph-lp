// Shape Genome (roadmap phase 4, Species): an evolved Swarm shape as a small, portable file.
//
// A genome holds what the Swarm learned on one pool: each agent's half-width (bins either side of price) and share
// of the liquidity, the fee preference (how much sits in the 2% Backstop pool), and the quiet/sleep thresholds.
// It also carries where it came from (origin), what it was copied from (parent), the pool's traits when it was
// taken (so a newborn can be seeded from a genome that worked on a similar coin) and its public results.
//
// Pure functions, shared by the keeper (keeper-src), the API (netlify/functions) and the site (site/*.ts).
// Everything that comes in from outside goes through normalizeGenome(): it clamps every number to the limits the
// keeper already enforces, so a hand-edited or hostile file can never produce a shape the keeper wouldn't make.

export const GENOME_KIND = "morph-genome";
export const GENOME_VERSION = 1;
export const AGENTS = ["scalper", "flank", "backstop"];
// same limits as keeper-src/swarm.mjs (LIMITS, MIN_W, MAX_W, MAX_HALF)
export const WIDTH_LIMITS = { scalper: [5, 40], flank: [10, 60], backstop: [10, 60] };
export const MIN_WEIGHT = 0.1, MAX_WEIGHT = 0.75, MAX_HALF = 120;
// quiet / sleep thresholds a genome may carry (fractions of a normal hour's volume), and their allowed ranges
export const SLEEP_LIMITS = { enterPct: [0.1, 0.9], exitPct: [0.2, 1.5], sleepPct: [0.02, 0.5], wakePct: [0.05, 0.9] };
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// numbers and numeric strings only: null, "", objects and arrays are "missing", never 0
const num = (v) => {
  if (typeof v !== "number" && (typeof v !== "string" || !v.trim())) return null;
  const n = Number(v); return Number.isFinite(n) ? n : null;
};
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const r3 = (x) => Math.round(x * 1000) / 1000;

/** Normalise weights: each between MIN_WEIGHT and MAX_WEIGHT, summing to 1 (same loop as the Swarm's evolve()). */
export function normalizeWeights(w) {
  const x = Object.fromEntries(AGENTS.map((id) => [id, Math.max(0.0001, num(w?.[id]) ?? 1 / 3)]));
  // exact: share what's left among the agents not yet pinned to a limit, pin any that cross one, repeat
  const fixed = {};
  for (let i = 0; i < AGENTS.length; i++) {
    const free = AGENTS.filter((id) => !(id in fixed));
    const left = 1 - Object.values(fixed).reduce((t, v) => t + v, 0), s = free.reduce((t, id) => t + x[id], 0);
    let pinned = false;
    for (const id of free) { const v = (x[id] * left) / s; if (v > MAX_WEIGHT) { fixed[id] = MAX_WEIGHT; pinned = true; } else if (v < MIN_WEIGHT) { fixed[id] = MIN_WEIGHT; pinned = true; } }
    if (!pinned) { for (const id of free) fixed[id] = (x[id] * left) / s; break; }
  }
  const out = Object.fromEntries(AGENTS.map((id) => [id, r3(fixed[id] ?? 1 / 3)]));
  // rounding: put any remainder on the largest share that has room, so they sum to exactly 1 and stay in limits
  const diff = r3(1 - AGENTS.reduce((t, id) => t + out[id], 0));
  if (diff) {
    const room = AGENTS.filter((id) => out[id] + diff <= MAX_WEIGHT + 1e-9 && out[id] + diff >= MIN_WEIGHT - 1e-9);
    const big = (room.length ? room : AGENTS).reduce((a, b) => (out[b] > out[a] ? b : a));
    out[big] = r3(out[big] + diff);
  }
  return out;
}

/** Clamp half-widths to each agent's limits, then trim so the whole shape stays within MAX_HALF bins of price. */
export function normalizeWidths(w) {
  const out = Object.fromEntries(AGENTS.map((id) => { const [lo, hi] = WIDTH_LIMITS[id]; return [id, Math.round(clamp(num(w?.[id]) ?? lo, lo, hi))]; }));
  const over = AGENTS.reduce((t, id) => t + out[id], 0) - MAX_HALF;
  if (over > 0) {
    // trim every agent in proportion to how far it sits above its minimum, so the shape keeps its proportions
    const room = AGENTS.reduce((t, id) => t + (out[id] - WIDTH_LIMITS[id][0]), 0);
    for (const id of AGENTS) out[id] = Math.floor(out[id] - (over * (out[id] - WIDTH_LIMITS[id][0])) / room);
    // floor() can leave the total a bin or two under the cap; that's fine (never over)
  }
  return out;
}

/**
 * Validate and clamp a genome from anywhere (a file, the API, a keeper report). Returns { genome, problems }:
 * genome is null only when the input isn't a genome at all; problems lists what was clamped or dropped, in plain words.
 */
export function normalizeGenome(input) {
  const problems = [];
  let g = input;
  if (typeof g === "string") { try { g = JSON.parse(g); } catch { return { genome: null, problems: ["not valid JSON"] }; } }
  if (!g || typeof g !== "object" || Array.isArray(g)) return { genome: null, problems: ["not a genome file"] };
  if (g.kind != null && g.kind !== GENOME_KIND) return { genome: null, problems: [`kind is ${typeof g.kind === "string" ? `"${cleanText(g.kind, 40)}"` : `a ${typeof g.kind}`}, not "${GENOME_KIND}"`] };
  if (!g.widths || typeof g.widths !== "object") return { genome: null, problems: ["no widths"] };
  const widths = normalizeWidths(g.widths);
  for (const id of AGENTS) if (num(g.widths[id]) !== widths[id]) problems.push(`${id} width set to ${widths[id]} bins (limits ${WIDTH_LIMITS[id].join("-")}, shape at most ${MAX_HALF} bins either side)`);
  const weights = normalizeWeights(g.weights);
  if (!g.weights) problems.push("no weights: equal shares used");
  else for (const id of AGENTS) if (Math.abs((num(g.weights[id]) ?? -1) - weights[id]) > 0.002) { problems.push(`shares rebalanced to ${AGENTS.map((a) => `${a} ${Math.round(weights[a] * 100)}%`).join(", ")}`); break; }

  const out = { kind: GENOME_KIND, v: GENOME_VERSION, name: cleanText(g.name, 60) || "Untitled genome", widths, weights };
  // fee preference: the share of the liquidity the Backstop's 2% pool holds (null = let the Fee Ladder decide)
  const bp = num(g.fee?.backstopShare);
  if (bp != null) out.fee = { backstopShare: r3(clamp(bp, 0, 0.5)) };
  // quiet / sleep thresholds
  if (g.sleep && typeof g.sleep === "object") {
    const s = {};
    for (const [k, [lo, hi]] of Object.entries(SLEEP_LIMITS)) { const v = num(g.sleep[k]); if (v != null) s[k] = r3(clamp(v, lo, hi)); }
    if (s.exitPct != null && s.enterPct != null && s.exitPct <= s.enterPct) { s.exitPct = r3(Math.min(SLEEP_LIMITS.exitPct[1], s.enterPct + 0.1)); problems.push("quiet exit raised above its entry"); }
    if (s.wakePct != null && s.sleepPct != null && s.wakePct <= s.sleepPct) { s.wakePct = r3(Math.min(SLEEP_LIMITS.wakePct[1], s.sleepPct + 0.05)); problems.push("wake level raised above the sleep level"); }
    if (Object.keys(s).length) out.sleep = s;
  }
  // where it came from, and what it was copied from (credit on every copy)
  const origin = cleanRef(g.origin);
  if (origin) out.origin = origin;
  const parent = cleanRef(g.parent);
  if (parent) out.parent = parent;
  // the pool it was taken on: traits a newborn is matched on
  if (g.traits && typeof g.traits === "object") {
    const t = {};
    const tv = num(g.traits.turnover); if (tv != null && tv >= 0) t.turnover = r3(Math.min(tv, 1000));
    const hv = num(g.traits.hourlyVolPct); if (hv != null && hv >= 0) t.hourlyVolPct = r3(Math.min(hv, 500));
    const bs = num(g.traits.binStep); if (bs != null && bs > 0) t.binStep = Math.round(Math.min(bs, 1000));
    const liq = num(g.traits.liquidityUsd); if (liq != null && liq >= 0) t.liquidityUsd = Math.round(liq);
    if (Object.keys(t).length) out.traits = t;
  }
  // results are informational only (the board recomputes them from Truth Cards); kept if sane
  if (g.results && typeof g.results === "object") {
    const r = {};
    for (const k of ["feesPerSolDay", "netPerSolDay", "vsHoldPct", "generations", "days"]) { const v = num(g.results[k]); if (v != null && Math.abs(v) < 1e6) r[k] = Math.round(v * 1e6) / 1e6; }
    if (Object.keys(r).length) out.results = r;
  }
  return { genome: out, problems };
}

function cleanText(s, max) { return typeof s === "string" ? s.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max) : ""; }
function cleanRef(o) {
  if (!o || typeof o !== "object") return null;
  const r = {};
  const addr = (v) => typeof v === "string" && B58.test(v);
  if (addr(o.pool)) r.pool = o.pool;
  if (addr(o.owner)) r.owner = o.owner;
  if (addr(o.mint)) r.mint = o.mint;
  const gen = num(o.generation); if (gen != null && gen >= 0) r.generation = Math.round(gen);
  const at = num(o.at); if (at != null && at > 0) r.at = Math.round(at);
  if (typeof o.id === "string" && /^[\w:.-]{1,120}$/.test(o.id)) r.id = o.id;
  return r.pool || r.id ? r : null;
}

/** A genome's id: the pool and wallet whose Swarm evolved it. One live lineage per id; the board ranks lineages. */
export const genomeId = (origin) => (origin?.pool && origin?.owner ? `${origin.pool}:${origin.owner}` : origin?.id || null);

/**
 * Take a genome from a Swarm state (keeper-src/swarm.mjs genome object). quiet = the keeper's quiet options,
 * backstopShare = the 2% pool's share of value now (or null), traits = pool traits, origin = { pool, owner, mint }.
 * parent = the genome this Swarm was seeded from, if any.
 */
export function genomeFromSwarm(swarm, { name, quiet, backstopShare, traits, origin, parent, results } = {}) {
  const raw = {
    kind: GENOME_KIND, v: GENOME_VERSION, name: name || `Generation ${swarm?.generation ?? "?"}`,
    widths: { ...(swarm?.widths || {}) }, weights: { ...(swarm?.weights || {}) },
    fee: backstopShare != null ? { backstopShare } : undefined,
    sleep: quiet ? { enterPct: quiet.enterPct, exitPct: quiet.exitPct, sleepPct: quiet.sleepPct, wakePct: quiet.wakePct } : undefined,
    origin: origin ? { ...origin, generation: swarm?.generation, at: Date.now() } : undefined,
    parent, traits, results,
  };
  return normalizeGenome(raw).genome;
}

/**
 * Seed a fresh Swarm state from a genome: the same object keeper-src/swarm.mjs initialGenome() returns, with the
 * genome's widths and weights. Totals and history start empty: results on this pool are this pool's own.
 */
export function swarmFromGenome(genome, now = Date.now()) {
  const { genome: g } = normalizeGenome(genome);
  if (!g) return null;
  return { generation: 1, startedAt: now, widths: { ...g.widths }, weights: { ...g.weights },
    fees: { scalper: 0, flank: 0, backstop: 0 }, total: { scalper: 0, flank: 0, backstop: 0 }, seen: {}, history: [],
    seededFrom: g.origin ? { ...g.origin, name: g.name } : { name: g.name } };
}

/**
 * Quiet / sleep options a genome sets, merged over the keeper's own (only the four thresholds; nothing else).
 * After merging, the exit level stays at least 0.1 above the entry and the wake level 0.05 above the sleep level
 * (a genome with only some thresholds could otherwise leave exit < enter and flip quiet/sleep on every check):
 * the exit / wake value is raised (up to its limit); if the limit stops it, the entry / sleep value is lowered.
 */
export function quietFromGenome(genome, base = {}) {
  const s = genome?.sleep || {};
  const out = { ...base };
  let set = false;
  for (const [k, [lo, hi]] of Object.entries(SLEEP_LIMITS)) if (num(s[k]) != null) { out[k] = r3(clamp(num(s[k]), lo, hi)); set = true; }
  if (!set) return out; // no genome thresholds: the keeper's own settings, untouched
  const gap = (lowKey, highKey, d) => {
    const a = num(out[lowKey]), b = num(out[highKey]);
    if (a == null || b == null || b >= a + d - 1e-9) return;
    const cap = SLEEP_LIMITS[highKey][1];
    out[highKey] = r3(Math.min(cap, a + d));
    if (out[highKey] < a + d - 1e-9) out[lowKey] = r3(Math.max(SLEEP_LIMITS[lowKey][0], out[highKey] - d));
  };
  gap("enterPct", "exitPct", 0.1);
  gap("sleepPct", "wakePct", 0.05);
  return out;
}

/**
 * How alike two pools are, 0 (nothing alike) to 1 (same), from their traits: turnover (a day's volume / liquidity)
 * and hourly volatility, compared on a log scale; bin step counts a little. Missing traits count as half alike.
 */
export function similarity(a, b) {
  // traits are never negative: anything below 0 counts as 0 (and strings as the numbers they hold)
  const pos = (v) => (num(v) == null ? null : Math.max(0, num(v)));
  const part = (x, y, scale) => (pos(x) == null || pos(y) == null ? 0.5 : Math.exp(-Math.abs(Math.log((pos(x) + 0.001) / (pos(y) + 0.001))) / scale));
  const tv = part(a?.turnover, b?.turnover, 1.2);
  const hv = part(a?.hourlyVolPct, b?.hourlyVolPct, 0.9);
  const bs = num(a?.binStep) == null || num(b?.binStep) == null ? 0.5 : num(a.binStep) === num(b.binStep) ? 1 : 0.6;
  return r3(0.45 * tv + 0.4 * hv + 0.15 * bs);
}

/**
 * Score for ranking on the Copy-Swarm board and for picking parents: value vs simply holding counts most, then fees
 * per SOL per day; a genome needs time behind it (days) before its numbers count fully.
 */
export function genomeScore(results) {
  const vs = num(results?.vsHoldPct), fee = num(results?.feesPerSolDay), days = num(results?.days) ?? 0;
  if (vs == null && fee == null) return null;
  const trust = clamp(days / 7, 0.1, 1);
  return r3(trust * ((vs ?? 0) + 100 * (fee ?? 0)));
}
