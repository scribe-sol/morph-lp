// Signing checked message bytes with a hosted keeper wallet (Turnkey), for the Sniper and DLMM Pro (beta).
//
// Those features check the exact message bytes they are about to sign (keeper-src/sniperguard.mjs, dlmmproguard.mjs) and
// sign only those bytes. A self-run keeper signs them with its key. A hosted keeper's key lives in Turnkey, which signs
// whole transactions only (and only what the wallet's policy allows), so here the bytes go to Turnkey as an unsigned
// transaction, and what comes back is used only if it is the very same message with a valid signature from this wallet.
// Nothing else Turnkey returns is ever sent.
import { Message, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";

/**
 * signTx: (unsigned wire transaction bytes) → signed wire transaction bytes (guardian-src/tk-sign.mjs signTx with the
 * keeper's Turnkey settings bound). keeper: base58. Returns (message bytes) → the keeper's 64-byte signature.
 */
export function turnkeyMessageSigner({ signTx, keeper }) {
  const me = new PublicKey(keeper);
  return async function signMsg(bytes) {
    const body = Buffer.from(bytes);
    const msg = Message.from(body);
    const n = msg.header.numRequiredSignatures;
    if (n < 1 || n > 127) throw new Error("unexpected signature count");
    const at = msg.accountKeys.slice(0, n).findIndex((k) => k.equals(me));
    if (at < 0) throw new Error("this keeper wallet isn't asked to sign that transaction");
    // the wire form with every signature empty: [count][64 zero bytes each][message]
    const unsigned = Buffer.concat([Buffer.from([n]), Buffer.alloc(64 * n), body]);
    const signed = Buffer.from(await signTx(unsigned));
    if (signed.length !== unsigned.length || signed[0] !== n || !signed.subarray(1 + 64 * n).equals(body)) throw new Error("Turnkey returned a different transaction; nothing sent");
    const sig = Uint8Array.from(signed.subarray(1 + 64 * at, 1 + 64 * (at + 1)));
    if (!ed25519.verify(sig, body, me.toBytes())) throw new Error("Turnkey's signature doesn't verify; nothing sent");
    return sig;
  };
}
