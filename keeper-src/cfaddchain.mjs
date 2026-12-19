// Creator fees into the wall (keeper-src/cfadd.mjs): the chain side. The keeper's own RPC (settings "rpc"), the pinned
// Meteora SDK (its add_liquidity_by_strategy2 builder) and pump.fun's SDK (the creator-fee claim, as /api/rebalance builds
// it: netlify/lib/creatorfees.mjs). Loaded only when settings turn the mode on (keeper-src/entry.mjs imports it on
// demand), so a keeper with it off never loads any of this. Reads, builds and simulates only: nothing here signs or sends.
import "../netlify/lib/shim.mjs";
import { Connection, PublicKey, Transaction, TransactionInstruction, SystemProgram, ComputeBudgetProgram, Message, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { creatorFeeBalance, creatorFeeClaimIxs } from "../netlify/lib/creatorfees.mjs";
import { poolInfo } from "./sniperguard.mjs";
import { PROGRAMS } from "./txguard.mjs";
import { WSOL, ADD_BY_STRATEGY2 } from "./cfadd.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const StrategyType = dlmmPkg.StrategyType;
// compute budget: from the values Morph transactions use (netlify/lib/dlmm.mjs CU_LIMITS / CU_PRICES); 600,000 units at
// 50,000 micro-lamports is 0.00003 SOL of priority fee
export const CU_LIMIT = 600_000, CU_PRICE = 50_000;
const ata = (owner, mint, prog) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), new PublicKey(prog).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(PROGRAMS.ATA))[0];

/**
 * The add, as one legacy transaction: compute budget, the creator-fee claim (pump.fun's own instructions), then wrap the
 * planned SOL into this wallet's wrapped-SOL account (created if missing: the claim may have just closed it), the one
 * Meteora add, and close the wrapped-SOL account back to this wallet. addIx: the add_liquidity_by_strategy2 instruction
 * the SDK built. Unsigned.
 */
export function composeAddTx({ me, claimIxs = [], addIx, lamports, blockhash, cuLimit = CU_LIMIT, cuPrice = CU_PRICE }) {
  const owner = new PublicKey(me), wsol = ata(owner, WSOL, PROGRAMS.TOKEN);
  const tokenProg = new PublicKey(PROGRAMS.TOKEN), mint = new PublicKey(WSOL);
  const createWsol = new TransactionInstruction({ programId: new PublicKey(PROGRAMS.ATA), data: Buffer.from([1]), keys: [
    { pubkey: owner, isSigner: true, isWritable: true }, { pubkey: wsol, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: false },
    { pubkey: mint, isSigner: false, isWritable: false }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: tokenProg, isSigner: false, isWritable: false }] });
  const sync = new TransactionInstruction({ programId: tokenProg, data: Buffer.from([17]), keys: [{ pubkey: wsol, isSigner: false, isWritable: true }] });
  const close = new TransactionInstruction({ programId: tokenProg, data: Buffer.from([9]), keys: [
    { pubkey: wsol, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }] });
  const tx = new Transaction({ feePayer: owner, recentBlockhash: blockhash });
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }),
    ...claimIxs, createWsol, SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsol, lamports: BigInt(lamports) }), sync, addIx, close);
  return tx;
}

/** The one add_liquidity_by_strategy2 instruction out of what the SDK built (anything else Meteora in it: refused). */
export function addIxOf(sdkTx) {
  const dl = sdkTx.instructions.filter((ix) => ix.programId.toBase58() === PROGRAMS.DLMM);
  if (dl.length !== 1 || Buffer.from(dl[0].data).subarray(0, 8).toString("hex") !== ADD_BY_STRATEGY2) throw new Error("the Meteora SDK built more than one add (a missing bin array?): not sent");
  return dl[0];
}

export function cfAddChain({ rpc, me, pool, coin }) {
  const conn = new Connection(rpc, "confirmed");
  const owner = new PublicKey(me);
  return {
    async read() {
      const dlmm = await DLMM.create(conn, new PublicKey(pool));
      const info = poolInfo(dlmm);
      if (info.mintY !== WSOL || info.mintX === WSOL) throw new Error("the pool needs the coin as token X and SOL as token Y");
      if (coin && info.mintX !== coin) throw new Error("the pool's token X isn't the coin in settings");
      if ((dlmm.tokenX.transferHookAccountMetas || []).length || (dlmm.tokenY.transferHookAccountMetas || []).length) throw new Error("the coin has a transfer hook: not supported");
      const { activeBin, userPositions } = await dlmm.getPositionsByUserAndLbPair(owner);
      const coinAta = ata(owner, info.mintX, info.tokenProgramX), wsolAta = ata(owner, WSOL, PROGRAMS.TOKEN);
      const [claimable, accts] = await Promise.all([creatorFeeBalance(conn, owner), conn.getMultipleAccountsInfo([owner, coinAta, wsolAta], "confirmed")]);
      const coinRaw = accts[1] && accts[1].data?.length >= 72 ? Buffer.from(accts[1].data).readBigUInt64LE(64) : null;
      return { dlmm, pool: info, activeBinId: activeBin.binId, walletSol: (accts[0]?.lamports || 0) / 1e9, claimable: Number(claimable) || 0, coinAta: coinAta.toBase58(), wsolAta: wsolAta.toBase58(),
        positions: userPositions.map((p) => ({ address: p.publicKey.toBase58(), lowerBinId: p.positionData.lowerBinId, upperBinId: p.positionData.upperBinId })),
        pre: { lamports: accts[0]?.lamports ?? null, coin: coinRaw, wsolLamports: accts[2]?.lamports || 0 } };
    },
    async build(dlmm, plan) {
      const claimIxs = await creatorFeeClaimIxs(conn, owner);
      if (!claimIxs.length) throw new Error("no creator-fee claim to make");
      const sdkTx = await dlmm.addLiquidityByStrategy({ positionPubKey: new PublicKey(plan.position), totalXAmount: new BN(0), totalYAmount: new BN(String(plan.lamports)),
        strategy: { minBinId: plan.minBin, maxBinId: plan.maxBin, strategyType: StrategyType.Spot }, user: owner, slippage: 2.5 });
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      return { tx: composeAddTx({ me, claimIxs, addIx: addIxOf(sdkTx), lamports: plan.lamports, blockhash }), lastValidBlockHeight };
    },
    // the exact message bytes the keeper will sign, run unsigned against today's chain; the wallet and its coin account
    // read back as the transaction would leave them
    async simulate(bytes, addresses) {
      const vtx = new VersionedTransaction(Message.from(Buffer.from(bytes)));
      const r = await conn.simulateTransaction(vtx, { sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed", accounts: { encoding: "base64", addresses } });
      return { err: r.value.err, logs: r.value.logs || [], accounts: r.value.accounts || [] };
    },
    async status(sig) {
      const s = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value?.[0];
      if (!s) return { state: null };
      if (s.err) return { state: "failed" };
      // processed: seen by the network, may still confirm (never treated as gone)
      return { state: ["confirmed", "finalized"].includes(s.confirmationStatus) ? "confirmed" : "seen" };
    },
    // lamports the pool's SOL reserve gained in this (confirmed) transaction: what the add really put in; null if unreadable
    async added(sig, reserveY) {
      for (let i = 0; i < 5; i++) { // a node may not have it yet right after confirmation
        const r = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if (r?.meta) {
          const keys = (r.transaction.message.staticAccountKeys ?? r.transaction.message.accountKeys).map((k) => k.toBase58());
          const idx = keys.indexOf(reserveY);
          const amt = (list) => { const e = (list || []).find((b) => b.accountIndex === idx); return e ? BigInt(e.uiTokenAmount.amount) : null; };
          const pre = amt(r.meta.preTokenBalances), post = amt(r.meta.postTokenBalances);
          return idx >= 0 && pre != null && post != null && post > pre ? Number(post - pre) : null;
        }
        await new Promise((ok) => setTimeout(ok, 1500));
      }
      return null;
    },
    blockHeight: () => conn.getBlockHeight("confirmed"),
  };
}
