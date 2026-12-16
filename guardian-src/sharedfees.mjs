// Creator fees for hosted keepers. pump.fun "creator fee sharing" lets a coin's creator make the keeper wallet a fee
// recipient (pump.fun allows one such change after launch, then it is locked). Paying the shares out is
// permissionless: anyone can send pump's distribute_creator_fees, and the SOL goes straight to every recipient's
// wallet. So the Guardian sends it with its own wallet as fee payer; the keeper wallet signs nothing, needs no new
// Turnkey permission, and the keeper adds the SOL to the pool on its next sweep like any other SOL sent to it.
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";

export const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const PUMP_FEES = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
const CB = ComputeBudgetProgram.programId.toBase58();
const SDK = async () => await import("@pump-fun/pump-sdk");
// the Guardian's wallet pays the network fee and, at most, a little rent for a sweep; never more than this per payout
export const MAX_PAYER_COST = 3_000_000; // lamports (0.003 SOL)

export const sharingConfigPda = (mint) => PublicKey.findProgramAddressSync([Buffer.from("sharing-config"), new PublicKey(mint).toBuffer()], new PublicKey(PUMP_FEES))[0];

/** Is `keeper` a recipient of this coin's pump.fun creator fees? { shared, shareBps, active } */
export async function sharedFeeStatus(conn, mint, keeper) {
  const cfgAddr = sharingConfigPda(mint);
  const info = await conn.getAccountInfo(cfgAddr, "confirmed");
  if (!info || info.owner.toBase58() !== PUMP_FEES) return { shared: false, shareBps: 0, active: false };
  const sdk = await SDK();
  const c = sdk.PUMP_SDK.decodeSharingConfig(info);
  const me = (c.shareholders || []).find((s) => s.address.toBase58() === keeper);
  const status = c.status && typeof c.status === "object" ? Object.keys(c.status)[0] : c.status;
  const active = status == null || /active|1/i.test(String(status));
  return { shared: !!me, shareBps: me ? Number(me.shareBps ?? me.share_bps ?? 0) : 0, active };
}

/** Only pump's own fee instructions (and a compute budget) may go in a payout the Guardian signs. */
export function checkPayoutIxs(ixs, payer) {
  const ok = new Set([PUMP, PUMP_AMM, CB]);
  for (const ix of ixs) {
    const p = ix.programId.toBase58();
    if (!ok.has(p)) throw new Error(`creator-fee payout has an unexpected program ${p}`);
    for (const k of ix.keys) if (k.isSigner && !k.pubkey.equals(payer)) throw new Error("creator-fee payout wants another signer");
  }
  return true;
}

/**
 * Pay out a shared coin's creator fees if there is enough to pay out. The Guardian (`payer`, a Keypair) signs as fee
 * payer only. Returns { sent: sig } or { skipped: reason }. Nothing is sent unless a test run shows the Guardian
 * pays at most MAX_PAYER_COST and the keeper wallet receives SOL.
 */
export async function payOutSharedFees({ conn, mint, keeper, payer, minKeeperLamports = 5_000_000 }) {
  const st = await sharedFeeStatus(conn, mint, keeper);
  if (!st.shared) return { skipped: "not a fee recipient" };
  if (!st.active) return { skipped: "fee sharing paused" };
  const sdk = await SDK();
  const online = new sdk.OnlinePumpSdk(conn);
  const m = new PublicKey(mint);
  const min = await online.getMinimumDistributableFee(m, payer.publicKey);
  if (!min.canDistribute) return { skipped: "not enough fees yet" };
  const keeperShare = BigInt(min.distributableFees.toString()) * BigInt(st.shareBps) / 10000n;
  if (keeperShare < BigInt(minKeeperLamports)) return { skipped: `keeper's share is small (${Number(keeperShare) / 1e9} SOL)` };
  const { instructions } = await online.buildDistributeCreatorFeesInstructions(m, { payer: payer.publicKey });
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }), ...instructions];
  checkPayoutIxs(ixs, payer.publicKey);
  const bh = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
  tx.sign(payer);
  // test run: the Guardian may only pay a little, and the keeper wallet must actually receive SOL
  const K = new PublicKey(keeper);
  const [pre, preK] = await Promise.all([conn.getBalance(payer.publicKey, "confirmed"), conn.getBalance(K, "confirmed")]);
  const sim = await conn.simulateTransaction(tx, undefined, [payer.publicKey, K]);
  if (sim.value.err) return { skipped: `test run failed: ${JSON.stringify(sim.value.err)}` };
  const [postP, postK] = (sim.value.accounts || []).map((a) => (a ? a.lamports : null));
  if (postP == null || postK == null) return { skipped: "test run didn't show balances" };
  if (pre - postP > MAX_PAYER_COST) return { skipped: `would cost the Guardian ${(pre - postP) / 1e9} SOL` };
  if (postK - preK <= 0) return { skipped: "test run sent nothing to the keeper wallet" };
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const c = await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
  if (c?.value?.err) throw new Error(`creator-fee payout ${sig} failed on-chain: ${JSON.stringify(c.value.err)}`);
  return { sent: sig, keeperLamports: postK - preK };
}
