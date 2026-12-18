// DLMM Pro for the keeper (beta): the pinned DLMM Pro SDK and Morph's builders (netlify/lib/dlmmpro*.mjs), loaded only
// when settings turn DLMM Pro on (keeper-src/entry.mjs imports this on demand). Reads and builds only: nothing here
// signs or sends.
import "../netlify/lib/shim.mjs";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, getMint } from "@solana/spl-token";
import sdkPkg from "../netlify/lib/dlmmpro-sdk.cjs";
import { proClient, loadProPool, readPosition, buildOpenPosition, buildClosePosition } from "../netlify/lib/dlmmpro.mjs";
import { compileShape } from "../netlify/lib/dlmmpro-shape.mjs";

const sdk = sdkPkg.default && sdkPkg.DlmmProClient === undefined ? sdkPkg.default : sdkPkg;

export const proLib = { sdk, proClient, loadProPool, readPosition, buildOpenPosition, buildClosePosition, compileShape };

/** The wallet's SOL, and its coin (and the coin's decimals) for one mint. A read error throws. */
export function proWallet(conn, me) {
  const owner = new PublicKey(me);
  return async (mint, program) => {
    const ata = getAssociatedTokenAddressSync(mint, owner, true, program);
    const [lamports, acct, m] = await Promise.all([conn.getBalance(owner, "confirmed"), conn.getAccountInfo(ata, "confirmed"), getMint(conn, mint, "confirmed", program)]);
    const coin = acct ? Number((await conn.getTokenAccountBalance(ata, "confirmed")).value.uiAmountString) : 0;
    return { sol: lamports / 1e9, coin, decimals: m.decimals };
  };
}
