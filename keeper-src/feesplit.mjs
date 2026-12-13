// Fee split guard: the keeper only signs a treasury transfer that does exactly this and nothing else:
// compute budget, SOL from the owner to the treasury (at most maxLamports), the treasury's own token account for
// this coin (created if missing, paid by the owner) and coin from the owner into exactly that account (at most maxCoin).
import { PublicKey } from "@solana/web3.js";

const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const CB = "ComputeBudget111111111111111111111111111111", SYS = "11111111111111111111111111111111";

export function treasuryAta(treasury, mint, tokenProgram) {
  return PublicKey.findProgramAddressSync([new PublicKey(treasury).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0].toBase58();
}

export function treasuryTxOk(tx, { me, mint, treasury, maxLamports, maxCoin }) {
  if (!treasury || treasury === me || tx.feePayer?.toBase58() !== me) return false;
  let moves = 0;
  for (const ix of tx.instructions) {
    const pid = ix.programId.toBase58(), k = (i) => ix.keys[i]?.pubkey.toBase58(), d = Buffer.from(ix.data);
    if (pid === CB) continue;
    if (pid === SYS) {
      if (d.length !== 12 || d.readUInt32LE(0) !== 2 || k(0) !== me || k(1) !== treasury || d.readBigUInt64LE(4) > maxLamports) return false;
      moves++; continue;
    }
    if (pid === ATA_PROGRAM) {
      if (d.length !== 1 || d[0] !== 1 || k(0) !== me || k(2) !== treasury || k(3) !== mint || !TOKEN.includes(k(5)) || k(1) !== treasuryAta(treasury, mint, k(5))) return false;
      continue;
    }
    if (TOKEN.includes(pid)) {
      if (d.length !== 10 || d[0] !== 12 || k(1) !== mint || k(2) !== treasuryAta(treasury, mint, pid) || k(3) !== me) return false;
      if (d.readBigUInt64LE(1) > BigInt(Math.floor(maxCoin * 10 ** d[9]))) return false; // the decimals byte is checked on-chain against the mint
      moves++; continue;
    }
    return false;
  }
  return moves > 0;
}
