// POST /api/burn { owner, mint, amount }  → { tx }  (amount in whole tokens)
// Builds an unsigned transaction that burns `amount` of the owner's own tokens (BurnChecked).
// Used by the keeper's Last Stand agent. It only burns: no transfers, no swaps.
import { PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { connection, handle, HttpError, pubkey, withPriority } from "../lib/dlmm.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet"), mint = pubkey(b.mint, "mint");
  const amount = Number(b.amount);
  if (!(amount > 0 && Number.isFinite(amount))) throw new HttpError(400, "invalid amount");
  const conn = await connection();
  const mi = await conn.getParsedAccountInfo(mint);
  const programId = mi.value?.owner;
  const decimals = mi.value?.data?.parsed?.info?.decimals;
  if (!programId || decimals == null) throw new HttpError(400, "not a token mint");
  const accts = await conn.getParsedTokenAccountsByOwner(owner, { mint });
  const acct = accts.value.map((a) => ({ pk: a.pubkey, raw: BigInt(a.account.data.parsed.info.tokenAmount.amount) })).sort((x, y) => (y.raw > x.raw ? 1 : -1))[0];
  const raw = BigInt(Math.floor(amount * 10 ** decimals));
  if (!acct || acct.raw < raw) throw new HttpError(400, "not enough tokens in the wallet");
  const data = Buffer.alloc(10);
  data.writeUInt8(15, 0); data.writeBigUInt64LE(raw, 1); data.writeUInt8(decimals, 9);
  const ix = new TransactionInstruction({ programId: new PublicKey(programId), data,
    keys: [{ pubkey: acct.pk, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: true }, { pubkey: owner, isSigner: true, isWritable: false }] });
  const tx = new Transaction().add(ix);
  withPriority(tx, 200_000);
  tx.feePayer = owner;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  return { tx: tx.serialize({ requireAllSignatures: false }).toString("base64"), raw: raw.toString(), decimals };
});

export const config = { path: "/api/burn" };
