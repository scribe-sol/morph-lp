import { walletButton } from "./wallet";
import { getRef } from "./ref";
void getRef;
const $ = (id: string) => document.getElementById(id) as any;
const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const fmt = (x: number) => (x >= 1 ? x.toFixed(3) : x.toFixed(5)).replace(/\.?0+$/, "") || "0";

async function show(wallet: string) {
  if (!B58.test(wallet)) { $("out").innerHTML = `<p class="status err">That isn't a Solana wallet address.</p>`; return; }
  const link = `https://morphliquidity.fun/?ref=${wallet}`;
  $("link").value = link; $("linkbox").hidden = false;
  $("out").innerHTML = `<p class="mute">Loading…</p>`;
  try {
    const r = await fetch(`/api/referrals?wallet=${wallet}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "lookup failed");
    const rows = j.keepers.map((k: any) => `<tr><td><a href="/live?coin=${esc(k.mint || "")}&owner=${esc(k.owner)}">${esc(short(k.mint || k.pool))}</a><small>LP ${esc(short(k.owner))}</small></td><td>${fmt(k.paidSol)} SOL${k.paidCoin ? `<small>+ ${Math.round(k.paidCoin).toLocaleString()} coin</small>` : ""}</td><td>${fmt(k.owedSol)} SOL</td><td><a href="https://solscan.io/account/${esc(k.owner)}" target="_blank" rel="noopener">Keeper wallet</a></td></tr>`).join("");
    $("out").innerHTML = `
      <div class="totals">
        <div class="stat"><small>Paid to you so far</small><b>${fmt(j.paidSol)} SOL</b></div>
        <div class="stat"><small>Waiting to be sent</small><b>${fmt(j.owedSol)} SOL</b><small>sent once it adds up to 0.002 SOL</small></div>
        <div class="stat"><small>Coins you brought</small><b>${j.coins.length}</b></div>
        <div class="stat"><small>Keepers paying you</small><b>${j.keepers.length}</b></div>
      </div>
      ${j.keepers.length ? `<div class="tw"><table class="proof"><thead><tr><th>Coin</th><th>Paid to you</th><th>Waiting</th><th>Check it</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="mute">Nothing yet. When someone opens your link and then runs a Morph keeper for their LP, or deploys a coin, it shows up here.</p>`}
      ${j.coins.length ? `<p class="mute">Coins deployed through your link: ${j.coins.map((c: any) => `<a href="/live?coin=${esc(c.mint)}">${esc(short(c.mint))}</a>`).join(", ")}. Every community LP keeper in these coins pays you, unless that LP came through someone else's link.</p>` : ""}`;
  } catch (e: any) { $("out").innerHTML = `<p class="status err">${esc(e.message || e)}</p>`; }
}

$("go").addEventListener("click", () => show($("w").value.trim()));
$("copy").addEventListener("click", async () => { try { await navigator.clipboard.writeText($("link").value); $("copy").textContent = "Copied"; } catch { $("link").select(); } });
const q = new URL(location.href).searchParams.get("wallet"); if (q) { $("w").value = q; show(q); }
// a wallet connected on any page fills in by itself (unless a ?wallet= link is open); pressing the button connects
walletButton($("conn"), (c, restored) => { if (!c || (restored && q)) return; $("w").value = c.address; show(c.address); });
