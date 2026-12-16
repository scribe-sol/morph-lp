// Species (roadmap phase 4): genomes in the keeper.
//
//   Seed       a new Swarm can start from a genome (settings "genome": a genome file, or the id "<pool>:<owner>" of
//              one on the Copy-Swarm board) instead of the base shape. Only when a Swarm is born, never over a running one.
//   Inherit    when Jarvis retires an agent, the newborn can take its width from a genome that did well on a similar
//              coin (similar turnover and volatility) instead of a random one. Off with "inherit": { "enabled": false }.
//
// Pure functions (the fetches take fetchFn so they test offline). Everything from outside goes through normalizeGenome().
import { normalizeGenome, swarmFromGenome, genomeId, similarity, genomeScore, WIDTH_LIMITS, MAX_HALF, AGENTS } from "../netlify/lib/genome.mjs";

const SCORE_FLOOR = 0.1;   // a genome with no score yet (or a poor one) still has a small chance
const MAX_LIBRARY = 30;
const ID = /^[\w:.-]{1,120}$/;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const r3 = (x) => Math.round(x * 1000) / 1000;

export const inheritOpts = (cfg) => ({ enabled: cfg?.inherit?.enabled !== false, everyHours: 6, minSimilarity: 0.5 });

/** Pool traits a genome is matched on, from the economics input the keeper builds (keeper-src/econ.mjs econInputs). */
export function econTraits(ein) {
  if (!ein || typeof ein !== "object") return null;
  const t = {};
  const vol = num(ein.vol24Usd), liq = num(ein.poolLiqUsd);
  if (vol != null && liq != null && liq > 0 && vol >= 0) t.turnover = r3(vol / liq);
  if (num(ein.hourlyVolPct) != null && ein.hourlyVolPct >= 0) t.hourlyVolPct = r3(ein.hourlyVolPct);
  if (num(ein.binStepBps) != null && ein.binStepBps > 0) t.binStep = Math.round(ein.binStepBps);
  if (liq != null && liq >= 0) t.liquidityUsd = Math.round(liq);
  return Object.keys(t).length ? t : null;
}

// Errors a later try may not hit (network down, timeout, server error, rate limit, a broken answer) carry
// transient: true; a clear "no" from the server (e.g. 404) does not.
const transient = (e) => { const x = e instanceof Error ? e : new Error(String(e)); x.transient = true; return x; };
async function getJson(url, fetchFn, timeoutMs) {
  let r;
  try { r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) }); } catch (e) { throw transient(e); }
  if (!r.ok) {
    const b = await r.json().catch(() => ({}));
    const e = new Error(b?.error ? String(b.error).slice(0, 120) : `HTTP ${r.status}`);
    throw r.status >= 500 || r.status === 429 ? transient(e) : e;
  }
  try { return await r.json(); } catch (e) { throw transient(e); }
}

/**
 * The genome a new Swarm starts from. setting = settings "genome" (a genome object or an id "<pool>:<owner>").
 * Returns { genome, swarm, parent, problems }; throws (in plain words) when it can't.
 */
export async function loadSeed(setting, { site, fetchFn = fetch, timeoutMs = 15_000, now = Date.now() } = {}) {
  let raw = setting, asked = null;
  if (typeof setting === "string") {
    asked = setting.trim();
    if (!ID.test(asked)) throw new Error("the genome id isn't a <pool>:<owner> id");
    const j = await getJson(`${site}/api/genomes?id=${encodeURIComponent(asked)}`, fetchFn, timeoutMs);
    raw = j?.genome;
    if (!raw) throw new Error("no genome with that id");
  }
  const { genome, problems } = normalizeGenome(raw);
  if (!genome) throw new Error(problems[0] || "not a genome");
  const swarm = swarmFromGenome(genome, now);
  const parent = { id: genomeId(genome.origin) || asked || null, name: genome.name };
  if (genome.origin?.pool) parent.pool = genome.origin.pool;
  if (genome.origin?.owner) parent.owner = genome.origin.owner;
  if (!parent.id) delete parent.id;
  return { genome, swarm, parent, problems };
}

/**
 * loadSeed, tried again when the failure may pass (network, timeout, server error): attempts tries, waitMs apart.
 * A clear failure (bad id, no such genome, not a genome) throws at once. onRetry(error, attemptNo) is called before
 * each wait. Throws the last error when every try fails (error.attempts = tries made).
 */
export async function loadSeedRetry(setting, { attempts = 3, waitMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onRetry, ...opts } = {}) {
  const n = Math.max(1, Math.floor(Number(attempts)) || 1);
  for (let i = 1; ; i++) {
    try { return await loadSeed(setting, opts); }
    catch (e) {
      if (!e?.transient || i >= n) { if (e && typeof e === "object") e.attempts = i; throw e; }
      if (onRetry) onRetry(e, i);
      await sleep(waitMs);
    }
  }
}

const short = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const pct = (x) => Math.round(x * 100);

/** The log line for a Swarm born from a genome. */
export function bornLine(seed) {
  const w = seed.swarm.weights, wd = seed.swarm.widths;
  const from = seed.parent.pool ? ` (from pool ${short(seed.parent.pool)})` : "";
  return `The Swarm is born from genome "${seed.genome.name}"${from}: Scalper ${pct(w.scalper)}%, Flank ${pct(w.flank)}%, Backstop ${pct(w.backstop)}% of the liquidity, at ${wd.scalper}, ${wd.flank} and ${wd.backstop} bins.`;
}

/**
 * Genomes from other coins for inherited newborns: GET <site>/api/genomes?library=1&turnover=&hourlyVolPct=&binStep=&exclude=
 * → { genomes: [{ id, name, genome, score, similarity }] }. Returns at most 30 clean entries; throws on failure.
 */
export async function fetchLibrary(traits, { site, exclude, fetchFn = fetch, timeoutMs = 15_000 } = {}) {
  const q = new URLSearchParams({ library: "1" });
  for (const k of ["turnover", "hourlyVolPct", "binStep"]) if (num(traits?.[k]) != null) q.set(k, String(traits[k]));
  if (exclude) q.set("exclude", exclude);
  const j = await getJson(`${site}/api/genomes?${q}`, fetchFn, timeoutMs);
  if (!Array.isArray(j?.genomes)) throw new Error("no genome list in the answer");
  return cleanLibrary(j.genomes);
}

/** Keep only entries that are real genomes, trimmed to what inheriting needs. */
export function cleanLibrary(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!e || typeof e !== "object") continue;
    const { genome } = normalizeGenome(e.genome);
    if (!genome) continue;
    const id = typeof e.id === "string" && ID.test(e.id) ? e.id : genomeId(genome.origin);
    if (!id) continue;
    out.push({ id, name: genome.name, genome, score: num(e.score), similarity: num(e.similarity) });
    if (out.length >= MAX_LIBRARY) break;
  }
  return out;
}

/** How far a newborn's width must sit from the one that failed (same rule as Jarvis's random fresh width). */
export const farEnough = (w, old) => Math.abs(w - old) >= Math.max(3, 0.3 * old);

/**
 * A width for Jarvis's newborn `agent`, taken from a genome that did well on a similar coin.
 * library: [{ id, name, genome, score }]; traits: this pool's traits. Candidates are at least minSimilarity alike
 * (both sides need traits to be compared) and not this keeper's own genome (selfId); picked at random, weighted by
 * similarity × score. The width is held to the agent's limits and the 120-bin shape, and must sit at least
 * max(3, 30%) away from the width that failed; otherwise the next candidate is tried. Returns
 * { width, from: { id, name, similarity } } or null (Jarvis then picks a random fresh width).
 */
export function pickInherited(agent, oldWidth, widths, library, traits, rand = Math.random, { minSimilarity = 0.5, selfId = null } = {}) {
  if (!AGENTS.includes(agent) || !Array.isArray(library) || !library.length || !traits || typeof traits !== "object") return null;
  const [lo, hi] = WIDTH_LIMITS[agent];
  const others = AGENTS.filter((a) => a !== agent).reduce((t, a) => t + (Number(widths?.[a]) || 0), 0);
  const top = Math.min(hi, MAX_HALF - others);
  if (top < lo) return null; // no room for this agent at all
  const old = Number(oldWidth) || 0;
  const pool = [];
  for (const e of library) {
    if (!e || typeof e !== "object" || (selfId && e.id === selfId)) continue;
    const g = normalizeGenome(e.genome).genome;
    if (!g?.traits) continue;
    const sim = similarity(traits, g.traits);
    if (!(sim >= minSimilarity)) continue;
    const score = num(e.score) ?? genomeScore(g.results);
    const width = Math.max(lo, Math.min(top, g.widths[agent]));
    pool.push({ id: e.id, name: g.name, sim, width, weight: sim * Math.max(score ?? SCORE_FLOOR, SCORE_FLOOR) });
  }
  while (pool.length) {
    const total = pool.reduce((t, c) => t + c.weight, 0);
    let x = rand() * total, i = 0;
    while (i < pool.length - 1 && x >= pool[i].weight) { x -= pool[i].weight; i++; }
    const c = pool.splice(i, 1)[0];
    if (farEnough(c.width, old)) return { width: c.width, from: { id: c.id, name: c.name, similarity: c.sim } };
  }
  return null;
}
