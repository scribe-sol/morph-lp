// GET /api/arena → the Arena (Roadmap 2, phase 6): every on-chain verified Morph keeper ranked by signed value vs
// holding, the rookies (under 7 days), and the current 4-week Season with its badges (netlify/lib/arena.mjs does the
// ranking; the verified-row rules and the on-chain check are /api/project-stats' own, imported, not copied).
// Never returns a wallet address. Cached ~10 minutes at the CDN. Writes only its share of the on-chain check cache
// ("verified-positions", shared with /api/project-stats) and, in the "arena" store, the in-range streak tracker
// ("streaks") and the live season's standing ("season-<n>", so a finished season can still be shown after newer
// reports replace the ones it was built from). arena-tick.mjs runs the same thing every 10 minutes, so streaks are
// looked at often even when nobody opens the page. Reads the deposit backfill's summary ("deposits" store, summary:v1,
// as /api/project-stats does) for the hold floor and the "checking history" tag. When a season has ended, the next run
// re-checks its stored record against the season's end (finalizeSeasonRecord) and saves it as final.
import { getStore as blobStore } from "@netlify/blobs";
import { handleCached, loadPool as dlmmPool } from "../lib/dlmm.mjs";
import { verificationCandidates, rowsFrom, PROJECT } from "../lib/projectstats.mjs";
import { verifyKeepers, VERIFY_STORE, VERIFY_KEY } from "../lib/verifypositions.mjs";
import { DEPOSITS_STORE, SUMMARY_KEY } from "../lib/backfill.mjs";
import { computeArena, baselineKeysFor, seasonAt, seasonRecord, finalizeSeasonRecord, trackStreaks, STREAKS_KEY } from "../lib/arena.mjs";

const MAX_REPORTS = 1000;
const SEED = [{ pool: PROJECT.mainPool, owner: PROJECT.wallets[0], mint: PROJECT.mint, first: 0 }];
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const projectWallets = [...new Set([...PROJECT.wallets, ...String(process.env.MORPH_PROJECT_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => B58.test(x))])];

async function readAll(store, keys, batch = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch)
    out.push(...(await Promise.all(keys.slice(i, i + batch).map((k) => store.get(k, { type: "json" }).catch(() => null)))));
  return out;
}
const keysOf = async (store, prefix) => (await store.list(prefix ? { prefix } : undefined).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key);

const UNREAD = Symbol("unread");
const STEP_MS = 1_500; // each store step after the on-chain check (baselines, tickers, tracker, season record) waits at most this
/** A promise that gives `fallback` instead of waiting past `ms` (or failing). */
function bounded(p, ms, fallback) {
  let timer;
  return Promise.race([Promise.resolve(p).catch(() => fallback), new Promise((r) => { timer = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(timer));
}

/** The Arena from the stores. getStore and loadPool are passed in so tests can mock them. */
export async function arenaFrom({ getStore = blobStore, loadPool = async (p) => (await dlmmPool(p)).dlmm, now = Date.now(), wallets = projectWallets } = {}) {
  const startedAt = Date.now(); // the on-chain check's time budget runs on the wall clock, from this function's start
  const swarm = getStore({ name: "swarm" }), hostedS = getStore({ name: "hosted" }), coinS = getStore({ name: "coins" }), daily = getStore({ name: "swarm-daily" });
  const arenaS = getStore({ name: "arena" });
  const [reportKeys, dailyKeys, coinKeys, hostedKeys] = await Promise.all([keysOf(swarm), keysOf(daily, "day:"), keysOf(coinS), keysOf(hostedS)]);
  const [coinRecs, hostedRecs] = await Promise.all([readAll(coinS, coinKeys), readAll(hostedS, hostedKeys)]);
  const coins = [...SEED, ...coinRecs.filter(Boolean)], hosted = hostedRecs.filter(Boolean);
  // only reports Morph can vouch for are read (as /api/project-stats does): junk keys can't crowd real ones out
  const vouched = new Set([...coins.map((c) => `${c?.pool}:${c?.owner}`), ...hosted.map((h) => `${h.pool}:${h.keeper}`)]);
  const stored = new Set(reportKeys);
  const isOurs = (k) => wallets.some((w) => k.endsWith(`:${w}`));
  const wanted = [...vouched].filter((k) => stored.has(k)).sort((a, b) => isOurs(b) - isOurs(a));
  const reports = (await readAll(swarm, wanted.slice(0, MAX_REPORTS))).filter(Boolean);
  const base = { reports, coins, hosted, projectWallets: wallets, now };
  const season = seasonAt(now);

  // while the on-chain check runs: tickers, the streak tracker, and (in a season) each vouched keeper's last daily
  // snapshot from before the season (one blob each; only the verified ones are used). All best effort, all bounded.
  // tickers and baselines wait at most until 7.5 s after the start (not 7.5 s after slow store reads), so with the
  // writes after them the whole run stays inside a 10 s synchronous function
  const leftMs = () => Math.max(500, startedAt + 7_500 - Date.now());
  const mints = [...new Set(coins.map((c) => c?.mint).filter((m) => B58.test(m || "")))].slice(0, 60);
  const meta = getStore({ name: "pump-meta", consistency: "strong" });
  const symbolsP = bounded(Promise.all(mints.map(async (m) => [m, (await meta.get(`meta/${m}`, { type: "json" }).catch(() => null))?.symbol || null]))
    .then((xs) => Object.fromEntries(xs.filter(([, s]) => typeof s === "string" && s))), leftMs(), {});
  // a tracker read that fails or times out is NOT "no tracker": starting over would wipe every streak and the season's
  // best runs, and saving that would make it stick. Such a run neither uses nor writes the tracker (or the season record).
  const trackerP = bounded(arenaS.get(STREAKS_KEY, { type: "json" }), STEP_MS, UNREAD);
  // the deposit backfill's ledgers (one blob). Not read = no floor this run and every users' keeper "checking history"
  // (on the board, no badge): the careful side.
  const depositsP = bounded(getStore({ name: DEPOSITS_STORE }).get(SUMMARY_KEY, { type: "json" }), STEP_MS, null)
    .then((d) => (d && typeof d === "object" && d.entries && typeof d.entries === "object" ? d.entries : null));
  const baselinesP = season.live
    ? (async () => {
      const want = baselineKeysFor(reports.filter((r) => Number(r.at) >= season.startsAt).map((r) => `${r.pool}:${r.owner}`), dailyKeys, season.startsAt);
      const got = await bounded(readAll(daily, [...want.values()]), leftMs(), []);
      return new Map([...want.keys()].map((k, i) => [k, got[i]]).filter(([, v]) => v));
    })()
    : Promise.resolve(new Map());

  // the on-chain check, shared with /api/project-stats (one cache blob; most runs make no RPC call). A failure here
  // never fails the endpoint: no users' keeper is ranked this run.
  let verdicts = new Map(), summary = { error: true };
  try {
    const vstore = getStore({ name: VERIFY_STORE });
    ({ verdicts, summary } = await verifyKeepers({
      candidates: verificationCandidates(base),
      cache: { load: () => vstore.get(VERIFY_KEY, { type: "json" }), save: (v) => vstore.setJSON(VERIFY_KEY, v) },
      loadPool, now, opts: { startedAt },
    }));
  } catch { /* counted as not checked */ }
  const [symbols, prevTracker, baselines, deposits] = await Promise.all([symbolsP, trackerP, baselinesP, depositsP]);

  // the in-range streaks (stored, never returned: the tracker is keyed by wallet)
  const { rows } = rowsFrom({ ...base, onchain: verdicts });
  const trackerRead = prevTracker !== UNREAD;
  const streaks = trackerRead ? trackStreaks(prevTracker, { reports, keys: rows.map((r) => r.key), season, now, onchain: verdicts }) : null;
  const out = computeArena({ ...base, dailyKeys, baselines, symbols, onchain: verdicts, streaks, deposits });

  // keep the tracker and the live season's standing; show the last finished season's
  // the season record (what the close re-checks) is only saved from a run that saw everything: the tracker, the deposit
  // history and the on-chain check. A run missing one would save a record with fewer (or no) badge candidates.
  const rec = trackerRead && deposits && !summary.error ? seasonRecord(out) : null;
  const [, , last] = await Promise.all([
    trackerRead ? bounded(arenaS.setJSON(STREAKS_KEY, streaks), STEP_MS, null) : null,
    rec ? bounded(arenaS.setJSON(`season-${rec.n}`, rec), STEP_MS, null) : null,
    season.live && season.n > 1 ? bounded(arenaS.get(`season-${season.n - 1}`, { type: "json" }), STEP_MS, null) : null,
  ]);
  // a finished season's record is re-checked against its end once, and kept as final
  const fin = last && typeof last === "object" ? finalizeSeasonRecord(last) : null;
  if (fin && last.final !== true) await bounded(arenaS.setJSON(`season-${season.n - 1}`, fin), STEP_MS, null);
  out.lastSeason = fin;
  out.sample = { onchain: { checked: summary.checked ?? 0, cached: summary.cached ?? 0, sticky: summary.sticky ?? 0, refreshed: summary.refreshed ?? 0, pending: summary.pending ?? 0, error: !!summary.error },
    depositHistory: deposits ? "read" : "unavailable" };
  return out;
}

const cached = handleCached(600, () => arenaFrom());
// The answer doesn't depend on the query, so the CDN cache key must ignore it (handleCached varies on every query
// parameter): otherwise /api/arena?x=<random> skips the cache and runs the whole thing (store reads, the on-chain check,
// tracker writes) on every request. Netlify's default cache key leaves the query out.
export default async (req) => {
  const r = await cached(req);
  r.headers.delete("netlify-vary");
  return r;
};

export const config = { path: "/api/arena" };
