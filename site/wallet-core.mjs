// Wallet signing and sending shared by /app, /me, /bond and /launch (and /run through hosted-flow). No DOM here,
// so it's unit-tested in Node (test/wallet-core.test.mjs). site/wallet.ts re-exports all of it next to connectWallet.

// ---------- base64 for the /api/send relay ----------
/** @param {string} b */
export const b64ToBytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
/** @param {Uint8Array} u */
export const bytesToB64 = (u) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

// ---------- which wallet is connected right now ----------
/** The wallet's address as the extension reports it now ("" when it has none), not the one remembered at connect:
 *  Phantom changes publicKey (and fires accountChanged) when the user switches accounts. @param {any} provider */
export const liveAddress = (provider) => { try { return provider?.publicKey?.toString?.() || ""; } catch { return ""; } };
/** True when the wallet now reports another account than `address` (one that reports none, as some wallets do, counts
 *  as unchanged; Phantom's switch to an account this site isn't connected to fires accountChanged instead, which the
 *  pages handle). @param {any} provider @param {string} address */
export const walletMoved = (provider, address) => { const a = liveAddress(provider); return !!a && a !== address; };
/** "From wallet ABCD…WXYZ", shown before anything is built or signed. @param {string} a */
export const fromWalletText = (a) => `From wallet ${String(a).slice(0, 4)}…${String(a).slice(-4)}`;

// ---------- finding the wallet, and staying connected across pages ----------
// Every page restores the same connection: "morph_wallet" holds the address (and "morph_wallet_name" which wallet it was)
// once Connect wallet succeeded anywhere on the site. Disconnect removes both, so it sticks (Phantom stays "trusted"
// after disconnect()).
export const SAVED_KEY = "morph_wallet", NAME_KEY = "morph_wallet_name";
const hasConnect = (p) => !!p && typeof p.connect === "function";
/** The injected Solana provider: Phantom, Solflare, Backpack, then any window.solana; with a name, only that wallet.
 *  @param {any} w @param {string} [name] */
export const pickInjected = (w, name = "") => [w?.phantom?.solana, w?.solflare, w?.backpack?.solana, w?.backpack, w?.solana].find((p) => hasConnect(p) && (!name || walletName(p) === name)) ?? null;
/** A wallet-standard wallet that can connect and sign Solana transactions; `prefer` (a name) first. @param {any[]} ws @param {string} [prefer] */
export function pickStandard(ws, prefer = "") {
  const ok = (ws || []).filter((w) => w?.features?.["standard:connect"] && w.features["solana:signTransaction"] && (w.chains || []).some((c) => String(c).startsWith("solana:")));
  return ok.find((w) => prefer && w.name === prefer) ?? ok[0] ?? null;
}
/** @param {any} p */
export const walletName = (p) => p?.isSolflare ? "Solflare" : p?.isBackpack ? "Backpack" : p?.isPhantom ? "Phantom" : p?.standardName || "";
/** @param {any} r @param {any} p */
const addressOf = (r, p) => { try { return (r?.publicKey ?? p?.publicKey)?.toString?.() || ""; } catch { return ""; } };

/** A wallet-standard wallet behind the provider shape the pages already use (publicKey, connect, signTransaction,
 *  signAllTransactions, signAndSendTransaction, signMessage, on("accountChanged"), disconnect). Signed transactions come
 *  back as the same web3.js class they went in as. @param {any} wallet */
export function fromStandard(wallet) {
  const f = wallet.features, chains = wallet.chains || [];
  const chain = chains.includes("solana:mainnet") ? "solana:mainnet" : chains.find((c) => String(c).startsWith("solana:"));
  const key = (a) => ({ toString: () => a, toBase58: () => a });
  // a wallet with accounts on several chains lists them all: only a Solana one will do
  const use = (accounts) => { p.account = accounts?.find((a) => (a.chains || []).some((c) => String(c).startsWith("solana:"))) ?? null; p.publicKey = p.account ? key(p.account.address) : null; return p.publicKey; };
  const raw = (t) => (t?.message?.staticAccountKeys ? t.serialize() : t.serialize({ requireAllSignatures: false, verifySignatures: false }));
  const back = (t, bytes) => (t?.message?.staticAccountKeys ? t.constructor.deserialize(bytes) : t.constructor.from(bytes));
  const need = () => { if (!p.account) throw new Error("the wallet isn't connected"); return p.account; };
  const p = {
    standardName: wallet.name, account: null, publicKey: null,
    async connect(o) {
      const r = await f["standard:connect"].connect(o?.onlyIfTrusted ? { silent: true } : undefined);
      if (!use(r?.accounts?.length ? r.accounts : wallet.accounts)) throw new Error(o?.onlyIfTrusted ? "not trusted yet" : "the wallet didn't share an address");
      return { publicKey: p.publicKey };
    },
    async disconnect() { use(null); await f["standard:disconnect"]?.disconnect(); },
    async signAllTransactions(txs) {
      const out = await f["solana:signTransaction"].signTransaction(...txs.map((t) => ({ account: need(), transaction: raw(t), chain })));
      return out.map((o, i) => back(txs[i], o.signedTransaction));
    },
    async signTransaction(t) { return (await p.signAllTransactions([t]))[0]; },
    async signMessage(message) { const [o] = await f["solana:signMessage"].signMessage({ account: need(), message }); return { signature: o.signature }; },
    on(ev, cb) { if (ev === "accountChanged") f["standard:events"]?.on("change", (c) => { if (c?.accounts) cb(use(c.accounts)); }); },
  };
  if (f["solana:signAndSendTransaction"]) p.signAndSendTransaction = async (t) => {
    const [o] = await f["solana:signAndSendTransaction"].signAndSendTransaction({ account: need(), transaction: raw(t), chain });
    return { signature: o.signature };
  };
  return p;
}

/** Connects without any pop-up, only to a wallet this site is already trusted by, and only if the person connected here
 *  before and hasn't pressed Disconnect since (`saved`, the address). Only the wallet they connected comes back: the one
 *  called `name`, or with no name remembered, one that reports the saved address. Phantom and Backpack take
 *  onlyIfTrusted; other injected wallets (Solflare...) count only if already connected, else their wallet-standard twin
 *  is asked silently. Resolves with { provider, address } or null.
 *  @param {{ injected: any, standards?: any[], saved: string, name?: string }} o */
export async function restoreWallet({ injected, standards = [], saved, name = "" }) {
  if (!saved || (name && injected && walletName(injected) !== name)) return null;
  const same = (provider, address) => (address && (name || address === saved) ? { provider, address } : null);
  if (injected) {
    const silent = injected.isPhantom || injected.isBackpack;
    const a = silent ? addressOf(await injected.connect({ onlyIfTrusted: true }).catch(() => null), injected)
      : injected.isConnected || injected.connected ? addressOf(null, injected) : "";
    if (a || silent || !walletName(injected)) return same(injected, a);
  }
  const want = name || walletName(injected), sw = pickStandard(standards, want);
  if (!sw || (want && sw.name !== want)) return null;
  const p = fromStandard(sw);
  return same(p, addressOf(await p.connect({ onlyIfTrusted: true }).catch(() => null), p));
}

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
 *  (that error carries pending: true and the sig). @param {string} sig @param {number} [ms] @returns {Promise<string>} */
export async function waitConfirmed(sig, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`/api/status?sig=${encodeURIComponent(sig)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (r?.state === "confirmed") return sig;
    if (r?.state === "failed") throw new Error(`the transaction failed on chain (${typeof r.err === "string" ? r.err : JSON.stringify(r.err)})`);
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw Object.assign(new Error(`it was sent but hasn't confirmed after ${Math.round(ms / 1000)} s. Look it up on Solscan before trying again: ${sig}`), { pending: true, sig });
}

/** The wallet signs and broadcasts one transaction; resolves with its signature once it's confirmed.
 *  @param {any} provider @param {any} tx @param {(sig: string) => void} [onSent] @returns {Promise<string>} */
export async function walletSendOne(provider, tx, onSent) {
  const r = await provider.signAndSendTransaction(tx);
  const raw = typeof r === "string" ? r : r?.signature;
  const sig = typeof raw === "string" ? raw : raw instanceof Uint8Array ? bs58enc(raw) : "";
  if (!SIG58.test(sig)) throw new Error("the wallet didn't return a transaction signature");
  onSent?.(sig);
  const done = await waitConfirmed(sig);
  // tell the site it landed (the stats count a wallet's Morph pool once it really sent one; the server reads it from
  // the chain, so nothing here is trusted). Fire and forget: never slows or fails the send.
  if (typeof window !== "undefined") fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ landed: [sig] }) }).catch(() => {});
  return done;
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
/** After the wallet: each Keypair in `keys` that a transaction asks for adds its signature (legacy: partialSign;
 *  versioned: sign). Returns `signed`. @param {any[]} signed @param {any[]} keys @returns {any[]} */
export function addKeySigs(signed, keys) {
  const byKey = new Map(keys.map((k) => [k.publicKey.toBase58(), k]));
  for (const t of signed) {
    if (t?.message?.staticAccountKeys) {
      const m = t.message;
      const want = m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).map((k) => byKey.get(k.toBase58())).filter(Boolean);
      if (want.length) t.sign(want);
      continue;
    }
    for (const s of t.signatures) { const k = byKey.get(s.publicKey.toBase58()); if (k) t.partialSign(k); }
  }
  return signed;
}

// ---------- a batch whose steps depend on each other: one approval per step, each after the one before landed ----------
// The wallet (Phantom) test-runs every transaction it's asked to sign against the chain as it is at that moment. A step
// that spends what an earlier step makes (a bond's shape after its lock, a sale after the close that frees the coins,
// a launch's buy after the create) fails that test-run when both are signed together, and Phantom then shows
// "This dApp could be malicious". So each step goes to the wallet only once the one before has confirmed, after a short
// pause so the wallet's own RPC has seen it too.
export const SETTLE_MS = 1500;
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const signedYet = (t) => (t?.message?.staticAccountKeys ? t.signatures : t.signatures.map((s) => s.signature)).some((s) => s && Array.from(s).some((b) => b !== 0));

/** A fresh blockhash on a transaction nothing has signed yet (legacy or versioned); a signed one is left alone.
 *  get: resolves with { blockhash, lastValidBlockHeight } or null. @param {any} t @param {() => Promise<any>} get */
export async function freshenTx(t, get) {
  if (signedYet(t)) return t;
  const r = await get().catch(() => null);
  if (!r?.blockhash) return t;
  if (t?.message?.staticAccountKeys) t.message.recentBlockhash = r.blockhash;
  else { t.recentBlockhash = r.blockhash; if (r.lastValidBlockHeight) t.lastValidBlockHeight = r.lastValidBlockHeight; }
  return t;
}
/** Morph's mainnet blockhash (the public mainnet RPC refuses browsers). */
export const siteBlockhash = () => fetch("/api/blockhash").then((x) => (x.ok ? x.json() : null));

/** Relays one signed transaction through /api/send and resolves with its signature once it has confirmed. Throws if it
 *  failed. @param {any} signed @returns {Promise<string>} */
export async function relayOne(signed) {
  const r = await relay([signed.serialize()]);
  const j = await r.json().catch(() => null);
  const x = j?.results?.[0];
  if (!r.ok || !x) throw new Error(j?.error || `the server didn't answer (HTTP ${r.status}); check your wallet on Solscan before retrying`);
  if (!x.ok) throw new Error(typeof x.err === "string" ? x.err : JSON.stringify(x.err ?? "the transaction failed"));
  return x.pending ? waitConfirmed(x.sig) : x.sig;
}

/**
 * Signs and sends `txs` strictly in order, one wallet approval each, each only after the one before has confirmed.
 * A step that needs only `owner`'s signature goes through the wallet's own signAndSendTransaction when it has one (pass
 * no owner to never do that, e.g. on devnet); any other step: the wallet signs first, then `keys` add theirs, then
 * `send` broadcasts it (resolves with the signature once confirmed). freshen: run on each step before it's signed.
 * Resolves with the signatures. Throws the first failure with { at: its index, sigs: those that landed }.
 * @param {{ provider: any, txs: any[], send: (signed: any, i: number) => Promise<string>, owner?: string, keys?: any[],
 *   freshen?: (t: any) => Promise<any>, onStep?: (i: number) => void, settleMs?: number, sleep?: (ms: number) => Promise<any> }} o
 * @returns {Promise<string[]>}
 */
export async function signEachInOrder({ provider, txs, send, owner = "", keys = [], freshen = async () => {}, onStep = () => {}, settleMs = SETTLE_MS, sleep = pause }) {
  const sigs = [];
  for (let i = 0; i < txs.length; i++) {
    try {
      if (i > 0 && settleMs > 0) await sleep(settleMs);
      onStep(i);
      await freshen(txs[i]);
      if (owner && canWalletSend(provider, owner, [txs[i]])) sigs.push(await walletSendOne(provider, txs[i]));
      else sigs.push(await send(addKeySigs([await provider.signTransaction(txs[i])], keys)[0], i));
    } catch (e) {
      // a wallet's own error object (e.g. { code: 4001 } on a rejection) is kept, with where it stopped added
      throw Object.assign(e && typeof e === "object" ? e : new Error(String(e)), { at: i, sigs: sigs.slice() });
    }
  }
  return sigs;
}

// ---------- taking a lock or bond out of the pool ----------
/** The user said no in the wallet. @param {any} e */
export const userRejected = (e) => e?.code === 4001;
const saidNo = (e) => userRejected(e) || e?.code === 4100 || e?.code === 4900 || /user (rejected|denied|declined|cancell?ed)/i.test(String(e?.message ?? e));
/**
 * Runs an unwind's steps (kinds "remove"/"close", positions[i]: whose step it is) one at a time through `run`. A failed
 * step doesn't stop the other positions; a position whose remove failed isn't closed. A "no" in the wallet, a lost
 * wallet or another account stops everything.
 * @param {{ provider: any, owner: string, txs: any[], kinds: string[], positions: string[], run: (tx: any, i: number) => Promise<any>,
 *   settleMs?: number, sleep?: (ms: number) => Promise<any> }} o
 * @returns {Promise<{ stuck: string[], unclosed: string[], stopped: string, why: string }>}
 */
export async function unwindEach({ provider, owner, txs, kinds, positions, run, settleMs = SETTLE_MS, sleep = pause }) {
  const stuck = [], unclosed = [], start = liveAddress(provider);
  let why = "";
  for (let i = 0; i < txs.length; i++) {
    if (stuck.includes(positions[i])) continue;
    if (i > 0) await sleep(settleMs);
    if (walletMoved(provider, owner) || liveAddress(provider) !== start) return { stuck, unclosed, stopped: "the wallet switched to another account", why };
    try { await run(txs[i], i); } catch (e) {
      const msg = String(e?.message ?? e);
      if (saidNo(e)) return { stuck, unclosed, stopped: msg, why };
      if (kinds[i] === "close") unclosed.push(positions[i]);
      else { stuck.push(positions[i]); why ||= msg; }
    }
  }
  return { stuck, unclosed, stopped: "", why };
}
/** What to tell the user after unwindEach. @param {{ stuck: string[], unclosed: string[], stopped: string, why: string }} r @returns {[string, "info" | "err"]} text, toast kind */
export function unwindResult({ stuck, unclosed, stopped, why }) {
  const again = 'Press "Pull everything into the vault" again to carry on.';
  const n = (list) => `${list.length} position${list.length === 1 ? "" : "s"}`;
  if (stopped) return [`Stopped: ${stopped}. ${again}`, "err"];
  if (stuck.length) return [`${n(stuck)} couldn't be pulled out of the pool (${why}). Any others are in the vault. ${again}`, "err"];
  if (unclosed.length) return [`Everything is back in the vault. ${n(unclosed)} left empty but not closed, which only holds back the rent. ${again}`, "info"];
  return ["Everything is back in the vault.", "info"];
}

// ---------- the relay ----------
/** POSTs serialized signed transactions to /api/send (it simulates, broadcasts and reports per transaction).
 *  Returns the raw Response: each page reads the answer its own way. @param {Uint8Array[]} raws @returns {Promise<Response>} */
export const relay = (raws) =>
  fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: raws.map(bytesToB64) }) });
