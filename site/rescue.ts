// /rescue: finds a wallet's out-of-range liquidity and unclaimed fees, and fixes them. The scan is GET /api/mine (any
// wallet, read-only); the fixes are the unsigned transactions of /api/manage and /api/rebalance, signed one at a time in
// the owner's own wallet. Nothing is ever swapped here. The rules and the maths: rescue-core.mjs.
import { walletButton, flow, toast, b64ToBytes, relayOne, signEachInOrder, freshenTx, siteBlockhash, walletMoved } from "./wallet";
import { isRejection, listKeepers } from "./hosted-flow.mjs";
import { esc } from "./arena-view.mjs";
import { diagnose, moveLegs, costOf, solValue, feesWorth, storageOnce, RENT, SOL_MINT } from "./rescue-core.mjs";
declare const solanaWeb3: any;

const $ = (id: string) => document.getElementById(id) as any;
const fmt = (x: number) => (x > 0 && x < 0.0001 ? "under 0.0001" : x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(+x.toFixed(x >= 1 ? 3 : 4)));
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const bn = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

let wallet: { provider: any; address: string } | null = null;
let shown = "", data: any = null, hosted: any[] = [], busy = false;
// what each pool's last action ended with, kept over the re-scan that follows it
const notes = new Map<string, { kind: "good" | "warn" | "bad" | "info"; html: string }>();
// a Move that came out of the pool but didn't go back in: the funds are in the owner's wallet, and this is what to put back
type Leg = { fromOffset: number; toOffset: number; amountX: number; amountY: number; position: string };
type Back = { owner: string; p: any; legs: Leg[]; old: string[]; waitUntil: number };
const backs = new Map<string, Back>();

const pairOf = (p: any) => `${esc(p.symX)} / ${esc(p.symY)}`;
const coinIsX = (p: any) => p.mintX !== SOL_MINT;
const coinSym = (p: any) => esc(coinIsX(p) ? p.symX : p.symY), moneySym = (p: any) => esc(coinIsX(p) ? p.symY : p.symX);
const taxed = (p: any) => esc(p.taxX > 0 ? p.symX : p.symY);
const both = (p: any, x: number, y: number) => [x > 0 ? `${fmt(x)} ${esc(p.symX)}` : "", y > 0 ? `${fmt(y)} ${esc(p.symY)}` : ""].filter(Boolean).join(" + ") || "nothing";
const worth = (p: any, x: number, y: number) => { const v = solValue(p, x, y); return v == null ? both(p, x, y) : `${fmt(v)} SOL`; };
const isMine = () => !!wallet && wallet.address === shown;
const onServer = (p: any) => hosted.some((k) => k.pool === p.pool);
const managed = (p: any) => !!p.keeper || onServer(p); // a keeper runs this pool: never moved or taken out from here
const tx = (sigs: string[]) => (sigs.length ? ` <a href="https://solscan.io/tx/${esc(sigs[sigs.length - 1])}" target="_blank" rel="noopener">See it on Solscan</a>` : "");

async function api(url: string, body?: any) {
  const r = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined).catch(() => null);
  const j = await r?.json().catch(() => null);
  if (!r?.ok || !j) throw new Error(j?.error || "Morph's site didn't answer. Try again in a minute.");
  return j;
}
const readTxs = (list: string[]) => list.map((t) => solanaWeb3.Transaction.from(b64ToBytes(t)));
/** Why a step stopped, in plain words. */
const why = (e: any) => { const m = String(e?.message ?? e); return isRejection(e) ? "you said no in your wallet" : /slippage|\b600[34]\b|0x177[34]/i.test(m) ? "the price moved while your wallet was open" : esc(m).replace(/\.$/, ""); };
/** After this failure the step may still land: the wallet or the network never said it didn't. */
const mayLand = (e: any) => !isRejection(e) && !/failed on chain|InstructionError|custom program error|slippage|not enough SOL|insufficient|transaction expired/i.test(String(e?.message ?? e));

/** One approval per step, each after the one before has landed. */
const sign = (txs: any[], label: (i: number) => string, keys: any[] = []) =>
  signEachInOrder({ provider: wallet!.provider, owner: wallet!.address, txs, keys, send: (t: any) => relayOne(t), freshen: (t: any) => freshenTx(t, siteBlockhash),
    onStep: (i: number) => say(`${txs.length > 1 ? `Approve ${i + 1} of ${txs.length}` : "Approve"} in your wallet: ${label(i)}`) });
const newKeys = (n: number) => Array.from({ length: n }, () => solanaWeb3.Keypair.generate());

function ask(title: string, html: string, yes: string): Promise<boolean> {
  return new Promise((res) => {
    const d = document.createElement("dialog"); d.className = "ask";
    d.innerHTML = `<h2>${title}</h2>${html}<div class="btn-row"><button class="btn" value="no">Cancel</button><button class="btn primary" value="yes">${yes}</button></div>`;
    document.body.append(d);
    const end = (ok: boolean) => { d.remove(); res(ok); };
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v) end(v === "yes"); });
    d.addEventListener("cancel", () => end(false));
    say(""); d.showModal(); d.scrollTop = 0; // (the focus goes to the buttons, which can be below the fold on a phone)
  });
}
const costLines = (c: any, open = 0) => `<dt>Network fee</dt><dd>${c.network < 0.0001 ? "" : "about "}${fmt(c.network)} SOL</dd>`
  + (c.accounts ? `<dt>New token account</dt><dd>${fmt(c.accounts)} SOL</dd>` : "")
  + (c.storage ? `<dt>New price storage, not refunded</dt><dd>${fmt(c.storage)} SOL</dd>` : "")
  + (open ? `<dt>New deposit, back when you close</dt><dd>${fmt(open * RENT.position)} SOL</dd>` : "");
const warn = (html: string) => `<div class="notice notice-warn">${html}</div>`;

// ---------- the page ----------
function say(text: string) { const el = $("live"); el.textContent = text; el.hidden = !text; }

function noteHtml(pool: string) {
  const n = notes.get(pool), b = backs.get(pool);
  if (!n || (b && b.owner !== shown)) return ""; // (another wallet's unfinished move)
  return `<div class="notice notice-${n.kind}" role="status"><div>${n.html}</div>${b && wallet?.address === b.owner ? `<div class="btn-row"><button class="btn primary" data-act="back" data-pool="${esc(pool)}">Put it back in the pool</button><button class="btn" data-act="keep" data-pool="${esc(pool)}">Keep it in my wallet</button></div>` : ""}</div>`;
}

function row(p: any) {
  const d = p.d, run = managed(p), fees = p.feeX > 0 || p.feeY > 0, coin = coinSym(p), money = moneySym(p);
  const held = d.only ? ((d.only === "x") === coinIsX(p) ? "coin" : "money") : "";
  const empty = d.state !== "ok" && !(d.x > 0 || d.y > 0);
  const what = empty ? "This position is empty. Taking it out returns its deposit."
    : d.state === "out" ? `The price is ${d.fell ? "below" : "above"} your range${held ? `, so it's all ${held === "coin" ? coin : money} now` : ""}. It earns nothing until the price comes back.`
    : d.state === "near" ? `The price is close to the ${d.fell ? "bottom" : "top"} of your range. It still earns, but it may stop soon.`
    : "In range and earning. The fees are ready to collect.";
  const fixable = !run && d.state !== "ok" && !d.stuck, canMove = fixable && !empty && !d.noMove;
  const move = d.stuck ? "It's locked in the pool, so it can't be moved or taken out yet."
    : fixable && !empty && d.noMove ? (d.noMove === "tax" ? `${taxed(p)} takes a fee on every transfer, so moving would pay it twice. Rescue can only take it out.` : "Its fees go to another wallet, so Rescue can't move it. You can take it out.")
    : !canMove ? ""
    : held === "coin" ? `Moving puts your ${coin} just above today's price. It sells as the price rises. It locks in the lower price.`
    : held === "money" ? `Moving puts your ${money} just below today's price. It buys ${coin} if the price drops.`
    : d.fell ? "Moving after a drop locks in the lower price." : "";
  const keeper = !run ? "" : onServer(p) ? `<p class="small">You have a keeper on Morph's servers for this pool, so Rescue won't move it. This position is in your own wallet, not the keeper's. You can rebalance or close it yourself in <a href="/me">My positions</a></p>`
    : `<p class="small">${Date.now() - p.keeper.at < 15 * 60000 ? "Your keeper runs this pool and moves it by itself, so Rescue leaves it alone." : "Your keeper looks after this pool, but it isn't running right now. Start it again, or rebalance or close the pool yourself there."} <a href="/me">Open My positions</a></p>`;
  const btn = (act: string, text: string, main = false) => `<button class="btn${main ? " primary" : ""}" data-act="${act}" data-pool="${esc(p.pool)}">${text}</button>`;
  return `<article class="card fix">
    <div class="head">${p.image ? `<img src="${esc(p.image)}" alt="" onerror="this.remove()">` : ""}<h2>${pairOf(p)}</h2><span class="pill ${d.state === "out" ? "pill-bad" : d.state === "near" ? "pill-warn" : "pill-good"}">${d.state === "out" ? "Out of range" : d.state === "near" ? "Nearly out" : "Fees waiting"}</span></div>
    <dl><dt>${d.state === "out" ? "Out of range" : "In the pool"}</dt><dd>${d.state === "ok" ? worth(p, p.amountX, p.amountY) : worth(p, d.x, d.y)}</dd><dt>Fees waiting</dt><dd>${worth(p, p.feeX, p.feeY)}</dd></dl>
    <p>${what}</p>${move ? `<p class="small mute">${move}</p>` : ""}${d.locked && !d.stuck ? `<p class="small mute">${bn(d.locked, "locked position")} not counted here: locked liquidity can't be moved or taken out yet.</p>` : ""}${keeper}
    ${noteHtml(p.pool)}
    ${isMine() ? `<div class="btn-row">${canMove ? btn("move", "Move it back to the price", !d.fell) : ""}${fees ? btn("claim", "Claim fees", d.state === "ok") : ""}${fixable ? btn("close", "Take it out", empty) : ""}</div>` : ""}
  </article>`;
}

const claimable = () => data.pools.filter((p: any) => !managed(p) && p.feesSol != null && feesWorth(p));
function render() {
  if (!data) return;
  for (const p of data.pools) p.d = diagnose(p);
  // a keeper looks after its own fees and edges: its pool shows here only when it's out of range
  const needs = data.pools.filter((p: any) => p.d.state === "out" || (!managed(p) && (p.d.state === "near" || feesWorth(p))));
  const rest = data.pools.filter((p: any) => !needs.includes(p)), out = needs.filter((p: any) => p.d.state === "out");
  const outSol = out.reduce((t: number, p: any) => t + (p.d.solOut ?? 0), 0), noSol = out.filter((p: any) => p.d.solOut == null).length, fees = data.totalFeesSol;
  const gone = [...notes.keys()].filter((k) => !needs.some((p: any) => p.pool === k)).map(noteHtml).join("");
  const feeText = fees >= 0.0001 ? ` <b>${fmt(fees)} SOL</b> in fees is waiting.` : "";
  const big = !data.pools.length ? `No open positions for ${esc(short(shown))}.`
    : out.length ? `${outSol > 0 || !noSol ? `<b>${fmt(outSol)} SOL</b> of liquidity is` : `${bn(noSol, "pool")} ${noSol === 1 ? "is" : "are"}`} out of range and earning nothing.${feeText}`
    : needs.length ? `Everything is in range.${feeText}` : "All good. Everything is in range and earning.";
  const cl = claimable(), total = cl.reduce((t: number, p: any) => t + p.feesSol, 0);
  $("out").innerHTML = `<p class="answer">${big}</p>
    ${outSol > 0 && noSol ? `<p class="small mute">Plus ${bn(noSol, "pool")} out of range that can't be priced in SOL.</p>` : ""}
    ${hosted.length ? `<p class="small mute">Money in keepers on Morph's servers isn't in this list. <a href="/run">See them in Run it here</a></p>` : ""}
    ${!needs.length || isMine() ? "" : `<div class="notice notice-info look"><div><b>You're only looking.</b> ${wallet ? "This isn't the wallet you connected. Switch to it to fix things." : "Connect this wallet to fix things."}</div>${wallet ? "" : `<button class="btn primary" data-act="connect">Connect wallet</button>`}</div>`}
    ${isMine() && cl.length > 1 ? `<p><button class="btn primary big" data-act="all">Claim all fees (${fmt(total)} SOL)</button></p>` : ""}
    ${gone}<div class="fixes">${needs.map(row).join("")}</div>
    ${rest.length ? `<details class="more"><summary>${bn(rest.length, "healthy pool")}</summary><ul class="fine">${rest.map((p: any) => `<li><span>${pairOf(p)}</span><span>${worth(p, p.amountX, p.amountY)}</span><span class="mute">fees ${worth(p, p.feeX, p.feeY)}</span></li>`).join("")}</ul></details>` : ""}`;
  $("out").querySelectorAll("button[data-act]").forEach((b: HTMLButtonElement) => { b.disabled = busy; });
}

async function scan(addr: string, fresh = false) {
  addr = addr.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) { data = null; shown = ""; $("out").innerHTML = `<p class="notice notice-bad">That isn't a Solana wallet address.</p>`; return; }
  if (addr !== shown) { data = null; notes.forEach((_, k) => { if (!backs.has(k)) notes.delete(k); }); }
  shown = addr; $("w").value = addr;
  if (!data) $("out").innerHTML = `<p class="mute">Scanning ${esc(short(addr))}…</p>`;
  try {
    const [j, ks] = await Promise.all([api(`/api/mine?owner=${addr}&t=${fresh ? Date.now() : 0}`), listKeepers(addr).catch(() => [])]);
    if (shown !== addr) return; // another wallet was picked meanwhile
    data = j; hosted = ks.filter((k: any) => k.keeper && k.status !== "withdrawn");
    render();
  } catch (e: any) { if (shown === addr) { if (data) toast(`Couldn't scan again: ${esc(e.message)}`, "err"); else $("out").innerHTML = `<p class="notice notice-bad">${esc(e.message)}</p>`; } }
}

// ---------- the fixes ----------
/** One pool's claim or close. */
async function manage(p: any, action: "claim" | "close") {
  const only = action === "close" ? p.d.targets.map((q: any) => q.address) : undefined;
  say("Checking the cost…");
  const j = await api("/api/manage", { pool: p.pool, owner: wallet!.address, action, positions: only }), txs = readTxs(j.txs), c = costOf(txs, j.newAccounts), d = p.d;
  const small = p.feesSol != null && p.feesSol < c.gone;
  const asks = (txs.length > 1 ? ` Your wallet asks ${txs.length} times.` : "") + (p.taxX > 0 || p.taxY > 0 ? ` ${taxed(p)} takes up to ${Math.max(p.taxX, p.taxY)}% of every transfer, so a little less arrives.` : "");
  const ok = action === "claim"
    ? await ask(`Claim fees from ${pairOf(p)}?`, `<dl><dt>To your wallet</dt><dd>${both(p, p.feeX, p.feeY)}</dd>${costLines(c)}</dl><p class="small mute">Your liquidity stays where it is.${asks}</p>${small ? warn("These fees are worth less than claiming them costs. You can wait until there are more.") : ""}`, "Claim fees")
    : await ask(`Take ${pairOf(p)} out?`, `<dl><dt>To your wallet</dt><dd>${both(p, d.x + d.feeX, d.y + d.feeY)}</dd><dt>Position deposit back</dt><dd>about ${fmt(d.targets.length * RENT.position)} SOL</dd>${costLines(c)}</dl><p class="small mute">Nothing is sold. You get what the position holds now, fees included.${d.more ? ` This takes out ${d.targets.length} positions. Press it again for the other ${d.more}.` : ""}${asks}</p>`, "Take it out");
  if (!ok) return;
  try {
    const sigs = await sign(txs, () => (action === "claim" ? "collect the fees" : "take it out"));
    notes.set(p.pool, { kind: "good", html: `${action === "claim" ? "Fees claimed" : "Taken out"} from ${pairOf(p)}. It's in your wallet.${tx(sigs)}` });
  } catch (e: any) { stopped(p, e, txs.length); }
}
function stopped(p: any, e: any, n: number) {
  const done = e?.sigs?.length || 0;
  notes.set(p.pool, { kind: done || mayLand(e) ? "warn" : "info", html: `${pairOf(p)}: stopped, ${why(e)}. ${done ? `${done} of ${n} steps landed, and what they took out is in your wallet. The rest is still in the pool.` : mayLand(e) ? "Check your wallet's activity before trying again." : "Nothing changed."}${tx(e?.sigs || [])}` });
}

async function claimAll() {
  const list: any[] = claimable(), ready: any[] = [], skipped: string[] = [];
  for (const [i, p] of list.entries()) {
    say(`Checking the cost, pool ${i + 1} of ${list.length}…`);
    try {
      const j = await api("/api/manage", { pool: p.pool, owner: wallet!.address, action: "claim" }), txs = readTxs(j.txs), c = costOf(txs, j.newAccounts);
      if (p.feesSol < c.gone) skipped.push(`${pairOf(p)}: the fees are worth less than claiming them costs`); else ready.push({ p, txs, c });
    } catch (e: any) { skipped.push(`${pairOf(p)}: ${why(e)}`); }
  }
  const left = skipped.length ? `<p class="small mute">Left out. ${skipped.join(". ")}.</p>` : "";
  if (!ready.length) { notes.set("all", { kind: "info", html: `No fees were claimed.${left}` }); return; }
  const add = (k: string) => ready.reduce((t, r) => t + r.c[k], 0), n = ready.reduce((t, r) => t + r.txs.length, 0);
  if (!await ask(`Claim fees from ${bn(ready.length, "pool")}?`, `<dl><dt>To your wallet</dt><dd>worth about ${fmt(ready.reduce((t, r) => t + r.p.feesSol, 0))} SOL</dd>${costLines({ network: add("network"), accounts: add("accounts"), storage: 0 })}</dl><p class="small mute">Each pool pays out its own coin and SOL. Your wallet asks ${bn(n, "time")}. Say no at any point to stop.</p>${left}`, "Claim all")) return;
  const landed: string[] = [], from = (t: string[]) => t.join(", ");
  for (const [i, r] of ready.entries()) {
    try { if (i) await sleep(1500); await sign(r.txs, () => `fees from ${r.p.symX} / ${r.p.symY}, pool ${i + 1} of ${ready.length}`); landed.push(pairOf(r.p)); }
    catch (e: any) {
      const part = e?.sigs?.length ? ` Part of ${pairOf(r.p)} landed too.` : mayLand(e) ? ` Check your wallet's activity for ${pairOf(r.p)} before trying again.` : "";
      notes.set("all", { kind: landed.length || part ? "warn" : "info", html: `Stopped at ${pairOf(r.p)}: ${why(e)}. ${landed.length ? `Claimed: ${from(landed)}.` : part ? "" : "Nothing was claimed."}${part} The other fees are still waiting in their pools.` });
      return;
    }
  }
  notes.set("all", { kind: "good", html: `Fees claimed from ${from(landed)}. They're in your wallet.${left}` });
}

const balances = async (p: any) => { const b = await api(`/api/balance?owner=${wallet!.address}&mint=${p.coin}`); if (typeof b.sol !== "number") throw new Error("couldn't read your wallet's balance. Try again in a minute"); return b; };
const SPARE = 0.01; // SOL kept free on top of what a step needs (a short-lived wrapped SOL account, a busier network)

async function move(p: any) {
  const d = p.d, legs = moveLegs(d.bins), width = legs[legs.length - 1].toOffset - legs[0].fromOffset + 1, old = d.targets.map((q: any) => q.address);
  let b: any, txs: any[] = [], c: any, keys: any[] = [], was: any = null;
  for (;;) {
    say("Working out the move and its cost…");
    keys = newKeys(legs.length);
    // no swap, and the same width: noScale turns off the volatility widening
    b = await api("/api/rebalance", { pool: p.pool, owner: wallet!.address, legs, positions: old, positionKeys: keys.map((k) => k.publicKey.toBase58()), pdaPositions: true, noScale: true, allowSwap: false, slippagePct: 5 });
    if (b.swap || b.kinds.some((k: string) => k !== "withdraw" && k !== "open") || b.kinds.length !== b.txs.length) throw new Error("Morph's answer had a step that doesn't belong in a move");
    if (!b.opened.length) throw new Error("there's too little in it to put back. Use Take it out instead");
    txs = storageOnce(readTxs(b.txs)); c = costOf(txs, b.newAccounts);
    const at = Date.now(), need = c.gone + b.opened.length * RENT.position - old.length * RENT.position, bal = await balances(p);
    if (bal.sol < Math.max(c.network, need) + SPARE) throw new Error(`this needs about ${fmt(Math.max(c.network, need) + SPARE)} SOL free in your wallet for deposits and fees, and it holds ${fmt(bal.sol)}`);
    // the wallet was read for longer than a price stays fresh: built again, and asked again only if it's a different deal
    if (was && was.opened === b.opened.length && c.gone <= was.gone + 0.002) break;
    const inX = b.opened.reduce((t: number, o: any) => t + o.amountX, 0), inY = b.opened.reduce((t: number, o: any) => t + o.amountY, 0), coinIn = coinIsX(p) ? inX : inY, moneyIn = coinIsX(p) ? inY : inX;
    const steps = Math.max(...b.opened.map((o: any) => o.toBinId)) - Math.min(...b.opened.map((o: any) => o.fromBinId)) + 1; // (one-sided: only that side opens)
    const back = b.before && b.activeBinId >= b.before.lowerBinId && b.activeBinId <= b.before.upperBinId;
    const text = `<dl><dt>Goes back in, fees included</dt><dd>${both(p, inX, inY)}</dd><dt>New range</dt><dd>${steps} price steps at today's price</dd>${costLines(c, b.opened.length)}<dt>Old deposit, back now</dt><dd>about ${fmt(old.length * RENT.position)} SOL</dd></dl>
      ${back && d.state === "out" ? warn("The price is back inside your range right now. You may not need this.") : ""}
      ${coinIn > 0 && !(moneyIn > 0) ? warn(`You only have ${coinSym(p)} here. It will sit above the price and earns once the price rises into it. If the price drops, it's out of range again.`) : ""}
      ${moneyIn > 0 && !(coinIn > 0) ? warn(`You only have ${moneySym(p)} here. It will sit below the price and earns once the price drops into it.`) : ""}
      ${d.fell && coinIn > 0 ? warn("The price has dropped. Moving locks in the lower price: if it climbs back, you will have sold on the way up for less.") : ""}
      ${width < d.bins ? `<p class="small mute">Your old range covered ${d.bins} price steps. ${width} is the widest a move can do.</p>` : ""}
      ${c.gone > (p.feesSol ?? Infinity) ? `<p class="small mute">This costs more than the fees waiting in the pool.</p>` : ""}
      <p class="small mute">Nothing is swapped. It is spread evenly, whatever shape it had. A tiny part may stay in your wallet. If Guardian watched it, turn Guardian on again in My positions. Your wallet asks ${bn(txs.length, "time")}: first to take it out, then to put it back.${d.more ? ` This moves ${old.length} positions. ${d.more} more stay where they are.` : ""}</p>`;
    if (!await ask(`Move ${pairOf(p)} back to the price?`, text, "Move it")) return;
    if (Date.now() - at < 30_000) break;
    was = { opened: b.opened.length, gone: c.gone };
  }
  const outs = b.kinds.filter((k: string) => k === "withdraw").length;
  try {
    const sigs = await sign(txs, (i) => (i < outs ? "take it out" : "put it back at the price"), keys);
    notes.set(p.pool, { kind: "good", html: `${pairOf(p)} is back at the price.${tx(sigs)}` });
  } catch (e: any) {
    const done = e?.sigs?.length || 0;
    // everything is out (or the last withdraw may still land), and something hasn't gone back in
    if (done >= outs || (done === outs - 1 && mayLand(e))) {
      const left: Leg[] = b.opened.slice(Math.max(0, done - outs)).map((o: any) => ({ fromOffset: o.fromBinId - b.activeBinId, toOffset: o.toBinId - b.activeBinId, amountX: o.amountX, amountY: o.amountY, position: o.position }));
      unfinished({ owner: wallet!.address, p, legs: left, old, waitUntil: mayLand(e) ? Date.now() + LAND_MS : 0 }, e);
    } else stopped(p, e, txs.length);
  }
}

const LAND_MS = 150_000; // a sent transaction has landed or expired by then
function unfinished(k: Back, e: any) {
  backs.set(k.p.pool, k);
  const x = k.legs.reduce((t, l) => t + l.amountX, 0), y = k.legs.reduce((t, l) => t + l.amountY, 0), app = `<a href="/app?pool=${esc(k.p.pool)}">Add liquidity</a>`;
  notes.set(k.p.pool, { kind: "warn", html: k.waitUntil
    ? `<b>${pairOf(k.p)}: we couldn't confirm the last step.</b> It may still go through. Anything that came out of the pool is in your wallet: up to ${both(k.p, x, y)}. Wait three minutes, then press the button. It checks the pool first, so nothing goes in twice.`
    : `<b>${pairOf(k.p)}: your money is in your wallet, not in the pool.</b> Taking it out worked. Putting it back didn't: ${why(e)}. That's ${both(k.p, x, y)}. Try again here, or later from ${app}.` });
}

/** Finish a Move whose withdraw landed: put back what's still missing, around the price as it is now. */
async function putBack(k: Back) {
  const p = k.p, wait = k.waitUntil - Date.now();
  if (wait > 0) throw new Error(`the last step may still go through. Try again in ${Math.ceil(wait / 1000)} seconds`);
  say("Checking the pool…");
  const now = await api(`/api/positions?pool=${p.pool}&owner=${k.owner}&fresh=${Date.now()}`), there = new Set((now.positions || []).map((q: any) => q.address));
  if (k.old.some((a) => there.has(a))) { backs.delete(p.pool); notes.set(p.pool, { kind: "info", html: `${pairOf(p)}: the old position is still in the pool, so there's nothing to put back here. Anything that did come out is in your wallet.` }); return; }
  k.old = []; // gone for good: a new position can get the same address
  k.legs = k.legs.filter((l) => !there.has(l.position));
  const done = (sigs: string[] = []) => { backs.delete(p.pool); notes.set(p.pool, { kind: "good", html: `${pairOf(p)} is back at the price.${tx(sigs)}` }); };
  if (!k.legs.length) { done(); return; }
  // never more of the coin than the wallet holds (a coin with a transfer tax gives back a little less)
  const bal = await balances(p), key = coinIsX(p) ? "amountX" : "amountY", want = k.legs.reduce((t, l) => t + l[key], 0);
  if (bal.tokenUnread) throw new Error("couldn't read your wallet's balance. Try again in a minute");
  const f = want > 0 ? Math.min(1, (bal.token * 0.999) / want) : 1;
  const legs = k.legs.map((l) => ({ fromOffset: l.fromOffset, toOffset: l.toOffset, amountX: l.amountX, amountY: l.amountY, [key]: l[key] * f }));
  say("Working out the cost…");
  const keys = newKeys(legs.length);
  const b = await api("/api/build", { pool: p.pool, user: k.owner, legs, slippagePct: 5, positionKeys: keys.map((x) => x.publicKey.toBase58()), pdaPositions: true, register: false });
  if (!b.txs.length) { backs.delete(p.pool); notes.set(p.pool, { kind: "info", html: `${pairOf(p)}: there's too little left to put back. It's in your wallet.` }); return; }
  const txs = storageOnce(readTxs(b.txs)), c = costOf(txs, b.newAccounts), x = legs.reduce((t, l) => t + l.amountX, 0), y = legs.reduce((t, l) => t + l.amountY, 0);
  const need = c.gone + txs.length * RENT.position + SPARE + (p.mintX === SOL_MINT ? x : p.mintY === SOL_MINT ? y : 0);
  if (bal.sol < need) throw new Error(`this needs about ${fmt(need)} SOL in your wallet, and it holds ${fmt(bal.sol)}`);
  if (!await ask(`Put ${pairOf(p)} back?`, `<dl><dt>From your wallet to the pool</dt><dd>${both(p, x, y)}</dd>${costLines(c, txs.length)}</dl><p class="small mute">It goes in around today's price. Nothing is swapped. Your wallet asks ${bn(txs.length, "time")}.</p>`, "Put it back")) return;
  // from here on each leg answers to the address this build gave it
  const idx: number[] = b.legIndex; k.legs = idx.map((i, n) => ({ ...k.legs[i], ...legs[i], position: b.positions[n] }));
  try { done(await sign(txs, () => "put it back at the price", keys)); }
  catch (e: any) { unfinished({ ...k, legs: k.legs.slice(e?.sigs?.length || 0), waitUntil: mayLand(e) ? Date.now() + LAND_MS : 0 }, e); }
}

const run = flow(async (act: string, pool: string) => {
  if (busy) return;
  const p = data?.pools?.find((x: any) => x.pool === pool), k = backs.get(pool);
  if (!wallet || (act === "back" ? wallet.address !== k?.owner : !isMine())) { toast("Connect the wallet that holds these positions first."); return; }
  if (walletMoved(wallet.provider, wallet.address)) { toast("Your wallet is on another account now. Press the wallet button at the top first."); return; }
  if (k && act !== "back") { toast(k.owner === wallet.address ? "The last move of this pool isn't finished. Put it back, or keep it in your wallet, first." : "Another wallet's move in this pool isn't finished. Connect that wallet first."); return; }
  const key = act === "all" ? "all" : pool;
  if (!k) notes.delete(key);
  const before = notes.get(key); busy = true; render();
  try {
    if (act === "all") await claimAll();
    else if (act === "back") await putBack(k!);
    else if (act === "move") await move(p);
    else await manage(p, act as "claim" | "close");
  } catch (e: any) {
    const m = `${act === "all" ? "" : `${pairOf(p ?? k!.p)}: `}${why(e)}.`;
    if (act === "back") toast(m, "err"); // what's waiting in the wallet stays on the page
    else notes.set(key, { kind: "bad", html: `${m} Nothing changed.` });
  }
  const again = notes.get(key) !== before;
  say(again ? "Scanning again…" : ""); render();
  if (again) { await sleep(2500); await scan(shown, true); }
  busy = false; say(""); render();
});

const btn = walletButton($("conn"), (c, restored) => {
  wallet = c;
  if (c && (!restored || !shown)) scan(c.address, true); else render();
});
$("go").addEventListener("click", () => { if (!busy) scan($("w").value, true); });
$("w").addEventListener("keydown", (e: KeyboardEvent) => { if (e.key === "Enter" && !busy) scan($("w").value, true); });
$("out").addEventListener("click", (e: Event) => {
  const b = (e.target as HTMLElement).closest("button[data-act]") as HTMLButtonElement | null; if (!b || busy) return;
  const act = b.dataset.act!, pool = b.dataset.pool || "";
  if (act === "connect") btn.connect();
  else if (act === "keep") { backs.delete(pool); notes.delete(pool); render(); }
  else run(act, pool);
});
// what a move has left in the wallet is only remembered by this page
addEventListener("beforeunload", (e) => { if (busy || backs.size) e.preventDefault(); });
const q = new URL(location.href).searchParams.get("wallet");
if (q) scan(q);
