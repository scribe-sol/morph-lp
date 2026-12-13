import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { treasuryTxOk, treasuryAta } from "../keeper-src/feesplit.mjs";
const me = Keypair.generate().publicKey, tr = Keypair.generate().publicKey, evil = Keypair.generate().publicKey;
const mint = new PublicKey("797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe"), TP = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
function build({ lam = 5_000_000, raw = 1000n * 10n ** 6n, to = tr, dst, auth = me, extra } = {}) {
  const tx = new Transaction(); tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120000 }));
  tx.add(SystemProgram.transfer({ fromPubkey: me, toPubkey: to, lamports: lam }));
  const d = new PublicKey(dst || treasuryAta(tr.toBase58(), mint.toBase58(), TP.toBase58()));
  tx.add(new TransactionInstruction({ programId: ATA, data: Buffer.from([1]), keys: [me, d, tr, mint, SystemProgram.programId, TP].map((p, i) => ({ pubkey: p, isSigner: i === 0, isWritable: i < 2 })) }));
  const data = Buffer.alloc(10); data.writeUInt8(12, 0); data.writeBigUInt64LE(raw, 1); data.writeUInt8(6, 9);
  tx.add(new TransactionInstruction({ programId: TP, data, keys: [Keypair.generate().publicKey, mint, d, auth].map((p, i) => ({ pubkey: p, isSigner: i === 3, isWritable: i === 0 || i === 2 })) }));
  if (extra) tx.add(extra);
  tx.feePayer = me; tx.recentBlockhash = Keypair.generate().publicKey.toBase58(); return tx;
}
const o = { me: me.toBase58(), mint: mint.toBase58(), treasury: tr.toBase58(), maxLamports: 5_000_000n, maxCoin: 1000 };
const cases = {
  good: [build(), true],
  "too much SOL": [build({ lam: 6_000_000 }), false],
  "too much coin": [build({ raw: 1001n * 10n ** 6n }), false],
  "SOL to someone else": [build({ to: evil }), false],
  "coin to another account": [build({ dst: Keypair.generate().publicKey.toBase58() }), false],
  "extra instruction": [build({ extra: SystemProgram.transfer({ fromPubkey: me, toPubkey: evil, lamports: 1 }) }), false],
};
for (const [n, [tx, want]] of Object.entries(cases)) console.log(treasuryTxOk(tx, o) === want ? "PASS" : "FAIL", n);
const t2 = build(); t2.feePayer = evil; console.log(treasuryTxOk(t2, o) === false ? "PASS" : "FAIL", "paid by someone else");
