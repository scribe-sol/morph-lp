// GET /api/referrals?wallet=<wallet> → what that wallet has referred and what it has been paid.
// Coins it brought to Morph, LP keepers it referred, and, per keeper, the referral share sent so far
// (from each keeper's signed report). Read-only.
import { getStore } from "@netlify/blobs";
import { handleCached, pubkey } from "../lib/dlmm.mjs";
import { referralsOf, REFERRAL_SHARE } from "../lib/referral.mjs";
import { listCoins } from "../lib/registry.mjs";

export default handleCached(60, async (req) => {
  const wallet = pubkey(new URL(req.url).searchParams.get("wallet"), "wallet").toBase58();
  const refs = await referralsOf(wallet);
  const coins = refs.filter((r) => r.kind === "coin").map((r) => r.mint);
  const swarm = getStore({ name: "swarm" });
  const { blobs } = await swarm.list();
  const reports = (await Promise.all(blobs.map((b) => swarm.get(b.key, { type: "json" }).catch(() => null)))).filter((r) => r && !r.none);
  const reg = await listCoins().catch(() => []);
  const mintOf = (pool) => reg.find((c) => c.pool === pool)?.mint || null;
  const keepers = reports.filter((r) => r.feeSplit?.referrer === wallet).map((r) => ({
    pool: r.pool, owner: r.owner, mint: mintOf(r.pool), paidSol: r.feeSplit.toReferrer || 0, paidCoin: r.feeSplit.referrerCoin || 0,
    owedSol: r.feeSplit.owedRefSol || 0, at: r.at,
  }));
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return {
    wallet, share: REFERRAL_SHARE,
    coins: refs.filter((r) => r.kind === "coin").map((r) => ({ mint: r.mint, dev: r.owner, at: r.at })),
    lps: refs.filter((r) => r.kind === "lp").map((r) => ({ mint: r.mint, owner: r.owner, at: r.at })),
    keepers, paidSol: r6(keepers.reduce((t, k) => t + k.paidSol, 0)), owedSol: r6(keepers.reduce((t, k) => t + k.owedSol, 0)),
    coinsReferred: coins.length,
  };
});

export const config = { path: "/api/referrals" };
