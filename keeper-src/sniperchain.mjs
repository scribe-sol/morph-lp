// The Sniper's chain reads for the keeper (beta): the keeper's own RPC (settings "rpc"), the pinned Meteora SDK, and the
// transaction builder (netlify/lib/sniper-tx.mjs). Loaded only when settings turn the Sniper on (keeper-src/entry.mjs
// imports it on demand), so a keeper with it off never loads the SDK from here. Reads only: nothing here signs or sends.
import "../netlify/lib/shim.mjs";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { buildSniperPlace, buildSniperCancel, binUiPrice } from "../netlify/lib/sniper-tx.mjs";
import { WSOL } from "./sniperguard.mjs";
import { receiptShape } from "./sniperrun.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export function sniperChain({ rpc, me, pool }) {
  const conn = new Connection(rpc, "confirmed");
  const owner = new PublicKey(me);
  const wsolAccount = getAssociatedTokenAddressSync(new PublicKey(WSOL), owner, true, TOKEN).toBase58();
  return {
    wsolAccount,
    loadPool: () => DLMM.create(conn, new PublicKey(pool)),
    readOrders: (dlmm) => dlmm.getLimitOrderByUserAndLbPair(owner),
    async wallet(dlmm) {
      const ata = getAssociatedTokenAddressSync(dlmm.tokenX.mint.address, owner, true, dlmm.tokenX.owner);
      const [lamports, acct] = await Promise.all([conn.getBalance(owner, "confirmed"), conn.getAccountInfo(ata, "confirmed")]);
      // no coin account at all: 0 coin (a read error throws, and the round does nothing)
      const coin = acct ? Number((await conn.getTokenAccountBalance(ata, "confirmed")).value.uiAmountString) : 0;
      return { sol: lamports / 1e9, coin };
    },
    async tip() { const e = await conn.getEpochInfo("confirmed"); return { blockHeight: e.blockHeight, slot: e.absoluteSlot }; },
    async gone(ids, minSlot) {
      const r = await conn.getMultipleAccountsInfoAndContext(ids.map((k) => new PublicKey(k)), { commitment: "confirmed", minContextSlot: minSlot });
      return { gone: new Set(ids.filter((_, i) => r.value[i] == null)), slot: r.context.slot };
    },
    async slotOf(sig) {
      const s = (await conn.getSignatureStatuses([sig], { searchTransactionHistory: true })).value?.[0];
      if (!s || s.err || !["confirmed", "finalized"].includes(s.confirmationStatus) || !Number.isInteger(s.slot)) throw new Error("no confirmed slot");
      return s.slot;
    },
    async receipt(sig) {
      for (let i = 0; i < 5; i++) { // a node may not have it yet right after confirmation
        const r = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        if (r) return receiptShape(r);
        await new Promise((ok) => setTimeout(ok, 1500));
      }
      return null;
    },
    buildPlace: (dlmm, action, opts) => buildSniperPlace(dlmm, action, opts),
    buildCancel: (dlmm, action, opts) => buildSniperCancel(dlmm, action, opts),
    priceOf: (dlmm, bin) => binUiPrice(dlmm, bin),
  };
}
