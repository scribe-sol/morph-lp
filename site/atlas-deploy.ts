// The hidden Atlas beta on /live: "Deploy Morph shape here (beta)" on a verified Raydium CLMM or Orca coin/SOL row of
// "Where it trades". Built into its own bundle (/atlas.js via site/atlas.ts) that /live loads only when the page URL
// has ?atlas=1, so /live without the flag is unchanged and doesn't download it. Builds with /api/venue-build, checks every transaction with the same deploy guard the server
// uses (netlify/lib/venue-raydium-guard.mjs; for Orca its shared part), previews the ranges and amounts, then the
// wallet signs each transaction in order (wallet first, then the page's own position NFT keys), each sent only after
// the one before landed. If one fails part way, only the positions that didn't open are offered again.
// NOT YET TESTED ON CHAIN: the flag stays until the owner has made a small real-money test.
import { connectWallet } from "./wallet";
import { b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash } from "./wallet-core.mjs";
import { escHtml as esc } from "./venues-view.mjs";
import { atlasLegs, atlasPreviewHtml, atlasBinStep, atlasCheckAll } from "./atlas-view.mjs";
import { makeRaydiumGuard } from "../netlify/lib/venue-raydium-guard.mjs";

const WEB3 = "https://unpkg.com/@solana/web3.js@1.99.0/lib/index.iife.min.js"; // as /app, /bond and /me load it
const W = () => window as any;
function loadWeb3(): Promise<any> {
  if (W().solanaWeb3) return Promise.resolve(W().solanaWeb3);
  return new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = WEB3; s.onload = () => (W().solanaWeb3 ? ok(W().solanaWeb3) : fail(new Error("couldn't load the Solana library")));
    s.onerror = () => fail(new Error("couldn't load the Solana library"));
    document.head.appendChild(s);
  });
}
const solscan = (sig: string) => `<a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">Solscan</a>`;

type Opts = { coin: string; sym: () => string; venues: () => any; currentPool: () => string };

/** Listens for the deploy buttons inside `box` and opens the beta panel just below it (outside the box, so the panel's
 *  five-minute refresh never wipes a deploy in progress). */
export function mountAtlas(box: HTMLElement, o: Opts) {
  let panel = document.getElementById("atlas-panel");
  if (!panel) {
    panel = document.createElement("div");
    panel.id = "atlas-panel"; panel.style.marginTop = "10px";
    box.insertAdjacentElement("afterend", panel);
  }
  let busy = false;
  box.addEventListener("click", (ev) => {
    const b = (ev.target as HTMLElement)?.closest?.("button[data-atlas-pool]") as HTMLElement | null;
    if (!b || busy) return;
    const pool = b.dataset.atlasPool || "", venue = b.dataset.atlasVenue === "orca" ? "orca" : "raydium";
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) return;
    open(pool, venue);
  });

  function open(pool: string, venue: "raydium" | "orca") {
    const label = venue === "orca" ? "Orca Whirlpool" : "Raydium CLMM";
    panel!.innerHTML = `<div class="card" style="padding:12px">
      <h3 style="margin:0 0 6px">Deploy Morph shape here (beta)</h3>
      <p class="mute small" style="margin:0 0 8px">${esc(label)} pool <span class="mono">${esc(pool.slice(0, 4))}…${esc(pool.slice(-4))}</span>. Morph's default shape, opened as ${esc(label)} positions from your own wallet. This hasn't been tested on chain yet: try a small amount. Morph's keeper doesn't manage these positions yet.</p>
      <label>SOL <input id="atlas-sol" type="number" min="0" step="0.01" value="0.05" style="width:7em"></label>
      <label style="margin-left:10px">${esc(o.sym())} <input id="atlas-coin" type="number" min="0" step="any" value="0" style="width:9em"></label>
      <button type="button" class="btn primary" id="atlas-preview" style="margin-left:10px">Preview</button>
      <button type="button" class="btn" id="atlas-close" style="margin-left:6px">Close</button>
      <div id="atlas-out" style="margin-top:8px"></div></div>`;
    const out = panel!.querySelector("#atlas-out") as HTMLElement;
    panel!.querySelector("#atlas-close")!.addEventListener("click", () => { if (!busy) panel!.innerHTML = ""; });
    panel!.querySelector("#atlas-preview")!.addEventListener("click", () => preview(pool, venue, label, out));
  }

  // rest: the legs still to open after a run that stopped part way (never the whole shape again)
  async function preview(pool: string, venue: "raydium" | "orca", label: string, out: HTMLElement, rest: any[] | null = null) {
    if (busy) return;
    busy = true;
    try {
      const sol = Number((panel!.querySelector("#atlas-sol") as HTMLInputElement).value) || 0;
      const coin = Number((panel!.querySelector("#atlas-coin") as HTMLInputElement).value) || 0;
      const legs = rest || atlasLegs({ sol, coin });
      if (!legs.length) { out.innerHTML = `<p class="mute">Enter an amount of SOL or ${esc(o.sym())} first.</p>`; return; }
      out.innerHTML = `<p class="mute">Connecting your wallet…</p>`;
      const w = await connectWallet();
      if (!w) { out.innerHTML = ""; return; }
      const web3 = await loadWeb3();
      const keys = legs.map(() => web3.Keypair.generate());
      out.innerHTML = `<p class="mute">Building…</p>`;
      const r = await fetch("/api/venue-build", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        venue, pool, owner: w.address, mint: o.coin, legs, binStep: atlasBinStep(o.venues(), o.currentPool()), nftMints: keys.map((k: any) => k.publicKey.toBase58()),
      }) });
      const built = await r.json().catch(() => ({}));
      if (!r.ok) { out.innerHTML = `<p>Couldn't build it: ${esc(built.error || `HTTP ${r.status}`)}</p>`; return; }
      // the page's own check, before the wallet is asked: the same guard as the server's, with what this page knows
      const txs = (Array.isArray(built.txs) ? built.txs : []).map((b: string) => web3.Transaction.from(b64ToBytes(b)));
      const problems = atlasCheckAll(built, txs, { owner: w.address, pool, coin: o.coin, legs, venue }, makeRaydiumGuard(web3.PublicKey));
      if (problems.length) { out.innerHTML = `<p>Morph's page refused these transactions, so nothing was sent to your wallet: ${esc(problems.slice(0, 3).join("; "))}</p>`; return; }
      out.innerHTML = atlasPreviewHtml(built, { sym: o.sym(), venueLabel: label }) + `<button type="button" class="btn primary" id="atlas-sign" style="margin-top:8px">Approve in wallet</button><div id="atlas-log" style="margin-top:8px"></div>`;
      out.querySelector("#atlas-sign")!.addEventListener("click", () => sign(built, txs, keys, legs, w, out, { pool, venue, label }), { once: true });
    } catch (e: any) {
      out.innerHTML = `<p>Something went wrong: ${esc(e?.message ?? e)}</p>`;
    } finally { busy = false; }
  }

  async function sign(built: any, txs: any[], keys: any[], legs: any[], w: { provider: any; address: string }, out: HTMLElement, at: { pool: string; venue: "raydium" | "orca"; label: string }) {
    if (busy) return;
    busy = true;
    const log = out.querySelector("#atlas-log") as HTMLElement;
    const n = txs.length;
    const line = (h: string) => { log.insertAdjacentHTML("beforeend", `<div>${h}</div>`); };
    try {
      const sigs = await signEachInOrder({
        provider: w.provider, txs, owner: w.address, keys, send: (t: any) => relayOne(t), freshen: (t: any) => freshenTx(t, siteBlockhash),
        onStep: (i: number) => line(`<span class="mute">Approve ${n > 1 ? `${i + 1} of ${n} ` : ""}in your wallet…</span>`),
      });
      sigs.forEach((s, i) => line(`Position ${i + 1} opened · ${solscan(s)}`));
      line(`Done: ${n} position${n === 1 ? "" : "s"} opened. They show in your wallet as ${esc(at.label)} position NFTs; keep those NFTs, they are the positions.`);
    } catch (e: any) {
      const landed: string[] = Array.isArray(e?.sigs) ? e.sigs : [];
      landed.forEach((s, i) => line(`Position ${i + 1} opened · ${solscan(s)}`));
      const declined = e?.code === 4001 || /reject|denied|declin|cancel|closed/i.test(String(e?.message ?? e));
      line(declined ? `Stopped in the wallet after ${landed.length} of ${n}.` : `Position ${landed.length + 1} didn't go through: ${esc(e?.message ?? e)}. ${landed.length} of ${n} opened.`);
      // only the legs that didn't open, and never after a transaction whose outcome isn't known yet
      const rest = (built.legIndex as number[]).slice(landed.length).map((i) => legs[i]).filter(Boolean);
      if (e?.pending) line(`<b>Check that transaction on Solscan before doing anything else</b>: it may still land.`);
      else if (rest.length) {
        line(`<button type="button" class="btn" id="atlas-rest">Continue with the rest (${rest.length} left)</button> <span class="mute small">Use this button, not Preview: building the whole shape again would open the positions that already went through a second time.</span>`);
        log.querySelector("#atlas-rest")!.addEventListener("click", () => { busy = false; preview(at.pool, at.venue, at.label, out, rest); }, { once: true });
      }
    } finally { busy = false; }
  }
}
