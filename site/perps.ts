// Morph Perps, paper version (/perps). The maths: netlify/lib/perps-engine.mjs. What a position is worth: netlify/lib/perps.mjs.
// Pretend SOL, kept in this browser only: no account to make, nothing about a person on our side, and still honest after days
// away, because a saved position is only its opening and everything since comes from the pool's real candles.
import { addClosed, addOpen, catchUp, closeNow, fresh, HOUR, load, needed, openAt, payoffAt, plan, SLOT, tooOld, worth } from "../netlify/lib/perps.mjs";
import { cardFrame, cardStats, C, F, H, pnlCss, shareCard, W } from "./pnl-card";
declare const __PERPS_KEY__: string; // site/build.ts: the private page's key, or ""
const $ = (id: string) => document.getElementById(id)! as any;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plain = (v: number, d = 3) => (!v ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString("en-US", { maximumFractionDigits: Math.abs(v) >= 100 ? 1 : d }));
const sol = (v: number) => `${plain(v)} SOL`, sign = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${plain(Math.abs(v))}`, tone = (v: number) => (v > 0 ? "up" : v < 0 ? "dn" : "");
const moved = (a: number, b: number) => { const v = (b / a - 1) * 100; return `${v > 0 ? "+" : v < 0 ? "−" : ""}${pct(Math.abs(v))}`; };
const pct = (v: number) => `${v >= 10 ? Math.round(v) : v.toFixed(1)}%`, hrs = (h: number) => (h < 1 ? "under an hour" : h < 1.5 ? "about an hour" : h < 48 ? `about ${Math.round(h)} hours` : `about ${Math.round(h / 24)} days`);
const label = (x: any) => x.symbol || `${x.coin.slice(0, 4)}…${x.coin.slice(-4)}`;
const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, KEY = "morph-perps";
let memory: string | null = null; // when the browser's storage is blocked or full: the newest state, for this visit only
const state = () => { if (memory != null) return load(memory); try { return load(localStorage.getItem(KEY)); } catch { return fresh(); } };
const save = (s: any) => { const t = JSON.stringify(s); try { localStorage.setItem(KEY, t); memory = null; } catch { memory = t; } draw(); };
const url = (q: string) => `/api/perps${q}${__PERPS_KEY__ ? `${q ? "&" : "?"}t=${__PERPS_KEY__}` : ""}`;
const api = async (q: string) => { const r = await fetch(url(q)), j = await r.json().catch(() => null); if (!r.ok || !j) throw new Error(j?.error || "Couldn't read this just now. Try again in a minute."); return j; };
const count = (e: any) => { fetch(url(""), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(e) }).catch(() => {}); };

// ---------- the form
let pools: any[] = [], r: any = null, side: "long" | "short" = "long", run = 0, mineOnly = { size: false, budget: false }, now: any = null; // now: the plan on screen
const legsIn = (pool: string, but = "") => state().open.filter((p: any) => p.pool === pool && p.id !== but).flatMap((p: any) => p.pos.legs);
const say = (t: string, bad = false) => { $("msg").textContent = t; $("msg").className = `small ${bad ? "err" : ""}`; };
function chips() {
  const q = $("coin").value.trim().toLowerCase(), hit = ADDR.test($("coin").value.trim()) ? [] : pools.filter((p) => !q || `${p.symbol} ${p.name}`.toLowerCase().includes(q));
  $("list").innerHTML = hit.map((p) => `<button type="button" data-pool="${esc(p.pool)}" aria-pressed="${r?.pool === p.pool}">${p.icon ? `<img src="${esc(p.icon)}" alt="" onerror="this.remove()">` : ""}${esc(label(p))}</button>`).join("") || (q && !ADDR.test($("coin").value.trim()) && pools.length ? `<span class="small mute">Not on the list. Paste the coin's address to try it.</span>` : "");
}
async function choose(q: string, quiet = false) {
  const mine = ++run; if (!quiet) { r = null; now = null; say("Reading the pool…"); show(); chips(); }
  try { const j = await api(q); if (mine !== run) return; const first = r?.pool !== j.reading.pool; r = j.reading; if (first) { mineOnly = { size: false, budget: false }; $("width").value = ""; } if (!quiet) say(""); show(); chips(); }
  catch (e: any) { if (mine === run && !quiet) say(e.message, true); }
}
const typed = (id: string) => ($(id).value.trim() === "" ? undefined : Number($(id).value));
function show() {
  $("pick").hidden = !r; $("go").disabled = true;
  if (!r) { $("tell").innerHTML = `<p class="mute">Pick a coin to see it.</p>`; return; }
  $("pick").innerHTML = `<b>${esc(label(r))}</b><span class="mute">${plain(r.price)} SOL</span>`;
  const w = typed("width");
  now = plan(r, side, { size: mineOnly.size ? typed("size") ?? NaN : undefined, budget: mineOnly.budget ? typed("budget") ?? NaN : undefined, hours: typed("hours") ?? 24, width: w === undefined ? undefined : w / 100 }, legsIn(r.pool));
  const q = now.q, s = state();
  if (q && !mineOnly.size) $("size").value = q.size;
  if (q && !mineOnly.budget) $("budget").value = q.budget;
  const why = [...now.why, ...(q && q.budget > s.balance ? [`Your pretend balance is ${sol(s.balance)}, less than this budget.`] : [])];
  if (why.length) { $("tell").innerHTML = why.map((x: string) => `<div class="notice notice-warn">${esc(x)}</div>`).join(""); }
  if (!q || !q.legs.length) { $("deep").textContent = ""; for (const id of ["size", "budget"] as const) if (!mineOnly[id]) $(id).value = ""; return; } // (never the last coin's numbers)
  if (!why.length) $("tell").innerHTML = tell(q);
  $("go").disabled = why.length > 0; $("go").textContent = `Open paper ${side}`;
  $("deep").innerHTML = `<p>Your range is the ${pct(now.width * 100)} ${side === "short" ? "below" : "above"} the price. Size is ${pct(q.share * 100)} of the pool's liquidity there, and ${plain(q.leverage, 1)} times your budget. Rent runs at about ${sol(q.perHour)} an hour while the price is in the range, at the last day's pace. The pool's swap fee is ${plain(r.fee * 100)}%. A wide range pays later, a narrow one costs more rent for each SOL of size.</p>`;
}
/** The trade in plain words. Every number is the engine's, closing through the pool as it is now. */
function tell(q: any) {
  const move = needed(r, q), dir = q.side === "short" ? "fall" : "rise", d = q.side === "short" ? -1 : 1;
  const rows = [5, 10, 25, 50].map((m) => { const back = payoffAt(r, q.legs, q.side, r.price * (1 + (d * m) / 100)) - q.budget; return `<tr><td>${dir === "fall" ? "Falls" : "Rises"} ${m}%</td><td class="${tone(back)}">${sign(back)} SOL</td></tr>`; }).join("");
  return `<ul class="say">
    <li><b>You can lose ${sol(q.budget)}</b> at most, all pretend.</li>
    <li>${q.side === "short" ? `<b>You can win up to about ${sol(q.size - q.budget)}</b>, if the coin goes to nearly nothing.` : "<b>There is no fixed limit</b> to what you can win. It grows with the price."}</li>
    <li>To come out ahead, ${esc(label(r))} has to ${move == null ? `${dir} further than we can check here` : `<b>${dir} about ${pct(Math.ceil(move * 1000) / 10)} or more</b>`}, and still be there when you close. That's if all your rent gets used. If less is used, less is enough.</li>
    <li>Your budget lasts <b>${hrs(q.estHours)}</b> if trading stays like the last day. A busy market uses it up sooner. It ends after ${q.hours} hours in any case.</li></ul>
    <table class="if"><tr><th>If the price</th><th>You'd be up or down</th></tr><tr><td>Doesn't move your way</td><td class="dn">${sign(-q.budget)} SOL</td></tr>${rows}</table>
    <p class="fine">After a full budget of rent and the cost of closing.</p>`;
}
async function openTrade() {
  if (!r) return;
  $("go").disabled = true; say("Opening at the last price we read…");
  try {
    mineOnly = { size: true, budget: true }; // exactly the size and budget on screen, at the newest reading (up to a minute old)
    await choose(`?pool=${r.pool}`, true); const q = now?.q;
    if (!q || now.why.length) throw new Error(now?.why[0] ?? "Couldn't read this pool just now. Try again.");
    save(addOpen(state(), openAt(r, q))); count({ event: "open", side: q.side, pool: r.pool, budget: q.budget });
    mineOnly = { size: false, budget: false }; say("Opened. It keeps running while you're away."); show(); update();
  } catch (e: any) { say(e.message, true); show(); }
}

// ---------- open positions
const live = new Map<string, any>(); // id → { x, r, candles } brought up to date, or { error }
let line: Promise<any> = Promise.resolve(), asked = 0;
/** Read all open positions again, or only one, in one request. One after another: whoever waits for it gets a reading made after they asked. */
const update = (id = "") => (line = line.then(() => refresh(id)).catch(() => {}));
async function refresh(id: string) {
  const list = state().open.filter((p: any) => !id || p.id === id); if (!list.length) return;
  const from = (p: any) => { const a = Math.floor(p.pos.openedAt / SLOT) * SLOT, had = live.get(p.id)?.candles; return had?.length ? Math.max(a, had.at(-1).t * 1000 - HOUR) : a; }; // (the last hour again: candles can come late)
  try {
    const j = await api(`?trades=${list.map((p: any) => `${p.pool}:${from(p)}:${p.pos.until}`).join(",")}`);
    list.forEach((p: any, i: number) => {
      const t = j.trades[i], reading = j.readings[p.pool];
      try {
        if (t.old) return finish(p.id, tooOld(p));
        if (t.error) throw new Error(t.error);
        const candles = [...(live.get(p.id)?.candles ?? []).filter((c: any) => !(c.t >= t.candles[0]?.t)), ...t.candles], x: any = catchUp(p, reading, candles);
        if (x.end) finish(p.id, x); else live.set(p.id, { x, r: reading, candles });
      } catch (e: any) { live.set(p.id, { ...live.get(p.id), error: e.message }); }
    });
    if (r && j.readings[r.pool] && !$("f").contains(document.activeElement)) { r = j.readings[r.pool]; show(); }
  } catch (e: any) { for (const p of list) live.set(p.id, { ...live.get(p.id), error: e.message }); }
  asked = Date.now(); draw();
}
function finish(id: string, x: any) {
  const s = state(), p = s.open.find((o: any) => o.id === id); if (!p) return; // (another tab did it)
  save(addClosed(s, id, x)); live.delete(id); count({ event: "close", side: p.pos.side, pool: p.pool, budget: p.pos.budget, result: x.end.pnl / p.pos.budget });
}
async function closeTrade(id: string) {
  await update(id); const l = live.get(id), p = state().open.find((o: any) => o.id === id); if (!p) return;
  if (!l?.x || l.error) return say(l?.error || "Couldn't read this pool just now. Nothing was closed.", true), draw();
  if (l.x.ending) return say("It has already ended. The final price comes in a few minutes."), draw();
  finish(id, { ...l.x, end: closeNow(l.x, l.r, [...p.pos.legs, ...legsIn(p.pool, id)]) });
}
const left = (ms: number) => (ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} min` : `${Math.round(ms / 3600e3)} h`);
const gap = (ms: number) => (ms > 60e3 ? `<p class="fine">Price history is missing for ${left(ms)} of this trade. That part is charged at the pool's usual pace.</p>` : "");
const tag = (s: string) => `<span class="pill ${s === "long" ? "pill-good" : "pill-bad"}">${s === "long" ? "Long" : "Short"}</span>`;
function openRow(p: any) {
  const l = live.get(p.id), x = l?.x, o = p.pos, head = `<div class="row1"><b>${esc(label(p))}</b>${tag(o.side)}</div>`;
  if (!x) return `<div class="card">${head}<p class="mute">${esc(l?.error || "Working out what happened since…")}</p></div>`;
  const v = worth(x, l.r, [...o.legs, ...legsIn(p.pool, p.id)]), used = Math.min(1, x.pos.rent / o.budget);
  return `<div class="card">${head}<div class="row1" style="margin-top:8px"><span class="big ${tone(v.pnl)}">${sign(v.pnl)} SOL</span><span class="mute small">${x.ending ? "ended, final price in a few minutes" : "if you close now"}</span></div>
    <div class="meter" role="img" aria-label="${Math.round(used * 100)}% of the rent budget used"><i style="width:${Math.max(1, used * 100)}%"></i></div>
    <div class="facts"><span>Rent used <b>${plain(x.pos.rent)} of ${sol(o.budget)}</b></span><span>Time left <b>${left(o.until - x.pos.meteredAt)}</b></span><span>Size <b>${sol(o.size)}</b></span><span>Price <b>${plain(o.entry)} → ${plain(l.r.price)}</b> (${moved(o.entry, l.r.price)})</span></div>
    ${gap(x.missing)}${l.error ? `<p class="fine dn">${esc(l.error)} Showing the last numbers.</p>` : ""}${x.ending ? "" : `<div class="acts"><button class="btn" type="button" data-close="${esc(p.id)}">Close</button></div>`}</div>`;
}
const WHY: any = { closed: "You closed it", "time limit": "Time ran out", "rent ran out": "Rent ran out", "too old": "Left over 60 days, price history gone" };
const closedRow = (c: any) => `<div class="card"><div class="row1"><b>${esc(label(c))}</b>${tag(c.side)}</div><div class="row1" style="margin-top:6px"><span class="big ${tone(c.pnl)}">${sign(c.pnl)} SOL</span><span class="mute small">${esc(WHY[c.reason] ?? "")} · ${new Date(c.closedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span></div>
  <div class="facts" style="margin-top:6px"><span>Rent paid <b>${plain(c.rent)} of ${sol(c.budget)}</b></span>${c.reason === "too old" ? "" : `<span>Price <b>${plain(c.entry)} → ${plain(c.price)}</b> (${moved(c.entry, c.price)})</span>`}</div>${gap(c.missing)}${c.reason === "too old" ? "" : `<div class="acts"><button class="btn" type="button" data-card="${esc(c.id)}">Share card</button></div>`}</div>`;
let all = false;
function draw() {
  const s = state();
  $("bal").textContent = sol(s.balance); $("res").textContent = `${sign(s.result)} SOL`; $("res").className = tone(s.result);
  $("open").hidden = !s.open.length; $("openlist").innerHTML = s.open.map(openRow).join("");
  $("when").textContent = asked ? `Read from the pools at ${new Date(asked).toLocaleTimeString("en-US")}. Prices can be up to a minute old.${memory == null ? "" : " Your browser can't save right now, so this is kept only while the page is open."}` : "";
  $("closed").hidden = !s.closed.length; $("score").textContent = `${s.trades} closed, ${s.won} of them won.`;
  $("closedlist").innerHTML = [...s.closed].sort((a: any, b: any) => b.closedAt - a.closedAt).slice(0, all ? undefined : 5).map(closedRow).join("") + (s.closed.length > 5 && !all ? `<button class="btn" type="button" id="all">Show all</button>` : "");
}

// ---------- the share card: the site's PNL card, and it always says Paper trade
export async function paint(cv: HTMLCanvasElement, c: any) {
  const x = await cardFrame(cv); if (!x) return;
  const name = `${c.side === "long" ? "Long" : "Short"} ${label(c)}`, big = `${c.pnl > 0 ? "+" : c.pnl < 0 ? "−" : ""}${pct(Math.abs((100 * c.pnl) / c.budget))}`;
  x.save(); x.beginPath(); x.rect(0, 272, W, 146); x.clip(); x.fillStyle = "rgba(196,168,255,0.3)"; x.font = F(800, 46); // behind the number, all over: no crop of the number leaves it out
  for (let i = 0; i < 3; i++) x.fillText("PAPER TRADE   ".repeat(5), 56 - (i % 2) * 170, 312 + i * 48); x.restore();
  x.fillStyle = C.ink; x.font = F(700, 52); x.fillText(name.length > 24 ? `${name.slice(0, 23)}…` : name, 56, 212);
  x.fillStyle = C.acc; x.font = F(700, 26); x.fillText("PAPER TRADE", 58, 254); x.fillStyle = C.mute; x.font = F(500, 24); x.fillText("pretend SOL, real prices", 58 + 196, 254);
  x.fillStyle = c.pnl > 0 ? C.up : c.pnl < 0 ? C.down : C.ink; x.font = F(700, big.length > 8 ? 96 : 124); x.fillText(big, 50, 400);
  x.font = F(600, 34); x.fillText(`${sign(c.pnl)} pretend SOL on a rent budget of ${plain(c.budget)}`, 58, 456);
  cardStats(x, [["Rent paid", sol(c.rent)], ["Size", sol(c.size)], ["Price moved", moved(c.entry, c.price)]], "Paper trade on Morph Perps");
}
function card(c: any) {
  const d = document.createElement("dialog"); d.className = "pnl";
  d.innerHTML = `<div class="ph"><b>Paper trade card</b><button class="x" value="x" aria-label="Close">×</button></div><canvas width="${W}" height="${H}"></canvas><div class="pa" style="margin-top:12px"><button class="btn" data-a="copy">Copy image</button><button class="btn" data-a="dl">Download</button><button class="btn primary" data-a="x">Post on X</button></div>`;
  document.body.append(d); d.showModal(); const cv = d.querySelector("canvas")!; paint(cv, c);
  d.addEventListener("click", (e) => { const t = e.target as HTMLElement, a = t.dataset.a; if (t === d || t.classList.contains("x")) { d.close(); d.remove(); } else if (a) shareCard(cv, a, "morph-paper-trade.png", `Paper trade: ${pct(Math.abs((100 * c.pnl) / c.budget))} ${c.pnl >= 0 ? "up" : "down"} on a ${c.side}, pretend SOL.\n\nmorphliquidity.fun${__PERPS_KEY__ ? "" : "/perps"}`); });
  d.addEventListener("cancel", () => d.remove());
}

{
  document.head.append(Object.assign(document.createElement("style"), { textContent: pnlCss }));
  draw(); show(); update();
  api("").then((j) => { pools = j.pools; chips(); if (!r && !run && !$("coin").value) choose(`?pool=${pools[0].pool}`); }).catch((e) => { $("list").innerHTML = `<span class="small mute">${esc(e.message)}</span>`; });
  $("f").addEventListener("submit", (e: any) => { e.preventDefault(); openTrade(); });
  $("coin").addEventListener("input", () => { const v = $("coin").value.trim(); chips(); if (ADDR.test(v) && v !== r?.coin) choose(`?coin=${v}`); });
  $("coin").addEventListener("keydown", (e: any) => { if (e.key === "Enter") e.preventDefault(); });
  $("list").addEventListener("click", (e: any) => { const b = e.target.closest?.("[data-pool]"); if (b) { $("coin").value = ""; choose(`?pool=${b.dataset.pool}`); } });
  document.querySelectorAll<HTMLElement>("[data-side]").forEach((b) => b.addEventListener("click", () => { side = b.dataset.side as any; document.querySelectorAll<HTMLElement>("[data-side]").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); mineOnly.budget = false; $("width").value = ""; show(); }));
  $("size").addEventListener("input", () => { mineOnly.size = $("size").value !== ""; mineOnly.budget = false; show(); });
  $("budget").addEventListener("input", () => { mineOnly.budget = true; show(); });
  for (const id of ["hours", "width"]) $(id).addEventListener("input", () => { mineOnly.budget = false; show(); });
  $("reset").addEventListener("click", () => { if (confirm("Start again with 10 pretend SOL? Your open positions and history here are removed.")) { live.clear(); save(fresh()); show(); } });
  document.addEventListener("click", (e: any) => { const t = e.target.closest?.("[data-close],[data-card],#all"); if (!t) return; if (t.id === "all") { all = true; draw(); } else if (t.dataset.card) card(state().closed.find((c: any) => c.id === t.dataset.card)); else { t.disabled = true; t.textContent = "Closing…"; closeTrade(t.dataset.close); } });
  window.addEventListener("storage", (e) => { if (e.key === KEY) { draw(); show(); } });
  // one refresh for everything, once a minute, never while the tab is hidden. The form's pool comes along when a position is in it.
  let last = Date.now();
  const tick = async () => { if (document.hidden) return; last = Date.now(); const had = r?.pool; await update(); if (r && r.pool === had && !state().open.some((p: any) => p.pool === had) && !$("f").contains(document.activeElement)) choose(`?pool=${had}`, true); };
  setInterval(tick, 60_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - last > 60_000) tick(); });
}
