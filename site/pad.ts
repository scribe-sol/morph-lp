// The Morph launchpad (/pad): coins launched on Morph Liquidity, and one coin's page (/pad?coin=<address>) to buy and sell on its curve.
import { walletButton, flow, b64ToBytes, canWalletSend, walletSendOne, relayOne, walletMoved, userRejected } from "./wallet";
import { isAddr } from "./launch-next.mjs";
import { cleanLinks } from "../netlify/lib/links.mjs";
import { facts, feeNow, GRAD_LINE, lockLine, LOCK_POOL, TEST_LINE } from "../netlify/lib/morphterms.mjs";
declare const solanaWeb3: any;
declare const __PAD_TEST__: { key: string } | null; // the private test page (netlify/lib/morphtest.mjs), or null
const TEST = __PAD_TEST__, PAGE = TEST ? `/${TEST.key}-coin.html` : "/pad", T = TEST ? `t=${TEST.key}` : "";
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number) => (!v ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString(undefined, { maximumSignificantDigits: 4 }));
const big = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : fmt(v));
const pct = (v: number) => `${v >= 1 ? 100 : Math.min(99.9, v * 100).toFixed(1)}%`;
const coin = new URLSearchParams(location.search).get("coin") || "";
let wallet: any = null, me = "", side: "buy" | "sell" = "buy", c: any = null, info: any = null, have: any = null, quoteRun = 0, busy = false;
let shown: any = null; // the quote on screen: { of: what it was for, minOut }
const walletBtn = walletButton($("wallet"), (w) => { wallet = w?.provider ?? null; me = w?.address ?? ""; have = null; if (isAddr(coin)) { drawInfo(); balance(); } });
const get = (u: string) => fetch(u).then(async (r) => { const j = await r.json().catch(() => null); if (!r.ok) throw Object.assign(new Error(j?.error || "Couldn't read Solana just now."), { status: r.status }); return j; });
const post = async (b: any) => { const r = await fetch("/api/morph-trade", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(TEST ? { ...b, t: TEST.key } : b) }), j = await r.json().catch(() => null); if (!r.ok) throw new Error(j?.error || "Something went wrong. Nothing was sent."); return j; };
const title = (x: any) => x.name || `${x.mint.slice(0, 4)}…${x.mint.slice(-5)}`;
const LOCKS: any = { ready: "Set up for Evolving Lock", missing: "Lock pool not open", low: "No Evolving Lock", wrong: "No Evolving Lock" }; // where its liquidity goes at graduation (after it: where(), from chain)
const STAGE: any = { curve: "On the curve", graduating: "Graduating", graduated: "Graduated" };
const who = (x: any, tag: string) => `<div class="who"><img src="${esc(x.image || "/logo.png")}" alt="" onerror="this.onerror=null;this.src='/logo.png'"><div><${tag}>${esc(title(x))}</${tag}><small>${x.symbol ? `$${esc(x.symbol)} · ` : ""}${STAGE[x.stage]}</small></div></div>`;
const sol = (v: number | null, d = "Couldn't be read") => (typeof v === "number" ? `${fmt(v)} SOL` : d);
/** After graduation: where the liquidity is, or what its lock is waiting for (netlify/lib/morphlocked.mjs). */
function where(w: any) {
  if (!w) return `<p class="small mute">Where its liquidity is couldn't be read from Solana just now. Trying again…</p>`;
  const out = (u: string, t: string) => `<a href="${esc(u)}" target="_blank" rel="noopener">${t}</a>`, both = (s: number | null, n: number | null) => (typeof s === "number" && typeof n === "number" ? `${fmt(s)} SOL<br>${big(n)} coins` : "Couldn't be read"), scan = (a: string) => `https://solscan.io/account/${a}`;
  const lock = w.locks.length ? `<div class="line"><span>In its Morph Evolving Lock<br>${w.locks.map((a: string) => `<a href="/lock?a=${esc(a)}">Lock</a> · ${out(scan(a), "Solscan")}`).join("<br>")} · ${out(`https://app.meteora.ag/dlmm/${w.pool}`, "Pool")}</span><b>${both(w.sol, w.coins)}</b></div>` : "";
  const meteora = `<div class="line"><span>Locked in Meteora's pool<br>${out(`https://app.meteora.ag/dammv2/${w.meteora.pool}`, "Pool")} · ${out(scan(w.meteora.pool), "Solscan")}</span><b>${both(w.meteora.sol, w.meteora.coins)}</b></div>`;
  const [head, text] = w.state === "making" ? [w.noLock ? "Not locked yet" : "Making its Evolving Lock", w.waiting] : w.state === "locked" ? ["Locked for good", "Nobody can withdraw this liquidity. The amounts change as people trade."] : ["Locked for good in Meteora's pool", "It didn't get an Evolving Lock, so all of its liquidity is in Meteora's permanent lock instead. Nobody can withdraw it."];
  const wait = w.state === "making" ? `<p class="small mute">The rest is in the same pool, held by Morph's graduation program until it's locked.${w.noLock ? "" : ` If the lock isn't made by ${new Date(w.fallbackAt).toLocaleDateString("en-US", { month: "long", day: "numeric" })}, anyone can lock all of it for good in Meteora's pool instead. ${out(`https://app.meteora.ag/dlmm/${w.pool}`, "See the lock pool")}`}</p>` : "";
  return `<div class="where"><b class="head">${head}</b><p class="small">${esc(text)}</p>${lock}${meteora}${wait}</div>`;
}
const LOTS = 15; // from this % in the creator's wallet, the page warns
const bar = (x: any) => `<div class="bar"><i style="width:${Math.max(1, x.progress * 100)}%"></i></div>`;

const know = (upgrade: string | null) => { $("facts").innerHTML = facts(upgrade).map((x) => `<li>${esc(x)}</li>`).join(""); $("know").hidden = false; };
async function list() {
  try {
    const d = await get(`/api/morph-coins${T && `?${T}`}`); know(d.upgrade);
    $("grid").innerHTML = d.coins.length ? d.coins.map((x: any) => `<a class="coin" href="${PAGE}?coin=${esc(x.mint)}">${who(x, "b")}<div class="line"><span>Market cap</span><b>${typeof x.capSol === "number" ? `${big(x.capSol)} SOL` : "–"}</b></div>${x.stage === "graduated" ? "" : `${bar(x)}<div class="line"><span>${x.stage === "curve" ? "To graduation" : STAGE[x.stage]}</span><b>${pct(x.progress)}</b></div>`}${x.stage === "graduated" ? "" : `<div class="line"><span>Lock</span><b>${LOCKS[x.lock]}</b></div>`}</a>`).join("")
      : `<p class="mute">${d.ready ? "No coins yet. Yours can be the first." : "Launches open soon."}</p>`;
  } catch (e: any) { if (!$("grid").querySelector(".coin")) $("grid").innerHTML = `<p class="mute">${esc(e.message)} Trying again…</p>`; }
}
function drawInfo() {
  if (!c) return;
  document.title = `${title(c)} · Morph launchpad`;
  const mine = me && me === c.creator, l = cleanLinks(info), link = (u: string, t: string) => (u ? `<a class="btn soft" href="${esc(u)}" target="_blank" rel="noopener nofollow ugc">${t}</a>` : "");
  const links = link(l.website, "Website") + link(l.twitter, "X") + link(l.telegram, "Telegram");
  $("info").innerHTML = `${who(c, "h1")}<p class="addr">${esc(c.mint.slice(0, -5))}<mark>${esc(c.mint.slice(-5))}</mark> <button class="btn soft" type="button" id="copy" style="min-height:32px;padding:0 12px;font-size:13px">Copy</button></p>
    ${c.testLaunch ? `<p><span class="pill pill-info">${TEST_LINE}</span></p>` : ""}
    ${info?.description ? `<p class="desc">${esc(info.description)}</p>` : ""}${links ? `<div class="links">${links}</div>` : ""}
    <div class="line"><span>Market cap</span><b>${sol(c.capSol)}</b></div><div class="line"><span>Price</span><b>${sol(c.priceSol)}</b></div>
    ${c.stage === "graduated" ? where(c.where) : `${bar(c)}<div class="line"><span>${c.stage === "curve" ? `${fmt(c.raisedSol)} of ${fmt(c.needSol)} SOL to graduation` : STAGE[c.stage]}</span><b>${pct(c.progress)}</b></div>`}
    <div class="line"><span>Trading fee now</span><b>${c.stage === "graduated" ? "1%" : `${(feeNow(c.terms, c.openedAt) / 100).toFixed(2).replace(/\.?0+$/, "")}%`}</b></div>
    ${c.stage !== "graduated" ? `<div class="line"><span>Graduates at</span><b>${big(c.terms.gradCapSol)} SOL market cap</b></div><p class="small mute">${c.stage === "curve" ? "It trades on its curve now. " : ""}${lockLine(c.lock)}</p>${c.lock === "missing" ? `<p><button class="btn soft" type="button" id="lockpool">Open its lock pool</button> <small class="mute">Anyone can. It costs about ${LOCK_POOL.rentSol} SOL.</small></p>` : ""}` : ""}
    <div class="line"><span>Creator's wallet holds<br><a class="addr" href="https://solscan.io/account/${esc(c.creator)}" target="_blank" rel="noopener">${esc(c.creator.slice(0, 4))}…${esc(c.creator.slice(-4))}</a></span><b${c.creatorPct >= LOTS ? ' class="warn"' : ""}>${typeof c.creatorPct !== "number" ? "Couldn't be read" : `${c.creatorPct > 0 && c.creatorPct < 0.01 ? "under 0.01" : +c.creatorPct.toFixed(2)}% of all coins`}</b></div>${c.creatorPct >= LOTS ? '<p class="small warn">That is a lot for one wallet. If it sells, the price can drop hard.</p>' : ""}
    ${mine ? `<div class="line" style="margin-top:14px;align-items:center"><span>Your creator fees${c.stage === "graduated" ? " left from the curve" : ""}: <b>${fmt(c.creatorFeesSol)} SOL</b></span>${c.creatorFeesSol > 0 ? '<button class="btn soft" type="button" id="claim">Claim</button>' : ""}</div>` : ""}
    <p class="small"><a href="https://solscan.io/token/${esc(c.mint)}" target="_blank" rel="noopener">Solscan</a> · <a href="https://jup.ag/tokens/${esc(c.mint)}" target="_blank" rel="noopener">Jupiter</a></p>`;
  const open = c.stage === "curve";
  $("quick").style.display = open ? "" : "none"; $("amount").disabled = !open; if (!busy) $("go").disabled = !open;
  if (!open) $("quote").innerHTML = c.stage === "graduated" ? `This coin graduated. <a href="https://jup.ag/tokens/${esc(c.mint)}" target="_blank" rel="noopener">Trade it on Jupiter</a>.` : "This coin is graduating. Trading opens again in its new pool in a moment.";
}
/** The picture, text and links the creator gave, stored on this site. */
async function details() {
  if (info || !c?.meta) return;
  const j = await get(c.meta).catch(() => null); if (!j) return;
  info = j; drawInfo();
  if (j.banner) { const b = $("banner"); b.onload = () => { b.hidden = false; }; b.src = `${c.meta}/banner`; }
}
async function load() {
  try { const d = await get(`/api/morph-coins?mint=${coin}${T && `&${T}`}`); c = d.coin; know(d.upgrade); drawInfo(); details(); }
  catch (e: any) { if (!c || e.status === 410) { c = null; $("banner").hidden = true; $("banner").removeAttribute("src"); // (410: hidden by the owner, also while somebody looks at it)
    $("info").innerHTML = `<p>${esc(e.status === 404 ? "This coin wasn't launched on Morph Liquidity." : e.message)}</p>`; $("trade").hidden = true; return; } }
  $("trade").hidden = false;
}
async function balance() { const from = me; const b = from ? await get(`/api/balance?owner=${from}&mint=${coin}`).catch(() => null) : null; if (from === me) { have = b; drawSide(); } }
function drawSide() {
  $("buy").setAttribute("aria-pressed", String(side === "buy")); $("sell").setAttribute("aria-pressed", String(side === "sell"));
  $("amountlabel").textContent = side === "buy" ? `SOL to spend${have ? ` (you have ${fmt(have.sol)})` : ""}` : `Coins to sell${have && !have.tokenUnread ? ` (you have ${big(have.token)})` : ""}`;
  if (!busy) $("go").textContent = side === "buy" ? "Buy" : "Sell";
  $("quick").innerHTML = (side === "buy" ? [0.1, 0.5, 1].map((v) => [v, `${v} SOL`]) : have?.token > 0 ? [0.25, 0.5, 1].map((p) => [p === 1 ? have.token : Math.floor(have.token * p), p === 1 ? "All" : `${p * 100}%`]) : []).map(([v, t]) => `<button class="btn" type="button" data-amt="${v}">${t}</button>`).join("");
}
const typed = () => ({ mint: coin, side, amount: Number($("amount").value), slippage: Number($("slip").value) });
async function quote() {
  const run = ++quoteRun, t = typed(); shown = null;
  if (c && c.stage !== "curve") return;
  if (!(t.amount > 0)) { $("quote").textContent = "Type an amount."; return; }
  await new Promise((ok) => setTimeout(ok, 350)); if (run !== quoteRun) return;
  try {
    const q = await post(t); if (run !== quoteRun) return;
    shown = { of: JSON.stringify(t), minOut: q.minOut };
    const rate = (100 * q.feeSol) / (side === "buy" ? t.amount : q.out + q.feeSol), fee = `Fee ${fmt(q.feeSol)} SOL (${rate.toFixed(1)}%).${rate > (c.terms.feeBps / 100) * 1.5 ? ` This coin just opened: the fee falls to ${c.terms.feeBps / 100}% within ${c.terms.openSec} seconds of opening.` : ""}`;
    $("quote").textContent = side === "buy" ? `You get about ${big(q.out)} coins, at least ${big(q.minOut)}. ${fee}` : `You get about ${fmt(q.out)} SOL, at least ${fmt(q.minOut)}. ${fee}`;
  } catch (e: any) { if (run === quoteRun) $("quote").textContent = e.message; }
}
const say = (t: string, cls = "") => { $("msg").textContent = t; $("msg").className = `small ${cls}`; };
async function send(body: any, done: string) {
  if (busy) return;
  const trade = body.side === "buy" || body.side === "sell";
  if (!wallet && !(await walletBtn.connect())) return;
  busy = true; $("go").disabled = true;
  const w = wallet, from = me;
  try {
    say("Getting it ready…");
    const seen = trade ? shown : null;
    if (trade && seen?.of !== JSON.stringify(body)) throw new Error("The price wasn't on screen yet. Nothing was sent. Check it, then press again.");
    const j = await post({ ...body, publicKey: from, minOut: seen?.minOut }), tx = solanaWeb3.Transaction.from(b64ToBytes(j.tx));
    if (me !== from || walletMoved(w, from)) throw new Error("Your wallet changed. Nothing was sent. Try again.");
    say("Approve it in your wallet…");
    if (canWalletSend(w, from, [tx])) await walletSendOne(w, tx, () => say("Confirming…"));
    else { const s = await w.signTransaction(tx); say("Sending…"); await relayOne(s); }
    say(done, "ok"); if (trade) { $("amount").value = ""; quote(); }
  } catch (e: any) { if (trade) quote(); say(userRejected(e) ? "Cancelled in your wallet. Nothing was sent." : String(e?.message ?? e), "err"); }
  finally { busy = false; drawSide(); await Promise.all([load(), balance()]); if (c?.stage === "curve") $("go").disabled = false; }
}
if (coin) {
  $("list").hidden = true; $("one").hidden = false;
  if (!isAddr(coin)) { $("info").innerHTML = "<p>That isn't a coin address.</p>"; $("trade").hidden = true; }
  else {
    drawSide(); load(); setInterval(() => { if (!document.hidden && !busy) load(); }, 8000);
    for (const s of ["buy", "sell"] as const) $(s).addEventListener("click", () => { side = s; $("amount").value = ""; say(""); drawSide(); quote(); });
    $("amount").addEventListener("input", quote); $("slip").addEventListener("input", quote);
    $("quick").addEventListener("click", (e: any) => { const b = e.target.closest?.("[data-amt]"); if (b) { $("amount").value = b.dataset.amt; quote(); } });
    $("go").addEventListener("click", flow(async () => { const t = typed(); if (!(t.amount > 0)) return say("Type an amount.", "err"); await send(t, side === "buy" ? "Bought." : "Sold."); }));
    $("info").addEventListener("click", (e: any) => { if (e.target.id === "copy") navigator.clipboard.writeText(coin).then(() => { e.target.textContent = "Copied"; }); if (e.target.id === "lockpool") send({ mint: coin, side: "lockpool" }, "The lock pool is open."); if (e.target.id === "claim") send({ mint: coin, side: "claim" }, "Your creator fees are in your wallet."); });
  }
} else { $("gradline").textContent = GRAD_LINE; list(); setInterval(() => { if (!document.hidden) list(); }, 15000); }
