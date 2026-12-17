// GET /api/project-stats → Morph's project stats, honestly: every number with its definition, time window and sample
// size (n), the project's own keepers split from users', and a notComputable list saying what isn't tracked yet and why.
// Built from the stored signed keeper reports and the other stores (netlify/lib/projectstats.mjs does the math).
// Cached ~10 minutes at the CDN. Writes nothing but its own on-chain check cache (the "verified-positions" store).
// Deposits / withdrawals at the time come from the "deposits" store, which the scheduled backfill-deposits function fills.
// Pool volume comes from Meteora's public data API (netlify/lib/poolvolume.mjs), at most one look per pool per 10 minutes,
// cached in the "pool-volume" store and read next to the on-chain check; a failure only makes the volume stats notComputable.
import { getStore } from "@netlify/blobs";
import { handleCached, loadPool } from "../lib/dlmm.mjs";
import { computeProjectStats, verificationCandidates, volumeCandidates, PROJECT } from "../lib/projectstats.mjs";
import { poolVolumes, POOL_VOLUME_STORE, POOL_VOLUME_KEY } from "../lib/poolvolume.mjs";
import { verifyKeepers, VERIFY_STORE, VERIFY_KEY } from "../lib/verifypositions.mjs";
import { DEPOSITS_STORE, SUMMARY_KEY } from "../lib/backfill.mjs";
import lp from "../../results/evolution2/lp.json" with { type: "json" };
import coin from "../../results/evolution2/coin.json" with { type: "json" };

const MAX_REPORTS = 1000;
// $MORPH's own main pool keeper (the dev wallet), as on /api/stats, /api/coins and the badge: it may not be in the registry
const SEED = [{ pool: PROJECT.mainPool, owner: PROJECT.wallets[0], mint: PROJECT.mint, first: 0 }];
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// more wallets that count as the project's own (comma separated), e.g. a team member's own keeper wallet
const projectWallets = [...new Set([...PROJECT.wallets, ...String(process.env.MORPH_PROJECT_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => B58.test(x))])];

async function readAll(store, keys, batch = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch)
    out.push(...(await Promise.all(keys.slice(i, i + batch).map((k) => store.get(k, { type: "json" }).catch(() => null)))));
  return out;
}
const keysOf = async (store, prefix) => (await store.list(prefix ? { prefix } : undefined).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key);

export default handleCached(600, async () => {
  const now = Date.now();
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
  // the whole check is bounded from this function's start (startedAt), and a failure in it never fails the endpoint:
  // it just means no users' keeper is counted this run (notCheckedOnchain)
  let verdicts = new Map(), summary = { error: true };
  // pool volume (Meteora's data API) runs next to the on-chain check, for every vouched keeper's pools; which of them
  // count is decided in computeProjectStats (verified keepers only). Bounded the same way; a failure = no volume this run.
  const volumeRun = (async () => {
    try {
      // strong reads: a look saved by one run is seen by the next, so concurrent or cache-busting requests don't look again
      const pstore = getStore({ name: POOL_VOLUME_STORE, consistency: "strong" });
      return await poolVolumes({ pools: volumeCandidates(base),
        cache: { load: () => pstore.get(POOL_VOLUME_KEY, { type: "json" }), save: (v) => pstore.setJSON(POOL_VOLUME_KEY, v) },
        now, opts: { startedAt: now } });
    } catch { return { volumes: null, summary: { error: true } }; }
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
});

export const config = { path: "/api/project-stats" };
