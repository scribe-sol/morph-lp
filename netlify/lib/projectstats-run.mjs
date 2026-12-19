// Builds /api/project-stats' answer from the stores, the chain check and Meteora's pool volume. Used by the scheduled
// project-stats-refresh function (every 5 minutes) and, only when no recent copy is saved, by /api/project-stats itself.
// The request normally answers from the saved copy (netlify/lib/snapshot.mjs), so it makes no chain or API call.
// Writes nothing but its own check caches (the "verified-positions" and "pool-volume" stores); the snapshot is saved by
// the caller. Deposits / withdrawals at the time come from the "deposits" store (the scheduled backfill-deposits).
// Pool volume comes from Meteora's public data API (netlify/lib/poolvolume.mjs), at most one look per pool per 10 minutes;
// a failure only makes the volume stats notComputable. Every rule and limit is the same as when the request built it.
import { getStore } from "@netlify/blobs";
import { loadPool } from "./dlmm.mjs";
import { computeProjectStats, verificationCandidates, volumeCandidates, PROJECT } from "./projectstats.mjs";
import { poolVolumes, POOL_VOLUME_STORE, POOL_VOLUME_KEY } from "./poolvolume.mjs";
import { verifyKeepers, VERIFY_STORE, VERIFY_KEY } from "./verifypositions.mjs";
import { DEPOSITS_STORE, SUMMARY_KEY } from "./backfill.mjs";
import { shapePnl, SHAPES_STORE, SHAPES_KEY, SENT_CUTOVER } from "./shapepnl.mjs";
import lp from "../../results/evolution2/lp.json" with { type: "json" };
import coin from "../../results/evolution2/coin.json" with { type: "json" };

const MAX_REPORTS = 1000;
// $MORPH's own main pool keeper (the dev wallet), as on /api/stats, /api/coins and the badge: it may not be in the registry
const SEED = [{ pool: PROJECT.mainPool, owner: PROJECT.wallets[0], mint: PROJECT.mint, first: 0 }];
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// more wallets that count as the project's own (comma separated), e.g. a team member's own keeper wallet
const projectWallets = [...new Set([...PROJECT.wallets, ...String(process.env.MORPH_PROJECT_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => B58.test(x))])];
// wallets whose results never appear in the shapes top list (they still count in the totals), comma separated
const privateWallets = String(process.env.MORPH_PRIVATE_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => B58.test(x));

async function readAll(store, keys, batch = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch)
    out.push(...(await Promise.all(keys.slice(i, i + batch).map((k) => store.get(k, { type: "json" }).catch(() => null)))));
  return out;
}
const keysOf = async (store, prefix) => (await store.list(prefix ? { prefix } : undefined).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key);

/** The whole answer, as /api/project-stats returns it. `now` is the run's start: every time budget counts from it. */
export async function buildProjectStats(now = Date.now()) {
  const swarm = getStore({ name: "swarm" }), hostedS = getStore({ name: "hosted" }), refS = getStore({ name: "referrals" }), guard = getStore({ name: "guardian" });
  const coinS = getStore({ name: "coins" });
  const [reportKeys, dailyKeys, coinKeys, hostedKeys, refKeys, evKeys] = await Promise.all([
    keysOf(swarm), keysOf(getStore({ name: "swarm-daily" }), "day:"), keysOf(coinS), keysOf(hostedS), keysOf(refS), keysOf(guard, "ev:"),
  ]);
  const [coinRecs, hosted, referrals, guardianEvents] = await Promise.all([
    readAll(coinS, coinKeys), readAll(hostedS, hostedKeys), readAll(refS, refKeys), readAll(guard, evKeys),
  ]);
  const coins = [...SEED, ...coinRecs.filter(Boolean)];
  // only reports Morph can vouch for are read (a registered coin's <pool>:<owner>, or a hosted keeper's <pool>:<keeper>):
  // anyone can store a signed report, so junk keys can neither crowd real ones out of the cap nor cost reads
  const vouched = new Set([...coins.map((c) => `${c?.pool}:${c?.owner}`), ...hosted.filter(Boolean).map((h) => `${h.pool}:${h.keeper}`)]);
  const stored = new Set(reportKeys);
  const isOurs = (k) => projectWallets.some((w) => k.endsWith(`:${w}`));
  const wanted = [...vouched].filter((k) => stored.has(k)).sort((a, b) => isOurs(b) - isOurs(a));
  const reports = await readAll(swarm, wanted.slice(0, MAX_REPORTS));
  // tickers for coins Morph made (best effort; the page and the post script fall back to a short address)
  const mints = [...new Set(coins.map((c) => c?.mint).filter((m) => B58.test(m || "")))].slice(0, 60);
  const meta = getStore({ name: "pump-meta", consistency: "strong" });
  const symbols = Object.fromEntries((await Promise.all(mints.map(async (m) => [m, (await meta.get(`meta/${m}`, { type: "json" }).catch(() => null))?.symbol || null])))
    .filter(([, s]) => typeof s === "string" && s));
  // users' keepers count only if the chain backs them: positions in their pools, worth about what they report
  // (netlify/lib/verifypositions.mjs; looks are cached an hour in one blob, so most runs make no RPC call at all)
  const base = { reports: reports.filter(Boolean), coins, hosted: hosted.filter(Boolean), projectWallets, now };
  // the whole check is bounded from the run's start (startedAt), and a failure in it never fails the answer:
  // it just means no users' keeper is counted this run (notCheckedOnchain)
  let verdicts = new Map(), summary = { error: true };
  // pool volume (Meteora's data API) runs next to the on-chain check, for every vouched keeper's pools; which of them
  // count is decided in computeProjectStats (verified keepers only). Bounded the same way; a failure = no volume this run.
  const volumeRun = (async () => {
    try {
      // strong reads: a look saved by one run is seen by the next, so concurrent runs don't look again
      const pstore = getStore({ name: POOL_VOLUME_STORE, consistency: "strong" });
      return await poolVolumes({ pools: volumeCandidates(base),
        cache: { load: () => pstore.get(POOL_VOLUME_KEY, { type: "json" }), save: (v) => pstore.setJSON(POOL_VOLUME_KEY, v) },
        now, opts: { startedAt: now } });
    } catch { return { volumes: null, summary: { error: true } }; }
  })();
  // every wallet+pool Morph built a shape for, from Meteora's indexer (netlify/lib/shapepnl.mjs): wallets that never send
  // a report show here too. Bounded the same way; a failure = no shapes section this run.
  const shapesRun = (async () => {
    try {
      const sstore = getStore({ name: SHAPES_STORE, consistency: "strong" });
      // the pools each registry wallet really sent a Morph transaction for (netlify/functions/send.mjs), one read per wallet,
      // only for entries that need it (newer than the cut-over, not ours, no signed report); bounded like the other reads
      const reported = new Set(wanted);
      const owners = [...new Set(coins.filter((c) => (Number(c?.first) || 0) >= SENT_CUTOVER && !projectWallets.includes(c.owner) && !reported.has(`${c.pool}:${c.owner}`))
        .map((c) => c.owner).filter((w) => B58.test(w || "")))].slice(0, 200);
      let st;
      const sentRecs = await Promise.race([readAll(getStore({ name: "sent" }), owners), new Promise((r) => { st = setTimeout(() => r([]), 1_500); })]);
      clearTimeout(st);
      const sent = Object.fromEntries(owners.map((w, i) => [w, new Set(Array.isArray(sentRecs[i]?.keys) ? sentRecs[i].keys : [])]));
      return await shapePnl({ coins, hosted: base.hosted, projectWallets, symbols, sent, reported, privateWallets,
        cache: { load: () => sstore.get(SHAPES_KEY, { type: "json" }), save: (v) => sstore.setJSON(SHAPES_KEY, v) }, now, opts: { startedAt: now } });
    } catch { return null; }
  })();
  try {
    const vstore = getStore({ name: VERIFY_STORE });
    ({ verdicts, summary } = await verifyKeepers({
      candidates: verificationCandidates(base),
      cache: { load: () => vstore.get(VERIFY_KEY, { type: "json" }), save: (v) => vstore.setJSON(VERIFY_KEY, v) },
      loadPool: async (pool) => (await loadPool(pool)).dlmm,
      now, opts: { startedAt: now },
    }));
  } catch { /* counted as not checked */ }
  const vol = await volumeRun;
  // deposits and withdrawals read from the chain by the scheduled backfill-deposits function (one blob; none yet = the
  // stats fall back to the Truth Cards, and say so). Bounded: a slow read just means no backfill data this run.
  let timer;
  const dep = await Promise.race([getStore({ name: DEPOSITS_STORE }).get(SUMMARY_KEY, { type: "json" }).catch(() => null), new Promise((r) => { timer = setTimeout(() => r(null), 1_500); })]);
  clearTimeout(timer);
  const out = computeProjectStats({ ...base, dailyKeys, referrals: referrals.filter(Boolean),
    guardianEvents: guardianEvents.filter(Array.isArray), backtests: { lp, coin }, symbols, onchain: verdicts,
    deposits: dep && typeof dep.entries === "object" ? dep.entries : null, poolVolume: vol.volumes });
  out.shapes = await shapesRun;
  out.sample.poolVolume = vol.summary;
  out.sample.depositBackfill = dep && typeof dep.entries === "object"
    ? { at: dep.at || null, keepers: Object.keys(dep.entries).length, complete: Object.values(dep.entries).filter((e) => e?.complete).length } : null;
  out.sample.onchain = summary;
  out.sample.stored = reportKeys.length;
  const neverVouched = reportKeys.filter((k) => !vouched.has(k)).length;
  out.sample.unverified = neverVouched + out.sample.unverified;
  if (neverVouched) out.sample.unverifiedReasons.notRegistered = (out.sample.unverifiedReasons.notRegistered || 0) + neverVouched;
  if (wanted.length > MAX_REPORTS) out.sample.truncated = wanted.length;
  return out;
}
