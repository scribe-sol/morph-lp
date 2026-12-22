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

// Signing and sending (Phantom's signAndSendTransaction path, wallet-signs-first, the /api/send relay) live in
// wallet-core.mjs, shared by every page and unit-tested in Node.
export { liveAddress, walletMoved, fromWalletText, b64ToBytes, bytesToB64, walletOnly, canWalletSend, waitConfirmed, walletSendOne, signAll, addKeySigs, relay, relayOne, signEachInOrder, userRejected, unwindEach, unwindResult, freshenTx, siteBlockhash, SETTLE_MS } from "./wallet-core.mjs";
