// Copy-Swarm board (roadmap phase 4, Species): every live Swarm's Shape Genome, with results worked out from its
// signed keeper report (Truth Card and fee counters), ranked, plus the "library" a keeper picks newborn widths from.
//
// Pure functions: the API (netlify/functions/genomes.mjs) reads the blobs and passes them in, tests pass fixtures.
// (The two readers at the end, loadVerified and isVerifiedLineage, read the "coins" and "hosted" stores.)
//
// Results are the keepers' own signed reports, so a wallet could sign any numbers it likes. Only VERIFIED lineages
// are ranked and counted as copies: a pool:owner that is a registered Morph coin (its dev wallet built a Morph deploy
// or re-morph, see registry.mjs) or a hosted keeper Morph Guardian runs. Others can still be fetched by id.
import { getStore } from "@netlify/blobs";
import { normalizeGenome, genomeId, similarity, genomeScore } from "./genome.mjs";

export const STALE_MS = 3 * 86_400_000; // a report older than this is a Swarm that stopped: not on the board
export const MIN_DAYS = 1 / 24;          // results need at least an hour behind them before per-day numbers mean anything
export const BOARD_CAP = 100;
export const LIBRARY_MIN_SIMILARITY = 0.3;

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const r2 = (x) => Math.round(x * 100) / 100;

/** "<pool>:<owner>" when both are wallet-style addresses, else null. */
export function validId(id) {
  if (typeof id !== "string") return null;
  const [pool, owner, extra] = id.split(":");
  return extra === undefined && B58.test(pool || "") && B58.test(owner || "") ? `${pool}:${owner}` : null;
}

/** The id a report says it was seeded from (seededFrom.id, or its pool:owner), or null. */
export function seededFromId(report) {
  const s = report?.seededFrom;
  if (!s || typeof s !== "object") return null;
  return validId(s.id) || (B58.test(s.pool || "") && B58.test(s.owner || "") ? `${s.pool}:${s.owner}` : null);
}

/**
 * When each lineage (pool:owner) was first seen in the daily snapshots. Snapshots can be the stored objects
 * ({ at, pool, owner }) or just their blob keys ("day:YYYY-MM-DD:<pool>:<owner>"), so the API never has to read them.
 */
export function firstSeen(snapshots = []) {
  const out = new Map();
  for (const s of snapshots || []) {
    let key = null, at = null;
    if (typeof s === "string") {
      const m = /^day:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(s);
      if (m) { key = m[2]; at = Date.parse(`${m[1]}T00:00:00Z`); }
    } else if (s && typeof s === "object") {
      key = s.pool && s.owner ? `${s.pool}:${s.owner}` : null;
      at = num(s.at) ?? (s.day ? Date.parse(`${s.day}T00:00:00Z`) : null);
    }
    if (!key || !Number.isFinite(at) || at <= 0) continue;
    if (!out.has(key) || at < out.get(key)) out.set(key, at);
  }
  return out;
}

/** Fees and price-move losses a report has counted (same reading as swarm.mjs's daily snapshot). */
export function reportTotals(r) {
  const fees = num(r?.instinct?.feesTotal) || (r?.agents || []).reduce((t, a) => t + (num(a?.feesTotal) || 0), 0);
  const loss = num(r?.instinct?.lossTotal) || 0;
  return { fees: Math.max(0, fees), loss: Math.max(0, loss) };
}

/**
 * How long this lineage has been running, in ms before `now`. Uses the earliest of: the first daily snapshot, the
 * Truth Card's start, and the Swarm's own clock (finished generations × generation length + the current one).
 * Earliest = longest age = the lowest (most careful) per-day numbers.
 */
export function lineageStart(r, firstSnapshotAt, now) {
  const c = [];
  if (num(firstSnapshotAt) > 0) c.push(num(firstSnapshotAt));
  const since = num(r?.armor?.truth?.since); if (since > 0) c.push(since);
  const started = num(r?.startedAt), gen = num(r?.generation), mins = num(r?.minutes);
  if (started > 0) c.push(gen > 1 && mins > 0 ? started - (gen - 1) * mins * 60_000 : started);
  const h0 = num(r?.history?.[0]?.endedAt); if (h0 > 0) c.push(h0 - (mins > 0 ? mins * 60_000 : 0));
  const ok = c.filter((t) => t > 0 && t <= now);
  return ok.length ? Math.min(...ok) : num(r?.at) || now;
}

/** Results from a report: value vs holding (Truth Card), fees and net per 1 SOL of liquidity per day, generations, days. */
export function resultsOf(r, firstSnapshotAt, now) {
  const days = Math.max(MIN_DAYS, (now - lineageStart(r, firstSnapshotAt, now)) / 86_400_000);
  const t = r?.armor?.truth || null;
  const value = num(t?.valueSol), hold = num(t?.holdSol);
  const vsHoldPct = value > 0 && hold > 0 ? r2((value / hold - 1) * 100) : null;
  const { fees, loss } = reportTotals(r);
  const feesPerSolDay = value > 0 ? r6(fees / value / days) : null;
  const netPerSolDay = value > 0 ? r6((fees - loss) / value / days) : null;
  return { feesPerSolDay, netPerSolDay, vsHoldPct, generations: Math.max(0, Math.round(num(r?.generation) || 0)), days: Math.round(days * 100) / 100 };
}

/**
 * One board entry from one report, or null if the report carries no usable genome. No staleness check here
 * (buildBoard does that); the API uses this directly to serve a single genome by id even after its Swarm stopped.
 */
export function entryFromReport(r, { firstSnapshotAt = null, mint = null, copies = 0, now = Date.now() } = {}) {
  if (!r || !B58.test(r.pool || "") || !B58.test(r.owner || "") || !r.genome) return null;
  const { genome } = normalizeGenome(r.genome);
  if (!genome) return null;
  const id = `${r.pool}:${r.owner}`;
  const m = (B58.test(genome.origin?.mint || "") && genome.origin.mint) || (B58.test(r.mint || "") && r.mint) || (B58.test(mint || "") && mint) || null;
  // the origin is the Swarm that published it: fill in what the genome left out, never overwrite what it says
  genome.origin = { ...(genome.origin || {}), pool: genome.origin?.pool || r.pool, owner: genome.origin?.owner || r.owner, ...(m ? { mint: m } : {}) };
  const results = resultsOf(r, firstSnapshotAt, now);
  const res = Object.fromEntries(Object.entries(results).filter(([, v]) => v != null));
  genome.results = res; // so a downloaded genome carries the numbers it was ranked on (informational only)
  const parentId = seededFromId(r) || genomeId(genome.parent) || null;
  return {
    id, name: genome.name, genome, pool: r.pool, owner: r.owner, mint: m, results, score: genomeScore(results), copies,
    parentId: parentId === id ? null : parentId, parentName: typeof r.seededFrom?.name === "string" ? r.seededFrom.name.slice(0, 60) : null,
    updatedAt: num(r.at) || null,
  };
}

/**
 * The verified lineages ("<pool>:<owner>"): registered Morph coins (records { pool, owner } or their blob keys) and
 * hosted keepers (records { keeper, pool }: the keeper wallet is the report's owner).
 */
export function verifiedKeys(coins = [], hosted = []) {
  const out = new Set();
  for (const c of coins || []) {
    const id = typeof c === "string" ? validId(c) : c && validId(`${c.pool}:${c.owner}`);
    if (id) out.add(id);
  }
  for (const h of hosted || []) { const id = h && validId(`${h.pool}:${h.keeper}`); if (id) out.add(id); }
  return out;
}

/** A Set / array / Map / object of verified ids, or a function id → bool, as one test function. Missing = none verified. */
function verifier(v) {
  if (typeof v === "function") return v;
  if (v instanceof Set || v instanceof Map) return (id) => v.has(id);
  if (Array.isArray(v)) { const s = new Set(v); return (id) => s.has(id); }
  if (v && typeof v === "object") return (id) => !!v[id];
  return () => false;
}

/**
 * Board entries from stored swarm reports. snapshots = daily snapshots or their keys (see firstSeen);
 * opts.mints = Map or object of "<pool>:<owner>" → coin mint (from the coins registry), used when the genome has none;
 * opts.verified = the verified ids (see verifiedKeys): only those are on the board (none if left out).
 * Skips reports older than 3 days and reports without a genome. copies = other verified reports seeded from this id.
 */
export function buildBoard(reports, snapshots = [], now = Date.now(), opts = {}) {
  const first = firstSeen(snapshots);
  const mints = opts.mints instanceof Map ? opts.mints : new Map(Object.entries(opts.mints || {}));
  const ok = verifier(opts.verified);
  const copies = countCopies(reports, ok);
  const out = [], done = new Set();
  for (const r of reports || []) {
    const at = num(r?.at);
    if (!at || now - at > STALE_MS) continue;
    const key = `${r.pool}:${r.owner}`;
    if (done.has(key) || !ok(key)) continue;
    const e = entryFromReport(r, { firstSnapshotAt: first.get(key), mint: mints.get(key), copies: copies.get(key) || 0, now });
    if (e) { out.push(e); done.add(key); }
  }
  return out;
}

/**
 * id → how many OTHER verified reports (live or not, with or without their own genome) name it as their seed.
 * verified: as opts.verified in buildBoard (none if left out, so unverified wallets can't inflate a count).
 */
export function countCopies(reports, verified) {
  const ok = verifier(verified);
  const copies = new Map(), seenKey = new Set();
  for (const r of reports || []) {
    if (!r?.pool || !r?.owner) continue;
    const key = `${r.pool}:${r.owner}`;
    if (seenKey.has(key) || !ok(key)) continue;
    seenKey.add(key);
    const from = seededFromId(r);
    if (from && from !== key) copies.set(from, (copies.get(from) || 0) + 1);
  }
  return copies;
}

/** Highest score first (no results last), then most copied, then most recently updated. */
export function rankBoard(entries) {
  const s = (e) => (e.score == null ? -Infinity : e.score);
  return [...(entries || [])].sort((a, b) => s(b) - s(a) || (b.copies || 0) - (a.copies || 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * Genomes a keeper can take a newborn's width from: ones that worked (score above 0) on a pool like this one
 * (similarity at least 0.3 on turnover, hourly volatility and bin step), best similarity × score first.
 */
export function libraryFor(entries, traits = {}, excludeId = null, limit = 30) {
  const out = [];
  for (const e of entries || []) {
    if (!e?.genome || e.id === excludeId || !(e.score > 0)) continue;
    const sim = similarity(traits || {}, e.genome.traits || {});
    if (!(sim >= LIBRARY_MIN_SIMILARITY)) continue;
    out.push({ ...e, similarity: sim });
  }
  return out.sort((a, b) => b.similarity * b.score - a.similarity * a.score || b.score - a.score).slice(0, Math.max(0, limit));
}

/** Traits from query params (missing or bad values left out, so they count as half alike). */
export function traitsFromQuery(q) {
  const t = {};
  for (const k of ["turnover", "hourlyVolPct", "binStep"]) {
    const raw = q?.get ? q.get(k) : q?.[k];
    if (raw == null || raw === "") continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) t[k] = v;
  }
  return t;
}

// ---- readers (Netlify Blobs) ----

/** Every verified id, from the "coins" registry keys and the "hosted" records. */
export async function loadVerified() {
  const coins = await getStore({ name: "coins" }).list().then((x) => x.blobs.map((b) => b.key)).catch(() => []);
  const hs = getStore({ name: "hosted" });
  const hosted = await hs.list().then((x) => Promise.all(x.blobs.map((b) => hs.get(b.key, { type: "json" }).catch(() => null)))).catch(() => []);
  return verifiedKeys(coins, hosted);
}

/** Is "<pool>:<owner>" a registered Morph coin or a hosted keeper? (One read for a coin; the hosted list otherwise.) */
export async function isVerifiedLineage(pool, owner) {
  const id = validId(`${pool}:${owner}`);
  if (!id) return false;
  if (await getStore({ name: "coins" }).get(id, { type: "json" }).catch(() => null)) return true;
  const hs = getStore({ name: "hosted" });
  const { blobs } = await hs.list().catch(() => ({ blobs: [] }));
  for (const b of blobs) {
    const h = await hs.get(b.key, { type: "json" }).catch(() => null);
    if (h && h.keeper === owner && h.pool === pool) return true;
  }
  return false;
}
