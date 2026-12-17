// Wallet signing and sending shared by /app, /me, /bond and /launch (and /run through hosted-flow). No DOM here,
// so it's unit-tested in Node (test/wallet-core.test.mjs). site/wallet.ts re-exports all of it next to connectWallet.

// ---------- base64 for the /api/send relay ----------
/** @param {string} b */
export const b64ToBytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
/** @param {Uint8Array} u */
export const bytesToB64 = (u) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

// ---------- Phantom's preferred signing ----------
// A transaction that needs only the connected wallet's signature goes through the wallet's own signAndSendTransaction:
// the wallet runs its own checks and broadcasts it itself (what Phantom asks dApps to do). Anything that needs, or
// already carries, another signature keeps the wallet-signs-first path in each page.
export const SIG58 = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** @param {Uint8Array} bytes */
export function bs58enc(bytes) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = b58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
/** True when `owner` is the only signer the transaction needs and nothing has signed it yet. @param {any} tx @param {string} owner */
export function walletOnly(tx, owner) {
  let keys, sigs;
  if (tx?.message?.staticAccountKeys) {
    const m = tx.message;
    keys = m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).map((k) => k.toBase58());
    sigs = tx.signatures;
  } else {
    keys = tx.signatures.map((s) => s.publicKey.toBase58());
    sigs = tx.signatures.map((s) => s.signature);
  }
  return keys.length === 1 && keys[0] === owner && !sigs.some((s) => s && Array.from(s).some((b) => b !== 0));
}
/** @param {any} provider @param {string} owner @param {any[]} txs */
export const canWalletSend = (provider, owner, txs) =>
  typeof provider?.signAndSendTransaction === "function" && txs.length > 0 && txs.every((t) => walletOnly(t, owner));

/** Waits for /api/status to confirm a signature. Throws if it failed on chain or hasn't confirmed in time
 *  (that error carries pending: true). @param {string} sig @param {number} [ms] @returns {Promise<string>} */
export async function waitConfirmed(sig, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`/api/status?sig=${encodeURIComponent(sig)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (r?.state === "confirmed") return sig;
    if (r?.state === "failed") throw new Error(`the transaction failed on chain (${typeof r.err === "string" ? r.err : JSON.stringify(r.err)})`);
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw Object.assign(new Error(`it was sent but hasn't confirmed after ${Math.round(ms / 1000)} s. Look it up on Solscan before trying again: ${sig}`), { pending: true });
}

/** The wallet signs and broadcasts one transaction; resolves with its signature once it's confirmed.
 *  @param {any} provider @param {any} tx @param {(sig: string) => void} [onSent] @returns {Promise<string>} */
export async function walletSendOne(provider, tx, onSent) {
  const r = await provider.signAndSendTransaction(tx);
  const raw = typeof r === "string" ? r : r?.signature;
  const sig = typeof raw === "string" ? raw : raw instanceof Uint8Array ? bs58enc(raw) : "";
  if (!SIG58.test(sig)) throw new Error("the wallet didn't return a transaction signature");
  onSent?.(sig);
  return waitConfirmed(sig);
}

// ---------- wallet signs first, then the page's own keys ----------
/** The wallet signs every transaction: one approval through signAllTransactions when there's more than one and the
 *  wallet has it, otherwise one signTransaction at a time, in order. Resolves with the signed transactions.
 *  @param {any} provider @param {any[]} txs @returns {Promise<any[]>} */
export async function signAll(provider, txs) {
  if (provider.signAllTransactions && txs.length > 1) {
    const out = await provider.signAllTransactions(txs);
    // nothing has been sent yet: a wallet that hands back fewer (or more) than it was given stops here
    if (!Array.isArray(out) || out.length !== txs.length) throw new Error(`the wallet signed ${Array.isArray(out) ? out.length : 0} of ${txs.length} transactions; nothing was sent`);
    return out;
  }
  const o = [];
  for (const t of txs) o.push(await provider.signTransaction(t));
  return o;
}
/** After the wallet: each Keypair in `keys` that a (legacy) transaction asks for adds its signature. Returns `signed`.
 *  @param {any[]} signed @param {any[]} keys @returns {any[]} */
export function addKeySigs(signed, keys) {
  const byKey = new Map(keys.map((k) => [k.publicKey.toBase58(), k]));
  for (const t of signed) {
    for (const s of t.signatures) { const k = byKey.get(s.publicKey.toBase58()); if (k) t.partialSign(k); }
  }
  return signed;
}

// ---------- the relay ----------
/** POSTs serialized signed transactions to /api/send (it simulates, broadcasts and reports per transaction).
 *  Returns the raw Response: each page reads the answer its own way. @param {Uint8Array[]} raws @returns {Promise<Response>} */
export const relay = (raws) =>
  fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: raws.map(bytesToB64) }) });
