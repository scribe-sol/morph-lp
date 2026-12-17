// "Run it here": a keeper that runs on Morph Guardian, so nothing needs downloading. See netlify/lib/hosted.mjs.
import { connectWallet, findProvider, toast, canWalletSend, walletSendOne } from "./wallet";
import { cleanHostedOptions } from "../netlify/lib/hosted.mjs";
// the enroll / deposit / withdraw steps, shared with /app's one-button "Run it 24/7"
import { signHosted, sendDeposit, STATUS_TEXT, profitCheck } from "./hosted-flow.mjs";
// what this page has always treated as "cancelled in the wallet"
const isRejection = (e: any) => /reject|denied|cancel/i.test(String(e?.message));
import { genomePicker, genomeSetting, routerCheckbox, GenomeChoice } from "./genome-ui";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
let wallet: { provider: any; address: string } | null = null;
let found: { pool: string; name: string; symbol: string; tvl: number; price?: number | null } | null = null;
let timer = 0;
let hostedGenome: GenomeChoice | null = null;
let keepers: any[] = [];
let picker: ReturnType<typeof genomePicker>;

// ---- Deposit choice, the same as /app: SOL · Tokens · SOL + Tokens. Exactly what you send goes in; nothing is swapped.
// /app links here with &mix=<sol|token|both>&dep=<sol>,<coin>,<price>,<at>; both only prefill this page.
type Mix = "sol" | "token" | "both";
const MIXES: Mix[] = ["sol", "token", "both"];
const MIX_NAME: Record<Mix, string> = { sol: "SOL only", token: "Tokens only", both: "SOL + Tokens" };
const QS = new URL(location.href).searchParams;
const urlMix = (MIXES as string[]).includes(QS.get("mix") || "") ? (QS.get("mix") as Mix) : null;
const urlDep = (() => {
  const p = (QS.get("dep") || "").split(",").map(Number);
  return p.length >= 3 && p.slice(0, 4).every((x) => Number.isFinite(x) && x >= 0) ? { sol: p[0], coin: p[1], price: p[2], at: p[3] || 0 } : null;
})();
let mixTouched = false;
const numIn = (id: string) => { const el = document.getElementById(id) as HTMLInputElement | null; const n = Number(el?.value); return el && el.value.trim() !== "" && Number.isFinite(n) && n > 0 ? n : 0; };
const chosenMix = (): Mix => ((document.getElementById("h-mix") as HTMLSelectElement | null)?.value as Mix) || urlMix || "sol";
// a plain number for an input box (never 1.8e-7)
const plain = (n: number) => (n >= 1e-6 || n === 0 ? String(n) : n.toFixed(20).replace(/0+$/, "").replace(/\.$/, ""));
function mixUI() {
  const m = chosenMix();
  const sol = document.getElementById("h-sol-l"), coin = document.getElementById("h-coin-l"), max = document.getElementById("h-max");
  if (sol) sol.querySelector("span")!.textContent = m === "token" ? "SOL for network fees" : "SOL";
  if (coin) coin.hidden = m === "sol";
  if (max) max.hidden = m === "sol";
}
/** The deposit typed on the found card for this pool (amounts the mix doesn't use are 0), or undefined if none. */
function typedDeposit(pool: string, at: number) {
  if (!found || found.pool !== pool) return undefined;
  const m = chosenMix(), sol = numIn("h-sol"), coin = m === "sol" ? 0 : numIn("h-coin");
  if (!(sol > 0) && !(coin > 0)) return undefined;
  const price = Number(found.price) > 0 ? Number(found.price) : urlDep?.price || 0;
  return { sol: m === "token" ? 0 : sol, coin, price, at };
}

// Options chosen on this page for a start (enroll / resume): the genome only when picked, the Router only when the
// user changed the checkbox and it differs from what this keeper already has (off for a new one). Leaving it out keeps
// the keeper's current Router setting. Nothing chosen = the same message as before. A new keeper always gets its
// deposit choice (mix, SOL only unless picked); a restart only when it was changed here.
let routerTouched = false;
const routerBox = () => document.getElementById("h-router") as HTMLInputElement | null;
const routerOf = (pool: string) => keepers.find((k) => k.pool === pool)?.settings?.router === true;
function startOptions(action: "enroll" | "resume", pool: string, at: number): { genome?: any; router?: boolean; mix?: Mix; deposit?: any } {
  const out: { genome?: any; router?: boolean; mix?: Mix; deposit?: any } = {};
  const g = genomeSetting(hostedGenome); if (g !== undefined) out.genome = g;
  if (routerTouched) {
    const want = !!routerBox()?.checked;
    if (want !== routerOf(pool)) out.router = want;
  }
  const cur = keepers.find((k) => k.pool === pool)?.settings?.mix;
  if (action === "enroll" || (mixTouched && chosenMix() !== cur)) out.mix = chosenMix();
  const d = typedDeposit(pool, at); if (d) out.deposit = d;
  // the exact values both sides print in the signed message (12 significant digits, whole ms)
  const { options, error } = cleanHostedOptions(out);
  if (error) throw new Error(error);
  return options;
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
  const options = action === "withdraw" ? {} : startOptions(action, pool, at);
  return signHosted({ provider: wallet!.provider, owner: wallet!.address, action, pool, options, at });
}

async function find() {
  const coin = $("coin").value.trim();
  if (!coin) { toast("Paste the coin's address first."); return; }
  $("findbtn").disabled = true;
  try {
    const r = await fetch(`/api/hosted?find=${encodeURIComponent(coin)}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't find a pool");
    found = j;
    const m0 = (document.getElementById("h-mix") as HTMLSelectElement | null)?.value || urlMix || "sol";
    const sol0 = urlDep?.sol ? plain(urlDep.sol) : "", coin0 = urlDep?.coin ? plain(urlDep.coin) : "";
    $("found").innerHTML = `<div class="card"><b>${esc(j.name)}</b> <span class="mute">pool ${esc(short(j.pool))}</span>
      <div class="dep"><label>Deposit <select id="h-mix">${MIXES.map((m) => `<option value="${m}"${m === m0 ? " selected" : ""}>${m === "sol" ? "SOL" : m === "token" ? "Tokens" : "SOL + Tokens"}</option>`).join("")}</select></label>
        <label id="h-sol-l"><span>SOL</span> <input id="h-sol" type="number" min="0" step="0.01" placeholder="0.6" value="${esc(sol0)}"></label>
        <label id="h-coin-l"><span>Tokens</span> <input id="h-coin" type="number" min="0" step="any" placeholder="0" value="${esc(coin0)}"></label>
        <button class="btn" type="button" id="h-max">Max</button></div>
      <p class="profit" id="h-profit" hidden></p>
      <p class="small mute">Exactly what you send goes into the pool; nothing is swapped. Amounts are optional here: you send them once your keeper wallet is ready.</p>
      <div class="acts"><button class="btn primary" id="enroll">Start</button></div></div>`;
    document.getElementById("enroll")!.addEventListener("click", enroll);
    document.getElementById("h-mix")!.addEventListener("change", () => { mixTouched = true; mixUI(); });
    document.getElementById("h-max")!.addEventListener("click", maxCoin);
    for (const id of ["h-sol", "h-coin", "h-mix"]) document.getElementById(id)!.addEventListener(id === "h-mix" ? "change" : "input", profitLine);
    mixUI();
    profitLine();
  } catch (e: any) { $("found").innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  finally { $("findbtn").disabled = false; }
}

// The profit check (netlify/lib/profit.mjs): "Est. fees ~X SOL/day · looks good / thin / poor" for the amount typed,
// from the pool's last 24 hours. An estimate only: fees against running costs, not impermanent loss.
function profitLine() {
  const box = document.getElementById("h-profit"); if (!box || !found) return;
  const m = chosenMix(), price = Number(found.price) > 0 ? Number(found.price) : 0;
  const depSol = (m === "token" ? 0 : numIn("h-sol")) + (m === "sol" ? 0 : numIn("h-coin")) * price;
  const p = depSol > 0 ? profitCheck({ ...(found as any), tvlUsd: found.tvl }, depSol) : null;
  box.hidden = !p;
  if (!p) { box.innerHTML = ""; return; }
  box.title = p.reasons.join("\n");
  box.innerHTML = `<span class="pv ${esc(p.verdict)}">${esc(p.line)}</span> <small class="mute">${esc(p.note)}</small>${p.warn ? `<span class="pwarn">${esc(p.warn)}</span>` : ""}`;
}

// Max: the wallet's whole coin balance
async function maxCoin() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); refresh(); }
  try {
    const r = await fetch(`/api/balance?owner=${wallet.address}&mint=${encodeURIComponent($("coin").value.trim())}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't read your balance");
    ($("h-coin") as HTMLInputElement).value = plain(Number(j.token) || 0);
    profitLine();
  } catch (e: any) { toast(esc(e.message), "err"); }
}

async function enroll() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; wallet = c; $("conn").textContent = short(c.address); }
  if (!found) return;
  try { await sign("enroll", found.pool); toast("Making your keeper wallet (about a minute)."); refresh(); }
  catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

const STATUS: Record<string, string> = STATUS_TEXT;

async function deposit(pool: string) {
  const sol = Number(($(`sol-${pool}`) as HTMLInputElement).value) || 0;
  const coinEl = document.getElementById(`coin-${pool}`) as HTMLInputElement | null, coin = Math.max(0, Number(coinEl?.value) || 0);
  if (!(sol > 0) && !(coin > 0)) { toast(coinEl ? "Set how much to send." : "Set how much SOL to send."); return; }
  try {
    const sig = await sendDeposit({ provider: wallet!.provider, owner: wallet!.address, pool, sol, coin, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne });
    toast(`Sent. It goes into the pool within a few minutes. <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">View</a>`);
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing was sent." : esc(e.message), "err"); }
}

async function act(kind: "withdraw" | "resume", pool: string) {
  if (kind === "withdraw" && !confirm("Stop the keeper and send everything in the keeper wallet back to your wallet?")) return;
  try { await sign(kind, pool); toast(kind === "withdraw" ? "Withdrawing: everything comes back to your wallet in a few minutes." : "Starting again within a minute."); refresh(); }
  catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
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
        ${k.keeper && ["ready", "running"].includes(k.status) ? sendRow(k) : ""}
        <div class="acts">${k.keeper && k.status !== "withdrawn" ? `<button class="btn" data-act="withdraw" data-pool="${esc(k.pool)}">${k.status === "withdrawing" ? "Ask again to withdraw" : "Withdraw"}</button>` : ""}
        ${k.keeper && ["withdrawn", "failed"].includes(k.status) ? `<button class="btn" data-act="resume" data-pool="${esc(k.pool)}">Start again</button>` : ""}
        ${!k.keeper && k.status === "failed" ? `<button class="btn primary" data-retry="${esc(k.pool)}">Sign again</button>` : ""}</div></div>`;
    }).join("");
    if (list.some((k) => ["creating", "withdrawing"].includes(k.status))) timer = window.setTimeout(refresh, 5000);
  } catch { timer = window.setTimeout(refresh, 15000); }
}

// the send row: SOL, plus tokens for a keeper whose deposit choice takes them; prefilled with the signed deposit
function sendRow(k: any) {
  const s = k.settings || {}, m: Mix | null = (MIXES as string[]).includes(s.mix) ? s.mix : null, d = s.deposit || null;
  const p = esc(k.pool), sol = d && m !== "token" && d.sol > 0 ? plain(d.sol) : "", coin = d && d.coin > 0 ? plain(d.coin) : "";
  const tok = m === "token" || m === "both";
  return `<div class="dep"><label>${m === "token" ? "SOL for network fees" : "SOL (0.6+ to start)"} <input id="sol-${p}" type="number" min="0" step="0.01" placeholder="${m === "token" ? "0.1" : "0.6"}" value="${esc(sol)}"></label>
    ${tok ? `<label>Tokens <input id="coin-${p}" type="number" min="0" step="any" placeholder="0" value="${esc(coin)}"></label>` : ""}
    <button class="btn primary" data-dep="${p}">${tok ? "Send" : "Send SOL"}</button></div>`;
}

// what a hosted keeper was started with (genome, Router, deposit choice), from the site's public summary
function settingsLine(s: any) {
  if (!s || (!s.genome && s.router == null && !s.mix)) return "";
  const g = s.genome ? (s.genome.id ? `genome <a href="/genomes">${esc(short(s.genome.id.split(":")[0]))}</a> (Copy-Swarm)` : `genome \u201c${esc(s.genome.name || "from a file")}\u201d (file)`) : "";
  const r = s.router == null ? "" : `Multi-pool Router ${s.router ? "on" : "off"}`;
  const m = (MIXES as string[]).includes(s.mix) ? `deposit ${MIX_NAME[s.mix as Mix]}` : "";
  return `<p class="small mute">Started with: ${[m, g, r].filter(Boolean).join(" · ")}</p>`;
}

// ---- options for the next start: a genome to start from, and the opt-in Multi-pool Router ----
{
  const box = $("hopts") as unknown as HTMLElement;
  box.innerHTML = `<div id="h-genome"></div>${routerCheckbox("h-router", "A hosted keeper wallet's Turnkey policy only allows its own pool, so moves into the coin's other pools are refused for now.")}
    <p class="small mute" style="margin:6px 0 0">These go with your next Start (or Start again). Hosted keepers: newborn agents inherit from similar coins' genomes. The Router box shows your keeper's current setting; it only changes if you change it.</p>`;
  routerBox()?.addEventListener("change", () => { routerTouched = true; });
  picker = genomePicker(document.getElementById("h-genome")!, {
    initial: QS.get("genome"),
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
    .catch((e: any) => toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"));
});
(async () => {
  const q = QS.get("coin") || QS.get("mint"); if (q) { $("coin").value = q; find(); }
  const p = await findProvider(1500);
  if (p) { try { const r = await p.connect({ onlyIfTrusted: true }); const a = (r?.publicKey ?? p.publicKey)?.toString(); if (a) { wallet = { provider: p, address: a }; $("conn").textContent = short(a); refresh(); } } catch {} }
})();
