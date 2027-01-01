// "Run it here": a keeper that runs on Morph Guardian, so nothing needs downloading. See netlify/lib/hosted.mjs.
import { calmBins, calmDeepPct, CALM_LABEL, CALM_NOT_YET, CALM_WHAT } from "../netlify/lib/calmwall.mjs";
import { walletButton, flow, toast, canWalletSend, walletSendOne, walletMoved, fromWalletText } from "./wallet";
import { cleanHostedOptions, renewsKeeper, GRAD_PRESS, ROUTER_MIN_SOL, ROUTER_MAX_POOLS } from "../netlify/lib/hosted.mjs";
// the SOL-only wall (beta): only on / off is chosen here; its settings are fixed in netlify/lib/solwall.mjs
import { SOL_WALL_LABEL, SOL_WALL_WHAT, SOL_WALL_TRADEOFF, SOL_WALL_NEEDS_SOL } from "../netlify/lib/solwall.mjs";
import { VOL_SHAPE_LABEL, VOL_SHAPE_WHAT, VOL_SHAPE_TRADEOFF } from "../netlify/lib/volswitch.mjs";
// the enroll / deposit / withdraw steps, shared with /app's one-button "Run it 24/7"
import { signHosted, sendDeposit, STATUS_TEXT, profitCheck, hostedErrorText, hostedLiquiditySol, hostedDisclosure, hostedFull, wasUnsure, DEPOSIT_UNSURE, keeperFunds, statusView, startPending } from "./hosted-flow.mjs";
// typed amounts are read strictly and confirmed in the card before any deposit is built; a new keeper wallet is waited for
import { parseAmount, depositReview, setupStep, SETUP_POLL_MS, SETUP_WAIT_TEXT } from "./hosted-flow.mjs";
// what this page has always treated as "cancelled in the wallet"
const isRejection = (e: any) => /reject|denied|cancel/i.test(String(e?.message));
import { startConfirm } from "./launch-grad.mjs";
import { genomePicker, genomeSetting, routerCheckbox, shapeHtml, GenomeChoice } from "./genome-ui";
import { copyLink, switchNames } from "../netlify/lib/copysetup.mjs";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
let wallet: { provider: any; address: string } | null = null;
let found: { pool: string; name: string; symbol: string; tvl: number; price?: number | null; routerPools?: string[] } | null = null;
let timer = 0;
let hostedGenome: GenomeChoice | null = null;
let keepers: any[] = [];
let picker: ReturnType<typeof genomePicker>;
// after Start: the pool whose keeper wallet is being made, when it was asked for, and the record the request returned
// (the keeper list can lag the request by a moment, so that record is shown until the list has it)
let setup: { pool: string; startedAt: number; pending: any; seen: boolean; note?: string; old?: string | null } | null = null;
// a deposit waiting for Confirm in its card: the amounts exactly as checked (the inputs are locked meanwhile)
const confirmFor = new Map<string, { sol: number; coin: number; keeper: string; from: string }>();
// pools with a deposit waiting in the wallet: no second deposit there until it's settled (a rebuilt card stays locked)
const sending = new Set<string>();
// The wallet this page acts for is the account the wallet has selected NOW. A switch in Phantom (accountChanged) closes
// any open deposit confirm and reloads the keepers for the new account; "From wallet …" says which one is used.
// (wallet.ts walletButton follows accountChanged, and waits with it while something is being signed or sent)
const walletBtn = walletButton($("conn"), (c) => {
  if (c?.address !== wallet?.address) {
    // another account, or none: the old one's cards, open confirms and wait for a new keeper wallet all go
    setup = null; keepers = []; renderMine([]);
    const line = document.getElementById("h-setup"), btn = document.getElementById("enroll") as HTMLButtonElement | null;
    if (line) line.hidden = true;
    if (btn) btn.disabled = false;
  }
  if (c) { setWallet(c); refresh(); return; }
  // an account this site isn't connected to: nothing is shown or signed until Connect wallet is pressed again
  clearTimeout(timer); wallet = null; fromLine();
});
const connectWallet = () => walletBtn.connect();
function setWallet(c: { provider: any; address: string }) { wallet = c; fromLine(); }
/** "From wallet ABCD…WXYZ" under Start (the found card), once a wallet is connected. */
function fromLine() { const el = document.getElementById("h-from"); if (el) el.textContent = wallet ? fromWalletText(wallet.address) : ""; }
const cardHtml = new Map<string, string>();
const SOL_MINT = "So11111111111111111111111111111111111111112";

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
// ?calm=<bins>&coin=&pool= (/big): the SOL-only wall with the calm setting, for that pool only. Prefills; Start still asks the wallet.
const urlCalm = calmBins(Number(QS.get("calm"))), calmPool = QS.get("pool") || "";
let calmReady = false;
const calmFor = (pool: string) => (urlCalm && calmReady && pool === calmPool ? urlCalm : null);
// ?copy=<pool>:<wallet> ("Copy this setup" on /live and /genomes): that keeper's coin, pool, shape, deposit choice and
// switches, filled in once its setup has been read. Like the other links it only prefills: Start still asks the wallet.
let copied: { mint: string; pool: string; mix: Mix | null; solBelow: boolean; volShape: boolean; applied: boolean } | null = null;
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
// deposit choice (mix, SOL only unless picked); a restart only when it was changed here. The SOL-only wall works like
// the Router: sent only when the box was changed and differs from what this keeper has (off for a new one).
let routerTouched = false, wallTouched = false, volTouched = false;
const routerBox = () => document.getElementById("h-router") as HTMLInputElement | null;
const routerOf = (pool: string) => keepers.find((k) => k.pool === pool)?.settings?.router === true;
const wallBox = () => document.getElementById("h-solwall") as HTMLInputElement | null;
const wallOf = (pool: string) => keepers.find((k) => k.pool === pool)?.settings?.solBelow === true;
// The switch is offered only once /api/hosted says Morph Guardian runs a version that knows it (solWall in its
// answers): an older guardian would never accept a request carrying it. Until then the box stays hidden, unticked and
// never sent, and keeper cards have no Turn on / Turn off.
let solWallReady = false;
function setSolWallReady(ok: unknown) {
  solWallReady = ok === true;
  const l = document.getElementById("h-solwall-l");
  if (l) l.style.display = solWallReady ? "" : "none";
  const n = document.getElementById("h-solwall-note");
  if (n) n.style.display = solWallReady ? "" : "none";
  if (!solWallReady) { const b = wallBox(); if (b) b.checked = false; wallTouched = false; wallUI(); }
}
// The volatility shape (netlify/lib/volswitch.mjs) works the same way, on its own Guardian version (volShape in the answers).
const volBox = () => document.getElementById("h-vol") as HTMLInputElement | null;
const volOf = (pool: string) => keepers.find((k) => k.pool === pool)?.settings?.volShape === true;
let volReady = false;
function setVolReady(ok: unknown) {
  volReady = ok === true;
  const l = document.getElementById("h-vol-l"); if (l) l.style.display = volReady ? "" : "none";
  if (!volReady) { const b = volBox(); if (b) b.checked = false; volTouched = false; }
}
const switchValues = (o: any) => Object.fromEntries(["solBelow", "volShape", "sniper"].filter((x) => typeof o[x] === "boolean").map((x) => [x, o[x]]));
/** This keeper's on/off switches as the site knows them, sent along with every change: Morph Guardian reads only the
 * newest signed request, so a switch pressed moments after another (or before a restart) must carry both. */
function switchesOf(pool: string) {
  const k = keepers.find((x) => x.pool === pool), s = k?.settings || {}, out: { solBelow?: boolean; volShape?: boolean; calm?: number; sniper?: boolean; gradGo?: boolean } = {};
  if (solWallReady && typeof s.solBelow === "boolean") out.solBelow = s.solBelow;
  if (volReady && typeof s.volShape === "boolean") out.volShape = s.volShape;
  if (calmReady && out.solBelow && s.calm) out.calm = s.calm;
  if (s.gradGo === true && k.status === "ready") out.gradGo = true; // (Start pressed, not running yet)
  if (atlas.sniper && s.sniperWallet === true && typeof s.sniper === "boolean") out.sniper = s.sniper;
  return out;
}
// ---- Sniper (beta) and DLMM Pro for hosted keepers: offered only once /api/hosted says Morph Guardian can take
// them (atlas in its answers: a guardian of 1.4.0 or later whose own Turnkey self-test for that feature passed). Until
// then the boxes stay hidden, unticked and never sent. Both are chosen when the keeper wallet is made (they go into its
// Turnkey policy); a keeper wallet made without one can't get it later: once it is withdrawn, Start again with the box
// ticked asks for a new keeper wallet for the pool (netlify/lib/hosted.mjs renewsKeeper; the old one stays listed).
const SNIPER_LABEL = "Sniper (beta)", PRO_LABEL = "DLMM Pro";
const SNIPER_WHAT = "Places limit orders in your pool from your keeper wallet: dip buys below the price, and take-profits that only sell coin it bought, above what it paid. It uses up to 0.25 SOL of the keeper wallet. Withdraw cancels its orders first.";
const PRO_WHAT = "Lets your keeper wallet also hold one position in a Meteora DLMM Pro pool for this coin, in your Morph shape. It opens or closes it only when you ask on this page, and never moves it by itself. Withdraw closes it first.";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
let atlas = { sniper: false, dlmmPro: false, router: false };
// the Router on a hosted keeper: what its box says (moves only once Morph Guardian can write the other pool into a new
// keeper wallet: atlas.router; see netlify/lib/hosted.mjs ROUTER_GUARDIAN)
const ROUTER_NOT_YET_NOTE = "Hosted keepers: not yet. A keeper wallet's Turnkey policy only allows its own pool for now, so the Router only reports.";
const routerNote = () => atlas.router
  ? `Hosted keepers: the other pool is fixed when your keeper wallet is made (the deepest other pool of this coin/SOL pair and bin step with at least ${ROUTER_MIN_SOL} SOL in it and a quarter of this pool's SOL; ${ROUTER_MAX_POOLS} pool). A keeper wallet made without it needs a new one: withdraw, then Start again with the Router ticked.`
  : ROUTER_NOT_YET_NOTE;
const sniperBox = () => document.getElementById("h-sniper") as HTMLInputElement | null;
const proBox = () => document.getElementById("h-pro") as HTMLInputElement | null;
function setAtlasReady(a: any) {
  atlas = { sniper: a?.sniper === true, dlmmPro: a?.dlmmPro === true, router: a?.router === true };
  const rn = document.getElementById("h-router-note"); if (rn) rn.textContent = routerNote();
  const show = (id: string, on: boolean) => { const el = document.getElementById(id); if (el) el.style.display = on ? "" : "none"; };
  show("h-sniper-l", atlas.sniper); show("h-pro-l", atlas.dlmmPro);
  if (!atlas.sniper) { const b = sniperBox(); if (b) b.checked = false; }
  if (!atlas.dlmmPro) { const b = proBox(); if (b) b.checked = false; }
  proUI();
}
function proUI() {
  const row = document.getElementById("h-pro-pool-l");
  if (row) row.style.display = proBox()?.checked ? "block" : "none";
}
function startOptions(action: "enroll" | "resume", pool: string, at: number): { calm?: number; genome?: any; router?: boolean; routerPools?: string[]; mix?: Mix; deposit?: any; solBelow?: boolean; volShape?: boolean; sniper?: boolean; dlmmPro?: string } {
  const out: { calm?: number; genome?: any; router?: boolean; routerPools?: string[]; mix?: Mix; deposit?: any; solBelow?: boolean; volShape?: boolean; sniper?: boolean; dlmmPro?: string } = {};
  // an enroll makes a new keeper wallet, which starts with the Router and SOL-only wall off (not an old wallet's settings)
  const fresh = action === "enroll";
  if (!fresh) Object.assign(out, switchesOf(pool));
  const g = genomeSetting(hostedGenome); if (g !== undefined) out.genome = g;
  if (routerTouched) {
    const want = !!routerBox()?.checked;
    if (want !== (!fresh && routerOf(pool))) out.router = want;
  }
  if (wallTouched && solWallReady) {
    const want = !!wallBox()?.checked;
    if (want !== (!fresh && wallOf(pool))) out.solBelow = want;
  }
  // a calm link never starts anything else: not when the box was unticked, nor when the Guardian couldn't be read
  if (urlCalm && pool === calmPool) {
    if (!calmFor(pool) || !wallBox()?.checked) throw new Error("This link is for the calm setting, but the SOL-only wall is off. Look the coin up again, or open Run it here without the link.");
    const cur = keepers.find((k) => k.pool === pool), had = cur?.settings || {};
    out.solBelow = true; out.calm = (cur?.status !== "withdrawn" && had.solBelow === true && had.calm) || urlCalm;
    if (had.volShape === true) out.volShape = false; // (left on from before: calm runs without them)
    if (had.sniper === true) out.sniper = false;
    if (had.router === true) out.router = false;
  }
  if (volTouched && volReady) {
    const want = !!volBox()?.checked;
    if (want !== (!fresh && volOf(pool))) out.volShape = want;
  }
  const cur = keepers.find((k) => k.pool === pool)?.settings?.mix;
  if (action === "enroll" || (mixTouched && chosenMix() !== cur)) out.mix = chosenMix();
  const d = typedDeposit(pool, at); if (d) out.deposit = d;
  // the Sniper / DLMM Pro: only on a new keeper wallet (they're part of its Turnkey policy), only when offered and ticked
  if (action === "enroll") {
    if (atlas.sniper && sniperBox()?.checked) out.sniper = true;
    if (atlas.dlmmPro && proBox()?.checked) {
      const p = ((document.getElementById("h-pro-pool") as HTMLInputElement | null)?.value || "").trim();
      if (!B58.test(p)) throw new Error("Paste the DLMM Pro pool's address, or untick DLMM Pro.");
      out.dlmmPro = p;
    }
    // the Router's other pool goes into the new keeper wallet's policy (the one /api/hosted?find= picked for this pool)
    const rp = routerPoolsFor(pool);
    if (out.router === true && rp.length) out.routerPools = rp;
  }
  // the SOL-only wall needs SOL: also with this keeper's current deposit choice when it isn't being changed here
  if ((out.solBelow ?? (!fresh && wallOf(pool))) === true && (out.mix ?? cur) === "token") throw new Error(SOL_WALL_NEEDS_SOL);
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
// the SOL-only wall box starts off: it's a choice for the next Start; a running keeper changes it on its own card
function wallUI() {
  const note = document.getElementById("h-solwall-mix");
  // (style, not hidden: .gopt small sets display)
  if (note) note.style.display = wallBox()?.checked && chosenMix() === "token" ? "block" : "none";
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
  // the account the wallet has selected now must be the one shown ("From wallet …"); a switch is followed first
  if (!wallet) throw new Error("Press Connect wallet first.");
  if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
  const at = Date.now();
  const options = action === "withdraw" ? {} : startOptions(action, pool, at);
  return signHosted({ provider: wallet.provider, owner: wallet.address, action, pool, options, at });
}

/** Ticks the copied keeper's switches, once: after that they are the user's to change. */
function applyCopied(pool: string, theirs: string) {
  if (!copied) return;
  const off: string[] = [];
  if (!copied.applied) {
    copied.applied = true;
    if (copied.mix) mixTouched = true;
    if (copied.solBelow) { if (solWallReady) { wallBox()!.checked = true; wallTouched = true; } else off.push(SOL_WALL_LABEL); }
    if (copied.volShape) { if (volReady) { volBox()!.checked = true; volTouched = true; } else off.push(VOL_SHAPE_LABEL); }
  }
  const el = document.getElementById("h-copynote"); if (!el) return;
  el.textContent = [theirs && pool !== theirs ? "Their pool couldn't be read just now, so the one below is this coin's biggest pool." : "",
    off.length ? `Not available on Morph's servers right now, so left off: ${off.join(", ")}.` : ""].filter(Boolean).join(" ");
}
/** Reads the setup behind a ?copy= link, says what it is, and finds its pool. */
async function copyIn() {
  const box = document.getElementById("h-copy")!; box.hidden = false;
  const steps = document.querySelector<HTMLElement>(".steps3")!; steps.hidden = true; // so the copied setup and Start sit higher up
  box.innerHTML = `<p class="mute" style="margin:0">Reading their setup…</p>`;
  const c = await picker.link().wait, coinQ = QS.get("coin") || QS.get("mint") || "", input = $("coin");
  if (!c) {
    steps.hidden = false;
    box.innerHTML = `<b>Couldn't copy that setup</b><p class="small mute" style="margin:6px 0 0">The keeper hasn't shared one yet, or the link is wrong. You can still start your own here.</p>`;
    picker.clear();
    if (coinQ && !input.value) { input.value = coinQ; find(); }
    return;
  }
  const [pool, who] = c.id!.split(":"), s = c.setup || {}, mix = (MIXES as string[]).includes(s.mix) ? (s.mix as Mix) : null;
  const mint = c.entry?.mint || coinQ, on = switchNames(s), days = Math.floor((Date.now() - Number(c.entry?.updatedAt || Date.now())) / 86_400_000);
  copied = { mint, pool, mix, solBelow: s.solBelow === true, volShape: s.volShape === true, applied: false };
  const own = `/keeper?mint=${encodeURIComponent(mint)}&pool=${encodeURIComponent(pool)}&genome=${encodeURIComponent(c.id!)}${mix ? `&mix=${mix}` : ""}${copied.solBelow ? "&wall=1" : ""}${copied.volShape ? "&vol=1" : ""}&how=download`;
  box.innerHTML = `<b>Copying ${esc(short(who))}'s setup</b>
    ${shapeHtml(c.genome)}
    <p class="small" style="margin:8px 0 0">Goes in as: <b>${MIX_NAME[mix || "sol"]}</b>${on.length ? ` · On: <b>${esc(on.join(", "))}</b>` : ""}</p>
    <p class="small mute" style="margin:8px 0 0">You pick how much to put in. Once it starts, yours evolves by itself and doesn't follow theirs.${days >= 1 ? ` Their keeper last reported ${days} day${days === 1 ? "" : "s"} ago.` : ""}</p>
    <p class="small mute" id="h-copynote" style="margin:8px 0 0"></p>
    <p class="small mute" style="margin:8px 0 0">For another coin, paste its address above. ${mint ? `<a href="${esc(own)}">Run it on your own computer</a>` : ""}</p>`;
  if (!input.value) input.value = mint; // typed something meanwhile: that stays
  if (input.value) find();
}

async function find() {
  const coin = $("coin").value.trim();
  if (!coin) { toast("Paste the coin's address first."); return; }
  $("findbtn").disabled = true;
  try {
    const theirs = copied && copied.pool && coin === copied.mint ? copied.pool : urlCalm && coin === (QS.get("coin") || QS.get("mint")) ? calmPool : ""; // another coin typed: its own biggest pool
    const r = await fetch(`/api/hosted?find=${encodeURIComponent(coin)}${theirs ? `&pool=${encodeURIComponent(theirs)}` : ""}`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || "couldn't find a pool");
    found = j;
    setSolWallReady(j.solWall); setVolReady(j.volShape); setAtlasReady(j.atlas); calmReady = j.calm === true;
    applyCopied(j.pool, theirs);
    const calm = calmFor(j.pool); if (calm) { wallBox()!.checked = true; wallTouched = true; wallUI(); }
    const m0 = (document.getElementById("h-mix") as HTMLSelectElement | null)?.value || copied?.mix || urlMix || "sol";
    const sol0 = urlDep?.sol ? plain(urlDep.sol) : "", coin0 = urlDep?.coin ? plain(urlDep.coin) : "";
    $("found").innerHTML = `<div class="card"><b>${esc(j.name)}</b> <span class="mute">pool ${esc(short(j.pool))}</span>
      ${urlCalm && coin === (QS.get("coin") || QS.get("mint")) ? `<p class="small" style="margin:8px 0 0">${calm ? `<b>${esc(CALM_LABEL)}: on.</b> The wall is ${calmDeepPct(calm, Number(j.binStep))}% deep. ${esc(CALM_WHAT)}` : esc(calmReady ? "Couldn't read that pool just now. Try again in a minute." : CALM_NOT_YET)}</p>` : ""}
      <div class="acts"><button class="btn primary" id="enroll"${urlCalm && !calm && coin === (QS.get("coin") || QS.get("mint")) ? " disabled" : ""}>Start</button></div>
      <p class="small mute" id="h-from"></p>
      <p class="setup" id="h-setup" role="status" hidden></p>
      <p class="small mute">${hostedDisclosure().slice(0, 2).join("<br>")}</p></div>`;
    $("h-deposit").innerHTML = `<div class="dep"><label>Deposit <select id="h-mix">${MIXES.map((m) => `<option value="${m}"${m === m0 ? " selected" : ""}>${m === "sol" ? "SOL" : m === "token" ? "Tokens" : "SOL + Tokens"}</option>`).join("")}</select></label>
        <label id="h-sol-l"><span>SOL</span> <input id="h-sol" type="number" min="0" step="0.01" placeholder="e.g. 0.6" autocomplete="off" value="${esc(sol0)}"></label>
        <label id="h-coin-l"><span>Tokens</span> <input id="h-coin" type="number" min="0" step="any" placeholder="0" autocomplete="off" value="${esc(coin0)}"></label>
        <button class="btn" type="button" id="h-max">Max</button></div>
      <p class="profit" id="h-profit" hidden></p>
      <p class="small mute">SOL only unless you change it. Nothing is swapped. Amounts are optional here: you send them once your keeper wallet is ready.</p>`;
    showOptions();
    document.getElementById("enroll")!.addEventListener("click", flow(enroll));
    document.getElementById("h-mix")!.addEventListener("change", () => { mixTouched = true; mixUI(); wallUI(); });
    document.getElementById("h-max")!.addEventListener("click", maxCoin);
    for (const id of ["h-sol", "h-coin", "h-mix"]) document.getElementById(id)!.addEventListener(id === "h-mix" ? "change" : "input", profitLine);
    mixUI();
    profitLine();
    fromLine();
    // full: said under Start before anything is signed
    const pool = found!.pool, full = await hostedFull(pool, wallet?.address || "");
    if (full && found?.pool === pool && !setup) { const el = document.getElementById("h-setup")!; el.hidden = false; el.className = "setup failed"; el.textContent = full; }
  } catch (e: any) { $("found").innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  finally { $("findbtn").disabled = false; }
}

// The profit check (netlify/lib/profit.mjs): "Est. fees ~X SOL/day · looks good / thin / poor" for the amount typed,
// from the pool's last 24 hours. An estimate only: fees against running costs, not impermanent loss.
/** The settings tab shows once there is a pool or a keeper to set up. */
function showOptions() { const el = document.getElementById("h-more"); if (el) el.hidden = !found && !keepers.some((k) => k.keeper && ["withdrawn", "failed"].includes(k.status)); }
function profitLine() {
  const box = document.getElementById("h-profit"); if (!box || !found) return;
  const m = chosenMix(), price = Number(found.price) > 0 ? Number(found.price) : 0;
  const depSol = hostedLiquiditySol({ mix: m, sol: numIn("h-sol"), coin: numIn("h-coin"), price }); // less the SOL held back
  const p = depSol > 0 ? profitCheck({ ...(found as any), tvlUsd: found.tvl }, depSol) : null;
  box.hidden = !p;
  if (!p) { box.innerHTML = ""; return; }
  box.title = p.reasons.join("\n");
  box.innerHTML = `<span class="pv ${esc(p.verdict)}">${esc(p.line)}</span> <small class="mute">${esc(p.note)}</small>${p.warn ? `<span class="pwarn">${esc(p.warn)}</span>` : ""}`;
}

// Max: the wallet's whole coin balance
async function maxCoin() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; setWallet(c); refresh(); }
  const me = wallet.address;
  try {
    const r = await fetch(`/api/balance?owner=${me}&mint=${encodeURIComponent($("coin").value.trim())}`); const j = await r.json();
    if (wallet?.address !== me) return; // the wallet switched accounts meanwhile
    if (!r.ok) throw new Error(j.error || "couldn't read your balance");
    ($("h-coin") as HTMLInputElement).value = plain(Number(j.token) || 0);
    profitLine();
  } catch (e: any) { toast(esc(e.message), "err"); }
}

async function enroll() {
  if (!wallet) { const c = await connectWallet(); if (!c) return; setWallet(c); }
  if (!found) return;
  const pool = found.pool, btn = document.getElementById("enroll") as HTMLButtonElement | null;
  const old = renewing(pool) ? keepers.find((x) => x.pool === pool)?.keeper || null : null; // a new keeper wallet replaces this one
  if (renewing(pool) && !confirm(RENEW_CONFIRM)) return;
  if (btn) btn.disabled = true;
  try { const j = await sign("enroll", pool); watchSetup(pool, j?.keeper, j?.note, old); }
  catch (e: any) { if (btn) btn.disabled = false; toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

// ---- after Start: say so in place, read the keeper list every few seconds, and show the new card when it's there ----
// old: on Start again with a new keeper wallet, the old one's address (its record can still show for a little)
function watchSetup(pool: string, pending: any, note?: string, old: string | null = null) {
  setup = { pool, startedAt: Date.now(), pending: pending && pending.pool === pool ? pending : { pool, status: "creating", keeper: null }, seen: false, note, old };
  if (!setupLine(SETUP_WAIT_TEXT, "wait")) toast(`Making your keeper wallet (about a minute).${note ? ` ${esc(note)}` : ""}`);
  refresh();
}
/** The status line under Start, when the found card is this pool's. Returns whether it was shown. */
function setupLine(text: string, state: string) {
  const el = document.getElementById("h-setup");
  if (!el || !setup || !found || found.pool !== setup.pool) return false;
  el.hidden = false; el.className = `setup ${state}`; el.textContent = setup.note ? `${text} ${setup.note}` : text; // note: from the enroll (e.g. DLMM Pro pool not open yet)
  return true;
}
/** One step of the wait, after each read of the list (null when the read failed). Returns whether it's still waiting. */
function setupTick(list: any[] | null) {
  if (!setup) return false;
  const st = setupStep({ list, pool: setup.pool, startedAt: setup.startedAt, oldKeeper: setup.old });
  const shown = setupLine(st.text, st.done ? st.state : "wait");
  const card = cardEl(setup.pool);
  if (card && st.rec && (!setup.seen || st.done)) {
    card.classList.add("fresh");
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setup.seen = true;
  }
  if (!st.done) return true;
  if (!shown) toast(esc(st.text), st.state === "ready" ? undefined : "err");
  const btn = document.getElementById("enroll") as HTMLButtonElement | null; if (btn) btn.disabled = false;
  setup = null;
  return false;
}
const cardEl = (pool: string) => [...document.querySelectorAll<HTMLElement>("#mine > .card[data-pool]")].find((el) => el.dataset.pool === pool) || null;

const STATUS: Record<string, string> = STATUS_TEXT;

// ---- a deposit: read the boxes strictly, check the wallet can cover it, then "Send exactly 1 SOL to keeper G6km…3JmL?"
// in the card. Only Confirm builds the transfer, with the amounts exactly as shown.
const depInputs = (pool: string) => [`sol-${pool}`, `coin-${pool}`].map((id) => document.getElementById(id) as HTMLInputElement | null).filter(Boolean) as HTMLInputElement[];
function lockCard(pool: string, locked: boolean) {
  for (const el of depInputs(pool)) el.disabled = locked;
  const b = cardEl(pool)?.querySelector<HTMLButtonElement>("button[data-dep]"); if (b) b.disabled = locked;
}
/** The confirm area of a card: an error, a "working" line, or the confirm line with Confirm / Cancel; null clears it. */
function cardMsg(pool: string, m: { error?: string; busy?: string; text?: string; warns?: string[]; from?: string } | null) {
  const box = cardEl(pool)?.querySelector<HTMLElement>(".dep-confirm"); if (!box) return;
  const p = esc(pool);
  box.innerHTML = !m ? "" : m.error ? `<p class="cf-msg warn" role="alert">${esc(m.error)}</p>`
    : m.busy ? `<p class="cf-msg mute" role="status">${esc(m.busy)}</p>`
    : `<div class="confirm" role="alertdialog" aria-label="Confirm deposit"><p class="cf-q">${esc(m.text)}</p>
        ${m.from ? `<p class="cf-from">${esc(fromWalletText(m.from))}</p>` : ""}
        ${(m.warns || []).map((w) => `<p class="cf-warn">${esc(w)}</p>`).join("")}
        <div class="acts"><button class="btn primary" type="button" data-confirm="${p}">Confirm</button><button class="btn" type="button" data-cancel="${p}">Cancel</button></div></div>`;
  box.querySelector<HTMLButtonElement>("button[data-confirm]")?.focus();
}
async function deposit(pool: string) {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || sending.has(pool)) return;
  const [solEl, coinEl] = [`sol-${pool}`, `coin-${pool}`].map((id) => document.getElementById(id) as HTMLInputElement | null);
  // a number box reads "" for what it can't parse ("1,5" in most locales, "0x10"): say so instead of treating it as empty
  const unreadable = (el: HTMLInputElement | null, what: string) => el?.validity?.badInput ? { value: 0, error: `Type the ${what} amount as a plain number, like 1 or 0.6.` } : null;
  const sol = unreadable(solEl, "SOL") || parseAmount(solEl?.value, { maxDecimals: 9, what: "SOL" }), coin = unreadable(coinEl, "token") || parseAmount(coinEl?.value, { what: "token" });
  if (sol.error || coin.error) { cardMsg(pool, { error: (sol.error || coin.error)! }); return; }
  const card0 = cardEl(pool), keeper = String(k.keeper), from = wallet.address;
  if (walletMoved(wallet.provider, from)) { cardMsg(pool, { error: "Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again." }); return; }
  confirmFor.delete(pool);
  lockCard(pool, true); cardMsg(pool, { busy: "Checking your wallet balance…" });
  let balance: { sol?: number; token?: number } | null = null;
  try {
    const coinMint = [k.mintX, k.mintY].find((m: string) => m && m !== SOL_MINT);
    const mint = coin.value > 0 && coinMint ? coinMint : SOL_MINT;
    const r = await fetch(`/api/balance?owner=${wallet.address}&mint=${encodeURIComponent(mint)}`); const j = await r.json();
    if (r.ok) balance = { sol: j.sol, token: coin.value > 0 && coinMint ? j.token : undefined };
  } catch { /* the confirm says the balance couldn't be read; the wallet still shows the amount */ }
  // the card was rebuilt meanwhile (its boxes are empty again): show nothing for amounts no longer on screen
  if (cardEl(pool) !== card0 || sending.has(pool)) return;
  const rv = depositReview({ sol: sol.value, coin: coin.value, keeper, mix: k.settings?.mix ?? null, status: k.status, balance });
  if (!rv.ok) { lockCard(pool, false); cardMsg(pool, { error: rv.error! }); return; }
  if (wasUnsure(keeper)) rv.warns.unshift(DEPOSIT_UNSURE);
  confirmFor.set(pool, { sol: sol.value, coin: coin.value, keeper, from });
  cardMsg(pool, { text: rv.text!, warns: rv.warns, from });
}
function cancelDeposit(pool: string) { confirmFor.delete(pool); lockCard(pool, false); cardMsg(pool, null); depInputs(pool)[0]?.focus(); }
async function confirmDeposit(pool: string) {
  const c = confirmFor.get(pool); if (!c || !wallet || sending.has(pool)) return;
  confirmFor.delete(pool); sending.add(pool);
  // still the account the confirm showed ("From wallet …")?
  if (walletMoved(wallet.provider, c.from) || wallet.address !== c.from) {
    sending.delete(pool); lockCard(pool, false);
    cardMsg(pool, { error: "Your wallet switched to another account since this was shown. Nothing was sent. Press Send again." }); return;
  }
  cardMsg(pool, { busy: "Approve it in your wallet…" });
  try {
    const sig = await sendDeposit({ provider: wallet.provider, owner: wallet.address, pool, sol: c.sol, coin: c.coin, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne,
      expect: { keeper: c.keeper, exact: true } });
    sending.delete(pool);
    for (const el of depInputs(pool)) el.value = "";
    lockCard(pool, false); cardMsg(pool, null);
    toast(`Sent. It goes into the pool within a few minutes. <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">View</a>`);
    refresh();
  } catch (e: any) {
    sending.delete(pool);
    lockCard(pool, false); cardMsg(pool, null);
    toast(`${esc(hostedErrorText(e))}${e?.sig ? ` <a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">View</a>` : ""}`, "err");
  }
}

// Start (or Start again) with the Sniper or DLMM Pro ticked, on a pool whose keeper is stopped with everything sent back,
// makes a new keeper wallet (netlify/lib/hosted.mjs renewsKeeper): both buttons say so first
const routerPoolsFor = (pool: string) => (atlas.router && !!routerBox()?.checked && found?.pool === pool && Array.isArray(found.routerPools) ? found.routerPools : []);
const renewing = (pool: string) => renewsKeeper(keepers.find((x) => x.pool === pool), { sniper: atlas.sniper && !!sniperBox()?.checked, dlmmPro: atlas.dlmmPro && !!proBox()?.checked, routerPools: routerPoolsFor(pool) });
const RENEW_CONFIRM = "Start with a new keeper wallet?\n\nThe Sniper, DLMM Pro and the Router's other pool can only be added when a keeper wallet is made, so Morph Guardian makes a new keeper wallet for this pool with what you ticked. The old keeper wallet stays listed on this card and is not run again. If your coin's pump.fun creator fees go to the old keeper wallet, no new one is made: pump.fun can't point them at another wallet.\n\nThe old keeper wallet's Router, SOL-only wall, volatility shape and genome settings don't carry over: tick or pick them again if you want them.\n\nYour wallet signs a message (free, moves nothing).";
async function act(kind: "withdraw" | "resume" | "go", pool: string) {
  if (kind === "go") { await pressStart(pool); return; }
  if (kind === "withdraw" && !confirm("Stop the keeper and send everything in the keeper wallet back to your wallet?")) return;
  // Start again with the Sniper or DLMM Pro ticked, on a keeper stopped with everything sent back: a new keeper wallet
  if (kind === "resume" && renewing(pool)) {
    if (!confirm(RENEW_CONFIRM)) return;
    const old = keepers.find((x) => x.pool === pool)?.keeper || null;
    try { const j = await sign("enroll", pool); watchSetup(pool, j?.keeper, j?.note, old); }
    catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
    return;
  }
  try { await sign(kind, pool); toast(kind === "withdraw" ? "Withdrawing: everything comes back to your wallet in a few minutes." : keepers.find((x) => x.pool === pool)?.settings?.gradStart === true ? "Your keeper wallet is ready again in a minute. Send SOL, then press Start once your coin has graduated." : "Starting again within a minute."); refresh(); }
  catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

/** Start on a keeper made before its coin graduated (netlify/lib/gradstart.mjs). */
async function pressStart(pool: string) {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || !confirm(startConfirm())) return;
  try {
    const { options, error } = cleanHostedOptions({ ...switchesOf(pool), gradGo: true });
    if (error) throw new Error(error);
    if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
    await signHosted({ provider: wallet.provider, owner: wallet.address, action: "resume", pool, options, at: Date.now() });
    k.settings = { ...k.settings, gradGo: true }; k.updatedAt = Date.now(); // before the list is read again
    toast("Starting. Your keeper goes in once the price holds still for about 2 minutes.");
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

const FUNDS_POLL_MS = 30_000;
/** A keeper with what its wallet holds. A read that fails keeps the last answer (unread: true, so it's looked at again): the
 *  card isn't rebuilt over a hiccup, which would wipe an amount being typed. */
async function withFunds(k: any) {
  const funds = await keeperFunds(k), last = keepers.find((x) => x.pool === k.pool && x.keeper === k.keeper)?.funds;
  return funds.state === "unknown" && last ? { ...k, funds: last, unread: true } : { ...k, funds };
}
async function refresh() {
  clearTimeout(timer);
  if (!wallet) return;
  const me = wallet.address;
  let list: any[] | null = null;
  try {
    const r = await fetch(`/api/hosted?owner=${me}`); const j = await r.json();
    if (r.ok && wallet?.address === me) { list = (j.keepers || []) as any[]; setSolWallReady(j.solWall); setVolReady(j.volShape); setAtlasReady(j.atlas); calmReady = j.calm === true; }
  } catch { /* a missed read: try again */ }
  if (wallet?.address !== me) return; // the wallet switched accounts meanwhile (read or not): its own refresh shows its keepers
  if (list) {
    // a keeper wallet just asked for may not be in the list yet: show the record the request returned until it is
    if (setup && !list.some((k) => k.pool === setup!.pool)) list = [...list, setup.pending];
    // what each keeper wallet really holds, so an unfunded one never reads "Running"
    list = await Promise.all(list.map(async (k) => (k.keeper && ["ready", "running"].includes(k.status) ? await withFunds(k) : k)));
    if (wallet?.address !== me) return;
    keepers = list;
    syncRouterBox();
    renderMine(list); showOptions();
  }
  const waiting = setupTick(list);
  const busy = waiting || !!list?.some((k) => ["creating", "withdrawing"].includes(k.status));
  clearTimeout(timer); // another refresh may have finished during this one
  if (busy) timer = window.setTimeout(refresh, SETUP_POLL_MS);
  else if (!list) timer = window.setTimeout(refresh, 15000);
  // waiting for a deposit, for it to go in, or for a read that failed: look again now and then, so the card catches up
  else if (list.some((k) => k.funds && !(!k.unread && k.status === "running" && k.funds.state === "pool"))) timer = window.setTimeout(refresh, FUNDS_POLL_MS);
}

// The keeper cards, one per pool. A card is only rebuilt when what it shows changed, so polling never clears an
// amount being typed or a confirm waiting in another card; a rebuilt card always starts with empty amount boxes.
function renderMine(list: any[]) {
  const box = document.getElementById("mine")!;
  if (!list.length) { box.innerHTML = ""; cardHtml.clear(); confirmFor.clear(); return; }
  let head = box.querySelector(":scope > h2");
  if (!head) { box.innerHTML = "<h2>Your keepers</h2>"; cardHtml.clear(); confirmFor.clear(); head = box.firstElementChild!; }
  const old = new Map([...box.querySelectorAll<HTMLElement>(":scope > .card[data-pool]")].map((el) => [el.dataset.pool!, el]));
  let prev: Element = head;
  for (const k of list) {
    const html = keeperCard(k);
    let el = old.get(k.pool); old.delete(k.pool);
    if (!el || cardHtml.get(k.pool) !== html) {
      const t = document.createElement("div"); t.innerHTML = html;
      const fresh = t.firstElementChild as HTMLElement;
      if (el?.querySelector<HTMLDetailsElement>("details.more")?.open) { const d = fresh.querySelector<HTMLDetailsElement>("details.more"); if (d) d.open = true; }
      if (el) el.replaceWith(fresh);
      el = fresh; cardHtml.set(k.pool, html); confirmFor.delete(k.pool);
      if (sending.has(k.pool)) { if (prev.nextElementSibling !== el) prev.after(el); lockCard(k.pool, true); cardMsg(k.pool, { busy: "Approve it in your wallet…" }); }
    }
    if (prev.nextElementSibling !== el) prev.after(el);
    prev = el;
  }
  for (const [p, el] of old) { el.remove(); cardHtml.delete(p); confirmFor.delete(p); }
}
function keeperCard(k: any) {
      const v = k.funds ? statusView(k, null, null, Date.now(), k.funds) : null;
      // made before its coin graduated: the Guardian's note says when its owner can press Start
      const goes = k.status === "ready" && k.settings?.gradStart === true && !startPending(k) && k.note === GRAD_PRESS && k.funds?.state === "wallet" && !v?.label.startsWith("Needs");
      const more = `${settingsLine(k.settings, !(solWallReady && k.keeper && ["ready", "running"].includes(k.status)))}
        ${solWallReady && k.keeper && ["ready", "running"].includes(k.status) ? wallRow(k) : ""}
        ${volReady && k.keeper && ["ready", "running"].includes(k.status) ? volRow(k) : ""}
        ${atlas.sniper && k.keeper && k.settings?.sniperWallet === true && ["ready", "running"].includes(k.status) ? sniperRow(k) : ""}
        ${atlas.dlmmPro && k.keeper && k.settings?.dlmmPro && ["ready", "running"].includes(k.status) ? proRow(k) : ""}
        ${k.keeper ? `<p class="small mute">Creator fees: on pump.fun, add this keeper wallet as your coin's fee recipient (pump.fun allows one change after launch). Fees then go into the pool automatically.</p>` : ""}
        ${(Array.isArray(k.old) ? k.old : []).filter((o: any) => o?.keeper).map((o: any) => `<p class="small mute">Earlier keeper wallet <a href="https://solscan.io/account/${esc(o.keeper)}" target="_blank" rel="noopener">${esc(short(o.keeper))}</a> · <a href="/me?wallet=${esc(o.keeper)}">positions</a> (stopped, everything was sent back; not run again)</p>`).join("")}`.trim();
      return `<div class="card" data-pool="${esc(k.pool)}"><div class="row"><b>Pool ${esc(short(k.pool))}</b><span class="tag ${k.status === "failed" ? "warn" : (v ? v.ok : k.status === "running") ? "ok" : ""}">${esc(v ? v.label : STATUS[k.status] || k.status)}</span></div>
        ${k.keeper ? `<p class="small">Keeper wallet <a href="https://solscan.io/account/${esc(k.keeper)}" target="_blank" rel="noopener">${esc(short(k.keeper))}</a> · <a href="/me?wallet=${esc(k.keeper)}">positions</a> · <a href="#" data-copy="${esc(k.keeper)}">copy</a></p>` : ""}
        ${k.note && (["failed", "withdrawing"].includes(k.status) || (k.status === "ready" && k.settings?.gradStart === true)) ? `<p class="small mute">${esc(k.note)}</p>` : ""}
        ${v?.crash ? `<p class="small mute">${esc(v.lastAction)} It stays out, and so does any SOL you send, until you press Withdraw and then Start again.</p>` : ""}
        ${k.keeper && ["ready", "running"].includes(k.status) ? sendRow(k, !goes) : ""}
        ${k.keeper && k.status === "withdrawn" && (atlas.sniper || atlas.dlmmPro || atlas.router) ? `<p class="small mute">To add ${[atlas.sniper && "the Sniper", atlas.dlmmPro && "DLMM Pro", atlas.router && !k.settings?.routerPools && "the Router's other pool (find this coin above first)"].filter(Boolean).join(" or ")}: tick it above under More keeper settings, then press Start again. You get a new keeper wallet for this pool.</p>` : ""}
        <div class="acts">${goes ? `<button class="btn primary" data-act="go" data-pool="${esc(k.pool)}">Start</button>` : ""}${k.keeper && k.status === "running" ? `<button class="btn" data-share="${esc(`${k.pool}:${k.keeper}`)}">Share my setup</button>` : ""}${k.keeper && k.status !== "withdrawn" ? `<button class="btn" data-act="withdraw" data-pool="${esc(k.pool)}">${k.status === "withdrawing" ? "Ask again to withdraw" : "Withdraw"}</button>` : k.keeper ? `<button class="btn" data-act="withdraw" data-pool="${esc(k.pool)}" title="Brings anything that arrived since, like pump.fun creator fees, to your wallet">Withdraw again</button>` : ""}
        ${k.keeper && ["withdrawn", "failed"].includes(k.status) ? `<button class="btn" data-act="resume" data-pool="${esc(k.pool)}">Start again</button>` : ""}
        ${!k.keeper && k.status === "failed" ? `<button class="btn primary" data-retry="${esc(k.pool)}">Sign again</button>` : ""}</div>
        ${more ? `<details class="more"><summary>More keeper settings</summary><div>${more}</div></details>` : ""}</div>`;
}

// the send row: SOL, plus tokens for a keeper whose deposit choice takes them. The boxes always start empty: never
// prefilled (not from the amounts signed at Start, not by the browser), so what's sent is only what's typed here.
function sendRow(k: any, main = true) {
  const s = k.settings || {}, m: Mix | null = (MIXES as string[]).includes(s.mix) ? s.mix : null;
  const p = esc(k.pool), tok = m === "token" || m === "both";
  return `<div class="dep"><label>${m === "token" ? "SOL for network fees" : "SOL (0.6+ to start)"} <input id="sol-${p}" type="number" min="0" step="0.01" inputmode="decimal" placeholder="${m === "token" ? "e.g. 0.1" : "e.g. 0.6"}" autocomplete="off" value=""></label>
    ${tok ? `<label>Tokens <input id="coin-${p}" type="number" min="0" step="any" inputmode="decimal" placeholder="0" autocomplete="off" value=""></label>` : ""}
    <button class="btn${main ? " primary" : ""}" data-dep="${p}">${tok ? "Send" : "Send SOL"}</button></div>
    <div class="dep-confirm"></div>`;
}

// The SOL-only wall on a keeper that's ready or running: its current setting and one button to change it. Changing it
// signs a "resume" carrying only this switch (free, moves nothing); Morph Guardian restarts the keeper between rounds
// and, turned on, the keeper does its own one-time switch-over at its next round.
function wallRow(k: any) {
  const on = k.settings?.solBelow === true, tok = k.settings?.mix === "token" && !on;
  return `<div class="row small" style="margin-top:10px"><span>${esc(SOL_WALL_LABEL)}: <b>${on ? "on" : "off"}</b></span>
    ${tok ? `<span class="mute">Needs SOL: this keeper runs tokens only.</span>` : `<button class="btn" type="button" data-wall="${esc(k.pool)}" data-on="${on ? "0" : "1"}">${on ? "Turn off" : "Turn on"}</button>`}</div>`;
}
async function setWall(pool: string, want: boolean) {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || !solWallReady) return;
  if (want && k.settings?.mix === "token") { toast(esc(SOL_WALL_NEEDS_SOL), "err"); return; }
  const ask = want
    ? `Turn on the ${SOL_WALL_LABEL}?\n\n${SOL_WALL_WHAT}\n\n${SOL_WALL_TRADEOFF}\n\nAt its next round the keeper switches over once: the coin in the pool comes out and stays in your keeper wallet, and the SOL goes back in as the wall. Your wallet signs a message (free, moves nothing).`
    : `Turn off the ${SOL_WALL_LABEL}?\n\nThe keeper goes back to its usual shape (your deposit choice) at its next re-morph. Coin the wall set aside in the keeper wallet is then handled like any other coin in it. Your wallet signs a message (free, moves nothing).`;
  if (!confirm(ask)) return;
  try {
    const { options, error } = cleanHostedOptions({ ...switchesOf(pool), solBelow: want });
    if (error) throw new Error(error);
    if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
    await signHosted({ provider: wallet.provider, owner: wallet.address, action: "resume", pool, options, at: Date.now() });
    k.settings = { ...k.settings, ...switchValues(options) }; // before the list is read again
    toast(want ? "SOL-only wall on. Your keeper switches over at its next round." : "SOL-only wall off. Your keeper goes back to its usual shape at its next re-morph.");
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

// The volatility shape on a keeper that's ready or running, changed the same way.
function volRow(k: any) {
  const on = k.settings?.volShape === true;
  return `<div class="row small" style="margin-top:10px"><span>${esc(VOL_SHAPE_LABEL)}: <b>${on ? "on" : "off"}</b></span>
    <button class="btn" type="button" data-vol="${esc(k.pool)}" data-on="${on ? "0" : "1"}">${on ? "Turn off" : "Turn on"}</button></div>`;
}
async function setVol(pool: string, want: boolean) {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || !volReady) return;
  if (!confirm(want
    ? `Turn on the ${VOL_SHAPE_LABEL}?\n\n${VOL_SHAPE_WHAT}\n\n${VOL_SHAPE_TRADEOFF}\n\nThe keeper moves to the new shape at its next re-morph, once that's worth its cost: that can take 6 hours or more. Your wallet signs a message (free, moves nothing).`
    : `Turn off the ${VOL_SHAPE_LABEL}?\n\nThe usual width comes back at its next re-morph. The split between the bands isn't put back: it evolves on from where it is. Your wallet signs a message (free, moves nothing).`)) return;
  try {
    const { options, error } = cleanHostedOptions({ ...switchesOf(pool), volShape: want });
    if (error) throw new Error(error);
    if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
    await signHosted({ provider: wallet.provider, owner: wallet.address, action: "resume", pool, options, at: Date.now() });
    k.settings = { ...k.settings, ...switchValues(options) }; // before the list is read again
    toast(want ? "Volatility shape on. Your keeper moves to it at its next re-morph, which can take 6 hours or more." : "Volatility shape off. The usual width comes back at the next re-morph.");
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

// what a hosted keeper was started with (genome, Router, deposit choice), from the site's public summary
// (wall: name the SOL-only wall here too; a ready or running keeper's card has its own row for it)
function settingsLine(s: any, wall = true) {
  if (!s || (!s.genome && s.router == null && !s.mix && !(wall && s.solBelow === true) && !(s.solBelow === true && s.calm) && !(wall && s.volShape === true) && !s.sniperWallet && !s.dlmmPro)) return "";
  const g = s.genome ? (s.genome.id ? `genome <a href="/genomes">${esc(short(s.genome.id.split(":")[0]))}</a> (Copy-Swarm)` : `genome \u201c${esc(s.genome.name || "from a file")}\u201d (file)`) : "";
  const r = s.router == null ? "" : `Multi-pool Router ${s.router ? "on" : "off"}${Array.isArray(s.routerPools) && s.routerPools.length ? ` (other pool ${s.routerPools.map((x: string) => esc(short(x))).join(", ")})` : ""}`;
  const m = (MIXES as string[]).includes(s.mix) ? `deposit ${MIX_NAME[s.mix as Mix]}` : "";
  const w = wall && s.solBelow === true ? "SOL-only wall on" : "", v = [s.solBelow === true && s.calm ? `${CALM_LABEL} on` : "", wall && s.volShape === true ? "Volatility shape on" : ""].filter(Boolean).join(" · ");
  const sn = s.sniperWallet ? `${SNIPER_LABEL} ${s.sniper === true ? "on" : "off"}` : "", dp = s.dlmmPro ? PRO_LABEL : "";
  return `<p class="small mute">Started with: ${[m, g, r, w, v, sn, dp].filter(Boolean).join(" · ")}</p>`;
}

// The Sniper on a keeper whose wallet was made with it: its setting and one button to change it (a signed "resume"
// carrying only this switch; free, moves nothing). Turned off, the keeper cancels its open orders back into the wallet.
function sniperRow(k: any) {
  const on = k.settings?.sniper === true;
  return `<div class="row small" style="margin-top:10px"><span>${esc(SNIPER_LABEL)}: <b>${on ? "on" : "off"}</b></span>
    <button class="btn" type="button" data-sniper="${esc(k.pool)}" data-on="${on ? "0" : "1"}">${on ? "Turn off" : "Turn on"}</button></div>`;
}
async function setSniper(pool: string, want: boolean) {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || !atlas.sniper) return;
  const ask = want ? `Turn on the ${SNIPER_LABEL}?\n\n${SNIPER_WHAT}\n\nYour wallet signs a message (free, moves nothing).`
    : `Turn off the ${SNIPER_LABEL}?\n\nAt its next round the keeper cancels the Sniper's open orders; what was in them comes back into your keeper wallet. Your wallet signs a message (free, moves nothing).`;
  if (!confirm(ask)) return;
  try {
    const { options, error } = cleanHostedOptions({ ...switchesOf(pool), sniper: want });
    if (error) throw new Error(error);
    if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
    await signHosted({ provider: wallet.provider, owner: wallet.address, action: "resume", pool, options, at: Date.now() });
    k.settings = { ...k.settings, ...switchValues(options) }; // before the list is read again
    toast(want ? "Sniper on from the keeper's next round." : "Sniper off: its orders are cancelled at the keeper's next round.");
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}
// DLMM Pro on a keeper whose wallet was made with it: open (up to the amounts typed, from the keeper wallet) or close.
function proRow(k: any) {
  const p = esc(k.pool), s = k.settings || {};
  const last = s.dlmmProClose ? "close asked for" : s.dlmmProOpen ? `open asked for (up to ${esc(plain(Number(s.dlmmProOpen.sol) || 0))} SOL + ${esc(plain(Number(s.dlmmProOpen.coin) || 0))} coins)` : "";
  return `<div class="small" style="margin-top:10px"><span>${esc(PRO_LABEL)} pool <a href="https://solscan.io/account/${esc(s.dlmmPro)}" target="_blank" rel="noopener">${esc(short(String(s.dlmmPro)))}</a>${last ? ` · <span class="mute">${last}</span>` : ""}</span>
    <div class="dep"><label>SOL <input id="pro-sol-${p}" type="number" min="0" step="0.01" inputmode="decimal" placeholder="0" autocomplete="off" value=""></label>
    <label>Tokens <input id="pro-coin-${p}" type="number" min="0" step="any" inputmode="decimal" placeholder="0" autocomplete="off" value=""></label>
    <button class="btn" type="button" data-pro-open="${p}">Open on DLMM Pro</button> <button class="btn" type="button" data-pro-close="${p}">Close DLMM Pro position</button></div></div>`;
}
async function proAsk(pool: string, kind: "open" | "close") {
  const k = keepers.find((x) => x.pool === pool); if (!k?.keeper || !wallet || !atlas.dlmmPro) return;
  try {
    let opts: any;
    if (kind === "open") {
      const sol = parseAmount((document.getElementById(`pro-sol-${pool}`) as HTMLInputElement | null)?.value || "", { maxDecimals: 9, what: "SOL" });
      const coin = parseAmount((document.getElementById(`pro-coin-${pool}`) as HTMLInputElement | null)?.value || "", { what: "token" });
      if (sol.error || coin.error) { toast(esc(sol.error || coin.error)); return; }
      const solN = sol.value, coinN = coin.value;
      if (!(solN > 0) && !(coinN > 0)) { toast("Type how much SOL and/or tokens to put in from the keeper wallet."); return; }
      if (!confirm(`Open a DLMM Pro position with up to ${plain(solN)} SOL and ${plain(coinN)} tokens from your keeper wallet?\n\nIt is opened in one transaction at the keeper's next round. If your Morph shape doesn't fit in one transaction, nothing is sent and the SOL and tokens stay in your keeper wallet. Your wallet signs a message (free, moves nothing).`)) return;
      opts = { dlmmProOpen: { sol: solN, coin: coinN } };
    } else {
      if (!confirm("Close the DLMM Pro position? Its fees and liquidity come back into your keeper wallet at the keeper's next round. Your wallet signs a message (free, moves nothing).")) return;
      opts = { dlmmProClose: true };
    }
    const { options, error } = cleanHostedOptions({ ...switchesOf(pool), ...opts });
    if (error) throw new Error(error);
    if (walletMoved(wallet.provider, wallet.address)) throw new Error("Your wallet is on another account than the one shown. Press Connect wallet, check the address, and try again.");
    await signHosted({ provider: wallet.provider, owner: wallet.address, action: "resume", pool, options, at: Date.now() });
    k.settings = { ...k.settings, ...switchValues(options) }; // before the list is read again
    toast(kind === "open" ? "DLMM Pro open asked for: done at the keeper's next round." : "DLMM Pro close asked for: done at the keeper's next round.");
    refresh();
  } catch (e: any) { toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err"); }
}

// ---- options for the next start: a genome to start from, and the opt-in Multi-pool Router ----
{
  const box = $("hopts") as unknown as HTMLElement;
  box.innerHTML = `<details class="more" id="h-more" hidden><summary>More keeper settings</summary><div><div id="h-deposit"></div><div id="h-genome"></div>${routerCheckbox("h-router", `<span id="h-router-note">${esc(ROUTER_NOT_YET_NOTE)}</span>`)}
    <label class="gopt" id="h-solwall-l" style="display:none"><input type="checkbox" id="h-solwall"> <span>${esc(SOL_WALL_LABEL)} <span class="mute">(off unless you tick it)</span><small>${esc(SOL_WALL_WHAT)} ${esc(SOL_WALL_TRADEOFF)} <a href="/docs#sol-wall">How it works</a></small><small id="h-solwall-mix" style="color:var(--bad);display:none">${esc(SOL_WALL_NEEDS_SOL)}</small></span></label>
    <label class="gopt" id="h-vol-l" style="display:none"><input type="checkbox" id="h-vol"> <span>${esc(VOL_SHAPE_LABEL)} <span class="mute">(off unless you tick it)</span><small>${esc(VOL_SHAPE_WHAT)} ${esc(VOL_SHAPE_TRADEOFF)} <a href="/docs#vol-shape">How it works</a></small></span></label>
    <label class="gopt" id="h-sniper-l" style="display:none"><input type="checkbox" id="h-sniper"> <span>${esc(SNIPER_LABEL)} <span class="mute">(off unless you tick it; only when your keeper wallet is made)</span><small>${esc(SNIPER_WHAT)} <a href="/docs#hosted-atlas">How it works</a></small></span></label>
    <label class="gopt" id="h-pro-l" style="display:none"><input type="checkbox" id="h-pro"> <span>${esc(PRO_LABEL)} <span class="mute">(off unless you tick it; only when your keeper wallet is made)</span><small>${esc(PRO_WHAT)} <a href="/docs#hosted-atlas">How it works</a></small>
      <small id="h-pro-pool-l" style="display:none">DLMM Pro pool address <input id="h-pro-pool" type="text" autocomplete="off" spellcheck="false" placeholder="the coin's DLMM Pro pool"></small></span></label>
    <p class="small mute" style="margin:6px 0 0">These go with your next Start (or Start again). Hosted keepers: newborn agents inherit from similar coins' genomes. The Router box shows your keeper's current setting; it only changes if you change it.<span id="h-solwall-note" style="display:none"> A running keeper's SOL-only wall is switched on its own card below.</span> A keeper you Start again keeps the switches it had; its card shows them.</p></div></details>`;
  // a link that brings its own choices (/app, a genome) shows them opened
  if ((urlMix && urlMix !== "sol") || urlDep || QS.get("genome")) (document.getElementById("h-more") as HTMLDetailsElement).open = true;
  routerBox()?.addEventListener("change", () => { routerTouched = true; });
  wallBox()?.addEventListener("change", () => { wallTouched = true; wallUI(); });
  volBox()?.addEventListener("change", () => { volTouched = true; });
  proBox()?.addEventListener("change", proUI);
  // the keeper runs one of them at a time
  sniperBox()?.addEventListener("change", () => { if (sniperBox()?.checked && proBox()) { proBox()!.checked = false; proUI(); } });
  proBox()?.addEventListener("change", () => { if (proBox()?.checked && sniperBox()) sniperBox()!.checked = false; });
  picker = genomePicker(document.getElementById("h-genome")!, {
    initial: QS.get("copy") || QS.get("genome"),
    onChange: (c) => { hostedGenome = c; },
    note: "Your hosted keeper starts its Swarm from this genome and keeps evolving it on your pool. It's part of the message your wallet signs.",
  });
}

$("findbtn").addEventListener("click", find);
$("coin").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter") find(); });
$("mine").addEventListener("click", (e: Event) => {
  const t = e.target as HTMLElement;
  const cp = t.closest("a[data-copy]") as HTMLAnchorElement | null;
  if (cp) { e.preventDefault(); navigator.clipboard?.writeText(cp.dataset.copy!).then(() => toast("Keeper wallet copied."), () => toast(esc(cp.dataset.copy!))); return; }
  const sh = t.closest("button[data-share]") as HTMLButtonElement | null;
  if (sh) { const link = location.origin + copyLink(sh.dataset.share!); navigator.clipboard?.writeText(link).then(() => toast("Link copied. Anyone who opens it can start a keeper with your setup."), () => toast(esc(link))); return; }
  const d = t.closest("button[data-dep]") as HTMLButtonElement | null; if (d) { flow(deposit)(d.dataset.dep!); return; }
  const cf = t.closest("button[data-confirm]") as HTMLButtonElement | null; if (cf) { cf.disabled = true; flow(confirmDeposit)(cf.dataset.confirm!); return; }
  const cn = t.closest("button[data-cancel]") as HTMLButtonElement | null; if (cn) { cancelDeposit(cn.dataset.cancel!); return; }
  const a = t.closest("button[data-act]") as HTMLButtonElement | null; if (a) { flow(act)(a.dataset.act as any, a.dataset.pool!); return; }
  const w = t.closest("button[data-wall]") as HTMLButtonElement | null; if (w) { flow(setWall)(w.dataset.wall!, w.dataset.on === "1"); return; }
  const vo = t.closest("button[data-vol]") as HTMLButtonElement | null; if (vo) { flow(setVol)(vo.dataset.vol!, vo.dataset.on === "1"); return; }
  const sn = t.closest("button[data-sniper]") as HTMLButtonElement | null; if (sn) { flow(setSniper)(sn.dataset.sniper!, sn.dataset.on === "1"); return; }
  const po = t.closest("button[data-pro-open]") as HTMLButtonElement | null; if (po) { flow(proAsk)(po.dataset.proOpen!, "open"); return; }
  const pc = t.closest("button[data-pro-close]") as HTMLButtonElement | null; if (pc) { flow(proAsk)(pc.dataset.proClose!, "close"); return; }
  const r = t.closest("button[data-retry]") as HTMLButtonElement | null;
  if (r) { const pool = r.dataset.retry!; flow(sign)("enroll", pool).then((j: any) => watchSetup(pool, j?.keeper, j?.note))
    .catch((e: any) => toast(isRejection(e) ? "Cancelled in your wallet. Nothing changed." : esc(e.message), "err")); }
});
// back/forward can bring the page back as it was left: start the amount boxes empty again, with no confirm open
window.addEventListener("pageshow", (e: PageTransitionEvent) => {
  if (!e.persisted) return;
  for (const pool of [...confirmFor.keys()]) cancelDeposit(pool);
  for (const el of document.querySelectorAll<HTMLInputElement>("#mine .dep input")) el.value = "";
});
// typing again clears an old message under the amounts (not a confirm: the boxes are locked while one is open)
$("mine").addEventListener("input", (e: Event) => {
  const id = (e.target as HTMLElement).id || "", pool = id.replace(/^(sol|coin)-/, "");
  if (pool !== id && !confirmFor.has(pool)) cardMsg(pool, null);
});
(async () => {
  if (QS.get("copy")) return copyIn();
  const q = QS.get("coin") || QS.get("mint"); if (q) { $("coin").value = q; find(); }
})();
