// "Send creator fees to the keeper" (Phase 12, part 2): the transaction that makes a hosted keeper wallet a recipient of
// a pump.fun coin's creator fees. pump.fun takes ONE such change and then locks it, so it is only ever built when the
// coin's creator asks for it, for the keeper wallet on record, and the page checks it again before the wallet signs.
import { PublicKey, Transaction } from "@solana/web3.js";
import { SOL } from "./venues.mjs";

/** Unsigned: leftover fees swept to the creator, fee sharing made for the coin, `pct`% to the keeper and the rest to the creator. */
export async function buildShareTx({ mint, creator, keeper, pct }) {
  const { PUMP_SDK } = await import("@pump-fun/pump-sdk");
  const m = new PublicKey(mint), c = new PublicKey(creator), k = new PublicKey(keeper), bps = pct * 100;
  return new Transaction().add(
    await PUMP_SDK.sweepCreatorFeeInstruction({ payer: c, mint: m, creator: c, quoteMint: new PublicKey(SOL) }),
    await PUMP_SDK.createFeeSharingConfig({ creator: c, mint: m, pool: null }),
    await PUMP_SDK.updateFeeShares({ authority: c, mint: m, currentShareholders: [c], bondingCurveComplete: false,
      newShareholders: [{ address: k, shareBps: bps }, ...(bps < 10_000 ? [{ address: c, shareBps: 10_000 - bps }] : [])] }),
  );
}
