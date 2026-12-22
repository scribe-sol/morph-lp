// /bond: lock liquidity in a Morph Liquidity Bond (simple lock), see a bond, claim its fees, extend it,
// and after unlock unwind and withdraw. The wallet only signs; this page sends to the cluster itself.
import { walletButton, flow, toast, b64ToBytes, relay, signEachInOrder, userRejected, unwindEach, unwindResult, freshenTx, siteBlockhash } from "./wallet";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: any) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const fmt = (n: number) => (Math.abs(n) >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : n.toLocaleString(undefined, { maximumFractionDigits: 6 }));
let wallet: any = null, me = "";
// mainnet when the Bond is deployed there (or ?cluster=devnet to try the test network)
let CLUSTER: "mainnet-beta" | "devnet" = "mainnet-beta", PROGRAM = "";
// devnet: send straight to the public devnet RPC. mainnet: send through Morph's relay (/api/send), which
// simulates first, and read the status through /api/bond (the public mainnet RPC refuses browsers).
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
  const r = await fetch("/api/bond", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cluster: CLUSTER, ...body }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// Phantom wants to sign first: transactions that arrive already signed by another key can't be checked and get
// flagged. So the keys of new positions (placing the shape) are made here, the server builds with their addresses
// only, the wallet signs, and these keys add their signatures last. Two: one per side (SOL, coin); one the shape
// doesn't need is simply not used.
const newKeys = (n = 2) => Array.from({ length: n }, () => solanaWeb3.Keypair.generate());
const pubs = (keys: any[]) => keys.map((k: any) => k.publicKey.toBase58());

// One approval per transaction, in order, each only after the one before has confirmed: placing the shape and sealing
// spend what the lock makes, so signed all at once the wallet can't test-run them (Phantom then warns "This dApp could
// be malicious"). The wallet signs first, then the page's own position keys (if any); the page sends each and waits.
async function signAndSend(b64s: string[], say: (s: string) => void, keys: any[] = [], placed: any[] = []) {
  const conn = new solanaWeb3.Connection(RPC(), "confirmed");
  const txs = b64s.map((b) => solanaWeb3.Transaction.from(b64ToBytes(b)));
  // before the wallet opens: every signature asked for is the wallet's or one of this page's keys, none is filled
  // in already, and the positions the server says it placed are this page's keys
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
      // mainnet: a step only the wallet signs goes through its own signAndSendTransaction (devnet: this page sends all)
      owner: CLUSTER === "devnet" ? "" : me,
      freshen: (t: any) => freshenTx(t, CLUSTER === "devnet" ? () => conn.getLatestBlockhash("confirmed") : siteBlockhash),
      onStep: (i: number) => say(n > 1 ? `Approve ${i + 1} of ${n} in your wallet…` : "Approve in your wallet…"),
    });
  } catch (e: any) {
    const at = Number.isInteger(e?.at) ? e.at : 0;
    // nothing went through yet: the wallet's own error as it was (a declined first approval reads as declined)
    if (at === 0) throw e;
    throw Object.assign(new Error(`transaction ${at + 1} of ${n}: ${e?.message ?? e}`), { at });
  }
}

const myBonds = (): string[] => { try { return JSON.parse(localStorage.getItem(`morph_bonds_${CLUSTER}`) || "[]"); } catch { return []; } };
const remember = (b: string) => { try { localStorage.setItem(`morph_bonds_${CLUSTER}`, JSON.stringify([b, ...myBonds().filter((x) => x !== b)].slice(0, 20))); } catch {} };
const forget = (a: string) => { try { localStorage.setItem(`morph_bonds_${CLUSTER}`, JSON.stringify(myBonds().filter((x) => x !== a))); } catch {} };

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

function days() {
  const d = Number(($("days") as HTMLInputElement).value);
  return Number.isInteger(d) && d >= 1 && d <= 3650 ? d : null;
}
function showUnlock() {
  const d = days();
  $("unlockAt").textContent = d ? `Unlocks around ${new Date(Date.now() + d * 86_400_000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}. It can be pushed later, never earlier.` : "Pick a whole number of days from 1 to 3,650.";
}

async function lock() {
  if (!PROGRAM) return toast("The Bond isn't deployed on this network yet.", "err");
  if (!wallet) return connect();
  const d = days();
  if (!d) return toast("Pick a lock length from 1 to 3,650 days.", "err");
  const pool = ($("pool") as HTMLInputElement).value.trim();
  const coin = Number(($("coin") as HTMLInputElement).value) || 0, sol = Number(($("sol") as HTMLInputElement).value) || 0;
  if (!pool) return toast("Paste the pool address (a Meteora DLMM coin/SOL pool).", "err");
  if (!(coin > 0 || sol > 0)) return toast("Lock some coin, some SOL, or both.", "err");
  if (!($("agree") as HTMLInputElement).checked) return toast("Tick the box to confirm you understand nothing comes out before the unlock date.", "err");
  const out = $("lockout");
  let bond = "";
  try {
    out.textContent = "Building the transactions…";
    const keys = newKeys();
    const r = await api({ action: "create", dev: me, pool, lockDays: d, coin, sol, depthPct: Number(($("depth") as HTMLInputElement).value) || 25, positionKeys: pubs(keys) });
    bond = r.bond;
    remember(bond); // before anything is sent: closing the page halfway must not lose the address
    out.textContent = `Approve ${r.txs.length} transactions in your wallet, one at a time (lock, place the shape, seal)…`;
    const sigs = await signAndSend(r.txs, (s) => (out.textContent = s), keys, r.placed || []);
    out.innerHTML = `Locked and sealed. Bond <a href="${explorer("address", r.bond)}" target="_blank" rel="noopener">${esc(short(r.bond))}</a> · <a href="${explorer("tx", sigs[0])}" target="_blank" rel="noopener">lock transaction</a>.`;
  } catch (e: any) {
    // declined before the first transaction was signed: nothing was made. Any other error may still have landed, so it's kept.
    if (bond && userRejected(e) && !e.at) { forget(bond); bond = ""; }
    if (bond && (e?.at ?? 0) >= 1) {
      out.innerHTML = `The bond was created, but placing the shape didn't finish (${esc(e.message)}). Open it below and press <b>Place and seal</b>.`;
    } else { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
  }
  if (bond) { ($("bondaddr") as HTMLInputElement).value = bond; view(); listMine(); }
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
  box.innerHTML = `<p class="mute">Reading the bond…</p>`;
  try {
    const s = current = await api({ action: "read", bond });
    const unread = !s.positions; // the pool couldn't be read; the vault could
    s.positions ||= [];
    const left = s.unlockAt - Date.now(), dd = Math.floor(left / 86_400_000), hh = Math.floor((left % 86_400_000) / 3_600_000);
    const fees = s.positions.reduce((t: any, p: any) => ({ x: t.x + p.feeX, y: t.y + p.feeY }), { x: 0, y: 0 });
    const pos = s.positions.map((p: any) => `<tr><td><a href="${explorer("address", p.address)}" target="_blank" rel="noopener">${esc(short(p.address))}</a></td><td>${p.lowerBinId} to ${p.upperBinId}</td><td>${fmt(p.x)}</td><td>${fmt(p.y)}</td></tr>`).join("");
    const isDev = me && me === s.dev;
    const inPool = unread || s.positions.some((p: any) => p.x > 0 || p.y > 0 || p.feeX > 0 || p.feeY > 0);
    box.innerHTML = `
      <p><b class="badge">${s.sealed ? "Bonded · sealed" : "Bonded · not sealed yet"}</b> ${s.unlocked ? "<b>Unlocked.</b> The dev can take it back." : `Locked for ${s.lockDays} days: ${dd} days ${hh} hours left, unlocks ${esc(new Date(s.unlockAt).toLocaleString())}.`}</p>
      <dl class="kv"><dt>Dev</dt><dd>${esc(short(s.dev))}</dd><dt>Pool</dt><dd><a href="${explorer("address", s.pool)}" target="_blank" rel="noopener">${esc(short(s.pool))}</a></dd>
      <dt>Shape</dt><dd>${s.sealed ? "sealed: it can't change until unlock" : `not sealed yet: the dev can place what's in the vault until ${esc(new Date(s.placeUntil).toLocaleTimeString())}, then it seals itself`}</dd>
      <dt>In the vault</dt><dd>${fmt(s.vault.x)} X · ${fmt(s.vault.y)} Y</dd>
      <dt>Unclaimed fees</dt><dd>${fmt(fees.x)} X · ${fmt(fees.y)} Y (they go to the dev)</dd></dl>
      ${pos ? `<table class="m"><thead><tr><th>Position (owned by the bond)</th><th>Bins</th><th>Token X</th><th>Token Y</th></tr></thead><tbody>${pos}</tbody></table>` : `<p class="mute">${unread ? "The pool couldn't be read right now. Read again in a moment." : "No positions in the pool yet."}</p>`}
      <div class="acts">
        ${me && s.positions.length ? `<button class="btn" id="claim">Claim fees to the dev</button>` : ""}
        ${isDev && !s.sealed && !s.unlocked ? `<button class="btn" id="shape">Place and seal</button>` : ""}
        ${isDev ? `<span><input id="extdays" type="number" min="1" max="3650" step="1" placeholder="days" style="width:110px"> <button class="btn" id="extend">Extend the lock</button></span>` : ""}
        ${isDev && s.unlocked && (unread || s.positions.length) ? `<button class="btn" id="unwind">Pull everything into the vault</button>` : ""}
        ${isDev && s.unlocked ? (inPool ? `<p class="mute small">Withdraw opens once everything is out of the pool: press <b>Pull everything into the vault</b> first.</p><button class="btn" id="vaultonly">Withdraw only what's in the vault</button>` : `<button class="btn primary" id="withdraw">Withdraw</button>`) : ""}
      </div>
      ${!me ? `<p class="mute">Anyone can read a bond. Connect a wallet to claim its fees (they go to the dev) or, as the dev, to act on it.</p>` : ""}
      <p class="mute small" id="bondout"></p>`;
    document.getElementById("claim")?.addEventListener("click", () => act({ action: "claim", payer: me }, "Fees claimed to the dev"));
    document.getElementById("shape")?.addEventListener("click", () => act({ action: "shape", dev: me }, "Placed and sealed"));
    document.getElementById("extend")?.addEventListener("click", extend);
    document.getElementById("unwind")?.addEventListener("click", flow(unwind));
    document.getElementById("withdraw")?.addEventListener("click", () => act({ action: "withdraw", dev: me }, "Withdrawn to your wallet"));
    document.getElementById("vaultonly")?.addEventListener("click", () => {
      if (confirm("Withdraw only what's in the vault? Anything still in the pool (liquidity and unclaimed fees) stays there until you pull it out.")) act({ action: "withdraw", dev: me, vaultOnly: true }, "The vault is in your wallet. Anything still in the pool stays there");
    });
  } catch (e: any) { box.innerHTML = `<p class="warn">${esc(e?.message ?? e)}</p>`; }
}

const act = flow(async (body: any, label: string) => {
  const out = $("bondout");
  try {
    out.textContent = "Building…";
    // placing the shape opens new positions: their keys are made here and sign after the wallet
    const keys = body.action === "shape" ? newKeys() : [];
    const r = await api({ bond: current.bond, ...body, ...(keys.length ? { positionKeys: pubs(keys) } : {}) });
    if (!(r.txs?.length || r.tx)) { out.textContent = "Nothing to do."; return; }
    out.textContent = "Approve it in your wallet…";
    await signAndSend(r.txs || [r.tx], (s) => (out.textContent = s), keys, r.placed || []);
    toast(`${label}.`);
    view();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
});
// one position that won't come out must not hold up the others (unwindEach); pressing it again picks up what's left
async function unwind() {
  const out = $("bondout");
  try {
    out.textContent = "Building…";
    const r = await api({ bond: current.bond, action: "unwind", dev: me });
    if (!r.txs.length) { out.textContent = "Nothing to do."; return; }
    const done = await unwindEach({ ...r, provider: wallet, owner: me, run: (tx: string, i: number) => signAndSend([tx], (t) => (out.textContent = `Step ${i + 1} of ${r.txs.length}: ${t}`)) });
    const [text, kind] = unwindResult(done);
    toast(esc(text), kind, 15000);
    view();
  } catch (e: any) { out.textContent = ""; toast(esc(e?.message ?? e), "err", 15000); }
}
const extend = () => {
  const d = Number(($("extdays") as HTMLInputElement).value);
  if (!(Number.isInteger(d) && d >= 1 && d <= 3650)) return toast("Pick 1 to 3,650 days from now.", "err");
  act({ action: "extend", dev: me, lockDays: d }, "Lock extended");
};

async function init() {
  const want = new URLSearchParams(location.search).get("cluster");
  const p = await fetch("/api/bond", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "programs" }) }).then((r) => r.json()).catch(() => ({}));
  if (want === "devnet" || (!p.mainnet && p.devnet)) { CLUSTER = "devnet"; PROGRAM = p.devnet || ""; } else { CLUSTER = "mainnet-beta"; PROGRAM = p.mainnet || ""; }
  $("net").textContent = PROGRAM ? (CLUSTER === "devnet" ? "DEVNET (test network)" : "MAINNET") : "NOT DEPLOYED YET";
  $("prog").innerHTML = PROGRAM ? `program <a href="${explorer("address", PROGRAM)}" target="_blank" rel="noopener">${esc(short(PROGRAM))}</a> (immutable)` : "program not deployed yet";
  lockReady();
  showUnlock();
  listMine();
  const q = new URLSearchParams(location.search).get("bond");
  if (q) { ($("bondaddr") as HTMLInputElement).value = q; view(); }
}

$("lockbtn").addEventListener("click", flow(lock));
$("days").addEventListener("input", showUnlock);
document.querySelectorAll("[data-days]").forEach((b) => b.addEventListener("click", () => { ($("days") as HTMLInputElement).value = (b as HTMLElement).dataset.days!; showUnlock(); }));
$("viewbtn").addEventListener("click", view);
init();
