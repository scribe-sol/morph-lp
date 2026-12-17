// Scheduled (every 10 minutes; no URL, so nobody outside Netlify can call it): rebuilds what users deposited into their
// Morph positions and what came back, from the chain, for every verified keeper (netlify/lib/backfill.mjs has the
// rules and their limits). The first runs page through each keeper wallet's history within strict budgets; once a
// keeper is done, later runs only read its new transactions. Writes only the "deposits" store, which /api/project-stats
// reads (solDeposited, solReturned, netDeposited). Moves nothing, signs nothing.
// To run it straight away after a deploy: Netlify → Logs & metrics → Functions → backfill-deposits → "Run now".
import { getStore } from "@netlify/blobs";
import { connection, loadPool } from "../lib/dlmm.mjs";
import { PROJECT } from "../lib/projectstats.mjs";
import { backfillTargets, makeRpc, runBackfill, DEPOSITS_STORE } from "../lib/backfill.mjs";
import { VERIFY_STORE, VERIFY_KEY } from "../lib/verifypositions.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SEED = [{ pool: PROJECT.mainPool, owner: PROJECT.wallets[0], mint: PROJECT.mint, first: 0 }];
const projectWallets = [...new Set([...PROJECT.wallets, ...String(process.env.MORPH_PROJECT_WALLETS || "").split(",").map((x) => x.trim()).filter((x) => B58.test(x))])];
const MAX_REPORTS = 1000;

async function readAll(store, keys, batch = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch)
    out.push(...(await Promise.all(keys.slice(i, i + batch).map((k) => store.get(k, { type: "json" }).catch(() => null)))));
  return out;
}
const keysOf = async (store, prefix) => (await store.list(prefix ? { prefix } : undefined).catch(() => ({ blobs: [] }))).blobs.map((b) => b.key);

export default async () => {
  const startedAt = Date.now();
  try {
    const swarm = getStore({ name: "swarm" }), coinS = getStore({ name: "coins" }), hostedS = getStore({ name: "hosted" });
    const [reportKeys, coinKeys, hostedKeys] = await Promise.all([keysOf(swarm), keysOf(coinS), keysOf(hostedS)]);
    const [coinRecs, hostedRecs] = await Promise.all([readAll(coinS, coinKeys), readAll(hostedS, hostedKeys)]);
    const coins = [...SEED, ...coinRecs.filter(Boolean)], hosted = hostedRecs.filter(Boolean);
    // the same reports /api/project-stats reads: the ones Morph can vouch for
    const vouched = new Set([...coins.map((c) => `${c?.pool}:${c?.owner}`), ...hosted.map((h) => `${h.pool}:${h.keeper}`)]);
    const stored = new Set(reportKeys);
    const reports = (await readAll(swarm, [...vouched].filter((k) => stored.has(k)).slice(0, MAX_REPORTS))).filter(Boolean);
    // users' keepers: only those that passed /api/project-stats' on-chain check (its cache; no RPC here)
    const v = await getStore({ name: VERIFY_STORE }).get(VERIFY_KEY, { type: "json" }).catch(() => null);
    const entries = v?.entries && typeof v.entries === "object" ? v.entries : {};
    const verified = (k) => { const e = entries[k]; return !!(e && (e.okFp || (e.obs && e.obs.positions > 0 && e.obs.chainSol > 0))); };
    const targets = backfillTargets({ reports, coins, hosted, projectWallets, verified, now: startedAt });
    const conn = await connection();
    const deposits = getStore({ name: DEPOSITS_STORE, consistency: "strong" });
    const run = await runBackfill({
      targets,
      store: { get: (k) => deposits.get(k, { type: "json" }), set: (k, val) => deposits.setJSON(k, val) },
      rpc: makeRpc(conn.rpcEndpoint),
      loadPoolMeta: async (pool) => {
        const d = (await loadPool(pool)).dlmm;
        return { x: d.tokenX.publicKey.toBase58(), y: d.tokenY.publicKey.toBase58(), decX: d.tokenX.mint.decimals, decY: d.tokenY.mint.decimals, binStep: Number(d.lbPair.binStep) };
      },
      now: startedAt, opts: { startedAt },
    });
    console.log(`backfill-deposits: ${JSON.stringify(run)}`);
    return new Response(JSON.stringify(run), { headers: { "content-type": "application/json" } });
  } catch (e) {
    // never the RPC URL (it can hold the key)
    const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC");
    console.log(`backfill-deposits failed: ${msg}`);
    return new Response(JSON.stringify({ error: msg }), { status: 500, headers: { "content-type": "application/json" } });
  }
};

export const config = { schedule: "*/10 * * * *" };
