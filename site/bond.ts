// /bond: lock Morph liquidity in a Liquidity Bond, see a bond, extend it, unwind and withdraw after unlock.
// Devnet only until the Bond passes an outside audit. The wallet only signs; this page sends to the cluster.
import { connectWallet, toast } from "./wallet";

declare const solanaWeb3: any;
const CLUSTER = "devnet";
// The first devnet program had a critical bug (found by the AI review). Locking stays off until the fixed one is deployed.
const LOCK_PAUSED = true;
const RPC = "https://api.devnet.solana.com";
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: any) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : n.toLocaleString(undefined, { maximumFractionDigits: 6 }));
const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const explorer = (kind: string, a: string) => `https://explorer.solana.com/${kind}/${a}?cluster=devnet`;
let wallet: any = null, me = "";

async function api(body: any) {
  const r = await fetch("/api/bond", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cluster: CLUSTER, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// the wallet signs; the page sends each transaction to devnet itself, in order
async function signAndSend(b64s: string[], say: (s: string) => void) {
  const conn = new solanaWeb3.Connection(RPC, "confirmed");
  const txs = b64s.map((b) => solanaWeb3.Transaction.from(b64ToBytes(b)));
  const signed = wallet.signAllTransactions && txs.length > 1 ? await wallet.signAllTransactions(txs) : [await wallet.signTransaction(txs[0])];
  const sigs: string[] = [];
  for (const t of signed) {
    const sig = await conn.sendRawTransaction(t.serialize(), { maxRetries: 5 });
    say(`Sent ${sigs.length + 1} of ${signed.length}…`);
    // poll for the result (no websocket needed, so it works in every wallet browser)
    let done = false;
    for (let i = 0; i < 60 && !done; i++) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`a transaction failed on-chain: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) done = true;
      else await new Promise((r) => setTimeout(r, 1500));
    }
    if (!done) throw new Error(`not confirmed after 90 seconds: ${sig}`);
    sigs.push(sig);
  }
  return sigs;
}

const myBonds = (): string[] => { try { return JSON.parse(localStorage.getItem("morph_bonds") || "[]"); } catch { return []; } };
const remember = (b: string) => { try { localStorage.setItem("morph_bonds", JSON.stringify([b, ...myBonds().filter((x) => x !== b)].slice(0, 20))); } catch {} };

async function connect() {
  const w = await connectWallet();
  if (!w) return;
  wallet = w.provider; me = w.address;
  $("who").textContent = `Connected: ${short(me)}`;
  ($("keeper") as HTMLInputElement).placeholder = `${me} (you)`;
  ($("lockbtn") as HTMLButtonElement).disabled = LOCK_PAUSED;
  listMine();
}

function days() {
  const d = Number(($("days") as HTMLInputElement).value);
  return Number.isInteger(d) && d >= 1 && d <= 3650 ? d : null;
}
function showUnlock() {
  const d = days();
  $("unlockAt").textContent = d ? `Unlocks around ${new Date(Date.now() + d * 86_400_000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}. It can be pushed later, never earlier.` : "Pick a whole number of days from 1 to 3,650.";
}

async function lock() {
  if (LOCK_PAUSED) return toast("Locking is paused until the fixed Bond is on devnet.", "err");
  if (!wallet) return connect();
  const d = days();
  if (!d) return toast("Pick a lock length from 1 to 3,650 days.", "err");
  const pool = ($("pool") as HTMLInputElement).value.trim();
  const coin = Number(($("coin") as HTMLInputElement).value) || 0, sol = Number(($("sol") as HTMLInputElement).value) || 0;
  const keeper = ($("keeper") as HTMLInputElement).value.trim() || me;
  if (!pool) return toast("Paste the pool address (a Meteora DLMM coin/SOL pool on devnet).", "err");
  if (!(coin > 0 || sol > 0)) return toast("Lock some coin, some SOL, or both.", "err");
  const out = $("lockout");
  try {
    out.textContent = "Building the transaction…";
    const r = await api({ action: "create", dev: me, pool, keeper, lockDays: d, coin, sol });
    out.textContent = "Approve it in your wallet…";
    const [sig] = await signAndSend([r.tx], (s) => (out.textContent = s));
    remember(r.bond);
    out.innerHTML = `Locked. Bond <a href="${explorer("address", r.bond)}" target="_blank" rel="noopener">${esc(short(r.bond))}</a> · <a href="${explorer("tx", sig)}" target="_blank" rel="noopener">transaction</a>. Next, the keeper shapes it into the pool.`;
    ($("bondaddr") as HTMLInputElement).value = r.bond;
    view();
    listMine();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
}

function listMine() {
  const list = myBonds();
  $("mine").innerHTML = list.length ? `Your bonds on this browser: ${list.map((b) => `<a href="#" data-b="${esc(b)}">${esc(short(b))}</a>`).join(" · ")}` : "";
  $("mine").querySelectorAll("a[data-b]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); ($("bondaddr") as HTMLInputElement).value = (a as HTMLElement).dataset.b!; view(); }));
}

let current: any = null;
async function view() {
  const bond = ($("bondaddr") as HTMLInputElement).value.trim();
  if (!bond) return;
  const box = $("bond");
  box.innerHTML = `<p class="mute">Reading the bond from devnet…</p>`;
  try {
    const s = current = await api({ action: "read", bond });
    const left = s.unlockAt - Date.now(), dd = Math.floor(left / 86_400_000), hh = Math.floor((left % 86_400_000) / 3_600_000);
    const pos = s.positions.map((p: any) => `<tr><td><a href="${explorer("address", p.address)}" target="_blank" rel="noopener">${esc(short(p.address))}</a></td><td>${p.lowerBinId} to ${p.upperBinId}</td><td>${fmt(p.x)}</td><td>${fmt(p.y)}</td></tr>`).join("");
    const isDev = me && me === s.dev, isOp = me && (me === s.dev || me === s.keeper);
    box.innerHTML = `
      <p><b class="badge">Bonded</b> ${s.unlocked ? "<b>Unlocked.</b> The dev can take it back." : `Locked for ${s.lockDays} days: ${dd} days ${hh} hours left, unlocks ${esc(new Date(s.unlockAt).toLocaleString())}.`}</p>
      <dl class="kv"><dt>Dev</dt><dd>${esc(short(s.dev))}</dd><dt>Keeper</dt><dd>${esc(short(s.keeper))}</dd><dt>Pool</dt><dd><a href="${explorer("address", s.pool)}" target="_blank" rel="noopener">${esc(short(s.pool))}</a></dd>
      <dt>In the vault</dt><dd>${fmt(s.vault.x)} X · ${fmt(s.vault.y)} Y</dd><dt>Price fence</dt><dd>${s.fence.allowX && s.fence.allowY ? "open: the keeper can reshape" : s.fence.ok ? `one side only: price is ${s.fence.gap > 0 ? "above" : "below"} the reference, so the keeper waits` : `waiting: price is ${s.fence.gap} bins from the reference (band ${s.fence.band})`}</dd></dl>
      ${pos ? `<table class="m"><thead><tr><th>Position (owned by the bond)</th><th>Bins</th><th>Token X</th><th>Token Y</th></tr></thead><tbody>${pos}</tbody></table>` : `<p class="mute">No positions in the pool right now; everything is in the vault.</p>`}
      <div class="acts">
        ${isDev ? `<span><input id="extdays" type="number" min="1" max="3650" step="1" placeholder="days" style="width:110px"> <button class="btn" id="extend">Extend the lock</button></span>` : ""}
        ${isOp && s.positions.length ? `<button class="btn" id="unwind">Pull everything into the vault</button>` : ""}
        ${isDev && s.unlocked ? `<button class="btn primary" id="withdraw">Withdraw</button>` : ""}
      </div>
      ${!me ? `<p class="mute">Connect the dev or keeper wallet to act on this bond.</p>` : !isOp ? `<p class="mute">This wallet isn't this bond's dev or keeper. Anyone can read a bond; only they can act on it.</p>` : ""}
      <p class="mute small" id="bondout"></p>`;
    document.getElementById("extend")?.addEventListener("click", extend);
    document.getElementById("unwind")?.addEventListener("click", unwind);
    document.getElementById("withdraw")?.addEventListener("click", withdraw);
  } catch (e: any) { box.innerHTML = `<p class="warn">${esc(e?.message ?? e)}</p>`; }
}

async function act(body: any, label: string) {
  const out = $("bondout");
  try {
    out.textContent = "Building…";
    const r = await api({ bond: current.bond, ...body });
    if (r.skipped) { out.textContent = r.skipped; return; }
    out.textContent = "Approve it in your wallet…";
    await signAndSend(r.txs || [r.tx], (s) => (out.textContent = s));
    toast(`${label}.`);
    view();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
}
const extend = () => {
  const d = Number(($("extdays") as HTMLInputElement).value);
  if (!(Number.isInteger(d) && d >= 1 && d <= 3650)) return toast("Pick 1 to 3,650 days from now.", "err");
  act({ action: "extend", dev: me, lockDays: d }, "Lock extended");
};
const unwind = () => act({ action: "unwind", operator: me }, "Everything is back in the vault");
const withdraw = () => act({ action: "withdraw", dev: me }, "Withdrawn to your wallet");

$("connect").addEventListener("click", connect);
$("lockbtn").addEventListener("click", lock);
$("days").addEventListener("input", showUnlock);
document.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => { ($("days") as HTMLInputElement).value = (b as HTMLElement).dataset.days!; showUnlock(); }));
$("viewbtn").addEventListener("click", view);
const q = new URLSearchParams(location.search).get("bond");
if (q) { ($("bondaddr") as HTMLInputElement).value = q; view(); }
showUnlock();
listMine();
