// "Run it here": a keeper that runs on Morph Guardian, so nothing needs downloading. See netlify/lib/hosted.mjs.
import { connectWallet, findProvider, toast, canWalletSend, walletSendOne } from "./wallet";
import bs58 from "bs58";
import { hostedMessage } from "../netlify/lib/hosted.mjs";
import { genomePicker, genomeSetting, routerCheckbox, GenomeChoice } from "./genome-ui";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
let wallet: { provider: any; address: string } | null = null;
let found: { pool: string; name: string; symbol: string; tvl: number } | null = null;
let timer = 0;
let hostedGenome: GenomeChoice | null = null;
let keepers: any[] = [];
let picker: ReturnType<typeof genomePicker>;

const b64 = (u: Uint8Array) => { let s = ""; u.forEach((c) => (s += String.fromCharCode(c))); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Options chosen on this page for a start (enroll / resume): the genome only when picked, the Router only when the
// user changed the checkbox and it differs from what this keeper already has (off for a new one). Leaving it out keeps
// the keeper's current Router setting. Nothing chosen = the same message as before.
let routerTouched = false;
const routerBox = () => document.getElementById("h-router") as HTMLInputElement | null;
const routerOf = (pool: string) => keepers.find((k) => k.pool === pool)?.settings?.router === true;
function startOptions(pool: string): { genome?: any; router?: boolean } {
  const out: { genome?: any; router?: boolean } = {};
  const g = genomeSetting(hostedGenome); if (g !== undefined) out.genome = g;
  if (routerTouched) {
    const want = !!routerBox()?.checked;
    if (want !== routerOf(pool)) out.router = want;
  }
  return out;
}
// until the user touches it, the checkbox shows the keepers' current Router setting (when they all agree)
function syncRouterBox() {
  const box = routerBox(); if (!box || routerTouched) return;
  const vals = [...new Set(keepers.filter((k) => k.settings && typeof k.settings.router === "boolean").map((k) => k.settings.router as boolean))];
  box.checked = vals.length === 1 ? vals[0] : false;
}

async function sign(action: "enroll" | "withdraw" | "resume", pool: string) {
  if (action !== "withdraw") {
    // a ?genome= link must have loaded first (or the user must agree to start without it)
    const l = picker.link();
    if (l.state === "loading") { toast("Loading genome…"); await l.wait; }
    const now = picker.link();
    if (now.state === "failed" && !hostedGenome && !confirm(`The genome from your link didn't load (${now.error}). Start without it?`))
      throw new Error("Not started: pick a genome or start without one.");
  }
  const at = Date.now();
  const opts = action === "withdraw" ? {} : startOptions(pool);
  const signed = await wallet!.provider.signMessage(new TextEncoder().encode(hostedMessage(action, { owner: wallet!.address, pool, at, ...opts })), "utf8");
  const sig = bs58.encode(signed.signature ?? signed);
  const r = await fetch("/api/hosted", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, owner: wallet!.address, pool, at, sig, ...opts }) });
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
    $("found").innerHTML = `<div class="card"><b>${esc(j.name)}</b> <span class="mute">pool ${esc(short(j.pool))}</span>
      <div class="acts"><button class="btn primary" id="enroll">Start</button></div></div>`;
    document.getElementById("enroll")!.addEventListener("click", enroll);
  } catch (e: any) { $("found").innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  finally { $("findbtn").disabled = false; }
}

async function enroll() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); }
  if (!found) return;
  try { await sign("enroll", found.pool); toast("Making your keeper wallet (about a minute)."); refresh(); }
  catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

const STATUS: Record<string, string> = {
  creating: "Making your keeper wallet…", ready: "Ready: send SOL to start", running: "Running", withdrawing: "Sending everything back to your wallet…",
  withdrawn: "Stopped: everything was sent back", failed: "Needs attention",
};

async function deposit(pool: string) {
  const sol = Number(($(`sol-${pool}`) as HTMLInputElement).value) || 0;
  if (!(sol > 0)) { toast("Set how much SOL to send."); return; }
  try {
    const r = await fetch(`/api/hosted?deposit=1&owner=${wallet!.address}&pool=${pool}&sol=${sol}&coin=0`); const j = await r.json();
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
    let sig: string;
    if (canWalletSend(wallet!.provider, wallet!.address, [tx])) sig = await walletSendOne(wallet!.provider, tx); // Phantom signs and sends it itself
    else {
      const signed = await wallet!.provider.signTransaction(tx);
      const s = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txs: [b64(signed.serialize())] }) });
      const sj = await s.json(); const res = sj.results?.[0];
      if (!s.ok || !res?.ok) throw new Error(sj.error || String(res?.err ?? "send failed"));
      sig = res.sig;
    }
    toast(`Sent. It goes into the pool within a few minutes. <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">View</a>`);
    refresh();
  } catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing was sent." : esc(e.message), "err"); }
}

async function act(kind: "withdraw" | "resume", pool: string) {
  if (kind === "withdraw" && !confirm("Stop the keeper and send everything in the keeper wallet back to your wallet?")) return;
  try { await sign(kind, pool); toast(kind === "withdraw" ? "Withdrawing: everything comes back to your wallet in a few minutes." : "Starting again within a minute."); refresh(); }
  catch (e: any) { toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

async function refresh() {
  clearTimeout(timer);
  if (!wallet) return;
  try {
    const r = await fetch(`/api/hosted?owner=${wallet.address}`); const j = await r.json();
    const list = (j.keepers || []) as any[];
    keepers = list;
    syncRouterBox();
    $("mine").innerHTML = !list.length ? "" : `<h2>Your keepers</h2>` + list.map((k) => {
      return `<div class="card"><div class="row"><b>Pool ${esc(short(k.pool))}</b><span class="tag ${k.status === "failed" ? "warn" : k.status === "running" ? "ok" : ""}">${esc(STATUS[k.status] || k.status)}</span></div>
        ${k.keeper ? `<p class="small">Keeper wallet <a href="https://solscan.io/account/${esc(k.keeper)}" target="_blank" rel="noopener">${esc(short(k.keeper))}</a> · <a href="/me?wallet=${esc(k.keeper)}">positions</a> · <a href="#" data-copy="${esc(k.keeper)}">copy</a></p>
        <p class="small mute">Creator fees: on pump.fun, add this keeper wallet as your coin's fee recipient (pump.fun allows one change after launch). Fees then go into the pool automatically.</p>` : ""}
        ${k.note && ["failed", "withdrawing"].includes(k.status) ? `<p class="small mute">${esc(k.note)}</p>` : ""}
        ${settingsLine(k.settings)}
        ${k.keeper && ["ready", "running"].includes(k.status) ? `<div class="dep"><label>SOL (0.6+ to start) <input id="sol-${esc(k.pool)}" type="number" min="0" step="0.01" placeholder="0.6"></label><button class="btn primary" data-dep="${esc(k.pool)}">Send SOL</button></div>` : ""}
        <div class="acts">${k.keeper && k.status !== "withdrawn" ? `<button class="btn" data-act="withdraw" data-pool="${esc(k.pool)}">${k.status === "withdrawing" ? "Ask again to withdraw" : "Withdraw"}</button>` : ""}
        ${k.keeper && ["withdrawn", "failed"].includes(k.status) ? `<button class="btn" data-act="resume" data-pool="${esc(k.pool)}">Start again</button>` : ""}
        ${!k.keeper && k.status === "failed" ? `<button class="btn primary" data-retry="${esc(k.pool)}">Sign again</button>` : ""}</div></div>`;
    }).join("");
    if (list.some((k) => ["creating", "withdrawing"].includes(k.status))) timer = window.setTimeout(refresh, 5000);
  } catch { timer = window.setTimeout(refresh, 15000); }
}

// what a hosted keeper was started with (genome, Router), from the site's public summary
function settingsLine(s: any) {
  if (!s || (!s.genome && s.router == null)) return "";
  const g = s.genome ? (s.genome.id ? `genome <a href="/genomes">${esc(short(s.genome.id.split(":")[0]))}</a> (Copy-Swarm)` : `genome \u201c${esc(s.genome.name || "from a file")}\u201d (file)`) : "";
  const r = s.router == null ? "" : `Multi-pool Router ${s.router ? "on" : "off"}`;
  return `<p class="small mute">Started with: ${[g, r].filter(Boolean).join(" · ")}</p>`;
}

// ---- options for the next start: a genome to start from, and the opt-in Multi-pool Router ----
{
  const box = $("hopts") as unknown as HTMLElement;
  box.innerHTML = `<div id="h-genome"></div>${routerCheckbox("h-router", "A hosted keeper wallet's Turnkey policy only allows its own pool, so moves into the coin's other pools are refused for now.")}
    <p class="small mute" style="margin:6px 0 0">These go with your next Start (or Start again). Hosted keepers: newborn agents inherit from similar coins' genomes. The Router box shows your keeper's current setting; it only changes if you change it.</p>`;
  routerBox()?.addEventListener("change", () => { routerTouched = true; });
  picker = genomePicker(document.getElementById("h-genome")!, {
    initial: new URL(location.href).searchParams.get("genome"),
    onChange: (c) => { hostedGenome = c; },
    note: "Your hosted keeper starts its Swarm from this genome and keeps evolving it on your pool. It's part of the message your wallet signs.",
  });
}

$("findbtn").addEventListener("click", find);
$("coin").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") find(); });
$("conn").addEventListener("click", async () => { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); refresh(); });
$("mine").addEventListener("click", (e: Event) => {
  const t = e.target as HTMLElement;
  const cp = t.closest("a[data-copy]") as HTMLAnchorElement | null;
  if (cp) { e.preventDefault(); navigator.clipboard?.writeText(cp.dataset.copy!).then(() => toast("Keeper wallet copied."), () => toast(esc(cp.dataset.copy!))); return; }
  const d = t.closest("button[data-dep]") as HTMLButtonElement | null; if (d) { deposit(d.dataset.dep!); return; }
  const a = t.closest("button[data-act]") as HTMLButtonElement | null; if (a) { act(a.dataset.act as any, a.dataset.pool!); return; }
  const r = t.closest("button[data-retry]") as HTMLButtonElement | null;
  if (r) sign("enroll", r.dataset.retry!).then(() => { toast("Making your keeper wallet (about a minute)."); refresh(); })
    .catch((e: any) => toast(/reject|denied|cancel/i.test(String(e?.message)) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"));
});
(async () => {
  const q = new URL(location.href).searchParams.get("coin"); if (q) { $("coin").value = q; find(); }
  const p = await findProvider(1500);
  if (p) { try { const r = await p.connect({ onlyIfTrusted: true }); const a = (r?.publicKey ?? p.publicKey)?.toString(); if (a) { wallet = { provider: p, address: a }; $("conn").textContent = short(a); refresh(); } } catch {} }
})();
