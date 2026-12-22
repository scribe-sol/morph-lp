// GET /api/keeper-setup?mint=<coin>[&pool=<pool>][&owner=<wallet>][&ref=<wallet>]
// ref: the wallet in the visitor's referral link; saved once for a community keeper (see lib/referral.mjs).
// owner: set up a keeper for any wallet's own Morph liquidity in the coin's pool (community LPs), not just the dev's.
// Everything the one-click keeper download needs for a coin: its dev wallet, and the dev's Morph (Meteora DLMM)
// pool for it — the coin/SOL pool where the dev wallet holds positions. Read-only; no keys involved.
import { PublicKey } from "@solana/web3.js";
import { getStore } from "@netlify/blobs";
import { connection, DLMM, handleCached, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { positionsOf } from "../lib/rebalance.mjs";
import { listCoins } from "../lib/registry.mjs";
import { creatorOf } from "../lib/creator.mjs";
import { referrerFor, REFERRAL_SHARE, TREASURY } from "../lib/referral.mjs";

const SOL = "So11111111111111111111111111111111111111112";

/** The pool to set the keeper up for: the one asked for (want) if this wallet has liquidity in it, else the first that
 * isn't a Backstop pool. A Backstop pool is never "the" pool, asked for or not: its keeper runs from the main one. */
export function pickPool(pools, want) {
  const asked = want ? pools.find((p) => p.pool === want) : null;
  return want && asked?.role !== "backstop" ? asked : pools.find((p) => p.role !== "backstop");
}

export default handleCached(30, async (req) => {
  const u = new URL(req.url);
  const mint = pubkey(u.searchParams.get("mint"), "coin address");
  const conn = await connection();
  const { creator, source } = await creatorOf(conn, mint).catch(() => ({}));
  const ownerQ = u.searchParams.get("owner");
  const owner = ownerQ ? pubkey(ownerQ, "wallet") : null;
  if (!creator && !owner) throw new HttpError(404, "Couldn't find who launched this coin, so the keeper can't be set up for it.");
  const dev = owner || new PublicKey(creator);
  const community = !!owner && owner.toBase58() !== creator;

  // candidate pools: ones registered with Morph for this coin, plus any coin/SOL DLMM pool the dev holds positions in
  const cands = new Set((await listCoins().catch(() => [])).filter((c) => c.mint === mint.toBase58() && (c.owner === creator || community)).map((c) => c.pool));
  if (mint.toBase58() === "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe") cands.add("9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG");
  const all = await DLMM.getAllLbPairPositionsByUser(conn, dev).catch(() => new Map());
  for (const [pair, info] of all) if (info.tokenX.publicKey.toBase58() === mint.toBase58()) cands.add(pair);
  if (u.searchParams.get("pool")) cands.add(u.searchParams.get("pool"));
  // The keeper's swarm report names its main pool and the Backstop's own 2% pool. The Backstop pool is part of that
  // keeper, not a pool to run a second keeper on, so it is never picked as "the" Morph pool.
  const store = (() => { try { return getStore({ name: "swarm" }); } catch { return null; } })();
  const reported = new Set(), backstops = new Set();
  if (store) for (const pool of cands) {
    const r = await store.get(`${pool}:${dev.toBase58()}`, { type: "json" }).catch(() => null);
    if (r && !r.none) { reported.add(pool); if (r.backstopPool) backstops.add(r.backstopPool); }
  }
  const registered = new Set((await listCoins().catch(() => [])).filter((c) => c.mint === mint.toBase58()).map((c) => c.pool));
  const pools = [];
  for (const pool of cands) {
    try {
      const { dlmm } = await loadPool(pool);
      if (dlmm.tokenX.publicKey.toBase58() !== mint.toBase58() || dlmm.tokenY.publicKey.toBase58() !== SOL) continue; // keeper runs coin/SOL pools
      const { positions, activeBin } = await positionsOf(dlmm, dev);
      if (!positions.length) continue;
      const decX = dlmm.tokenX.mint.decimals;
      const sol = positions.reduce((t, p) => t + Number(p.positionData.totalYAmount) / 1e9, 0);
      const coin = positions.reduce((t, p) => t + Number(p.positionData.totalXAmount) / 10 ** decX, 0);
      const price = Number(activeBin?.pricePerToken) || 0; // SOL per coin
      const value = sol + coin * price;
      const role = backstops.has(pool) ? "backstop" : reported.has(pool) ? "main" : "other";
      pools.push({ pool, role, positions: positions.length, sol: Math.round(sol * 1e4) / 1e4, valueSol: Math.round(value * 1e4) / 1e4, binStep: dlmm.lbPair.binStep, registered: registered.has(pool) });
    } catch {}
  }
  // main pool first: the one the keeper already reports for, then pools registered with Morph, then by total value
  // (SOL plus coin at today's price). Backstop pools go last.
  const rank = (p) => (p.role === "main" ? 0 : p.role === "backstop" ? 3 : p.registered ? 1 : 2);
  pools.sort((a, b) => rank(a) - rank(b) || b.valueSol - a.valueSol || b.positions - a.positions);
  const main = pickPool(pools, u.searchParams.get("pool"));
  return {
    mint: mint.toBase58(), devWallet: creator || null, devSource: source, wallet: dev.toBase58(), community,
    pool: main?.pool || null, pools,
    ready: !!main,
    // community keepers send this wallet 5% of their LP fees (the Morph treasury, which adds liquidity to the main pool)
    treasury: community ? TREASURY : null,
    // a referrer gets 2 of those 5 points; the LP pays the same 5% either way
    referrer: community && main ? await referrerFor(mint.toBase58(), dev.toBase58(), u.searchParams.get("ref")) : null,
    referralShare: REFERRAL_SHARE,
    next: main ? `Download the keeper, paste ${community ? "your wallet's" : "the dev wallet's"} key into dev-key.txt on your own PC, and start it.` :
      `${community ? "This wallet" : "This dev wallet"} has no Morph liquidity for this coin yet. Deploy it first in the Morph app, then come back.`,
  };
});

export const config = { path: "/api/keeper-setup" };
