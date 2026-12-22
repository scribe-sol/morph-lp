// /me: every DLMM position a wallet holds, with one-click claim / close and links to rebalance or run a keeper.
import { walletButton, flow, toast, canWalletSend, walletSendOne, b64ToBytes, relay, signEachInOrder, relayOne, SETTLE_MS } from "./wallet";
import { openPnl, pnlCss } from "./pnl-card";
import bs58 from "bs58";
import { settingsMessage, DROPS, WINDOWS } from "../netlify/lib/guardian.mjs";
import { mountAlertsPanel } from "./alerts-panel";
import { HOSTED_LABEL, DOWNLOAD_LABEL, hostedHelp, downloadHelp, wireHelp } from "./run-choice.mjs";
import { listKeepers, keeperFunds } from "./hosted-flow.mjs";
document.head.insertAdjacentHTML("beforeend", `<style>${pnlCss}</style>`);
declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as any;
const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const fmt = (x: number) => { if (!Number.isFinite(x)) return "–"; const a = Math.abs(x); return (a >= 1000 ? Math.round(x).toLocaleString() : a >= 1 ? x.toFixed(3) : a >= 0.0001 ? x.toFixed(5) : a > 0 ? x.toPrecision(2) : "0").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""); };
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
const KEY = "morph_wallet";

let wallet: { provider: any; address: string } | null = null;
let shown = "";
let data: any = null;

const SOL_MINT = "So11111111111111111111111111111111111111112";
const JUP = "https://lite-api.jup.ag/swap/v1";
const SELL_SLIPPAGE_BPS = 300; // the swap fails rather than fill more than 3% worse than quoted
// The coin side of a SOL pool: which mint to sell, how many decimals, and how much came out of the position.
function coinSide(p: any) {
  if (p.mintY === SOL_MINT && p.mintX !== SOL_MINT) return { mint: p.mintX, dec: p.decX, sym: p.symX, amount: (p.amountX || 0) + (p.feeX || 0) };
  if (p.mintX === SOL_MINT && p.mintY !== SOL_MINT) return { mint: p.mintY, dec: p.decY, sym: p.symY, amount: (p.amountY || 0) + (p.feeY || 0) };
  return null;
}
async function jupQuote(mint: string, raw: bigint) {
  const r = await fetch(`${JUP}/quote?inputMint=${mint}&outputMint=${SOL_MINT}&amount=${raw}&slippageBps=${SELL_SLIPPAGE_BPS}&restrictIntermediateTokens=true`);
  const j = await r.json(); if (!r.ok || !j.outAmount) throw new Error(j.error || "no route to sell this coin right now");
  return j;
}
async function jupSwapTx(quote: any, owner: string) {
  const r = await fetch(`${JUP}/swap`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ quoteResponse: quote, userPublicKey: owner, wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }) });
  const j = await r.json(); if (!r.ok || !j.swapTransaction) throw new Error(j.error || "couldn't build the sell");
  return solanaWeb3.VersionedTransaction.deserialize(b64ToBytes(j.swapTransaction));
}
const impactPct = (q: any) => Math.abs(Number(q?.priceImpactPct) || 0) * 100;
const rawOf = (ui: number, dec: number) => BigInt(Math.floor(ui * 10 ** dec));

// Close dialog with an optional "also sell for SOL" box that shows a live quote and its price impact.
function closeBox(html: string, p: any): Promise<{ ok: boolean; sell: boolean }> {
  const side = coinSide(p);
  return new Promise((res) => {
    const d = document.createElement("dialog");
    d.style.cssText = "border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--ink);max-width:460px;padding:22px";
    const canSell = !!side && side.amount > 0;
    d.innerHTML = `<p style="margin-top:0">${html}</p>${canSell ? `<label style="display:flex;gap:10px;align-items:flex-start;margin:12px 0 4px;cursor:pointer"><input type="checkbox" id="sellbox" style="margin-top:4px"><span>Also sell the ${esc(side!.sym)} for SOL<small class="mute" style="display:block">Swapped through Jupiter right after the close lands (a second approval in your wallet). Fails instead of filling more than 3% worse than quoted.</small></span></label><div id="sellq" class="small mute" style="min-height:20px;margin-left:26px"></div>${p.dev ? `<p class="small warn" style="margin:6px 0 0 26px">You launched this coin. Selling dumps your own bag into its pool. Only tick this if you mean it.</p>` : ""}` : ""}<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn" value="no">Cancel</button><button class="btn primary" value="yes">Continue</button></div>`;
    document.body.append(d);
    const box = d.querySelector("#sellbox") as HTMLInputElement | null, q = d.querySelector("#sellq") as HTMLElement | null;
    box?.addEventListener("change", async () => {
      if (!box.checked || !q || !side) { if (q) q.textContent = ""; return; }
      q.textContent = "Getting a quote…";
      try {
        const qt = await jupQuote(side.mint, rawOf(side.amount * 0.98, side.dec));
        const imp = impactPct(qt), sol = Number(qt.outAmount) / 1e9;
        q.innerHTML = `About <b>${fmt(sol)} SOL</b> for ${fmt(side.amount * 0.98)} ${esc(side.sym)} · price impact <b style="color:${imp > 3 ? "#ff8a80" : "inherit"}">${imp.toFixed(2)}%</b>${imp > 3 ? `<br><span style="color:#ff8a80">That's a big impact: this pool is thin for a sale this size. You'd get noticeably less than the chart price.</span>` : ""}`;
      } catch (e: any) { q.textContent = `Can't sell right now: ${String(e?.message ?? e)}. You can still close.`; box.checked = false; }
    });
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v === "yes" || v === "no") { d.close(); d.remove(); res({ ok: v === "yes", sell: v === "yes" && !!box?.checked }); } });
    d.addEventListener("cancel", () => { d.remove(); res({ ok: false, sell: false }); });
    d.showModal();
  });
}

// Wait until a transaction is confirmed (the close must land before the sale can spend what it returned).
async function confirmed(sig: string, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`/api/status?sig=${encodeURIComponent(sig)}`).then((x) => x.json()).catch(() => null);
    if (r?.state === "confirmed" || r?.state === "finalized") return true;
    if (r?.state === "failed") return false;
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  return false;
}
async function sendOne(tx: any) {
  const s = await relay([tx.serialize()]);
  const j = await s.json(); const r = (j.results || [])[0];
  if (!s.ok || !r?.ok) throw new Error(j.error || String(r?.err ?? "the sell didn't go through"));
  return r.sig as string;
}

// ---------- Signing ----------
// A transaction that needs only the connected wallet's signature goes through the wallet's own signAndSendTransaction,
// one at a time: the wallet runs its own checks and broadcasts it itself (what Phantom asks for). A transaction that
// needs, or already carries, any other signature keeps the old path: the wallet signs, /api/send broadcasts.
// (canWalletSend, walletSendOne, signEachInOrder and relayOne: site/wallet-core.mjs)
const isRejection = (e: any) => e?.code === 4001 || /reject|denied|cancel/i.test(String(e?.message ?? e));
const walletSends = (tx: any) => !!wallet && canWalletSend(wallet.provider, wallet.address, [tx]);

// ---------- Guardian ----------
// A hosted guardian that can pull a position's liquidity back to its owner's wallet when the coin dumps fast.
// Meteora only lets it withdraw into the owner's own accounts, so it can't take anything.
let guard: any = null;
const autoByPool = new Map<string, any>(); // pool -> /api/autotune answer (Jarvis's rule for that coin)
const ruleText = (r: any) => `pull if price falls ${r.drop}% within ${r.window} min`;
const pairOf = (pool: string) => { const p = data?.pools?.find((x: any) => x.pool === pool); return p ? `${p.symX} / ${p.symY}` : short(pool); };
const allPositions = () => (data?.pools || []).flatMap((p: any) => p.positions.map((x: any) => x.address));
// a running keeper already manages its pool and would put liquidity straight back after a pull, so those are left to it
const keeperRuns = (p: any) => !!(p.keeper?.at && Date.now() - p.keeper.at < 15 * 60000);
const keeperPositions = () => (data?.pools || []).filter(keeperRuns).flatMap((p: any) => p.positions.map((x: any) => x.address));

async function loadGuardian() {
  const el = $("guard"); if (!el) return;
  const list = allPositions();
  try {
    const r = await fetch(`/api/guardian?owner=${shown}&positions=${list.join(",")}`); const j = await r.json();
    if (!r.ok || !j.configured) { guard = null; el.innerHTML = ""; return; }
    guard = j;
    if (j.rule?.auto) await Promise.all((data?.pools || []).map(async (p: any) => {
      if (autoByPool.has(p.pool)) return;
      const a = await fetch(`/api/autotune?pool=${p.pool}`).then((x) => (x.ok ? x.json() : null)).catch(() => null);
      if (a?.guardian) autoByPool.set(p.pool, a);
    }));
    let wsol = 0;
    if (j.events.some((e: any) => e.ok && e.kind === "pull")) {
      const b = await fetch(`/api/balance?owner=${shown}&mint=${SOL_MINT}`).then((x) => x.json()).catch(() => null);
      wsol = Number(b?.token) || 0;
    }
    renderGuard(list, wsol);
  } catch { el.innerHTML = ""; }
}

function renderGuard(list: string[], wsol: number) {
  const g = guard, el = $("guard"), mine = wallet?.address === shown;
  const kp = keeperPositions();
  const on = list.filter((x) => g.guarded.includes(x)), off = list.filter((x) => !g.guarded.includes(x) && !kp.includes(x));
  const status = g.guardian.online ? `<span class="tag ok">Online</span>` : `<span class="tag warn">Offline</span>`;
  const ev = g.events.slice(0, 5).map((e: any) => `<li>${new Date(e.at).toLocaleString()}: ${e.ok ? "pulled" : "tried to pull"} <b>${esc(pairOf(e.pool))}</b> back to your wallet. Price fell ${Number(e.dropPct).toFixed(1)}% in ${e.minutes} min.${e.ok ? "" : ` It didn't go through: ${esc(e.note)}`} ${(e.sigs || []).map((s: string, i: number) => `<a href="https://solscan.io/tx/${esc(s)}" target="_blank" rel="noopener">tx${e.sigs.length > 1 ? " " + (i + 1) : ""}</a>`).join(" ")}</li>`).join("");
  el.innerHTML = `<div class="guard">
    <div class="gh"><b>Guardian</b> <small class="mute">beta</small>${status}</div>
    <p class="small" style="margin:6px 0 10px">Watches your positions 24/7, nothing to download. If a coin dumps fast, it pulls your liquidity back to <b>your wallet</b> before more of your SOL turns into a falling coin. It can't send your funds anywhere else, add liquidity, or touch the rest of your wallet: Meteora's program blocks that.</p>
    <div class="small">Watching <b>${on.length} of ${list.length}</b> position${list.length === 1 ? "" : "s"} · Rule: ${g.rule.auto ? "<b>Auto</b>, Jarvis picks it for each coin from how it trades" : `pull if price falls <b>${g.rule.drop}%</b> within <b>${g.rule.window} min</b> (yours, for every coin)`}</div>
    ${kp.length ? `<div class="small mute" style="margin-top:4px">${kp.length} position${kp.length === 1 ? " is" : "s are"} run by your keeper, so ${kp.length === 1 ? "it's" : "they're"} left to the keeper.</div>` : ""}
    ${g.guardian.online ? "" : `<p class="small warn" style="margin:8px 0 0">The guardian hasn't checked in for a few minutes. Your positions are as they were; it isn't watching right now.</p>`}
    ${g.guardian.lowBalance ? `<p class="small warn" style="margin:8px 0 0">The guardian is low on SOL for transaction fees.</p>` : ""}
    ${ev ? `<ul class="gev small">${ev}</ul>` : ""}
    ${wsol > 0 ? `<p class="small" style="margin:8px 0 0">${fmt(wsol)} SOL from a pull is in your wallet as wrapped SOL. <button class="btn" data-g="unwrap" ${mine ? "" : "disabled"}>Unwrap to SOL</button></p>` : ""}
    <div class="acts">
      ${off.length ? `<button class="btn primary" data-g="on" ${mine ? "" : "disabled"}>Turn on${on.length ? ` for ${off.length} more` : ""}</button>` : ""}
      ${on.length ? `<button class="btn" data-g="off" ${mine ? "" : "disabled"}>Turn off</button>` : ""}
      <button class="btn" data-g="rule" ${mine ? "" : "disabled"}>Change rule</button>
      <a class="btn" href="/docs#guardian">How it works</a>
    </div>
    ${mine ? "" : `<div class="note mute small">Connect this wallet to change the guardian.</div>`}
  </div>`;
  document.querySelectorAll(".coin[data-i]").forEach((c: any) => {
    const p = data.pools[Number(c.dataset.i)]; const n = p.positions.filter((x: any) => g.guarded.includes(x.address)).length;
    c.querySelector(".gline")?.remove();
    const a = autoByPool.get(p.pool), r = g.rule.auto ? a?.guardian : g.rule;
    const rr = n && r ? ` · ${ruleText(r)}${g.rule.auto ? ` (Jarvis: ${a.profile} coin)` : ""}` : "";
    c.querySelector(".ks")?.insertAdjacentHTML("afterend", `<div class="ks gline">${!n && keeperRuns(p) ? "Guardian off: your keeper runs this pool" : !n ? "Guardian off" : n < p.positions.length ? `Guardian watching ${n} of ${p.positions.length} positions` : p.positions.length === 1 ? "Guardian watching this position" : n === 2 ? "Guardian watching both positions" : `Guardian watching all ${n} positions`}${rr}</div>`);
  });
}

async function signAndSend(txB64: string[], step?: (s: string) => void) {
  const txs = txB64.map((b) => solanaWeb3.Transaction.from(b64ToBytes(b)));
  const w = wallet!.provider;
  if (txs.every(walletSends)) {
    const sigs: string[] = [];
    for (const t of txs) {
      // after one lands, a short pause so the wallet's own test-run of the next sees it
      if (sigs.length) await new Promise((ok) => setTimeout(ok, SETTLE_MS));
      step?.(txs.length > 1 ? `Approve ${sigs.length + 1} of ${txs.length} in wallet…` : "Approve in wallet…");
      try { sigs.push(await walletSendOne(w, t, () => step?.("Confirming…"))); }
      catch (e: any) {
        if (!sigs.length) throw e;
        const m = String(e?.message ?? e);
        throw new Error(isRejection(e) ? `you stopped after ${sigs.length} of ${txs.length} transactions went through. Refresh to see where things stand` : `${m} (${sigs.length} of ${txs.length} had already gone through)`);
      }
    }
    return sigs;
  }
  // a wallet without signAndSendTransaction: still one approval per transaction, each after the one before has
  // confirmed (signed all at once, a later one can't be test-run against what an earlier one changes)
  try {
    return await signEachInOrder({ provider: w, txs, owner: wallet!.address, send: (t: any) => relayOne(t), onStep: (i: number) => step?.(txs.length > 1 ? `Approve ${i + 1} of ${txs.length} in wallet…` : "Approve in wallet…") });
  } catch (e: any) {
    const done = e?.sigs?.length || 0;
    if (!done) throw e;
    throw new Error(isRejection(e) ? `you stopped after ${done} of ${txs.length} transactions went through. Refresh to see where things stand` : `${e?.message ?? e} (${done} of ${txs.length} had already gone through)`);
  }
}

function ruleBox(cur: any): Promise<any | null> {
  return new Promise((res) => {
    const d = document.createElement("dialog");
    d.style.cssText = "border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--ink);max-width:440px;padding:22px";
    const fixed = cur.auto ? { drop: 20, window: 15 } : cur;
    d.innerHTML = `<p style="margin-top:0"><b>Guardian rule</b></p>
      <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;margin-bottom:12px"><input type="radio" name="gmode" value="auto" ${cur.auto ? "checked" : ""} style="margin-top:4px"><span><b>Auto</b> (recommended)<small class="mute" style="display:block">Jarvis picks the rule for each coin from how it trades: looser for wild coins so normal swings don't trigger it, tighter for calm ones. Re-checked every hour.</small></span></label>
      <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer"><input type="radio" name="gmode" value="fixed" ${cur.auto ? "" : "checked"} style="margin-top:4px"><span><b>My own rule</b>, for every coin<span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px">pull if price falls <select id="gdrop">${DROPS.map((v) => `<option ${v === fixed.drop ? "selected" : ""}>${v}</option>`).join("")}</select> % within <select id="gwin">${WINDOWS.map((v) => `<option ${v === fixed.window ? "selected" : ""}>${v}</option>`).join("")}</select> min</span></span></label>
      <p class="small mute">Saving asks your wallet to sign a message: it costs nothing and moves nothing.</p>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn" value="no">Cancel</button><button class="btn primary" value="yes">Save</button></div>`;
    document.body.append(d);
    d.querySelectorAll("select").forEach((el) => el.addEventListener("change", () => { (d.querySelector('input[value="fixed"]') as HTMLInputElement).checked = true; }));
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v === "yes" || v === "no") {
      const auto = (d.querySelector('input[name="gmode"]:checked') as HTMLInputElement)?.value === "auto";
      const out = v === "yes" ? (auto ? { auto: true } : { drop: Number((d.querySelector("#gdrop") as any).value), window: Number((d.querySelector("#gwin") as any).value) }) : null;
      d.close(); d.remove(); res(out); } });
    d.addEventListener("cancel", () => { d.remove(); res(null); });
    d.showModal();
  });
}

async function guardAct(kind: string, btn: HTMLButtonElement) {
  if (!guard) return;
  if (!wallet || wallet.address !== shown) { toast("Connect the wallet that holds these positions first."); return; }
  const label = btn.textContent; btn.disabled = true;
  try {
    if (kind === "rule") {
      const r = await ruleBox(guard.rule); if (!r) return;
      const at = Date.now(); btn.textContent = "Sign in wallet…";
      const signed = await wallet.provider.signMessage(new TextEncoder().encode(settingsMessage(wallet.address, r, at)), "utf8");
      const sig = bs58.encode(signed.signature ?? signed);
      const s = await fetch("/api/guardian", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "rule", owner: wallet.address, ...r, at, sig }) });
      const j = await s.json(); if (!s.ok) throw new Error(j.error || "couldn't save the rule");
      toast(r.auto ? "Rule saved: Auto. Jarvis picks the rule for each coin." : `Rule saved: ${ruleText(r)}, for every coin.`);
    } else if (kind === "on" || kind === "off") {
      const kp = keeperPositions();
      const list = allPositions().filter((x: string) => kind === "on" ? !guard.guarded.includes(x) && !kp.includes(x) : guard.guarded.includes(x));
      if (!list.length) return;
      const ok = await confirmBox(kind === "on"
        ? `Turn on Guardian for ${list.length} position${list.length === 1 ? "" : "s"}? It gets permission to pull their liquidity back to your wallet if the coin dumps fast (${guard.rule.auto ? "Jarvis sets the rule for each coin" : ruleText(guard.rule)}). It can't send your funds anywhere else, add liquidity, or touch the rest of your wallet. One approval, about 0.0001 SOL in fees. Positions you open later aren't covered until you turn it on for them too.`
        : `Turn off Guardian? It loses permission over these positions right away. One approval, about 0.0001 SOL in fees.`);
      if (!ok) return;
      btn.textContent = "Building…";
      const r = await fetch("/api/guardian", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "op", owner: wallet.address, positions: list, on: kind === "on" }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "couldn't build the transaction");
      if (j.txs.length) { btn.textContent = "Approve in wallet…"; await signAndSend(j.txs, (s) => (btn.textContent = s)); }
      toast(kind === "on" ? "Guardian is on. It starts watching within a minute." : "Guardian is off for these positions.");
    } else if (kind === "unwrap") {
      btn.textContent = "Building…";
      const r = await fetch("/api/guardian", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "unwrap", owner: wallet.address }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "couldn't build the transaction");
      btn.textContent = "Approve in wallet…"; await signAndSend(j.txs, (s) => (btn.textContent = s));
      toast(`Unwrapped ${fmt(j.sol)} SOL.`);
    }
    setTimeout(loadGuardian, 2500);
  } catch (e: any) {
    const m = String(e?.message ?? e);
    toast(/reject|denied|cancel/i.test(m) ? "Cancelled in your wallet. Nothing changed." : `Couldn't do that: ${esc(m)}`, /reject|denied|cancel/i.test(m) ? "info" : "err");
  } finally { btn.disabled = false; btn.textContent = label; }
}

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
      <span class="runpick"><span><a class="btn${p.inRange ? " primary" : ""}" href="/keeper?mint=${esc(p.coin)}&owner=${esc(shown)}&pool=${esc(p.pool)}&how=hosted">${HOSTED_LABEL}</a>${hostedHelp()}</span><span><a class="btn" href="/keeper?mint=${esc(p.coin)}&owner=${esc(shown)}&pool=${esc(p.pool)}&how=download">${DOWNLOAD_LABEL}</a>${downloadHelp()}</span></span>
      <button class="btn" data-act="close" ${mine ? "" : "disabled"}>Close</button>
      <button class="btn" data-act="pnl">PNL card</button>
    </div>
    ${mine ? "" : `<div class="note mute">Connect this wallet to claim or close.</div>`}
    ${p.morph ? `<div class="note"><a href="/live?coin=${esc(p.coin)}&owner=${esc(shown)}">${esc(coinSym)} live dashboard</a></div>` : ""}
  </div>`;
}

/** One line to /run when this wallet has a keeper on Morph's servers ("Running" only when one really has liquidity in its pool). */
async function loadHosted(addr: string) {
  try {
    const live = (await listKeepers(addr)).filter((k: any) => k.keeper && k.status !== "withdrawn");
    const on = live.length && (await Promise.all(live.filter((k: any) => k.status === "running").map((k: any) => keeperFunds(k)))).some((f) => f.state === "pool");
    if (shown !== addr) return;
    $("hostedline").innerHTML = live.length ? `<a href="/run">${on ? "Running" : "Set up"} on Morph's servers: watch or Stop &amp; withdraw</a>` : "";
  } catch { /* couldn't read them: no line */ }
}
async function show(addr: string, quiet = false) {
  addr = addr.trim();
  if (!B58.test(addr)) { $("out").innerHTML = `<p class="status err">That isn't a Solana wallet address.</p>`; return; }
  if (shown !== addr) $("hostedline").innerHTML = "";
  shown = addr; $("w").value = addr;
  const u = new URL(location.href); u.searchParams.set("wallet", addr); history.replaceState(null, "", u);
  if (!quiet) $("out").innerHTML = `<p class="mute">Finding your positions…</p>`;
  try {
    const r = await fetch(`/api/mine?owner=${addr}&t=${quiet ? Date.now() : 0}`); const j = await r.json();
    if (shown !== addr) return; // another wallet was picked meanwhile
    if (!r.ok) throw new Error(j.error || "lookup failed");
    data = j;
    loadHosted(addr);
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
      <div id="guard"></div>
      <div class="grid">${j.pools.map(card).join("")}</div>`;
    loadGuardian();
  } catch (e: any) { $("out").innerHTML = `<p class="status err">${esc(e.message || e)}</p>`; }
}

async function act(i: number, action: "claim" | "close", btn: HTMLButtonElement) {
  const p = data?.pools?.[i]; if (!p) return;
  if (!wallet || wallet.address !== shown) { toast("Connect the wallet that holds these positions first."); return; }
  const pair = `${esc(p.symX)} / ${esc(p.symY)}`;
  const closeText = `Close your ${p.positions.length} ${pair} position${p.positions.length > 1 ? "s" : ""}? Everything comes back to your wallet: ${fmt(p.amountX)} ${esc(p.symX)}, ${fmt(p.amountY)} ${esc(p.symY)}, the fees, and the position deposit.${p.keeper?.at && Date.now() - p.keeper.at < 15 * 60000 ? " Your keeper is running: stop it first, or it will just find nothing to manage." : ""}`;
  const choice = action === "claim"
    ? { ok: await confirmBox(`Claim the fees from your ${pair} positions into your wallet? Your liquidity stays where it is.`), sell: false }
    : await closeBox(closeText, p);
  if (!choice.ok) return;
  const side = choice.sell ? coinSide(p) : null;
  // The sale is built and approved only after the close has landed: signed together with the close, it would sell
  // coins the wallet doesn't hold yet, the wallet's test-run of it fails, and Phantom warns "This dApp could be malicious".
  let sold = "", sellNote = "";
  const label = btn.textContent; btn.disabled = true; btn.textContent = "Building…";
  // what the wallet already holds of the coin before the close: the sale only ever sells what the close added
  const coinBal = async () => { const r = await fetch(`/api/balance?owner=${wallet.address}&mint=${side!.mint}`); const j = await r.json(); if (!r.ok || !Number.isFinite(Number(j.token))) throw new Error(j.error || "couldn't read the coin balance"); return Number(j.token); };
  let before = NaN;
  if (side) before = await coinBal().catch(() => NaN);
  try {
    // Build, sign and send, one approval per transaction, each after the one before has landed. If something fails
    // part way (e.g. an expired approval), rebuild what's left from the chain and ask again.
    let last = "";
    for (let round = 0; round < 3; round++) {
      btn.textContent = round ? "Retrying…" : "Building…";
      const r = await fetch("/api/manage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool: p.pool, owner: wallet.address, action }) });
      const j = await r.json();
      if (!r.ok) {
        if (round && (r.status === 404 || /no fees to claim/i.test(j.error || ""))) break; // the rest already went through
        throw new Error(j.error || "could not build the transactions");
      }
      btn.textContent = "Approve in wallet…";
      try {
        const sigs = await signAndSend(j.txs, (s) => (btn.textContent = s));
        if (sigs.length) last = sigs[sigs.length - 1];
        break;
      } catch (e: any) {
        if (isRejection(e) || /you stopped|not confirmed|pending|didn't answer|did not answer/i.test(String(e?.message ?? e)) || round === 2) throw e; // an unknown outcome is never retried: the first one may still land
        toast(`One step didn't go through (${esc(String(e?.message ?? e))}). Rebuilding what's left, approve once more.`, "info");
        await new Promise((ok) => setTimeout(ok, 2500));
      }
    }
    if (side) {
      btn.textContent = "Selling…";
      try {
        if (last && !(await confirmed(last))) throw new Error("the close hasn't confirmed yet");
        await new Promise((ok) => setTimeout(ok, SETTLE_MS));
        // quote only what the close added (the balance now minus the balance before it, and never more than came out of
        // the position), so coins already in the wallet are left alone
        if (!Number.isFinite(before)) throw new Error("couldn't read the coin balance before the close");
        const amt = Math.min((await coinBal()) - before, side.amount);
        if (!(amt > 0)) throw new Error("no coins came back to sell");
        const qt = await jupQuote(side.mint, rawOf(amt * 0.999, side.dec));
        toast(`Close done. Approve the sell: about ${fmt(Number(qt.outAmount) / 1e9)} SOL, ${impactPct(qt).toFixed(2)}% price impact.`, "info");
        const t2 = await jupSwapTx(qt, wallet.address);
        btn.textContent = "Approve the sell in wallet…";
        sold = walletSends(t2) ? await walletSendOne(wallet.provider, t2) : await sendOne(await wallet.provider.signTransaction(t2));
      } catch (e: any) { const m = String(e?.message ?? e); sellNote = /reject|denied|cancel/i.test(m) || e?.code === 4001 ? "You skipped the sell, so the coins are in your wallet." : `The sell didn't go through (${esc(m)}). The coins are in your wallet.`; }
    }
    const link = (sig: string, t: string) => ` <a href="https://solscan.io/tx/${sig}" target="_blank" rel="noopener">${t}</a>`;
    toast(`${action === "claim" ? "Fees claimed" : sold ? "Closed and sold for SOL" : "Closed. Everything is back in your wallet"}.${last ? link(last, "Close on Solscan") : ""}${sold ? link(sold, "Sell on Solscan") : ""}${sellNote ? ` ${sellNote}` : ""}`, sellNote && !sold ? "info" : undefined);
    setTimeout(() => show(shown, true), 2500);
  } catch (e: any) {
    const m = String(e?.message ?? e);
    toast(/reject|denied|cancel/i.test(m) ? "Cancelled in your wallet. Nothing changed." : `Couldn't ${action}: ${esc(m)}. Anything that already went through is safe in your wallet. Refresh to see what's left.`, /reject|denied|cancel/i.test(m) ? "info" : "err");
  } finally { btn.disabled = false; btn.textContent = label; }
}

// a wallet connected on any page shows here too (no pop-up); pressing the button connects, or offers Disconnect
let booted = false;
const walletBtn = walletButton($("conn"), (c, restored) => {
  wallet = c;
  if (!c) { if (shown) show(shown, true); }
  else if (booted || !restored) show(c.address);
});

wireHelp();
$("go").addEventListener("click", () => show($("w").value));
mountAlertsPanel($("alerts"), () => wallet?.address || shown || "");
$("w").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") show($("w").value); });
$("out").addEventListener("click", (e: Event) => {
  const g = (e.target as HTMLElement).closest("button[data-g]") as HTMLButtonElement | null;
  if (g) { flow(guardAct)(g.dataset.g!, g); return; }
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null; if (!b) return;
  const i = Number((b.closest("[data-i]") as HTMLElement).dataset.i);
  if (b.dataset.act === "pnl") { const p = data?.pools?.[i]; if (p) openPnl(p, shown); return; }
  flow(act)(i, b.dataset.act as any, b);
});

(async () => {
  const q = new URL(location.href).searchParams.get("wallet");
  let saved = ""; try { saved = localStorage.getItem(KEY) || ""; } catch {}
  const c = await walletBtn.ready; booted = true;
  if (shown) return; // connected or looked up by hand while the wallet was still answering
  const start = q || c?.address || saved;
  if (start) show(start);
  else $("out").innerHTML = `<div class="empty"><b>Connect your wallet to see your positions.</b><p class="mute" style="margin:6px 0 0">Or paste any wallet address above to look at it read-only.</p></div>`;
})();
