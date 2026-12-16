// GET /api/stats → the whole project in one place: every Morph keeper's latest signed report added up
// (LP fees, what price moves took, value vs simply holding, creator fees), per coin with links to check it
// on-chain, and day-by-day fees from daily snapshots. Read-only.
import { getStore } from "@netlify/blobs";
import { handleCached } from "../lib/dlmm.mjs";
import { listCoins } from "../lib/registry.mjs";

const SEED = [{ pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe" }];
const r6 = (x) => Math.round((Number(x) || 0) * 1e6) / 1e6;

export default handleCached(120, async () => {
  const swarm = getStore({ name: "swarm" }), daily = getStore({ name: "swarm-daily" });
  const mintOf = new Map();
  for (const c of [...SEED, ...(await listCoins().catch(() => []))]) mintOf.set(`${c.pool}:${c.owner}`, c.mint);
  const { blobs } = await swarm.list();
  const reports = (await Promise.all(blobs.slice(0, 200).map((b) => swarm.get(b.key, { type: "json" }).catch(() => null)))).filter(Boolean);
  const now = Date.now();
  const coins = reports.map((r) => {
    const fees = Number(r.instinct?.feesTotal) || (r.agents || []).reduce((t, a) => t + (Number(a.feesTotal) || 0), 0);
    const lost = Number(r.instinct?.lossTotal) || 0, t = r.armor?.truth || null;
    return {
      pool: r.pool, owner: r.owner, mint: mintOf.get(`${r.pool}:${r.owner}`) || null, backstopPool: r.backstopPool || null,
      active: now - Number(r.at) < 30 * 60_000, at: Number(r.at), generation: r.generation || null,
      feesSol: r6(fees), lostSol: r6(lost), netSol: r6(fees - lost), lossTrackedSince: r.instinct?.since || null,
      inRange24h: r.armor?.range?.pct24h ?? null,
      valueSol: t ? r6(t.valueSol) : null, holdSol: t ? r6(t.holdSol) : null, vsHoldSol: t ? r6(t.vsHoldSol) : null, vsHoldPct: t?.vsHoldPct ?? null,
      truthSince: t?.since || null, creatorFeesSol: t ? r6(t.creatorFeesSol) : null, compoundedSol: t ? r6(t.compoundedSol) : null,
      outSol: t ? r6(t.outSol) : null, feesSinceSol: t ? r6(t.feesSol) : null, priceChangePct: t?.priceChangePct ?? null,
      hold5050Sol: t?.hold5050Sol != null ? r6(t.hold5050Sol) : null, vs5050Sol: t?.vs5050Sol != null ? r6(t.vs5050Sol) : null, vs5050Pct: t?.vs5050Pct ?? null,
      // vs holding the mix the user chose (sol / token / mix); reports from before it existed: null
      holdBasis: t && ["sol", "token", "mix"].includes(t.holdBasis) ? t.holdBasis : null,
      holdBasisSol: t?.holdBasisSol != null ? r6(t.holdBasisSol) : null, vsBasisSol: t?.vsBasisSol != null ? r6(t.vsBasisSol) : null, vsBasisPct: t?.vsBasisPct ?? null,
      regime: r.regime?.name || null, jit24h: r.jit?.last24h ?? null,
    };
  }).filter((c) => now - c.at < 14 * 86_400_000).sort((a, b) => b.feesSol - a.feesSol);
  const sum = (k) => r6(coins.reduce((t, c) => t + (Number(c[k]) || 0), 0));
  const withTruth = coins.filter((c) => c.valueSol != null);
  const withBasis = withTruth.some((c) => c.holdBasis != null && c.vsBasisSol != null);
  // daily: each pool's fees counter at the end of each day; a day's fees = today's counter minus the day before's
  const days = [];
  for (let i = 34; i >= 0; i--) days.push(new Date(now - i * 86_400_000).toISOString().slice(0, 10));
  const snaps = new Map(); // pool:owner -> Map(day -> fees)
  await Promise.all(days.map(async (d) => {
    const { blobs: bs } = await daily.list({ prefix: `day:${d}:` }).catch(() => ({ blobs: [] }));
    await Promise.all(bs.map(async (b) => {
      const v = await daily.get(b.key, { type: "json" }).catch(() => null); if (!v) return;
      const k = `${v.pool}:${v.owner}`; if (!snaps.has(k)) snaps.set(k, new Map());
      snaps.get(k).set(d, Number(v.fees) || 0);
    }));
  }));
  const series = days.map((d, i) => {
    let fees = 0, tracked = 0;
    for (const m of snaps.values()) {
      if (!m.has(d)) continue;
      tracked++;
      const prev = i > 0 ? m.get(days[i - 1]) : undefined;
      // a pool's first tracked day has no "day before", so it isn't counted (its counter started before tracking)
      if (prev !== undefined) fees += Math.max(0, m.get(d) - prev);
    }
    return { day: d, feesSol: r6(fees), pools: tracked };
  });
  const firstTracked = series.find((x) => x.pools > 0)?.day || null;
  const last7 = series.slice(-7), prev7 = series.slice(-14, -7);
  return {
    at: now,
    totals: {
      coins: new Set(coins.map((c) => c.mint || c.pool)).size, keepers: coins.length, activeKeepers: coins.filter((c) => c.active).length,
      feesSol: sum("feesSol"), lostSol: sum("lostSol"), netSol: r6(sum("feesSol") - sum("lostSol")),
      valueSol: r6(withTruth.reduce((t, c) => t + c.valueSol, 0)), holdSol: r6(withTruth.reduce((t, c) => t + c.holdSol, 0)),
      vsHoldSol: r6(withTruth.reduce((t, c) => t + c.vsHoldSol, 0)), creatorFeesSol: sum("creatorFeesSol"),
      // each keeper against its own chosen mix; a keeper without one counts as holding what went in (its holdSol)
      // (null until at least one keeper reports a basis)
      holdBasisSol: withBasis ? r6(withTruth.reduce((t, c) => t + (c.holdBasisSol ?? c.holdSol), 0)) : null,
      vsBasisSol: withBasis ? r6(withTruth.reduce((t, c) => t + (c.vsBasisSol ?? c.vsHoldSol), 0)) : null,
      fees7dSol: r6(last7.reduce((t, x) => t + x.feesSol, 0)), feesPrev7dSol: r6(prev7.reduce((t, x) => t + x.feesSol, 0)),
      fees24hSol: series[series.length - 1]?.feesSol ?? 0,
    },
    dailyTrackedSince: firstTracked, daily: series.filter((x) => !firstTracked || x.day >= firstTracked), coins,
  };
});

export const config = { path: "/api/stats" };
