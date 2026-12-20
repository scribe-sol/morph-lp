// Raydium CLMM / Orca for the keeper (roadmap Phase 10, beta): Morph's venue builders and guards (netlify/lib/venue-*.mjs),
// loaded only when settings list "venues" (keeper-src/entry.mjs imports this on demand). Reads and builds only:
// nothing here signs or sends.
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { RAYDIUM_CLMM, readRaydiumPositions, buildRaydiumClose, buildRaydiumDeploy, checkCloseTx, checkDeployTx } from "../netlify/lib/venue-raydium.mjs";
import { P as ORCA, readOrcaPositions, buildOrcaClose, buildOrcaDeploy, checkOrcaCloseTx, checkOrcaTx } from "../netlify/lib/venue-orca.mjs";

export const venueLib = {
  raydium: { read: readRaydiumPositions, close: buildRaydiumClose, deploy: buildRaydiumDeploy, checkClose: checkCloseTx, checkDeploy: checkDeployTx },
  orca: { read: readOrcaPositions, close: buildOrcaClose, deploy: buildOrcaDeploy, checkClose: checkOrcaCloseTx, checkDeploy: checkOrcaTx },
  /** "raydium" or "orca" by the program that owns the pool account, else null. */
  async venueOf(conn, pool) {
    const a = await conn.getAccountInfo(new PublicKey(pool), "confirmed");
    const owner = a?.owner?.toBase58?.();
    return owner === RAYDIUM_CLMM ? "raydium" : owner === ORCA.WHIRLPOOL ? "orca" : null;
  },
  /** The wallet's SOL and its coin (base units) for one mint and token program. A read error throws. */
  async wallet(conn, me, mint, program) {
    const owner = new PublicKey(me), ata = getAssociatedTokenAddressSync(new PublicKey(mint), owner, true, new PublicKey(program));
    const [lamports, acct] = await Promise.all([conn.getBalance(owner, "confirmed"), conn.getAccountInfo(ata, "confirmed")]);
    const coin = acct ? BigInt((await conn.getTokenAccountBalance(ata, "confirmed")).value.amount) : 0n;
    return { lamports: BigInt(lamports), coin };
  },
};
