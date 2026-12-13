// POST /api/fee-split { owner, treasury, mint, sol, coin }  → { tx, lamports, raw, decimals }
// Builds an unsigned transaction that sends the Morph treasury its share of an LP's claimed fees:
// `sol` SOL (System transfer) and `coin` of the pool's coin (TransferChecked into the treasury's token account,
// created first if it doesn't exist). Used by the community keeper's fee split. It only transfers to the
// treasury address given: no swaps, no other recipients. The keeper checks every instruction before signing.
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { connection, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";

const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ata = (owner, mint, programId) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), programId.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet"), treasury = pubkey(b.treasury, "treasury");
  if (owner.equals(treasury)) throw new HttpError(400, "treasury is the owner's own wallet");
  const sol = Math.max(0, Number(b.sol) || 0), coin = Math.max(0, Number(b.coin) || 0);
  if (!Number.isFinite(sol) || !Number.isFinite(coin) || (sol <= 0 && coin <= 0)) throw new HttpError(400, "nothing to send");
  const conn = await connection();
  const tx = new Transaction();
  withPriority(tx, 120_000);
  const lamports = Math.floor(sol * 1e9);
  if (lamports > 0) {
    const bal = await conn.getBalance(owner);
    if (bal - lamports < 0.03e9) throw new HttpError(400, "not enough SOL left for fees after the treasury share");
    tx.add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: treasury, lamports }));
  }
  let raw = 0n, decimals = null;
  if (coin > 0) {
    const mint = pubkey(b.mint, "mint");
    const mi = await conn.getParsedAccountInfo(mint);
    const programId = mi.value?.owner;
    decimals = mi.value?.data?.parsed?.info?.decimals;
    if (!programId || decimals == null) throw new HttpError(400, "not a token mint");
    const tp = new PublicKey(programId);
    raw = BigInt(Math.floor(coin * 10 ** decimals));
    const accts = await conn.getParsedTokenAccountsByOwner(owner, { mint });
    const src = accts.value.map((a) => ({ pk: a.pubkey, raw: BigInt(a.account.data.parsed.info.tokenAmount.amount) })).sort((x, y) => (y.raw > x.raw ? 1 : -1))[0];
    if (!src || src.raw < raw) throw new HttpError(400, "not enough coin in the wallet for the treasury share");
    const dst = ata(treasury, mint, tp);
    // create the treasury's token account if missing (idempotent: does nothing if it exists)
    tx.add(new TransactionInstruction({ programId: ATA_PROGRAM, data: Buffer.from([1]), keys: [
      { pubkey: owner, isSigner: true, isWritable: true }, { pubkey: dst, isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: tp, isSigner: false, isWritable: false } ] }));
    const data = Buffer.alloc(10);
    data.writeUInt8(12, 0); data.writeBigUInt64LE(raw, 1); data.writeUInt8(decimals, 9);
    tx.add(new TransactionInstruction({ programId: tp, data, keys: [
      { pubkey: src.pk, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: dst, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false } ] }));
  }
  tx.feePayer = owner;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return { tx: tx.serialize({ requireAllSignatures: false }).toString("base64"), lamports, raw: raw.toString(), decimals };
});

export const config = { path: "/api/fee-split" };
