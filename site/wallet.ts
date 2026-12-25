import "./ref";
import { pickInjected, pickStandard, fromStandard, restoreWallet, walletName, walletMoved, liveAddress, SAVED_KEY, NAME_KEY } from "./wallet-core.mjs";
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
      background:#1b1822;color:#f4e6d2;border:1px solid #28232f;font:15px/1.45 Geist,system-ui,sans-serif;padding:12px 40px 12px 16px;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.2);display:none}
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

// Wallet-standard wallets (any Solana wallet that registers itself; Phantom, Solflare and Backpack also inject the
// providers below): wallets loaded before this script answer app-ready, later ones send register-wallet.
const standards: any[] = [];
{
  const api = { register: (...ws: any[]) => { for (const w of ws) if (!standards.includes(w)) standards.push(w); return () => {}; } };
  window.addEventListener("wallet-standard:register-wallet", (e: any) => { try { e.detail?.(api); } catch {} });
  try { window.dispatchEvent(Object.assign(new Event("wallet-standard:app-ready"), { detail: api })); } catch {}
}
let stdProvider: any = null;
function detect(name = "") {
  const p = pickInjected(W(), name);
  if (p) return p;
  const sw = pickStandard(standards, name);
  if (name && sw?.name !== name) return null;
  if (sw && stdProvider?.standardName !== sw.name) stdProvider = fromStandard(sw);
  return sw ? stdProvider : null;
}

/** Wallet extensions inject a moment after the page loads; wait up to 3s for one (with a name: for that one). */
export async function findProvider(waitMs = 3000, name = "") {
  const t0 = Date.now();
  let p = detect(name);
  while (!p && Date.now() - t0 < waitMs) { await new Promise((r) => setTimeout(r, 100)); p = detect(name); }
  return p;
}

declare const __PRIVATE_PAGE__: boolean; // site/build.ts: true on the private test pages, whose address must not be handed to another site
const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

/** Connect, or explain why not. Returns the provider and its address, or null. use: the wallet to ask, if already known. */
export async function connectWallet(use?: any): Promise<Conn | null> {
  const p = use ?? await findProvider();
  if (!p) {
    const here = encodeURIComponent(location.href), ref = encodeURIComponent(location.origin);
    toast(isMobile()
      ? typeof __PRIVATE_PAGE__ !== "undefined" && __PRIVATE_PAGE__ ? "No wallet in this browser. Copy this page's address and open it in your wallet app's own browser." : `No wallet in this browser. <a href="https://phantom.app/ul/browse/${here}?ref=${ref}">Open Morph inside Phantom</a> or <a href="https://solflare.com/ul/v1/browse/${here}?ref=${ref}">Solflare</a>.`
      : `No Solana wallet found in this browser. Install <a href="https://phantom.app/download" target="_blank" rel="noopener">Phantom</a> or <a href="https://solflare.com/download" target="_blank" rel="noopener">Solflare</a>, then reload this page. (Claude's built-in browser can't use wallet extensions; open Morph in your own Chrome.)`, "err", 15000);
    return null;
  }
  try {
    const r = await p.connect();
    const address = (r?.publicKey ?? p.publicKey)?.toString();
    if (!address) throw new Error("the wallet didn't share an address");
    // remembered so My positions and the keeper page know whose liquidity to look for
    const c = { provider: p, address };
    save(c);
    return c;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (e?.code === 4001 || /reject|denied|cancel|closed/i.test(msg)) toast("Wallet request closed. Press Connect wallet to try again.", "info", 6000);
    else if (/unlock|locked/i.test(msg)) toast("Your wallet is locked. Unlock it, then press Connect wallet again.", "err");
    else toast(`The wallet couldn't connect: ${msg.replace(/[<>&]/g, "")}. Try unlocking it or reloading the page.`, "err");
    return null;
  }
}

type Conn = { provider: any; address: string };
const stored = (k: string) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
const save = (c: Conn) => { try { localStorage.setItem(SAVED_KEY, c.address); localStorage.setItem(NAME_KEY, walletName(c.provider)); } catch {} };
let restoring: Promise<Conn | null> | null = null;
/** The connection made on any page of the site, restored with no pop-up (null if none, or after Disconnect). */
export function silentConnect(): Promise<Conn | null> {
  return (restoring ??= (async () => {
    const saved = stored(SAVED_KEY), name = stored(NAME_KEY);
    if (!saved) return null;
    const c = await restoreWallet({ injected: await findProvider(1500, name), standards, saved, name }).catch(() => null);
    if (c) save(c);
    return c;
  })());
}

/** Disconnect, remembered: no page reconnects by itself until Connect wallet is pressed again. */
export async function disconnectWallet(provider: any) {
  try { localStorage.removeItem(SAVED_KEY); localStorage.removeItem(NAME_KEY); } catch {}
  try { await provider?.disconnect?.(); } catch {}
}

// Transactions in progress on this page. While there are any, the page keeps the wallet it started with: Disconnect is
// refused and a switch of account in the wallet waits, so nothing changes under a deploy or its in-page position keys.
let busy = 0, later: (() => void) | null = null;
/** Wraps a page's whole transaction flow, from the first click to the last confirmation (nesting is fine). */
export const flow = <A extends any[], R>(fn: (...a: A) => R | Promise<R>) => async (...a: A): Promise<R> => {
  busy++;
  try { return await fn(...a); }
  finally { if (!--busy && later) { const f = later; later = null; f(); } }
};

/** Wires a page's Connect wallet button. `use` gets the connection each time it changes, or null when there's none: the
 *  one restored from another page (restored = true, no pop-up), a press on the button, another account selected in the
 *  wallet, or Disconnect (offered on a press while connected). connect(): the connection, connecting if needed. */
export function walletButton(btn: HTMLElement, use: (c: Conn | null, restored: boolean) => void) {
  // away: the wallet that switched to an account this site isn't connected to; it may still come back
  let cur: Conn | null = null, away: any = null;
  const watched = new WeakSet();
  const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
  const set = (c: Conn | null, restored = false) => {
    if (!c) return null;
    cur = c; away = null; btn.textContent = short(c.address); btn.title = "Connected. Press to disconnect.";
    if (typeof c.provider.on === "function" && !watched.has(c.provider)) {
      watched.add(c.provider);
      c.provider.on("accountChanged", (pk: any) => switched(c.provider, pk === undefined ? liveAddress(c.provider) : pk?.toString?.() || ""));
    }
    use(c, restored); return c;
  };
  const forget = () => { cur = null; btn.textContent = "Connect wallet"; btn.title = ""; use(null, false); };
  const switched = (provider: any, address: string) => {
    if (busy) { later = () => switched(provider, address); return; }
    if ((cur?.provider ?? away) !== provider || address === cur?.address) return;
    if (address) { const c = { provider, address }; save(c); set(c); }
    else if (cur) { forget(); away = provider; }
  };
  const connect = async () => cur ?? set(await connectWallet());
  btn.addEventListener("click", async () => {
    if (!cur) { await connect(); return; }
    if (busy) { toast("Finish or cancel the current transaction first."); return; }
    const { provider, address } = cur;
    // the wallet is on another account than the one shown: follow it, that isn't a Disconnect
    if (walletMoved(provider, address)) { const c = await connectWallet(provider); if (c) switched(provider, c.address); return; }
    if (!confirm(`Disconnect ${short(address)} from Morph?`)) return;
    forget();
    await disconnectWallet(provider);
  });
  const ready = silentConnect().then((c) => cur ?? set(c, true));
  return { connect, ready };
}

// Signing and sending (Phantom's signAndSendTransaction path, wallet-signs-first, the /api/send relay) live in
// wallet-core.mjs, shared by every page and unit-tested in Node.
export { liveAddress, walletMoved, fromWalletText, b64ToBytes, bytesToB64, walletOnly, canWalletSend, waitConfirmed, walletSendOne, signAll, addKeySigs, relay, relayOne, signEachInOrder, userRejected, unwindEach, unwindResult, freshenTx, siteBlockhash, SETTLE_MS } from "./wallet-core.mjs";
