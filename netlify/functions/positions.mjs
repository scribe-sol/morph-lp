// GET /api/positions?pool=<pool>&owner=<wallet>
// The wallet's positions in this pool, the shape's centre and how far price has drifted from it.
import { handle, handleCached, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { positionsOf, summarize } from "../lib/rebalance.mjs";

export default handleCached(10, async (req) => {
  const u = new URL(req.url);
  const owner = pubkey(u.searchParams.get("owner"), "wallet");
  const { dlmm } = await loadPool(u.searchParams.get("pool"));
  const { activeBin, positions } = await positionsOf(dlmm, owner);
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  return {
    activeBinId: activeBin.binId,
    price: Number(activeBin.pricePerToken),
    summary: summarize(positions, activeBin.binId, decX, decY),
    positions: positions.map((p) => ({
      address: p.publicKey.toBase58(),
      lowerBinId: p.positionData.lowerBinId,
      upperBinId: p.positionData.upperBinId,
      amountX: Number(p.positionData.totalXAmount) / 10 ** decX,
      amountY: Number(p.positionData.totalYAmount) / 10 ** decY,
      feeX: Number(p.positionData.feeX.toString()) / 10 ** decX,
      feeY: Number(p.positionData.feeY.toString()) / 10 ** decY,
    })),
  };
});

export const config = { path: "/api/positions" };
