// Fee split guard: the keeper only signs a treasury transfer that does exactly this and nothing else:
// compute budget (priority fee capped), SOL from the owner to the treasury, the treasury's own token account for this
// coin (created if missing, paid by the owner) and coin from the owner into exactly that account.
// The caps are for the WHOLE transaction, not per instruction: every SOL transfer is added up and the total must be at
// most maxLamports; every coin transfer is added up and the total must be at most maxCoin. A transaction that splits an
// over-cap amount into several transfers that are each under the cap is refused.
// Optional `referrer`: a second allowed destination (SOL to it, coin into its own token account). The caps then cover
// treasury + referrer together. The keeper today sends each its own transaction and leaves `referrer` unset.
import { PublicKey } from "@solana/web3.js";

const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const CB = "ComputeBudget111111111111111111111111111111", SYS = "11111111111111111111111111111111";
/** Most a fee-split transaction may pay in priority fee, in lamports (0.002 SOL, the same as keeper-src/txguard.mjs). */
export const MAX_SPLIT_PRIORITY_LAMPORTS = 2_000_000n;

export function treasuryAta(treasury, mint, tokenProgram) {
  return PublicKey.findProgramAddressSync([new PublicKey(treasury).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0].toBase58();
}

// the coin cap in raw units for a mint with `dec` decimals, the same way /api/fee-split works it out (floor(coin × 10^dec))
function coinCapRaw(maxCoin, dec) {
  const v = Math.floor(maxCoin * 10 ** dec);
  if (!Number.isFinite(v) || v < 0) return null;
  try { return BigInt(v); } catch { return null; }
}

export function treasuryTxOk(tx, { me, mint, treasury, referrer = null, maxLamports, maxCoin, maxPriorityLamports = MAX_SPLIT_PRIORITY_LAMPORTS }) {
  try {
    if (!treasury || treasury === me || tx.feePayer?.toBase58() !== me) return false;
    if (referrer != null && (!referrer || referrer === me || referrer === treasury)) return false;
    // the caps themselves: whole, finite, not negative
    let capLam, capPrio;
    try { capLam = BigInt(maxLamports ?? 0); capPrio = BigInt(maxPriorityLamports); } catch { return false; }
    if (capLam < 0n || capPrio < 0n) return false;
    const capCoin = maxCoin ?? 0;
    if (typeof capCoin !== "number" || !Number.isFinite(capCoin) || capCoin < 0) return false;

    const dests = referrer ? [treasury, referrer] : [treasury];
    const ataMade = new Set();
    let solOut = 0n, coinOut = 0n, dec = null, moves = 0, nonCb = 0, cuPrice = null, cuLimit = null;
    for (const ix of tx.instructions) {
      const pid = ix.programId.toBase58(), k = (i) => ix.keys[i]?.pubkey.toBase58(), d = Buffer.from(ix.data);
      // no other signer: each extra signature is another 5,000 lamports this wallet pays as fee payer
      if (ix.keys.some((m) => m.isSigner && m.pubkey.toBase58() !== me)) return false;
      if (pid === CB) {
        // only the unit limit and unit price, each at most once (the network refuses duplicates anyway)
        if (d[0] === 2 && d.length === 5 && cuLimit == null) { cuLimit = BigInt(d.readUInt32LE(1)); continue; }
        if (d[0] === 3 && d.length === 9 && cuPrice == null) { cuPrice = d.readBigUInt64LE(1); continue; }
        return false;
      }
      nonCb++;
      if (pid === SYS) {
        if (d.length !== 12 || d.readUInt32LE(0) !== 2 || k(0) !== me || !dests.includes(k(1))) return false;
        solOut += d.readBigUInt64LE(4);
        moves++; continue;
      }
      if (pid === ATA_PROGRAM) {
        // create (idempotent) a destination's own token account for this coin, once per destination
        const who = k(2);
        if (d.length !== 1 || d[0] !== 1 || k(0) !== me || !dests.includes(who) || k(3) !== mint || !TOKEN.includes(k(5)) || k(1) !== treasuryAta(who, mint, k(5))) return false;
        if (ataMade.has(who)) return false;
        ataMade.add(who);
        continue;
      }
      if (TOKEN.includes(pid)) {
        // TransferChecked only: source, mint, destination (a destination's own token account), authority (this wallet)
        if (d.length !== 10 || d[0] !== 12 || k(1) !== mint || k(3) !== me || !dests.some((w) => k(2) === treasuryAta(w, mint, pid))) return false;
        // the decimals byte is checked on-chain against the mint, so every transfer of this mint carries the same one
        if (dec != null && d[9] !== dec) return false;
        dec = d[9];
        coinOut += d.readBigUInt64LE(1);
        moves++; continue;
      }
      return false;
    }
    if (moves === 0) return false;
    // totals across the whole transaction
    if (solOut > capLam) return false;
    if (dec != null) {
      const cap = coinCapRaw(capCoin, dec);
      if (cap == null || coinOut > cap) return false;
    }
    // priority fee: unit price × unit limit (no limit set: the network's default, at most 200,000 per instruction, 1.4M in all)
    const limit = cuLimit ?? BigInt(Math.min(1_400_000, 200_000 * nonCb));
    if (((cuPrice ?? 0n) * limit + 999_999n) / 1_000_000n > capPrio) return false;
    return true;
  } catch { return false; }
}
