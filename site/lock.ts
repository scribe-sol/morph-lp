// /lock: the Morph Evolving Lock. Lock liquidity (1 to 3,650 days, or permanent) with an optional keeper that may only
// reshape it in safer directions, see a lock, claim its fees, extend it, change its keeper, and after unlock unwind and
// withdraw. Same wallet flow as /bond (bond.ts): the wallet only signs, one transaction at a time, in order.
import { walletButton, flow, toast, b64ToBytes, relay, signEachInOrder, userRejected, unwindEach, unwindResult, freshenTx, siteBlockhash } from "./wallet";
import { isAddr } from "./launch-next.mjs";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)!;
const val = (id: string) => ($(id) as HTMLInputElement).value.trim();
const esc = (s: any) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : n.toLocaleString(undefined, { maximumFractionDigits: 6 }));
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
let wallet: any = null, me = "";
// mainnet when the Lock is deployed there (or ?cluster=devnet to try the test network)
let CLUSTER: "mainnet-beta" | "devnet" = "mainnet-beta", PROGRAM = "";
// devnet: send straight to the public devnet RPC. mainnet: send through Morph's relay (/api/send) and read through
// /api/lock (the public mainnet RPC refuses browsers).
const RPC = () => (CLUSTER === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
async function sendRaw(conn: any, raw: Uint8Array): Promise<string> {
  if (CLUSTER === "devnet") return conn.sendRawTransaction(raw, { maxRetries: 5 });
  const r = await relay([raw]).then((x) => x.json());
  const x = r?.results?.[0];
  if (!x?.sig) throw new Error(x?.err || r?.error || "the transaction couldn't be sent");
  if (!x.ok) throw new Error(`failed on-chain: ${typeof x.err === "string" ? x.err : JSON.stringify(x.err)}`);
  return x.sig;
}
const explorer = (kind: string, a: string) => `https://explorer.solana.com/${kind}/${a}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;

async function api(body: any) {
  const r = await fetch("/api/lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cluster: CLUSTER, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
// 409 from /api/lock: the program isn't deployed on this network yet. The page stays readable, locking is off.
function comingSoon() {
  PROGRAM = "";
  ($("soon") as HTMLElement).hidden = false;
  ($("lockbtn") as HTMLButtonElement).disabled = true;
  $("net").textContent = "COMING SOON";
}

// as bond.ts: the keys of new positions are made here and sign after the wallet
const newKeys = (n = 2) => Array.from({ length: n }, () => solanaWeb3.Keypair.generate());
const pubs = (keys: any[]) => keys.map((k: any) => k.publicKey.toBase58());

// One approval per transaction, in order, each only after the one before has confirmed (as bond.ts): placing the shape
// and sealing spend what the lock makes, so they can't be signed all at once.
async function signAndSend(b64s: string[], say: (s: string) => void, keys: any[] = [], placed: any[] = []) {
  const conn = new solanaWeb3.Connection(RPC(), "confirmed");
  const txs = b64s.map((b) => solanaWeb3.Transaction.from(b64ToBytes(b)));
  const byKey = new Map(keys.map((k: any) => [k.publicKey.toBase58(), k]));
  for (const t of txs) for (const s of t.signatures) {
    const who = s.publicKey.toBase58();
    if ((who !== me && !byKey.has(who)) || s.signature) throw new Error("the server sent a transaction signed by (or needing) another key; nothing was signed");
  }
  if (placed.some((p: any) => !byKey.has(p.position))) throw new Error("the server placed the shape with a position key this page didn't make; nothing was signed");
  if (!txs.length) throw new Error("the server sent no transactions to sign");
  const n = txs.length;
  const send = async (t: any, i: number) => {
    const sig = await sendRaw(conn, t.serialize());
    say(`Sent ${i + 1} of ${n}…`);
    for (let k = 0; k < 60; k++) {
      const st = CLUSTER === "devnet" ? (await conn.getSignatureStatuses([sig])).value[0] : (await api({ action: "status", sigs: [sig] }).catch(() => ({ statuses: [null] }))).statuses[0];
      if (st?.err) throw new Error(`failed on-chain: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig as string;
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error(`not confirmed after 90 seconds: ${sig}`);
  };
  try {
    return await signEachInOrder({
      provider: wallet, txs, keys, send,
      owner: CLUSTER === "devnet" ? "" : me,
      freshen: (t: any) => freshenTx(t, CLUSTER === "devnet" ? () => conn.getLatestBlockhash("confirmed") : siteBlockhash),
      onStep: (i: number) => say(n > 1 ? `Approve ${i + 1} of ${n} in your wallet…` : "Approve in your wallet…"),
    });
  } catch (e: any) {
    const at = Number.isInteger(e?.at) ? e.at : 0;
    if (at === 0) throw e;
    throw Object.assign(new Error(`transaction ${at + 1} of ${n}: ${e?.message ?? e}`), { at });
  }
}

const myLocks = (): string[] => { try { return JSON.parse(localStorage.getItem(`morph_locks_${CLUSTER}`) || "[]"); } catch { return []; } };
const remember = (a: string) => { try { localStorage.setItem(`morph_locks_${CLUSTER}`, JSON.stringify([a, ...myLocks().filter((x) => x !== a)].slice(0, 20))); } catch {} };
const forget = (a: string) => { try { localStorage.setItem(`morph_locks_${CLUSTER}`, JSON.stringify(myLocks().filter((x) => x !== a))); } catch {} };

// the wallet (restored from another page) and the program's address can arrive in either order
const lockReady = () => { ($("lockbtn") as HTMLButtonElement).disabled = !PROGRAM || !wallet; };
const walletBtn = walletButton($("connect"), (w) => {
  wallet = w?.provider ?? null; me = w?.address ?? "";
  $("who").textContent = me ? `Connected: ${short(me)}` : "";
  lockReady();
  listMine();
  if (current) view();
});
async function connect() { await walletBtn.connect(); }

const permanent = () => ($("perm") as HTMLInputElement).checked;
// 0 = permanent; null = not a valid length
function days() {
  if (permanent()) return 0;
  const d = Number(val("days"));
  return Number.isInteger(d) && d >= 1 && d <= 3650 ? d : null;
}
function showUnlock() {
  const d = days();
  ($("days") as HTMLInputElement).disabled = permanent();
  $("unlockAt").textContent = d === 0 ? "Permanent: it never unlocks, and nothing ever comes out." : d ? `Unlocks around ${day(Date.now() + d * 86_400_000)}. It can be pushed later, never earlier.` : "Pick a whole number of days from 1 to 3,650.";
}
const keeperChoice = () => (document.querySelector('input[name="keeper"]:checked') as HTMLInputElement).value;

async function lock() {
  if (!PROGRAM) return toast("The Evolving Lock isn't deployed on this network yet.", "err");
  if (!wallet) return connect();
  const d = days();
  if (d === null) return toast("Pick a lock length from 1 to 3,650 days, or Permanent.", "err");
  const pool = val("pool");
  const coin = Number(val("coin")) || 0, sol = Number(val("sol")) || 0;
  if (!pool) return toast("Paste the pool address (a Meteora DLMM coin/SOL pool).", "err");
  if (!(coin > 0 || sol > 0)) return toast("Lock some coin, some SOL, or both.", "err");
  const k = keeperChoice(), keeper = k === "me" ? me : k === "other" ? val("keeperaddr") : "";
  if (k === "other" && !keeper) return toast("Paste the keeper's address, or pick None.", "err");
  if (!($("agree") as HTMLInputElement).checked) return toast("Tick the box to confirm you understand nothing comes out before the unlock date.", "err");
  if (d === 0 && !confirm("Lock permanently? Nothing will ever come out, not even for you, and this can't be undone.")) return;
  const out = $("lockout");
  let addr = "";
  try {
    out.textContent = "Building the transactions…";
    const keys = newKeys();
    const r = await api({ action: "create", dev: me, pool, lockDays: d, coin, sol, ...(keeper ? { keeper } : {}), positionKeys: pubs(keys) });
    addr = r.lock;
    remember(addr); // before anything is sent: closing the page halfway must not lose the address
    out.textContent = `Approve ${r.txs.length} transactions in your wallet, one at a time (lock, place the shape, seal)…`;
    const sigs = await signAndSend(r.txs, (s) => (out.textContent = s), keys, r.placed || []);
    out.innerHTML = `Locked and sealed. Lock <a href="${explorer("address", r.lock)}" target="_blank" rel="noopener">${esc(short(r.lock))}</a> · <a href="${explorer("tx", sigs[0])}" target="_blank" rel="noopener">lock transaction</a>.`;
  } catch (e: any) {
    if (e?.status === 409) comingSoon();
    // declined before the first transaction was signed: nothing was made. Any other error may still have landed, so it's kept.
    if (addr && userRejected(e) && !e.at) { forget(addr); addr = ""; }
    if (addr && (e?.at ?? 0) >= 1) {
      out.innerHTML = `The lock was created, but placing the shape didn't finish (${esc(e.message)}). Open it below and press <b>Place and seal</b> within the hour (by ${esc(new Date(Date.now() + 55 * 60_000).toLocaleTimeString())}). After that, unplaced funds wait in the lock, earning nothing, until it unlocks.`;
    } else { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
  }
  if (addr) { ($("lockaddr") as HTMLInputElement).value = addr; view(); listMine(); }
}

function listMine() {
  const list = myLocks();
  $("mine").innerHTML = list.length ? `Your locks on this browser: ${list.map((a) => `<a href="#" data-l="${esc(a)}">${esc(short(a))}</a>`).join(" · ")}` : "";
  $("mine").querySelectorAll("a[data-l]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); ($("lockaddr") as HTMLInputElement).value = (a as HTMLElement).dataset.l!; view(); }));
}

let current: any = null;
async function view() {
  const addr = val("lockaddr");
  if (!addr) return;
  const box = $("lock");
  box.innerHTML = `<p class="mute">Reading the lock…</p>`;
  try {
    const s = current = await api({ action: "read", lock: addr });
    const unread = !s.positions; // the pool couldn't be read; the vault could
    s.positions ||= [];
    // the pool's X/Y as SOL and coin
    const sc = (x: number, y: number) => (s.solIsX ? { sol: x, coin: y } : { sol: y, coin: x });
    const vault = sc(s.vault.x, s.vault.y);
    const pos = s.positions.map((p: any) => {
      const a = sc(p.x, p.y), f = sc(p.feeX, p.feeY);
      return `<tr><td><a href="${explorer("address", p.address)}" target="_blank" rel="noopener">${esc(short(p.address))}</a></td><td>${p.lowerBinId} to ${p.upperBinId}</td><td>${fmt(a.sol)}</td><td>${fmt(a.coin)}</td><td>${fmt(f.sol)} SOL · ${fmt(f.coin)} coin</td></tr>`;
    }).join("");
    const isDev = me && me === s.dev;
    const inPool = unread || s.positions.some((p: any) => p.x > 0 || p.y > 0 || p.feeX > 0 || p.feeY > 0);
    box.innerHTML = `
      <p><b class="badge">${s.sealed ? "Locked · sealed" : "Locked · placing"}</b> ${s.permanent ? "<b>Permanent.</b> It never unlocks." : s.unlocked ? "<b>Unlocked.</b> The dev can take it back." : `Unlocks ${esc(day(s.unlockAt))}.`}</p>
      <dl class="kv"><dt>Dev</dt><dd>${esc(short(s.dev))}</dd>
      <dt>Keeper</dt><dd>${s.keeper ? esc(short(s.keeper)) : "none (only the dev can reshape)"}</dd>
      <dt>Pool</dt><dd><a href="${explorer("address", s.pool)}" target="_blank" rel="noopener">${esc(short(s.pool))}</a></dd>
      <dt>Unlock</dt><dd>${s.permanent ? "Permanent" : esc(new Date(s.unlockAt).toLocaleString())}</dd>
      <dt>Shape</dt><dd>${s.sealed ? "sealed: the keeper or the dev can reshape it, only SOL lower and coin higher" : `placing: the dev can place what's in the vault until ${esc(new Date(s.placeUntil).toLocaleTimeString())}, then it seals itself`}</dd>
      <dt>Idle in the vault</dt><dd>${fmt(vault.sol)} SOL · ${fmt(vault.coin)} coin</dd></dl>
      ${pos ? `<table class="m"><thead><tr><th>Position (owned by the lock)</th><th>Bins</th><th>SOL</th><th>Coin</th><th>Unclaimed fees (to the dev)</th></tr></thead><tbody>${pos}</tbody></table>` : `<p class="mute">${unread ? "The pool couldn't be read right now. Read again in a moment." : "No positions in the pool yet."}</p>`}
      <div class="acts">
        ${me && s.positions.length ? `<button class="btn" id="claim">Claim fees to the dev</button>` : ""}
        ${isDev && !s.sealed && !s.unlocked ? `<button class="btn" id="shape">Place and seal</button>` : ""}
        ${isDev && !s.permanent ? `<span><input id="extdays" type="number" min="1" max="3650" step="1" placeholder="days" style="width:110px"> <button class="btn" id="extend">Extend the lock</button></span><button class="btn" id="perm2">Make permanent</button>` : ""}
        ${isDev ? `<span><input id="newkeeper" autocomplete="off" spellcheck="false" placeholder="new keeper (empty = none)" style="width:260px"> <button class="btn" id="setkeeper">Change keeper</button></span>` : ""}
        ${isDev && s.unlocked && (unread || s.positions.length) ? `<button class="btn" id="unwind">Pull everything into the vault</button>` : ""}
        ${isDev && s.unlocked ? (inPool ? `<p class="mute small">Withdraw opens once everything is out of the pool: press <b>Pull everything into the vault</b> first.</p><button class="btn" id="vaultonly">Withdraw only what's in the vault</button>` : `<button class="btn primary" id="withdraw">Withdraw</button>`) : ""}
      </div>
      ${isDev ? `<p class="small"><a href="/run?coin=${encodeURIComponent(s.coin)}&pool=${encodeURIComponent(s.pool)}">Run Morph on the rest of your liquidity</a></p>` : ""}
      ${!me ? `<p class="mute">Anyone can read a lock. Connect a wallet to claim its fees (they go to the dev) or, as the dev, to act on it.</p>` : ""}
      <p class="mute small" id="lockact"></p>
      <div class="card"><b>Proof</b><dl class="kv"><dt>Program</dt><dd><a href="${explorer("address", s.program)}" target="_blank" rel="noopener">${esc(s.program)}</a></dd>
      <dt>Upgrades</dt><dd>${s.immutable == null ? "Unknown: couldn't check right now, read the lock again in a moment" : s.immutable ? "Immutable: no one can change this program" : "Not immutable: its upgrade authority can still change this program"}</dd></dl></div>`;
    document.getElementById("claim")?.addEventListener("click", () => act({ action: "claim", payer: me }, "Fees claimed to the dev"));
    document.getElementById("shape")?.addEventListener("click", () => act({ action: "shape", dev: me }, "Placed and sealed"));
    document.getElementById("extend")?.addEventListener("click", extend);
    document.getElementById("perm2")?.addEventListener("click", () => {
      if (confirm("Make this lock permanent? It will never unlock, and this can't be undone.")) act({ action: "extend", dev: me, lockDays: 0 }, "The lock is now permanent");
    });
    document.getElementById("setkeeper")?.addEventListener("click", () => act({ action: "keeper", dev: me, keeper: val("newkeeper") || null }, "Keeper changed"));
    document.getElementById("unwind")?.addEventListener("click", flow(unwind));
    document.getElementById("withdraw")?.addEventListener("click", () => act({ action: "withdraw", dev: me }, "Withdrawn to your wallet"));
    document.getElementById("vaultonly")?.addEventListener("click", () => {
      if (confirm("Withdraw only what's in the vault? Anything still in the pool (liquidity and unclaimed fees) stays there until you pull it out.")) act({ action: "withdraw", dev: me, vaultOnly: true }, "The vault is in your wallet. Anything still in the pool stays there");
    });
  } catch (e: any) {
    if (e?.status === 409) { comingSoon(); box.innerHTML = ""; return; }
    box.innerHTML = `<p class="warn">${esc(e?.message ?? e)}</p>`;
  }
}

// /lock?pool=…: fills in the pool and says up front when a lock can't be placed in it yet
async function fromLink(pool: string) {
  ($("pool") as HTMLInputElement).value = pool;
  const r = await api({ action: "ready", pool }).catch(() => null);
  if (r && !r.ready && val("pool") === pool && !$("lockout").textContent) {
    $("lockout").textContent = r.message;
    $("pool").addEventListener("input", () => { if ($("lockout").textContent === r.message) $("lockout").textContent = ""; }, { once: true });
  }
}

const act = flow(async (body: any, label: string) => {
  const out = $("lockact");
  try {
    out.textContent = "Building…";
    const keys = body.action === "shape" ? newKeys() : [];
    const r = await api({ lock: current.lock, ...body, ...(keys.length ? { positionKeys: pubs(keys) } : {}) });
    if (!(r.txs?.length || r.tx)) { out.textContent = "Nothing to do."; return; }
    out.textContent = "Approve it in your wallet…";
    await signAndSend(r.txs || [r.tx], (s) => (out.textContent = s), keys, r.placed || []);
    toast(`${label}.`);
    view();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
});
// one position that won't come out must not hold up the others (unwindEach); pressing it again picks up what's left
async function unwind() {
  const out = $("lockact");
  try {
    out.textContent = "Building…";
    const r = await api({ lock: current.lock, action: "unwind", dev: me });
    if (!r.txs.length) { out.textContent = "Nothing to do."; return; }
    const done = await unwindEach({ ...r, provider: wallet, owner: me, run: (tx: string, i: number) => signAndSend([tx], (t) => (out.textContent = `Step ${i + 1} of ${r.txs.length}: ${t}`)) });
    const [text, kind] = unwindResult(done);
    toast(esc(text), kind, 15000);
    view();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
}
const extend = () => {
  const d = Number(val("extdays"));
  if (!(Number.isInteger(d) && d >= 1 && d <= 3650)) return toast("Pick 1 to 3,650 days from now.", "err");
  act({ action: "extend", dev: me, lockDays: d }, "Lock extended");
};

async function init() {
  const qs = new URLSearchParams(location.search);
  const want = qs.get("cluster");
  const p = await fetch("/api/lock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "programs" }) }).then((r) => r.json()).catch(() => ({}));
  if (want === "devnet" || (!p.mainnet && p.devnet)) { CLUSTER = "devnet"; PROGRAM = p.devnet || ""; } else { CLUSTER = "mainnet-beta"; PROGRAM = p.mainnet || ""; }
  $("prog").innerHTML = PROGRAM ? `<a href="${explorer("address", PROGRAM)}" target="_blank" rel="noopener">${esc(short(PROGRAM))}</a>` : "not deployed yet";
  if (PROGRAM) $("net").textContent = CLUSTER === "devnet" ? "DEVNET (test network)" : "MAINNET";
  else comingSoon();
  lockReady();
  showUnlock();
  listMine();
  const p2 = qs.get("pool") || "";
  if (PROGRAM && isAddr(p2)) fromLink(p2);
  const a = qs.get("a");
  if (a) { ($("lockaddr") as HTMLInputElement).value = a; view(); }
}

$("lockbtn").addEventListener("click", flow(lock));
$("days").addEventListener("input", showUnlock);
$("perm").addEventListener("change", showUnlock);
document.querySelectorAll('input[name="keeper"]').forEach((r) => r.addEventListener("change", () => { ($("keeperaddr") as HTMLElement).hidden = keeperChoice() !== "other"; }));
document.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => { ($("perm") as HTMLInputElement).checked = false; ($("days") as HTMLInputElement).value = (b as HTMLElement).dataset.days!; showUnlock(); }));
$("viewbtn").addEventListener("click", view);
init();
