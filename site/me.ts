// /me: every DLMM position a wallet holds, with one-click claim / close and links to rebalance or run a keeper.
import { connectWallet, findProvider, toast } from "./wallet";
import { openPnl, pnlCss } from "./pnl-card";
document.head.insertAdjacentHTML("beforeend", `<style>${pnlCss}</style>`);
declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as any;
const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const fmt = (x: number) => { if (!Number.isFinite(x)) return "–"; const a = Math.abs(x); return (a >= 1000 ? Math.round(x).toLocaleString() : a >= 1 ? x.toFixed(3) : a >= 0.0001 ? x.toFixed(5) : a > 0 ? x.toPrecision(2) : "0").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""); };
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const bytesToB64 = (u: Uint8Array) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };
const KEY = "morph_wallet";

let wallet: { provider: any; address: string } | null = null;
let shown = "";
let data: any = null;

function confirmBox(html: string): Promise<boolean> {
  return new Promise((res) => {
    const d = document.createElement("dialog");
    d.style.cssText = "border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--ink);max-width:440px;padding:22px";
    d.innerHTML = `<p style="margin-top:0">${html}</p><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn" value="no">Cancel</button><button class="btn primary" value="yes">Continue</button></div>`;
    document.body.append(d);
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v) { d.close(); d.remove(); res(v === "yes"); } });
    d.addEventListener("cancel", () => { d.remove(); res(false); });
    d.showModal();
  });
}

function card(p: any, i: number) {
  const pair = `${esc(p.symX)} / ${esc(p.symY)}`;
  const coinSym = p.mintX === "So11111111111111111111111111111111111111112" ? p.symY : p.symX;
  const range = p.inRange ? `<span class="tag ok">In range</span>` : `<span class="tag warn">Out of range by ${p.binsOut} bins</span>`;
  const keeper = p.keeper?.at
    ? (p.keeper.backstopOf ? "Your keeper's Fee Ladder pool · " : "") + (Date.now() - p.keeper.at < 15 * 60000 ? `Keeper running · last check ${ago(p.keeper.at)}` : `Keeper last seen ${ago(p.keeper.at)} (not running now)`)
    : "No keeper running. It only moves when you press Rebalance.";
  const budget = p.keeper?.budget ? `<div class="ks">Wallet budget: ${fmt(p.keeper.budget.usedSol)} of ${fmt(p.keeper.budget.limitSol)} SOL extra used${p.keeper.budget.limitSol === 0 ? " (never adds new SOL from your wallet)" : ""}</div>` : "";
  const mine = wallet?.address === shown;
  return `<div class="coin" data-i="${i}">
    <div class="head">${p.image ? `<img src="${esc(p.image)}" alt="" onerror="this.style.visibility='hidden'">` : ""}<div><div class="nm">${pair}${p.morph ? ` <small class="mute">· Morph</small>` : ""}</div><div class="sub"><a href="https://app.meteora.ag/dlmm/${esc(p.pool)}" target="_blank" rel="noopener">${esc(short(p.pool))}</a> · bin step ${p.binStep}</div></div>${range}</div>
    <dl>
      <dt>Value</dt><dd>${p.valueSol != null ? `${fmt(p.valueSol)} SOL` : "–"}</dd>
      <dt>Fees waiting</dt><dd>${p.feesSol != null ? `${fmt(p.feesSol)} SOL` : `${fmt(p.feeX)} ${esc(p.symX)} + ${fmt(p.feeY)} ${esc(p.symY)}`}</dd>
      <dt>${esc(p.symX)} in pool</dt><dd>${fmt(p.amountX)}</dd>
      <dt>${esc(p.symY)} in pool</dt><dd>${fmt(p.amountY)}</dd>
      <dt>Positions</dt><dd>${p.positions.length}</dd>
      <dt>Range</dt><dd>bins ${p.lowerBinId} to ${p.upperBinId}</dd>
    </dl>
    <div class="ks">${keeper}</div>${budget}
    <div class="acts">
      <button class="btn" data-act="claim" ${mine && (p.feeX > 0 || p.feeY > 0) ? "" : "disabled"}>Claim fees</button>
      <a class="btn${p.inRange ? "" : " primary"}" href="/app?pool=${esc(p.pool)}#positions">Rebalance</a>
      <a class="btn" href="/keeper?mint=${esc(p.coin)}&owner=${esc(shown)}">Run it 24/7</a>
      <button class="btn" data-act="close" ${mine ? "" : "disabled"}>Close</button>
      <button class="btn" data-act="pnl">PNL card</button>
    </div>
    ${mine ? "" : `<div class="note mute">Connect this wallet to claim or close.</div>`}
    ${p.morph ? `<div class="note"><a href="/live?coin=${esc(p.coin)}&owner=${esc(shown)}">${esc(coinSym)} live dashboard</a></div>` : ""}
  </div>`;
}

async function show(addr: string, quiet = false) {
  addr = addr.trim();
  if (!B58.test(addr)) { $("out").innerHTML = `<p class="status err">That isn't a Solana wallet address.</p>`; return; }
  shown = addr; $("w").value = addr;
  const u = new URL(location.href); u.searchParams.set("wallet", addr); history.replaceState(null, "", u);
  if (!quiet) $("out").innerHTML = `<p class="mute">Finding your positions…</p>`;
  try {
    const r = await fetch(`/api/mine?owner=${addr}&t=${quiet ? Date.now() : 0}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "lookup failed");
    data = j;
    if (!j.pools.length) {
      $("out").innerHTML = `<div class="empty"><b>No open positions for ${esc(short(addr))}.</b><p class="mute" style="margin:6px 0 14px">If you just added liquidity, give it a minute and press Show again. Otherwise, start one: pick a coin and Morph evolves the shape.</p><a class="btn primary" href="/app">Add liquidity</a></div>`;
      return;
    }
    $("out").innerHTML = `
      <div class="totals">
        <div class="stat"><small>Total value</small><b>${fmt(j.totalValueSol)} SOL</b></div>
        <div class="stat"><small>Fees waiting</small><b>${fmt(j.totalFeesSol)} SOL</b></div>
        <div class="stat"><small>Pools</small><b>${j.pools.length}</b></div>
        <div class="stat"><small>Out of range</small><b>${j.pools.filter((p: any) => !p.inRange).length}</b></div>
      </div>
      <div class="grid">${j.pools.map(card).join("")}</div>`;
  } catch (e: any) { $("out").innerHTML = `<p class="status err">${esc(e.message || e)}</p>`; }
}

async function act(i: number, action: "claim" | "close", btn: HTMLButtonElement) {
  const p = data?.pools?.[i]; if (!p) return;
  if (!wallet || wallet.address !== shown) { toast("Connect the wallet that holds these positions first."); return; }
  const pair = `${esc(p.symX)} / ${esc(p.symY)}`;
  const ok = await confirmBox(action === "claim"
    ? `Claim the fees from your ${pair} positions into your wallet? Your liquidity stays where it is.`
    : `Close your ${p.positions.length} ${pair} position${p.positions.length > 1 ? "s" : ""}? Everything comes back to your wallet: ${fmt(p.amountX)} ${esc(p.symX)}, ${fmt(p.amountY)} ${esc(p.symY)}, the fees, and the position deposit.${p.keeper?.at && Date.now() - p.keeper.at < 15 * 60000 ? " Your keeper is running: stop it first, or it will just find nothing to manage." : ""}`);
  if (!ok) return;
  const label = btn.textContent; btn.disabled = true; btn.textContent = "Building…";
  try {
    // Build, sign and send. If something fails part way (an expired approval, or a wallet safety check
    // that saw the first transaction change balances), rebuild what's left from the chain and ask again.
    let last = "";
    for (let round = 0; round < 3; round++) {
      btn.textContent = round ? "Retrying…" : "Building…";
      const r = await fetch("/api/manage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: p.pool, owner: wallet.address, action }) });
      const j = await r.json();
      if (!r.ok) {
        if (round && (r.status === 404 || /no fees to claim/i.test(j.error || ""))) break; // the rest already went through
        throw new Error(j.error || "could not build the transactions");
      }
      const txs = j.txs.map((b: string) => solanaWeb3.Transaction.from(b64ToBytes(b)));
      btn.textContent = "Approve in wallet…";
      const w = wallet.provider;
      const signed = w.signAllTransactions && txs.length > 1 ? await w.signAllTransactions(txs) : await (async () => { const o = []; for (const t of txs) o.push(await w.signTransaction(t)); return o; })();
      btn.textContent = "Sending…";
      const s = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: signed.map((t: any) => bytesToB64(t.serialize())) }) });
      const sent = await s.json();
      const res: any[] = sent.results || [];
      res.forEach((x) => { if (x.ok && x.sig) last = x.sig; });
      const bad = res.find((x) => !x.ok);
      if (s.ok && !bad && res.length >= signed.length) break;
      const why = sent.error || (bad ? String(bad.err?.toString?.() ?? JSON.stringify(bad.err)) : "not every transaction was sent");
      if (round === 2) throw new Error(why);
      toast(`One step didn't go through (${esc(why)}). Rebuilding what's left, approve once more.`, "info");
      await new Promise((ok) => setTimeout(ok, 2500));
    }
    toast(`${action === "claim" ? "Fees claimed" : "Closed. Everything is back in your wallet"}.${last ? ` <a href="https://solscan.io/tx/${last}" target="_blank" rel="noopener">View on Solscan</a>` : ""}`);
    setTimeout(() => show(shown, true), 2500);
  } catch (e: any) {
    const m = String(e?.message ?? e);
    toast(/reject|denied|cancel/i.test(m) ? "Cancelled in your wallet. Nothing changed." : `Couldn't ${action}: ${esc(m)}. Anything that already went through is safe in your wallet. Refresh to see what's left.`, /reject|denied|cancel/i.test(m) ? "info" : "err");
  } finally { btn.disabled = false; btn.textContent = label; }
}

async function connect() {
  const c = await connectWallet(); if (!c) return;
  wallet = c; try { localStorage.setItem(KEY, c.address); } catch {}
  $("conn").textContent = short(c.address);
  show(c.address);
}

$("go").addEventListener("click", () => show($("w").value));
$("w").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") show($("w").value); });
$("conn").addEventListener("click", connect);
$("out").addEventListener("click", (e: Event) => {
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null; if (!b) return;
  const i = Number((b.closest("[data-i]") as HTMLElement).dataset.i);
  if (b.dataset.act === "pnl") { const p = data?.pools?.[i]; if (p) openPnl(p, shown); return; }
  act(i, b.dataset.act as any, b);
});

(async () => {
  const q = new URL(location.href).searchParams.get("wallet");
  let saved = ""; try { saved = localStorage.getItem(KEY) || ""; } catch {}
  // reconnect silently if this site was already approved in the wallet
  const p = await findProvider(1500);
  if (p) { try { const r = await p.connect({ onlyIfTrusted: true }); const a = (r?.publicKey ?? p.publicKey)?.toString(); if (a) { wallet = { provider: p, address: a }; $("conn").textContent = short(a); try { localStorage.setItem(KEY, a); } catch {} } } catch {} }
  const start = q || wallet?.address || saved;
  if (start) show(start);
  else $("out").innerHTML = `<div class="empty"><b>Connect your wallet to see your positions.</b><p class="mute" style="margin:6px 0 0">Or paste any wallet address above to look at it read-only.</p></div>`;
})();
