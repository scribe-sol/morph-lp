import { PublicKey, TransactionInstruction } from "@solana/web3.js";
/** BurnChecked, for either token program. raw: BigInt. */
export function burnIx({ program, account, mint, owner, raw, decimals }) {
  const data = Buffer.alloc(10);
  data.writeUInt8(15, 0); data.writeBigUInt64LE(raw, 1); data.writeUInt8(decimals, 9);
  const k = (x, isWritable, isSigner = false) => ({ pubkey: new PublicKey(x), isSigner, isWritable });
  return new TransactionInstruction({ programId: new PublicKey(program), data, keys: [k(account, true), k(mint, true), k(owner, false, true)] });
}
