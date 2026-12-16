// "Run it here": a keeper that runs on Morph Guardian, so nothing needs downloading. See netlify/lib/hosted.mjs.
import { connectWallet, findProvider, toast } from "./wallet";
import bs58 from "bs58";
import { hostedMessage } from "../netlify/lib/hosted.mjs";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const fmt = (n: number, d = 4) => (Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: d }) : "—");
let wallet: { provider: any; address: string } | null = null;
let found: { pool: string; name: string; symbol: string; tvl: number } | null = null;
let timer = 0;

const b64 = (u: Uint8Array) => { let s = ""; u.forEach((c) => (s += String.fromCharCode(c))); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sign(action: "enroll" | "withdraw" | "resume", pool: string) {
  const at = Date.now();
  const signed = await wallet!.provider.signMessage(new TextEncoder().encode(hostedMessage(action, { owner: wallet!.address, pool, at })), "utf8");
  const sig = bs58.encode(signed.signature ?? signed);
  const r = await fetch("/api/hosted", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, owner: wallet!.address, pool, at, sig }) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || "that didn't go through");
  return j;
}

async function find() {
  const coin = $("coin").value.trim();
  if (!coin) { toast("Paste the coin's address first."); return; }
  $("findbtn").disabled = true;
  try {
    const r = await fetch(`/api/hosted?find=${encodeURIComponent(coin)}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't find a pool");
    found = j;
    $("found").innerHTML = `<div class="card"><b>${esc(j.name)}</b> <span class="mute">pool ${esc(short(j.pool))} · bin step ${esc(j.binStep)} · fee ${esc(j.baseFeePct)}% · TVL $${fmt(j.tvl, 0)}</span>
      <p class="small mute" style="margin:8px 0 0">The hosted keeper runs this pool only. Creating the keeper wallet asks your wallet to sign a message: it costs nothing and moves nothing.</p>
      <div class="acts"><button class="btn primary" id="enroll">Create my keeper wallet</button></div></div>`;
    document.getElementById("enroll")!.addEventListener("click", enroll);
  } catch (e: any) { $("found").innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  finally { $("findbtn").disabled = false; }
}

async function enroll() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); }
  if (!found) return;
  try { await sign("enroll", found.pool); toast("Request sent. Morph Guardian is making your keeper wallet in Turnkey (about a minute)."); refresh(); }
  catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

const STATUS: Record<string, string> = {
  creating: "Making your keeper wallet…", ready: "Ready: send SOL to start", running: "Running", withdrawing: "Sending everything back to your wallet…",
  withdrawn: "Stopped: everything was sent back", failed: "Needs attention",
};

async function deposit(pool: string) {
  const sol = Number(($(`sol-${pool}`) as HTMLInputElement).value) || 0, coin = Number(($(`cn-${pool}`) as HTMLInputElement).value) || 0;
  if (!(sol > 0) && !(coin > 0)) { toast("Set how much to send."); return; }
  try {
    const r = await fetch(`/api/hosted?deposit=1&owner=${wallet!.address}&pool=${pool}&sol=${sol}&coin=${coin}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't build the deposit");
    const tx = solanaWeb3.Transaction.from(unb64(j.tx));
    // check it before the wallet sees it: only a transfer from you to your own keeper wallet (and its coin account)
    const okProgs = ["11111111111111111111111111111111", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", "ComputeBudget111111111111111111111111111111"];
    for (const ix of tx.instructions) {
      const p = ix.programId.toBase58();
      if (!okProgs.includes(p)) throw new Error("unexpected program in the deposit; not signing");
      if (p === okProgs[0] && ix.keys[1]?.pubkey.toBase58() !== j.keeper) throw new Error("the SOL isn't going to your keeper wallet; not signing");
      if (p === okProgs[2] && ix.keys[2]?.pubkey.toBase58() !== j.keeper) throw new Error("unexpected token account; not signing");
    }
    if (tx.feePayer?.toBase58() !== wallet!.address) throw new Error("not paid by your wallet; not signing");
    const signed = await wallet!.provider.signTransaction(tx);
    const s = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: [b64(signed.serialize())] }) });
    const sj = await s.json(); const res = sj.results?.[0];
    if (!s.ok || !res?.ok) throw new Error(sj.error || String(res?.err ?? "send failed"));
    toast(`Sent to your keeper wallet. It goes into the pool within a few minutes. <a href="https://solscan.io/tx/${esc(res.sig)}" target="_blank" rel="noopener">View</a>`);
    refresh();
  } catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing was sent." : esc(e.message), "err"); }
}

async function act(kind: "withdraw" | "resume", pool: string) {
  if (kind === "withdraw" && !confirm("Stop the keeper and send everything in the keeper wallet back to your wallet?")) return;
  try { await sign(kind, pool); toast(kind === "withdraw" ? "Withdraw requested. Morph Guardian closes the positions and sends everything back (a few minutes)." : "The keeper will start again within a minute."); refresh(); }
  catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

async function refresh() {
  clearTimeout(timer);
  if (!wallet) return;
  try {
    const r = await fetch(`/api/hosted?owner=${wallet.address}`); const j = await r.json();
    const list = (j.keepers || []) as any[];
    $("mine").innerHTML = !list.length ? "" : `<h2>Your hosted keepers</h2>` + list.map((k) => {
      const live = k.keeper ? `<a href="/me?wallet=${esc(k.keeper)}">positions</a> · <a href="https://solscan.io/account/${esc(k.keeper)}" target="_blank" rel="noopener">keeper wallet on Solscan</a>` : "";
      return `<div class="card"><div class="row"><b>Pool ${esc(short(k.pool))}</b><span class="tag ${k.status === "failed" ? "warn" : k.status === "running" ? "ok" : ""}">${esc(STATUS[k.status] || k.status)}</span></div>
        ${k.keeper ? `<p class="small">Keeper wallet <code>${esc(k.keeper)}</code><br>${live}</p>` : ""}
        ${k.note ? `<p class="small mute">${esc(k.note)}</p>` : ""}
        ${k.keeper && ["ready", "running"].includes(k.status) ? `<div class="dep"><label>SOL <input id="sol-${esc(k.pool)}" type="number" min="0" step="0.01" placeholder="0.5"></label><label>Coin (optional) <input id="cn-${esc(k.pool)}" type="number" min="0" step="any" placeholder="0"></label><button class="btn primary" data-dep="${esc(k.pool)}">Send to keeper wallet</button></div>
          <p class="small mute">Keep at least 0.6 SOL in it to start: Meteora holds about 0.06 SOL per position as a refundable deposit.</p>` : ""}
        <div class="acts">${k.keeper && k.status !== "withdrawn" ? `<button class="btn" data-act="withdraw" data-pool="${esc(k.pool)}">${k.status === "withdrawing" ? "Ask again to withdraw" : "Withdraw everything to my wallet"}</button>` : ""}
        ${k.keeper && ["withdrawn", "failed"].includes(k.status) ? `<button class="btn" data-act="resume" data-pool="${esc(k.pool)}">Start again</button>` : ""}
        ${!k.keeper && k.status === "failed" ? `<button class="btn primary" data-retry="${esc(k.pool)}">Sign again</button>` : ""}</div></div>`;
    }).join("");
    if (list.some((k) => ["creating", "withdrawing"].includes(k.status))) timer = window.setTimeout(refresh, 5000);
  } catch { timer = window.setTimeout(refresh, 15000); }
}

$("findbtn").addEventListener("click", find);
$("coin").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") find(); });
$("conn").addEventListener("click", async () => { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); refresh(); });
$("mine").addEventListener("click", (e: Event) => {
  const t = e.target as HTMLElement;
  const d = t.closest("button[data-dep]") as HTMLButtonElement | null; if (d) { deposit(d.dataset.dep!); return; }
  const a = t.closest("button[data-act]") as HTMLButtonElement | null; if (a) { act(a.dataset.act as any, a.dataset.pool!); return; }
  const r = t.closest("button[data-retry]") as HTMLButtonElement | null;
  if (r) sign("enroll", r.dataset.retry!).then(() => { toast("Request sent again. Morph Guardian is making your keeper wallet (about a minute)."); refresh(); })
    .catch((e: any) => toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"));
});
(async () => {
  const q = new URL(location.href).searchParams.get("coin"); if (q) { $("coin").value = q; find(); }
  const p = await findProvider(1500);
  if (p) { try { const r = await p.connect({ onlyIfTrusted: true }); const a = (r?.publicKey ?? p.publicKey)?.toString(); if (a) { wallet = { provider: p, address: a }; $("conn").textContent = short(a); refresh(); } } catch {} }
})();
