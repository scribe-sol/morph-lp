// pump.fun creator fees: how much the coin's creator can claim, and the instructions to claim it.
// Uses pump.fun's official SDK, which covers both vaults (bonding curve and PumpSwap after graduation).
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";

export async function creatorFeeBalance(conn, creator) {
  const sdk = new OnlinePumpSdk(conn);
  const lamports = await sdk.getCreatorVaultBalanceBothPrograms(creator);
  return Number(lamports.toString()) / 1e9;
}

export async function creatorFeeClaimIxs(conn, creator) {
  const sdk = new OnlinePumpSdk(conn);
  return sdk.collectCoinCreatorFeeInstructions(creator, creator);
}
