// GET /api/pool?address=<DLMM pool>  →  live pool parameters for the app
import { handle, handleCached, loadPool } from "../lib/dlmm.mjs";
import { volatilityOf } from "../lib/rebalance.mjs";

export default handleCached(10, async (req) => {
  const address = new URL(req.url).searchParams.get("address");
  const { dlmm } = await loadPool(address);
  const active = await dlmm.getActiveBin();
  const fee = dlmm.getFeeInfo();
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  // real liquidity around price: value of each bin in token Y, offsets -70..+70
  const { bins } = await dlmm.getBinsAroundActiveBin(70, 70);
  const depthY = new Array(141).fill(0), sideY = new Array(141).fill(0);
  for (const b of bins) {
    const o = b.binId - active.binId;
    if (o < -70 || o > 70) continue;
    sideY[o + 70] = Number(b.yAmount.toString()) / 10 ** decY;
    depthY[o + 70] = (Number(b.xAmount.toString()) / 10 ** decX) * Number(b.pricePerToken) + sideY[o + 70];
  }
  return {
    volatility: volatilityOf(dlmm),
    address,
    binStep: dlmm.lbPair.binStep,
    activeBinId: active.binId,
    price: Number(active.pricePerToken), // token Y per token X
    mintX: dlmm.lbPair.tokenXMint.toBase58(),
    mintY: dlmm.lbPair.tokenYMint.toBase58(),
    decimalsX: decX,
    decimalsY: decY,
    baseFeePct: Number(fee.baseFeeRatePercentage),
    depthY,
    sideY, // the token-Y part of each bin's value
  };
});

export const config = { path: "/api/pool" };
