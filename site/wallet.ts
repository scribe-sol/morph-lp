import "./ref";
// Shared wallet connection for every page: waits for the extension to inject,
// and always tells the person what happened, right where they're looking.
const W = () => window as any;

export function toast(html: string, kind: "info" | "err" = "info", ms = 10000) {
  let el = document.getElementById("__toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "__toast";
    el.setAttribute("role", "status");
    const st = document.createElement("style");
    st.textContent = `#__toast{position:fixed;left:50%;top:76px;transform:translateX(-50%);z-index:9999;max-width:min(560px,calc(100vw - 32px));
      background:#141216;color:#f4e6d2;font:15px/1.45 Geist,system-ui,sans-serif;padding:12px 40px 12px 16px;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.2);display:none}
      #__toast.err{background:#5b1d1d}#__toast a{color:#c9b3ff}#__toast button{position:absolute;right:8px;top:6px;background:none;border:0;color:inherit;font-size:20px;cursor:pointer;min-width:28px;min-height:28px}`;
    document.head.appendChild(st);
    document.body.appendChild(el);
  }
  el.className = kind === "err" ? "err" : "";
  el.innerHTML = `${html}<button aria-label="Close">×</button>`;
  el.style.display = "block";
  el.querySelector("button")!.addEventListener("click", () => (el!.style.display = "none"));
  clearTimeout((el as any)._t);
  (el as any)._t = setTimeout(() => (el!.style.display = "none"), ms);
}

function detect() {
  const w = W();
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

/** Wallet extensions inject a moment after the page loads; wait up to 3s for one. */
export async function findProvider(waitMs = 3000) {
  const t0 = Date.now();
  let p = detect();
  while (!p && Date.now() - t0 < waitMs) { await new Promise((r) => setTimeout(r, 100)); p = detect(); }
  return p;
}

const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

/** Connect, or explain why not. Returns the provider and its address, or null. */
export async function connectWallet(): Promise<{ provider: any; address: string } | null> {
  const p = await findProvider();
  if (!p) {
    const here = encodeURIComponent(location.href), ref = encodeURIComponent(location.origin);
    toast(isMobile()
      ? `No wallet in this browser. <a href="https://phantom.app/ul/browse/${here}?ref=${ref}">Open Morph inside Phantom</a> or <a href="https://solflare.com/ul/v1/browse/${here}?ref=${ref}">Solflare</a>.`
      : `No Solana wallet found in this browser. Install <a href="https://phantom.app/download" target="_blank" rel="noopener">Phantom</a> or <a href="https://solflare.com/download" target="_blank" rel="noopener">Solflare</a>, then reload this page. (Claude's built-in browser can't use wallet extensions; open Morph in your own Chrome.)`, "err", 15000);
    return null;
  }
  try {
    const r = await p.connect();
    const address = (r?.publicKey ?? p.publicKey)?.toString();
    if (!address) throw new Error("the wallet didn't share an address");
    // remembered so My positions and the keeper page know whose liquidity to look for
    try { localStorage.setItem("morph_wallet", address); } catch {}
    return { provider: p, address };
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (e?.code === 4001 || /reject|denied|cancel|closed/i.test(msg)) toast("Wallet request closed. Press Connect wallet to try again.", "info", 6000);
    else if (/unlock|locked/i.test(msg)) toast("Your wallet is locked. Unlock it, then press Connect wallet again.", "err");
    else toast(`The wallet couldn't connect: ${msg.replace(/[<>&]/g, "")}. Try unlocking it or reloading the page.`, "err");
    return null;
  }
}

// ---------- Phantom's preferred signing ----------
// A transaction that needs only the connected wallet's signature goes through the wallet's own signAndSendTransaction:
// the wallet runs its own checks and broadcasts it itself (what Phantom asks dApps to do). Anything that needs, or
// already carries, another signature keeps the wallet-signs-first path in each page.
const SIG58 = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function bs58enc(bytes: Uint8Array) {
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let s = ""; while (n > 0n) { s = b58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
/** True when `owner` is the only signer the transaction needs and nothing has signed it yet. */
export function walletOnly(tx: any, owner: string) {
  let keys: string[], sigs: any[];
  if (tx?.message?.staticAccountKeys) {
    const m = tx.message;
    keys = m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).map((k: any) => k.toBase58());
    sigs = tx.signatures;
  } else {
    keys = tx.signatures.map((s: any) => s.publicKey.toBase58());
    sigs = tx.signatures.map((s: any) => s.signature);
  }
  return keys.length === 1 && keys[0] === owner && !sigs.some((s: any) => s && Array.from(s as Uint8Array).some((b) => b !== 0));
}
export const canWalletSend = (provider: any, owner: string, txs: any[]) =>
  typeof provider?.signAndSendTransaction === "function" && txs.length > 0 && txs.every((t) => walletOnly(t, owner));

/** Waits for /api/status to confirm a signature. Throws if it failed on chain or hasn't confirmed in time. */
export async function waitConfirmed(sig: string, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`/api/status?sig=${encodeURIComponent(sig)}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (r?.state === "confirmed") return sig;
    if (r?.state === "failed") throw new Error(`the transaction failed on chain (${typeof r.err === "string" ? r.err : JSON.stringify(r.err)})`);
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw new Error(`it was sent but hasn't confirmed after ${Math.round(ms / 1000)} s. Look it up on Solscan before trying again: ${sig}`);
}

/** The wallet signs and broadcasts one transaction; resolves with its signature once it's confirmed. */
export async function walletSendOne(provider: any, tx: any, onSent?: (sig: string) => void) {
  const r = await provider.signAndSendTransaction(tx);
  const raw = typeof r === "string" ? r : r?.signature;
  const sig = typeof raw === "string" ? raw : raw instanceof Uint8Array ? bs58enc(raw) : "";
  if (!SIG58.test(sig)) throw new Error("the wallet didn't return a transaction signature");
  onSent?.(sig);
  return waitConfirmed(sig);
}
