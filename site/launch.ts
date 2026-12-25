import { walletButton, flow, b64ToBytes, bytesToB64, waitConfirmed, signEachInOrder, walletMoved, relayOne, freshenTx, siteBlockhash, canWalletSend, walletSendOne } from "./wallet";
import { launches, nextSteps, nextWait, pickPool, rememberLaunch, isAddr } from "./launch-next.mjs";
import { gradSteps, startConfirm, shareConfirm } from "./launch-grad.mjs";
import { signHosted, listKeepers, keeperFor, waitForKeeper, sendDeposit, keeperFunds, startOptions, hostedErrorText, parseAmount, depositReview, retryWarning } from "./hosted-flow.mjs";
import { cleanHostedOptions } from "../netlify/lib/hosted.mjs";
import { cleanTerms, facts, FIXED, GRAD_LINE, LOCK_POOL, LOOKUP_TABLE, LOW_LINE, paysLock, raisedFor, TERMS } from "../netlify/lib/morphterms.mjs";
import { checkPoolTx, checkShareTx, cleanPct } from "../netlify/lib/gradcheck.mjs";
// Launch flow (pump.fun or Raydium LaunchLab): metadata + unsigned tx(s) from our server,
// signatures from the new mint key and the user's wallet.
declare const solanaWeb3: any;
declare const __PAD_OPEN__: boolean; // site/build.ts: whether this page offers our own launchpad (Morph Liquidity)
declare const __PAD_TEST__: { key: string; minRaise: number } | null; // the private test page (netlify/lib/morphtest.mjs), or null
const TEST = __PAD_TEST__, COIN_PAGE = TEST ? `/${TEST.key}-coin.html` : "/pad", asTest = TEST ? { t: TEST.key } : {}, getsLock = (t: any) => !!TEST || paysLock(t);
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (html: string, cls = "") => { $("log").insertAdjacentHTML("beforeend", `<div class="${cls}">${html}</div>`); };
let wallet: any = null, me = "";
let imageData = "", bannerData = "";
/** The banner, cut to 3:1 and made small enough to send. */
async function fitBanner(f: File) {
  const im = await createImageBitmap(f), c = document.createElement("canvas"), w = Math.min(im.width, im.height * 3), h = w / 3;
  c.width = 1500; c.height = 500;
  c.getContext("2d")!.drawImage(im, (im.width - w) / 2, (im.height - h) / 2, w, h, 0, 0, 1500, 500);
  for (const q of [0.88, 0.75, 0.6, 0.4]) { const d = c.toDataURL("image/jpeg", q); if (d.length < 640_000) return d; }
  throw new Error("too big");
}
const SOL = "So11111111111111111111111111111111111111112";
let nextMint = "", nextPools: string[] = [], nextBig = "", nextRun = 0, nextTimer: any = 0;
const venue = (): "morph" | "pump" | "launchlab" | "stonkfun" => { const v = (document.querySelector('input[name="venue"]:checked') as any)?.value; return v === "morph" || v === "launchlab" || v === "stonkfun" ? v : "pump"; };
let launching = false, picked = false, sync = () => {}; // sync: the page's words and button follow the chosen launchpad
let padOpen = false; // Morph Liquidity (our own launchpad) takes launches right now
const VENUE = { morph: { label: __PAD_OPEN__ ? "Morph Liquidity" : "", api: "", page: (_: string) => "" }, pump: { label: "pump.fun", api: "/api/pump-create", page: (m: string) => `https://pump.fun/coin/${m}` }, launchlab: { label: "Raydium LaunchLab", api: "/api/launchlab-create", page: (m: string) => `https://raydium.io/launchpad/token/?mint=${m}` }, stonkfun: { label: "StonkFun", api: "/api/launchlab-create", page: (m: string) => `https://solscan.io/token/${m}` } } as const;

const walletBtn = walletButton($("wallet"), (c) => { wallet = c?.provider ?? null; me = c?.address ?? ""; showNext(); if (G.mint) showGrad(); });
async function connect() { return (await walletBtn.connect()) ? wallet : null; }


/** Solana turned a transaction away because it was signed too late: it can't land any more. */
const inWords = (e: any) => { const m = String(e?.message ?? e); return /approval took too long and the transaction expired|blockhash not found|block height exceeded/i.test(m) ? "The approval took too long and the transaction expired. Nothing was sent. Press Launch again." : m; };
async function launch(e: Event) {
  e.preventDefault();
  $("log").innerHTML = "";
  const name = $("name").value.trim(), symbol = $("symbol").value.trim();
  if (!name || !symbol) return log("Add a name and a ticker.", "err");
  if (!imageData) return log("Choose an image for the coin.", "err");
  if (!wallet && !(await connect())) return;
  const devBuy = Number($("devbuy").value) || 0;
  if (__PAD_OPEN__ && venue() === "morph") return launchMorph(name, symbol, devBuy);
  const v = VENUE[venue()];
  const ok = confirm(`Launch ${name} ($${symbol.toUpperCase()}) on ${v.label}${devBuy > 0 ? ` with a first buy of ${devBuy} SOL` : ""}? Your wallet will ask you to approve it.`);
  if (!ok) return;
  launching = true; sync();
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
      throw Object.assign(new Error(e?.sigs?.length ? `${e?.message ?? e} (${e.sigs.length} of ${txs.length} went through)` : inWords(e)), { code: e?.code });
    });
    const lastSig = sigs[sigs.length - 1] || "";
    const mint = esc(j.mint);
    log(`Launched. <a href="${v.page(mint)}" target="_blank" rel="noopener">See it on ${v.label}</a> · <a href="https://solscan.io/tx/${esc(lastSig)}" target="_blank" rel="noopener">transaction</a>`, "ok");
    log(`Coin address: <code>${mint}</code>. Your next steps are below.`);
    launched(j.mint, symbol.toUpperCase());
  } catch (err: any) {
    log(esc(err?.message ?? err), "err");
  } finally { launching = false; sync(); }
}

// ---------- Morph Liquidity: our own launchpad ----------
const api = async (b: any) => { const r = await fetch("/api/morph-launch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, ...asTest }) }), j = await r.json().catch(() => null); if (!r.ok || !j) throw new Error(j?.error || "The server didn't answer. Check your wallet on Solscan before you launch again."); return j; };
const FIELDS = Object.keys(TERMS) as (keyof typeof TERMS)[], isPct = (k: string) => k.endsWith("Bps");
const num = (v: number, d = 2) => v.toLocaleString("en-US", { maximumFractionDigits: d });
/** The numbers in Customize launch, checked, with what's wrong written under each. */
function chosen() {
  const raw = Object.fromEntries(FIELDS.map((k) => { const v = $(`t-${k}`).value.trim(); return [k, v === "" ? NaN : isPct(k) ? Number(v) * 100 : Number(v)]; }));
  const c = cleanTerms(raw, TEST?.minRaise) as { terms: typeof TERMS; errors: Record<string, string> };
  for (const k of FIELDS) $(`e-${k}`).textContent = c.errors[k] || "";
  return { ...c, ok: !Object.keys(c.errors).length };
}
function means() {
  const { terms: t, ok } = chosen(), need = raisedFor(t), fee = t.feeBps / 1e4;
  $("lowfee").hidden = !ok || getsLock(t);
  $("means").textContent = !ok ? "Some launch settings need a fix. Open Customize launch."
    : `Your coin opens at a market cap of ${num(t.startCapSol)} SOL and graduates at ${num(t.gradCapSol)} SOL (${num(t.gradCapSol / t.startCapSol, 1)}x), once about ${num(need, 1)} SOL is in its curve. Each trade costs ${num(fee * 100)}%: on a 1 SOL trade that's ${num(fee, 4)} SOL, and you get ${num(fee * 0.8 * (FIXED.creatorPct / 100), 4)} of it.${t.openSec ? ` The fee opens at ${num(t.openFeeBps / 100)}% and falls to ${num(fee * 100)}% over the first ${t.openSec} seconds. ${LOOKUP_TABLE || !getsLock(t) ? `Your own first buy pays ${num(fee * 100)}%.` : "Your own first buy comes right after the launch and pays the fee of that moment."}` : ""}`;
}
async function launchMorph(name: string, symbol: string, devBuy: number) {
  const { terms, ok } = chosen();
  if (!ok) { $("custom").open = true; return log("Fix the numbers in Customize launch first.", "err"); }
  if (devBuy >= raisedFor(terms)) return log(`Your first buy has to be less than the ${num(raisedFor(terms), 1)} SOL the coin graduates at.`, "err");
  const ask = (approvals: string) => confirm(`Launch ${name} ($${symbol.toUpperCase()}) on Morph Liquidity${devBuy > 0 ? ` with a first buy of ${devBuy} SOL` : ""}?\n\n${$("means").textContent}${getsLock(terms) ? "" : `\n\n${LOW_LINE}`}\n\nThese numbers can't be changed after the launch. ${approvals}`);
  const w = wallet, from = me, same = () => { if (me !== from || walletMoved(w, from)) throw new Error("Your wallet changed. Nothing more was sent. Press Launch again."); };
  const read = (t: string) => solanaWeb3.VersionedTransaction.deserialize(b64ToBytes(t));
  launching = true; sync(); log("Checking your launch settings…");
  let step = "", made = ""; // made: the address held for this launch, while nothing has been sent
  try {
    const key = solanaWeb3.Keypair.generate(), s = await api({ publicKey: from, terms, newConfig: key.publicKey.toBase58() });
    if (!ask(s.tx ? `Your wallet will ask you to approve two things: first saving these new settings on Solana (about ${num(s.costSol, 4)} SOL), then the launch.` : "Your wallet will ask you to approve it.")) return log("Cancelled. Nothing was launched.");
    same();
    if (s.tx) { // (settings nobody has used before go on Solana first)
      log(`Step 1 of 2: saving your launch settings on Solana. This costs about ${num(s.costSol, 4)} SOL. Approve it in your wallet…`);
      await signEachInOrder({ provider: w, txs: [read(s.tx)], keys: [key], owner: from, freshen: (t: any) => freshenTx(t, siteBlockhash), send: (t: any) => { log("Saving…"); return relayOne(t); } });
      step = " Your settings are saved, so pressing Launch again skips that step.";
    }
    log("Saving the image and details…");
    same();
    const j = await api({ publicKey: from, config: s.config, name, symbol, description: $("desc").value, twitter: $("twitter").value, telegram: $("telegram").value, website: $("website").value, image: imageData, banner: bannerData || undefined, devBuySol: devBuy }); made = j.mint;
    if (j.buyLater && !confirm(`Your first buy doesn't fit in the launch transaction. It comes right after, as a trade like anyone else's: it pays the opening fee (up to ${num(terms.openFeeBps / 100)}% at first), and others can buy before you.\n\nYou'll see the exact numbers before you approve it, and you can skip it. Launch now?`)) return log("Cancelled. Nothing was launched.", "err");
    log(`${s.tx ? "Step 2 of 2: the launch" : "The launch"} takes about ${num(j.costSol, 3)} SOL${devBuy > 0 ? (j.buyLater ? `, and your ${devBuy} SOL first buy comes after it` : ` in all, with your ${devBuy} SOL first buy`) : ""}.${getsLock(terms) ? " That includes opening the coin's lock pool." : ""} Approve it in your wallet…`);
    same();
    const mint = esc(j.mint), tx = read(j.tx);
    const [sig] = await signEachInOrder({ provider: w, txs: [tx], owner: from, freshen: (t: any) => freshenTx(t, siteBlockhash), send: async (t: any) => {
      log("Sending…"); made = "";
      const r = await api({ mint: j.mint, signed: bytesToB64(t.serialize()) });
      step = " It may still go through: look at your wallet on Solscan before you launch again.";
      return waitConfirmed(r.sig);
    } });
    step = "";
    log(`Launched. <a href="${COIN_PAGE}?coin=${mint}">See it on Morph Liquidity</a> · <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">transaction</a>`, "ok");
    log(`Coin address: <code>${mint}</code>. Your next steps are below.`);
    launched(j.mint, symbol.toUpperCase());
    if (j.buyLater) await firstBuy(w, from, j.mint, devBuy, terms);
  } catch (e: any) { log(esc(`${inWords(e)}${step}`), "err"); }
  finally { launching = false; sync(); if (made) api({ mint: made, publicKey: from, drop: true }).catch(() => {}); } // (said no in the wallet: the address is free for the next person)
}
/** The first buy, when it didn't fit in the launch: an ordinary trade, with its real numbers shown first. */
async function firstBuy(w: any, from: string, mint: string, sol: number, terms: any) {
  const ask = async (more: any) => { const r = await fetch("/api/morph-trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mint, side: "buy", amount: sol, slippage: 3, ...more, ...asTest }) }), j = await r.json().catch(() => null); if (!r.ok || !j) throw new Error(j?.error || "The server didn't answer."); return j; };
  try {
    log("Getting your first buy ready…");
    let q: any = null;
    for (let i = 0; i < 4 && !q; i++) { if (i) await new Promise((ok) => setTimeout(ok, 1500)); q = await ask({}).catch((e) => { if (i === 3) throw e; return null; }); } // (the coin is a moment old)
    if (!confirm(`Buy now with ${sol} SOL? You get about ${num(q.out, 0)} coins, at least ${num(q.minOut, 0)}. The fee is ${num(q.feeSol, 4)} SOL (${num((100 * q.feeSol) / sol, 1)}%).${terms.openSec ? ` It falls to ${num(terms.feeBps / 100)}% within ${terms.openSec} seconds of opening.` : ""}`)) throw new Error("Skipped.");
    const j = await ask({ publicKey: from, minOut: q.minOut });
    if (me !== from || walletMoved(w, from)) throw new Error("Your wallet changed.");
    log("Approve your first buy in your wallet…");
    await signEachInOrder({ provider: w, txs: [solanaWeb3.Transaction.from(b64ToBytes(j.tx))], owner: from, freshen: (t: any) => freshenTx(t, siteBlockhash), send: relayOne });
    log("Bought.", "ok");
  } catch (e: any) { log(`Your coin is live. Your first buy didn't go through (${esc(String(e?.message ?? e).replace(/\.$/, ""))}). You can buy on <a href="${COIN_PAGE}?coin=${esc(mint)}">your coin's page</a>.`, "err"); }
}

// What the wallet's last launched coin still needs (site/launch-next.mjs), read again while the tab is open.
const post = (u: string, b: any) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
const store = () => { try { return localStorage; } catch { return null; } }; // null: site storage is blocked
let justLaunched: any = null; // shown even when it couldn't be stored
function launched(mint: string, symbol: string) {
  justLaunched = { mint, owner: me, symbol };
  if (!mint.endsWith("morph")) { $("gradcoin").value = mint; showGrad(mint); } // (not for Morph Liquidity coins yet)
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
  sync = () => {
    const own = venue() === "morph"; $("go").textContent = `Launch on ${VENUE[venue()].label}`; $("go").disabled = launching || (own && !padOpen);
    $("venuenote").textContent = venue() === "launchlab" ? "Built with Raydium's own SDK. The coin trades on a SOL curve, then graduates into a Raydium pool with creator fees paid in SOL." : venue() === "stonkfun" ? "Launched on StonkFun's platform, which runs on Raydium LaunchLab. The coin trades on a SOL curve and graduates into a Raydium pool. Pairing with tokenized stocks like SPYx is coming next." : venue() === "pump" ? "Built through PumpPortal. The coin trades on pump.fun's curve, then moves to PumpSwap." : __PAD_OPEN__ ? `Our own launchpad. Your coin's address ends in "morph", it trades on its curve here on Morph until it graduates, and you earn half of the trading fees left after Meteora's share. ${GRAD_LINE}` : "";
    $("quoterow").hidden = venue() !== "stonkfun";
    if (__PAD_OPEN__) for (const id of ["bannerrow", "custom", "means", "twice"]) $(id).hidden = !own;
  };
  document.querySelectorAll('input[name="venue"]').forEach((el) => el.addEventListener("change", () => { picked = true; sync(); }));
  $("gradgo").addEventListener("click", flow(async () => { const m = $("gradcoin").value.trim(); if (!isAddr(m)) { $("gradnote").textContent = "That isn't a coin address."; return; } if (__PAD_OPEN__ && m.endsWith("morph")) { $("gradnote").textContent = "This works for pump.fun and LaunchLab coins only for now. Add liquidity to a Morph Liquidity coin after it graduates."; return; } if (!wallet && !(await connect())) return; await showGrad(m); }));
  $("grad").addEventListener("click", (e: any) => { const b = e.target.closest?.("[data-grad]"); if (b) gradDo(b.dataset.grad); });
  const coinQ = new URLSearchParams(location.search).get("coin"); if (isAddr(coinQ)) { $("gradcoin").value = coinQ; showGrad(coinQ!); }
  const q = new URLSearchParams(location.search).get("venue"); if (q === "launchlab") ($("v-ll") as any).checked = true; if (q === "stonkfun") ($("v-sf") as any).checked = true;
  sync();
  if (__PAD_OPEN__) {
    const reset = () => { for (const k of FIELDS) $(`t-${k}`).value = String(isPct(k) ? TERMS[k] / 100 : TERMS[k]); means(); };
    for (const k of FIELDS) $(`t-${k}`).addEventListener("input", means);
    $("t-reset").addEventListener("click", reset); reset();
    $("padterms").textContent = `Morph Liquidity runs on Meteora's bonding curve program. You choose the fee and the market caps, or keep the defaults. Meteora takes a fifth of each fee, and the coin's creator and Morph split the rest half and half. A coin that gets an Evolving Lock also opens an empty Meteora pool at launch (about ${LOCK_POOL.rentSol} SOL), which the lock goes into later.`;
    $("lowfee").textContent = LOW_LINE;
    fetch(`/api/morph-launch${TEST ? `?t=${TEST.key}` : ""}`).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((j) => {
      padOpen = !!j?.open; if (!padOpen) return; // (closed or out of addresses: it isn't offered)
      $("padterms").insertAdjacentHTML("afterend", facts(j.upgrade).map((x) => `<li>${esc(x)}</li>`).join(""));
      $("padvenue").hidden = false; document.querySelectorAll(".ifpad").forEach((el: any) => { el.hidden = false; });
      if (!picked && !q && !launching) $("v-morph").checked = true;
      sync();
    });
  $("banner").addEventListener("change", async () => {
    const f: File | undefined = $("banner").files[0]; if (!f) return;
    try { bannerData = await fitBanner(f); $("bannerpreview").src = bannerData; $("bannernote").textContent = f.name; }
    catch { bannerData = ""; $("bannerpreview").removeAttribute("src"); $("bannernote").textContent = "That picture couldn't be used. Try another PNG, JPG or WebP."; }
  });
  }
  $("img").addEventListener("change", () => {
    const f: File | undefined = $("img").files[0];
    if (!f) return;
    if (f.size > 4_000_000) { $("imgnote").textContent = "That image is over 4 MB. Choose a smaller one."; imageData = ""; return; }
    const rd = new FileReader();
    rd.onload = () => { imageData = String(rd.result); $("preview").src = imageData; $("imgnote").textContent = f.name; };
    rd.readAsDataURL(f);
  });
}
