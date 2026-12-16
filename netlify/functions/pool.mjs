// GET /api/pool?address=<DLMM pool>  →  live pool parameters for the app
// GET /api/pool?address=<DLMM pool>&from=<offset>&to=<offset>  →  { activeBinId, missingBinArrays }: how many of the bin
//   arrays covering active+from .. active+to don't exist yet (a deposit there creates them, about 0.0715 SOL rent each)
import BN from "bn.js";
import { handle, handleCached, loadPool, HttpError } from "../lib/dlmm.mjs";
import { volatilityOf } from "../lib/rebalance.mjs";
import dlmmPkg from "../lib/dlmm-sdk.cjs";

export default handleCached(10, async (req) => {
  const q = new URL(req.url).searchParams, address = q.get("address");
  const { dlmm, conn } = await loadPool(address);
  if (q.has("from") || q.has("to")) {
    const from = Number(q.get("from")), to = Number(q.get("to"));
    if (!Number.isInteger(from) || !Number.isInteger(to) || to < from || Math.abs(from) > 400 || Math.abs(to) > 400) throw new HttpError(400, "from/to must be bin offsets, from <= to, within ±400");
    const activeBinId = (await dlmm.getActiveBin()).binId;
    const a = dlmmPkg.binIdToBinArrayIndex(new BN(activeBinId + from)).toNumber(), b = dlmmPkg.binIdToBinArrayIndex(new BN(activeBinId + to)).toNumber();
    const keys = [];
    for (let i = a; i <= b; i++) keys.push(dlmmPkg.deriveBinArray(dlmm.pubkey, new BN(i), dlmm.program.programId)[0]);
    const infos = await conn.getMultipleAccountsInfo(keys);
    return { activeBinId, missingBinArrays: infos.filter((x) => !x).length };
  }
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
