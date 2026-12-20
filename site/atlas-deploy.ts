// Atlas (beta) on /live: "Deploy Morph shape here (beta)" on a verified Raydium CLMM or Orca coin/SOL row of
// "Where it trades". Built into its own bundle (/atlas.js via site/atlas.ts) that /live loads only once such a row is
// on the page. Reads the wallet's CURRENT account first (shown as "From wallet …"), builds with /api/venue-build for
// it, and drops what it built if the wallet switches accounts. Checks every transaction with the same deploy guard the server
// uses (netlify/lib/venue-raydium-guard.mjs; for Orca its shared part), previews the ranges and amounts, then the
// wallet signs each transaction in order (wallet first, then the page's own position NFT keys), each sent only after
// the one before landed. If one fails part way, only the positions that didn't open are offered again.
// Morph's keeper doesn't manage these positions yet. "Your positions here" lists the wallet's own positions in that
// pool (/api/venue-build action "close"), checks each close transaction in the page, and "Close all" sends them one
// approval at a time as deploy does (the wallet sends each itself when it can), showing each on Solscan.
import { connectWallet } from "./wallet";
import { b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash, liveAddress, walletMoved, fromWalletText } from "./wallet-core.mjs";
import { escHtml as esc } from "./venues-view.mjs";
import { atlasLegs, atlasPreviewHtml, atlasBinStep, atlasCheckAll, atlasCheckClose, atlasClosePreviewHtml, atlasCloseRequest, atlasCloseSteps, atlasCloseLanded, atlasCloseHalfway } from "./atlas-view.mjs";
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
  // the wallet a shown preview was built for / is being built for ("" = none); gen changes whenever what was built must not be signed
  let builtFor = "", building = "", gen = 0, watched: any = null, outNow: HTMLElement | null = null;
  const dropBuilt = (why: string) => { builtFor = ""; gen++; if (outNow) outNow.innerHTML = `<p>${esc(why)} Nothing was sent. Press Preview again.</p>`; };
  // a switch of account in the wallet (Phantom's accountChanged, null = disconnected): what was built, or is being
  // built, for the old account is dropped; mid-build or mid-sign the running step sees gen/builtFor change and stops
  const watch = (p: any) => {
    if (watched === p || typeof p?.on !== "function") return;
    watched = p;
    p.on("accountChanged", (pk: any) => {
      const was = builtFor || building;
      if (!was || (pk === undefined ? liveAddress(p) : pk?.toString?.() || "") === was) return;
      if (!busy) dropBuilt("Your wallet switched to another account, so the transactions built for the other one were dropped.");
      else { builtFor = ""; gen++; }
    });
  };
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
      <p class="mute small" style="margin:0 0 8px">${esc(label)} pool <span class="mono">${esc(pool.slice(0, 4))}…${esc(pool.slice(-4))}</span>. Morph's default shape, opened as ${esc(label)} positions from your own wallet, one transaction per range. Morph's keeper doesn't manage these positions yet.</p>
      <label>SOL <input id="atlas-sol" type="number" min="0" step="0.01" value="0.05" style="width:7em"></label>
      <label style="margin-left:10px">${esc(o.sym())} <input id="atlas-coin" type="number" min="0" step="any" value="0" style="width:9em"></label>
      <button type="button" class="btn primary" id="atlas-preview" style="margin-left:10px">Preview</button>
      <button type="button" class="btn" id="atlas-close" style="margin-left:6px">Close</button>
      <button type="button" class="btn" id="atlas-mine" style="margin-left:6px">Your positions here</button>
      <div id="atlas-out" style="margin-top:8px"></div></div>`;
    const out = panel!.querySelector("#atlas-out") as HTMLElement;
    builtFor = ""; gen++; outNow = out;
    panel!.querySelector("#atlas-close")!.addEventListener("click", () => { if (!busy) { builtFor = ""; gen++; panel!.innerHTML = ""; } });
    panel!.querySelector("#atlas-preview")!.addEventListener("click", () => preview(pool, venue, label, out));
    panel!.querySelector("#atlas-mine")!.addEventListener("click", () => mine(pool, venue, label, out));
  }

  // "Your positions here": the connected wallet's own positions in this pool, each with its close transaction, checked
  async function mine(pool: string, venue: "raydium" | "orca", label: string, out: HTMLElement) {
    if (busy) return;
    busy = true; builtFor = ""; gen++;
    try {
      out.innerHTML = `<p class="mute">Connecting your wallet…</p>`;
      const c = await connectWallet();
      if (!c) { out.innerHTML = ""; return; }
      const w = { provider: c.provider, address: liveAddress(c.provider) || c.address };
      building = w.address;
      const g0 = gen;
      watch(w.provider);
      const head = `<p style="margin:6px 0"><b>Your positions here</b> · ${esc(fromWalletText(w.address))} <span class="mono small">${esc(w.address)}</span></p>`;
      out.innerHTML = head + `<p class="mute">Reading your positions…</p>`;
      const web3 = await loadWeb3();
      const r = await fetch("/api/venue-build", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(atlasCloseRequest({ venue, pool, owner: w.address, coin: o.coin })) });
      const built = await r.json().catch(() => ({}));
      if (!r.ok) { out.innerHTML = head + `<p>Couldn't read them: ${esc(built.error || `HTTP ${r.status}`)}</p>`; return; }
      const txs = (Array.isArray(built.txs) ? built.txs : []).map((b: string) => web3.Transaction.from(b64ToBytes(b)));
      const problems = atlasCheckClose(built, txs, { owner: w.address, pool, coin: o.coin, venue }, makeRaydiumGuard(web3.PublicKey));
      if (problems.length) { out.innerHTML = head + `<p>Morph's page refused these transactions, so nothing was sent to your wallet: ${esc(problems.slice(0, 3).join("; "))}</p>`; return; }
      if (g0 !== gen || walletMoved(w.provider, w.address)) { out.innerHTML = `<p>Your wallet switched to another account while this was being read. Nothing was sent. Press the button again.</p>`; return; }
      out.innerHTML = head + atlasClosePreviewHtml(built, { sym: o.sym(), venueLabel: label })
        + (txs.length ? `<button type="button" class="btn primary" id="atlas-close-all" style="margin-top:8px">Close all</button><div id="atlas-log" style="margin-top:8px"></div>` : "");
      if (!txs.length) return;
      builtFor = w.address;
      const g = gen;
      out.querySelector("#atlas-close-all")!.addEventListener("click", () => { if (g === gen) closeAll(txs, atlasCloseSteps(built), w, out); }, { once: true });
    } catch (e: any) {
      out.innerHTML = `<p>Something went wrong: ${esc(e?.message ?? e)}</p>`;
    } finally { busy = false; building = ""; }
  }

  // one approval per close transaction, in order (signEachInOrder); each is checked in mine() before the button shows.
  // steps: atlasCloseSteps (in a pool with rewards a position can take two: withdraw, then close)
  async function closeAll(txs: any[], steps: { no: number; step: string | null }[], w: { provider: any; address: string }, out: HTMLElement) {
    if (busy) return;
    if (walletMoved(w.provider, w.address) || builtFor !== w.address) { dropBuilt("Your wallet is now on another account than the one these were built for."); return; }
    busy = true;
    const log = out.querySelector("#atlas-log") as HTMLElement;
    const n = txs.length, np = steps.length ? steps[steps.length - 1].no : n;
    const line = (h: string) => { log.insertAdjacentHTML("beforeend", `<div>${h}</div>`); };
    try {
      // same path as deploy: a fresh blockhash right before each approval, and the wallet sends an owner-only
      // transaction itself (signAndSendTransaction) when it can; else the site relays it
      const sigs = await signEachInOrder({
        provider: w.provider, txs, owner: w.address, send: (t: any) => relayOne(t), freshen: (t: any) => freshenTx(t, siteBlockhash),
        onStep: (i: number) => {
          if (walletMoved(w.provider, w.address) || builtFor !== w.address) throw new Error("your wallet switched to another account");
          line(`<span class="mute">Approve ${n > 1 ? `${i + 1} of ${n} ` : ""}in your wallet (${esc(fromWalletText(w.address))})…</span>`);
        },
      });
      sigs.forEach((s, i) => line(atlasCloseLanded(steps[i], solscan(s))));
      line(`Done: ${np} of ${np} closed. What came back is in your wallet (SOL and ${esc(o.sym())}).`);
    } catch (e: any) {
      const landed: string[] = Array.isArray(e?.sigs) ? e.sigs : [];
      landed.forEach((s, i) => line(atlasCloseLanded(steps[i], solscan(s))));
      const declined = e?.code === 4001 || /reject|denied|declin|cancel|closed/i.test(String(e?.message ?? e));
      // positions fully closed so far, and what the transaction that stopped was doing
      const closed = steps.slice(0, landed.length).filter((s) => s.step !== "withdraw").length, next = steps[landed.length] ?? { no: closed + 1, step: null };
      const what = next.step === "withdraw" ? "wasn't withdrawn" : next.step === "close" ? "was withdrawn but didn't close" : "didn't close";
      line(declined ? `Stopped in the wallet: ${closed} of ${np} closed.` : `Position ${next.no} ${what}: ${esc(e?.message ?? e)}. ${closed} of ${np} closed.`);
      const halfway = atlasCloseHalfway(steps, landed.length);
      if (e?.pending) line(`<b>Check that transaction on Solscan before doing anything else</b>: it may still land.`);
      else if (halfway) line(halfway);
      else if (closed < np) line(`Press "Your positions here" again to see what's left.`);
    } finally { busy = false; builtFor = ""; gen++; }
  }

  // rest: the legs still to open after a run that stopped part way (never the whole shape again)
  async function preview(pool: string, venue: "raydium" | "orca", label: string, out: HTMLElement, rest: any[] | null = null) {
    if (busy) return;
    busy = true; builtFor = ""; gen++;
    try {
      const sol = Number((panel!.querySelector("#atlas-sol") as HTMLInputElement).value) || 0;
      const coin = Number((panel!.querySelector("#atlas-coin") as HTMLInputElement).value) || 0;
      const legs = rest || atlasLegs({ sol, coin });
      if (!legs.length) { out.innerHTML = `<p class="mute">Enter an amount of SOL or ${esc(o.sym())} first.</p>`; return; }
      out.innerHTML = `<p class="mute">Connecting your wallet…</p>`;
      const c = await connectWallet();
      if (!c) { out.innerHTML = ""; return; }
      // the account the wallet has selected now (not one remembered from an earlier connect)
      const w = { provider: c.provider, address: liveAddress(c.provider) || c.address };
      building = w.address;
      const g0 = gen;
      watch(w.provider);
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
      if (g0 !== gen || walletMoved(w.provider, w.address)) { out.innerHTML = `<p>Your wallet switched to another account while this was being built. Nothing was sent. Press Preview again.</p>`; return; }
      out.innerHTML = `<p style="margin:6px 0"><b>${esc(fromWalletText(w.address))}</b></p>` + atlasPreviewHtml(built, { sym: o.sym(), venueLabel: label }) + `<button type="button" class="btn primary" id="atlas-sign" style="margin-top:8px">Approve in wallet</button><div id="atlas-log" style="margin-top:8px"></div>`;
      builtFor = w.address;
      const g = gen;
      out.querySelector("#atlas-sign")!.addEventListener("click", () => { if (g === gen) sign(built, txs, keys, legs, w, out, { pool, venue, label }); }, { once: true });
    } catch (e: any) {
      out.innerHTML = `<p>Something went wrong: ${esc(e?.message ?? e)}</p>`;
    } finally { busy = false; building = ""; }
  }

  async function sign(built: any, txs: any[], keys: any[], legs: any[], w: { provider: any; address: string }, out: HTMLElement, at: { pool: string; venue: "raydium" | "orca"; label: string }) {
    if (busy) return;
    // right before the wallet is asked: still the account these were built for?
    if (walletMoved(w.provider, w.address) || builtFor !== w.address) { dropBuilt("Your wallet is now on another account than the one these were built for."); return; }
    busy = true;
    const log = out.querySelector("#atlas-log") as HTMLElement;
    const n = txs.length;
    const line = (h: string) => { log.insertAdjacentHTML("beforeend", `<div>${h}</div>`); };
    try {
      const sigs = await signEachInOrder({
        provider: w.provider, txs, owner: w.address, keys, send: (t: any) => relayOne(t), freshen: (t: any) => freshenTx(t, siteBlockhash),
        onStep: (i: number) => {
          if (walletMoved(w.provider, w.address) || builtFor !== w.address) throw new Error("your wallet switched to another account");
          line(`<span class="mute">Approve ${n > 1 ? `${i + 1} of ${n} ` : ""}in your wallet…</span>`);
        },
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
    } finally { busy = false; builtFor = ""; gen++; }
  }
}
