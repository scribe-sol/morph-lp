// pump.fun creator fees: how much the coin's creator can claim, and the instructions to claim it.
// Uses pump.fun's official SDK, which covers both vaults (bonding curve and PumpSwap after graduation).
// The SDK is loaded when first used (the bundler still inlines it): its ESM build can't load in plain Node,
// so tests can import trimCreatorClaim from here without it.
import { PublicKey } from "@solana/web3.js";

const PUMP_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const PUMP_AMM_ID = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
const ATA_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const pumpSdk = async (conn) => new (await import("@pump-fun/pump-sdk")).OnlinePumpSdk(conn);

export async function creatorFeeBalance(conn, creator) {
  const sdk = await pumpSdk(conn);
  const lamports = await sdk.getCreatorVaultBalanceBothPrograms(creator);
  return Number(lamports.toString()) / 1e9;
}

/**
 * When the creator's PumpSwap vault token account doesn't exist yet (a coin that hasn't graduated), the SDK creates
 * it for the vault, paid by the creator, before the PumpSwap claim. There is nothing to collect there, and the keeper's
 * guard refuses creating a token account for someone else, so that whole claim would be refused (and every re-morph
 * with it). Then keep only the bonding-curve claim. `ixs`: what the SDK returned.
 */
export function trimCreatorClaim(ixs, creator) {
  creator = new PublicKey(creator).toBase58();
  const amm = ixs.find((i) => i.programId.toBase58() === PUMP_AMM_ID);
  const vaultAta = amm?.keys[4]?.pubkey.toBase58(); // collect_coin_creator_fee: [quote_mint, quote_token_program, coin_creator, vault_authority, vault_ata, ...]
  const createsVault = ixs.some((i) => i.programId.toBase58() === ATA_ID && i.keys[1]?.pubkey.toBase58() === vaultAta && i.keys[2]?.pubkey.toBase58() !== creator);
  return createsVault ? ixs.filter((i) => i.programId.toBase58() === PUMP_ID) : ixs;
}

export async function creatorFeeClaimIxs(conn, creator) {
  const sdk = await pumpSdk(conn);
  return trimCreatorClaim(await sdk.collectCoinCreatorFeeInstructions(creator, creator), creator);
}
