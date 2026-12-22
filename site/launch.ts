import { walletButton, flow, b64ToBytes, signEachInOrder, relayOne, freshenTx, siteBlockhash, canWalletSend, walletSendOne } from "./wallet";
import { launches, nextSteps, nextWait, pickPool, rememberLaunch, isAddr } from "./launch-next.mjs";
import { gradSteps, startConfirm, shareConfirm } from "./launch-grad.mjs";
import { signHosted, listKeepers, keeperFor, waitForKeeper, sendDeposit, keeperFunds, startOptions, hostedErrorText, parseAmount, depositReview, retryWarning } from "./hosted-flow.mjs";
import { cleanHostedOptions } from "../netlify/lib/hosted.mjs";
import { checkPoolTx, checkShareTx, cleanPct } from "../netlify/lib/gradcheck.mjs";
// Launch flow (pump.fun or Raydium LaunchLab): metadata + unsigned tx(s) from our server,
// signatures from the new mint key and the user's wallet.
declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (html: string, cls = "") => { $("log").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`); };
let wallet: any = null, me = "";
let imageData = "";
const SOL = "So11111111111111111111111111111111111111112";
let nextMint = "", nextPools: string[] = [], nextBig = "", nextRun = 0, nextTimer: any = 0;
const venue = (): "pump" | "launchlab" | "stonkfun" => { const v = (document.querySelector('input[name="venue"]:checked') as any)?.value; return v === "launchlab" || v === "stonkfun" ? v : "pump"; };
const VENUE = { pump: { label: "pump.fun", api: "/api/pump-create", page: (m: string) => `https://pump.fun/coin/${m}` }, launchlab: { label: "Raydium LaunchLab", api: "/api/launchlab-create", page: (m: string) => `https://raydium.io/launchpad/token/?mint=${m}` }, stonkfun: { label: "StonkFun", api: "/api/launchlab-create", page: (m: string) => `https://solscan.io/token/${m}` } } as const;

const walletBtn = walletButton($("wallet"), (c) => { wallet = c?.provider ?? null; me = c?.address ?? ""; showNext(); if (G.mint) showGrad(); });
async function connect() { return (await walletBtn.connect()) ? wallet : null; }


async function launch(e: Event) {
  e.preventDefault();
  $("log").innerHTML = "";
  const name = $("name").value.trim(), symbol = $("symbol").value.trim();
  if (!name || !symbol) return log("Add a name and a ticker.", "err");
  if (!imageData) return log("Choose an image for the coin.", "err");
  if (!wallet && !(await connect())) return;
  const devBuy = Number($("devbuy").value) || 0;
  const v = VENUE[venue()];
  const ok = confirm(`Launch ${name} ($${symbol.toUpperCase()}) on ${v.label}${devBuy > 0 ? ` with a first buy of ${devBuy} SOL` : ""}? Your wallet will ask you to approve it.`);
  if (!ok) return;
  const btn = $("go"); btn.disabled = true;
  try {
    const mintKp = solanaWeb3.Keypair.generate();
    log("Saving the image and details…");
    const r = await fetch(v.api, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        publicKey: me, mint: mintKp.publicKey.toBase58(),
        name, symbol, description: $("desc").value, twitter: $("twitter").value, telegram: $("telegram").value,
        website: $("website").value, image: imageData, devBuySol: devBuy,
        platform: venue() === "stonkfun" ? "stonkfun" : undefined, quote: venue() === "stonkfun" ? $("quote").value : undefined,
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "could not build the launch");
    const txs = (j.txs || [j.tx]).map((t: string) => solanaWeb3.VersionedTransaction.deserialize(b64ToBytes(t)));
    log("Waiting for your wallet…");
    if (!txs.length) throw new Error("the server sent no transactions to sign");
    // The wallet signs first (Phantom flags transactions that arrive already signed), then the new coin's key.
    // One approval per transaction, each after the one before has confirmed: a later one (a first buy) spends what the
    // create makes, and signed together the wallet couldn't test-run it ("This dApp could be malicious").
    const sigs = await signEachInOrder({
      provider: wallet, txs, keys: [mintKp], owner: me,
      freshen: (t: any) => freshenTx(t, siteBlockhash),
      send: (t: any) => { log("Sending…"); return relayOne(t); },
      onStep: (i: number) => { if (txs.length > 1) log(`Approve ${i + 1} of ${txs.length} in your wallet…`); },
    }).catch((e: any) => {
      if (e?.sigs?.length) launched(j.mint, symbol.toUpperCase());
      if (e?.sigs?.length) log(`Your coin was created: <code>${esc(j.mint)}</code> (<a href="${v.page(esc(j.mint))}" target="_blank" rel="noopener">see it on ${v.label}</a>). Don't press Launch again: that would make a second coin.`, "ok");
      throw Object.assign(new Error(e?.sigs?.length ? `${e?.message ?? e} (${e.sigs.length} of ${txs.length} went through)` : String(e?.message ?? e)), { code: e?.code });
    });
    const lastSig = sigs[sigs.length - 1] || "";
    const mint = esc(j.mint);
    log(`Launched. <a href="${v.page(mint)}" target="_blank" rel="noopener">See it on ${v.label}</a> · <a href="https://solscan.io/tx/${esc(lastSig)}" target="_blank" rel="noopener">transaction</a>`, "ok");
    log(`Coin address: <code>${mint}</code>. Your next steps are below.`);
    launched(j.mint, symbol.toUpperCase());
  } catch (err: any) {
    log(esc(err?.message ?? err), "err");
  } finally { btn.disabled = false; }
}

// What the wallet's last launched coin still needs (site/launch-next.mjs), read again while the tab is open.
const post = (u: string, b: any) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const store = () => { try { return localStorage; } catch { return null; } }; // null: site storage is blocked
let justLaunched: any = null; // shown even when it couldn't be stored
function launched(mint: string, symbol: string) {
  justLaunched = { mint, owner: me, symbol };
  $("gradcoin").value = mint; showGrad(mint);
  rememberLaunch(store(), justLaunched);
  showNext();
}
async function positionsIn(pool: string) {
  const j = await fetch(`/api/positions?pool=${pool}&owner=${me}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  return { pool, positions: Array.isArray(j?.positions) ? j.positions.length : null };
}
async function showNext(tries = 0) {
  const run = ++nextRun;
  clearTimeout(nextTimer);
  const c = justLaunched?.owner === me ? justLaunched : launches(store()).find((x: any) => x.owner === me);
  if (!me || !c) { $("next").hidden = true; return; }
  if (nextMint !== c.mint) { nextMint = c.mint; nextPools = []; nextBig = ""; $("nextcoin").textContent = c.symbol || c.mint; drawNext({ mint: c.mint, loading: true }); }
  $("next").hidden = false;
  // the coin's standard Morph pool (1% fee, bin step 100) as /app opens it, and its biggest one on Meteora, which /app uses when there is one
  const [std, big] = await Promise.all([
    post("/api/create-pool", { user: me, mintX: c.mint, mintY: SOL, binStep: 100, feeBps: 100, price: 1e-9, check: true }),
    nextBig ? { pool: nextBig } : fetch(`/api/hosted?find=${c.mint}`).then((r) => (r.ok ? r.json() : r.status === 404 ? {} : null)).catch(() => null),
  ]);
  // every pool seen so far is read again: one bad lookup must not hide the pool that holds the liquidity
  const found = [...new Set([std?.exists && std.pool, big?.pool, ...(nextMint === c.mint ? nextPools : [])].filter(Boolean))] as string[];
  const at = pickPool({ pools: await Promise.all(found.map(positionsIn)), unread: !std || !big });
  const lock = at.pool ? await post("/api/lock", { action: "ready", pool: at.pool }) : null;
  if (run !== nextRun) return; // another wallet, or a newer read
  nextPools = found; nextBig = big?.pool || "";
  drawNext({ mint: c.mint, ...at, lock });
  const again = (): void => { nextTimer = setTimeout(() => (document.hidden ? again() : showNext(tries + 1)), nextWait(tries)); };
  again();
}
// ---------- set up for graduation (site/launch-grad.mjs) ----------
const G: any = { mint: "", run: 0, busy: false, grad: null, pool: null, keeper: null, funds: null, timer: 0 };
async function readGrad(mint: string) {
  const grad = await fetch(`/api/grad?mint=${mint}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const std = me && grad ? await post("/api/create-pool", { user: me, mintX: mint, mintY: SOL, binStep: 100, feeBps: 100, price: 1e-9, check: true }) : null;
  // an unread pool or keeper list is never "none": the whole read counts as failed
  if (!grad || (me && !std)) return null;
  const pool = std?.exists ? std.pool : null;
  const list = me && pool ? await listKeepers(me).catch(() => null) : [];
  if (!list) return null;
  const keeper: any = pool ? keeperFor(list, pool) : null;
  return { grad, pool, keeper, funds: keeper?.keeper ? await keeperFunds(keeper).catch(() => null) : null };
}
async function showGrad(mint = G.mint) {
  const run = ++G.run; clearTimeout(G.timer);
  if (G.me !== me) { Object.assign(G, { me, keeper: null, funds: null }); if (G.grad && mint === G.mint) { $("gradsteps").innerHTML = ""; $("gradmore").hidden = true; G.html = ""; $("gradnote").textContent = "Checking…"; } }
  if (mint !== G.mint) { Object.assign(G, { mint, grad: null, pool: null, keeper: null, funds: null }); $("gradsteps").innerHTML = ""; $("gradmore").hidden = true; $("gradlog").innerHTML = ""; $("gradnote").textContent = "Checking…"; }
  const r = await readGrad(mint);
  if (run !== G.run) return;
  if (r) Object.assign(G, r);
  if (!G.busy) drawGrad();
  const again = (): void => { G.timer = setTimeout(() => (document.hidden || G.busy ? again() : showGrad()), 30_000); };
  again();
}
function drawGrad() {
  const s = gradSteps({ grad: G.grad, pool: G.pool, keeper: G.keeper, funds: G.funds, me });
  $("gradnote").textContent = s.note && s.steps.length === 0 ? s.note : me ? s.note : "Connect your wallet to start.";
  const row = (x: any) => `<li><b>${x.done ? "✓ " : ""}${esc(x.title)}</b><br>${esc(x.text)}${x.open && me ? `<br>${x.id === "deposit" ? '<input id="gradsol" type="number" min="0" step="0.01" inputmode="decimal" placeholder="SOL, e.g. 1" autocomplete="off" style="max-width:160px"> ' : x.id === "fees" ? '<input id="gradpct" type="number" min="1" max="100" step="1" inputmode="numeric" placeholder="% of fees" autocomplete="off" style="max-width:160px"> ' : ""}<button class="btn${x.id === "fees" ? "" : " primary"}" type="button" data-grad="${x.id}">${esc(x.action)}</button>` : ""}</li>`;
  const html = s.steps.map(row).join(""), more = s.fees && me ? row(s.fees).replace(/^<li>|<\/li>$/g, "") : "", all = html + more;
  if (all === G.html) return; // (what's being typed stays)
  G.html = all; $("gradsteps").innerHTML = html; $("gradfees").innerHTML = more; $("gradmore").hidden = !more;
}
const gradSay = (t: string, cls = "") => { $("gradlog").innerHTML = `<div class="${cls}">${esc(t)}</div>`; };
/** One transaction, signed by the wallet and seen on chain before the next step. */
async function sendOne(tx: any, w: any, from: string) {
  if (canWalletSend(w, from, [tx])) return walletSendOne(w, tx, () => gradSay("Confirming…"));
  const signed = await w.signTransaction(tx); gradSay("Sending…");
  return relayOne(signed);
}
async function gradDo(id: string) {
  if (G.busy || !wallet) return;
  const w = wallet, from = me, mint = G.mint, tx0 = (b: string) => solanaWeb3.Transaction.from(b64ToBytes(b));
  const same = () => { if (me !== from || G.mint !== mint) throw new Error("The wallet or coin changed. Nothing was sent. Press the button again."); };
  G.busy = true; document.querySelectorAll("[data-grad]").forEach((b: any) => (b.disabled = true));
  try {
    if (id === "setup") {
      if (!G.pool) {
      const now = await fetch(`/api/grad?mint=${mint}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!(now?.price > 0)) throw new Error("Couldn't read the coin's price on its curve. Nothing was sent. Try again in a moment.");
      const r = await fetch("/api/create-pool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: from, mintX: mint, mintY: SOL, binStep: 100, feeBps: 100, price: now.price }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "could not build the pool");
      if (!j.exists) { const tx = tx0(j.tx); checkPoolTx(tx, { owner: from, mint }); same(); gradSay("Approve the new pool in your wallet…"); await sendOne(tx, w, from); }
        if (me !== from || G.mint !== mint) throw new Error("The coin's pool is open, but the wallet or coin changed. Press Set up again to finish.");
        G.pool = j.pool;
      }
      const options = startOptions({ mix: "sol", gradStart: true });
      same(); gradSay("Sign the message in your wallet (free, moves nothing)…");
      await signHosted({ provider: w, owner: from, action: "enroll", pool: G.pool, options });
      gradSay("Making your keeper wallet (about a minute)…");
      await waitForKeeper({ owner: from, pool: G.pool });
      gradSay("Your keeper wallet is ready. Send the SOL next.", "ok");
    } else if (id === "deposit") {
      const a = parseAmount($("gradsol").value); if (a.error) throw new Error(a.error);
      const balance = await fetch(`/api/balance?owner=${from}&mint=${mint}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const rv = depositReview({ sol: a.value, keeper: G.keeper.keeper, mix: "sol", status: "ready", balance }); if (!rv.ok) throw new Error(rv.error!);
      const warn = retryWarning(G.keeper.keeper, await keeperFunds(G.keeper).catch(() => null));
      if (!confirm([rv.text, ...rv.warns, warn, "It waits there until you press Start, after the coin graduates. Withdraw it any time on Run it here."].filter(Boolean).join("\n\n"))) return gradSay("");
      same(); gradSay("Approve the deposit in your wallet…");
      await sendDeposit({ provider: w, owner: from, pool: G.pool, sol: a.value, Transaction: solanaWeb3.Transaction, canWalletSend, walletSendOne, expect: { keeper: G.keeper.keeper, exact: true } });
      gradSay("Sent. Press Start once your coin graduates.", "ok");
    } else if (id === "start") {
      if (!confirm(startConfirm())) return gradSay("");
      const s = G.keeper.settings || {}, { options, error } = cleanHostedOptions({ gradGo: true, ...(typeof s.solBelow === "boolean" ? { solBelow: s.solBelow } : {}), ...(typeof s.volShape === "boolean" ? { volShape: s.volShape } : {}) });
      if (error) throw new Error(error);
      same(); gradSay("Sign the message in your wallet (free, moves nothing)…");
      await signHosted({ provider: w, owner: from, action: "resume", pool: G.pool, options });
      gradSay("Starting. Your keeper goes in once the price holds still for about 2 minutes.", "ok");
    } else if (id === "fees") {
      const pct = cleanPct($("gradpct").value); if (!pct) throw new Error("Type a whole number from 1 to 100.");
      const keeper = G.keeper.keeper;
      if (!confirm(shareConfirm(pct, keeper))) return gradSay("");
      const r = await fetch("/api/grad", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: from, pool: G.pool, pct }) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || "could not build the fee setup");
      if (j.keeper !== keeper) throw new Error("The keeper wallet isn't the one you confirmed. Nothing was sent.");
      const tx = tx0(j.tx); checkShareTx(tx, { owner: from, mint, keeper, pct }); same();
      gradSay("Approve the fee setup in your wallet…"); await sendOne(tx, w, from);
      gradSay(`${pct}% of the coin's creator fees now goes to your keeper wallet.`, "ok");
    }
  } catch (e: any) { gradSay(hostedErrorText(e), "err"); }
  finally { G.busy = false; G.html = ""; await showGrad(); }
}
function drawNext(s: any) {
  $("nextsteps").innerHTML = nextSteps(s).map((x: any) => `<li><b>${x.done ? "✓ " : ""}${esc(x.title)}</b><br>${esc(x.text)}${x.open ? `<br><a class="btn" href="${esc(x.href)}">${esc(x.action)}</a>` : ""}</li>`).join("");
}

{
  // (preventDefault runs before the first await, so the form never submits itself)
  $("f").addEventListener("submit", flow(launch));
  const sync = () => { const v = VENUE[venue()]; $("go").textContent = `Launch on ${v.label}`; $("venuenote").textContent = venue() === "launchlab" ? "Built with Raydium's own SDK. The coin trades on a SOL curve, then graduates into a Raydium pool with creator fees paid in SOL." : venue() === "stonkfun" ? "Launched on StonkFun's platform, which runs on Raydium LaunchLab. The coin trades on a SOL curve and graduates into a Raydium pool. Pairing with tokenized stocks like SPYx is coming next." : "Built through PumpPortal. The coin trades on pump.fun's curve, then moves to PumpSwap."; $("quoterow").hidden = venue() !== "stonkfun"; };
  document.querySelectorAll('input[name="venue"]').forEach((el) => el.addEventListener("change", sync));
  $("gradgo").addEventListener("click", flow(async () => { const m = $("gradcoin").value.trim(); if (!isAddr(m)) { $("gradnote").textContent = "That isn't a coin address."; return; } if (!wallet && !(await connect())) return; await showGrad(m); }));
  $("grad").addEventListener("click", (e: any) => { const b = e.target.closest?.("[data-grad]"); if (b) gradDo(b.dataset.grad); });
  const coinQ = new URLSearchParams(location.search).get("coin"); if (isAddr(coinQ)) { $("gradcoin").value = coinQ; showGrad(coinQ!); }
  const q = new URLSearchParams(location.search).get("venue"); if (q === "launchlab") ($("v-ll") as any).checked = true; if (q === "stonkfun") ($("v-sf") as any).checked = true;
  sync();
  $("img").addEventListener("change", () => {
    const f: File | undefined = $("img").files[0];
    if (!f) return;
    if (f.size > 4_000_000) { $("imgnote").textContent = "That image is over 4 MB. Choose a smaller one."; imageData = ""; return; }
    const rd = new FileReader();
    rd.onload = () => { imageData = String(rd.result); $("preview").src = imageData; $("imgnote").textContent = f.name; };
    rd.readAsDataURL(f);
  });
}
