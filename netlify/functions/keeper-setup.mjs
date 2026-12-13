// GET /api/keeper-setup?mint=<coin>[&pool=<pool>][&owner=<wallet>]
// owner: set up a keeper for any wallet's own Morph liquidity in the coin's pool (community LPs), not just the dev's.
// Everything the one-click keeper download needs for a coin: its dev wallet, and the dev's Morph (Meteora DLMM)
// pool for it — the coin/SOL pool where the dev wallet holds positions. Read-only; no keys involved.
import { PublicKey } from "@solana/web3.js";
import { connection, DLMM, handleCached, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { positionsOf } from "../lib/rebalance.mjs";
import { listCoins } from "../lib/registry.mjs";
import { creatorOf } from "../lib/creator.mjs";

const SOL = "So11111111111111111111111111111111111111112";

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
  const pools = [];
  for (const pool of cands) {
    try {
      const { dlmm } = await loadPool(pool);
      if (dlmm.tokenX.publicKey.toBase58() !== mint.toBase58() || dlmm.tokenY.publicKey.toBase58() !== SOL) continue; // keeper runs coin/SOL pools
      const { positions } = await positionsOf(dlmm, dev);
      if (!positions.length) continue;
      const sol = positions.reduce((t, p) => t + Number(p.positionData.totalYAmount) / 1e9, 0);
      pools.push({ pool, positions: positions.length, sol: Math.round(sol * 1e4) / 1e4, binStep: dlmm.lbPair.binStep });
    } catch {}
  }
  pools.sort((a, b) => b.sol - a.sol || b.positions - a.positions);
  const want = u.searchParams.get("pool");
  const main = want ? pools.find((p) => p.pool === want) : pools[0];
  return {
    mint: mint.toBase58(), devWallet: creator || null, devSource: source, wallet: dev.toBase58(), community,
    pool: main?.pool || null, pools,
    ready: !!main,
    // community keepers send this wallet 5% of their LP fees (the Morph treasury, which adds liquidity to the main pool)
    treasury: community ? (process.env.MORPH_TREASURY || "43pSFBi2K8mQMhdS9xxtYuwHkR6WS8S4MtWcAoqMJqA2") : null,
    next: main ? `Download the keeper, paste ${community ? "your wallet's" : "the dev wallet's"} key into dev-key.txt on your own PC, and start it.` :
      `${community ? "This wallet" : "This dev wallet"} has no Morph liquidity for this coin yet. Deploy it first in the Morph app, then come back.`,
  };
});

export const config = { path: "/api/keeper-setup" };
