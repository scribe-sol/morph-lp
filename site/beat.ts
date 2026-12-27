// /beat: Beat the Hive. Everything shown comes from /api/beat; names and symbols are other people's words, so always escaped.
import { shapeWeights } from "../netlify/lib/seeit.mjs";
const $ = (id: string) => document.getElementById(id)! as any, esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const KIND: Record<string, [string, string]> = { spot: ["Even", "The same amount everywhere. Steady fees across the range."], curve: ["Peak", "Most of it right at the price. More fees while the price stays, less when it runs."], bidAsk: ["Edges", "Most of it far from the price. Waits for big moves."], solWall: ["Wall", "Buys below the price, heaviest at the bottom."] };
const pct = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(2)}%`, coinOf = (m: any) => (m.symbol ? `$${m.symbol}` : `${m.coin.slice(0, 4)}…${m.coin.slice(-4)}`);
const what = (s: any, p?: number) => `${KIND[s.kind]?.[0] ?? s.kind}${p != null ? (s.kind === "solWall" ? ` ${p}% deep` : ` ±${p}%`) : ""}`, time = (t: number) => new Date(t * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
let kind = "spot";
function draw() {
  const w = Number($("width").value), n = 61, ws = shapeWeights(kind, 30), top = Math.max(...ws);
  $("wv").textContent = kind === "solWall" ? `${w}% below the price` : `${w}% each side of the price`; $("about").textContent = KIND[kind][1];
  $("shape").innerHTML = Array.from(ws, (v: number, i: number) => { const h = Math.max(2, (v / top) * 170); return `<rect x="${i * 10 + 1}" y="${186 - h}" width="8" height="${h}" rx="2" fill="var(--acc)" opacity="${i <= 30 ? 1 : 0.45}"/>`; }).join("") + `<line x1="305" x2="305" y1="0" y2="190" stroke="var(--ink)" stroke-width="2" opacity=".6"/>`;
  document.querySelectorAll("#kinds button").forEach((b: any) => b.setAttribute("aria-pressed", String(b.dataset.k === kind)));
}
$("kinds").innerHTML = Object.entries(KIND).map(([k, [l]]) => `<button type="button" data-k="${k}">${l}</button>`).join("");
$("kinds").onclick = (e: any) => { const k = e.target.closest("button")?.dataset.k; if (k) { kind = k; draw(); } };
$("width").oninput = draw; draw();

function showMatch(m: any) {
  const now = Date.now() / 1000, r = m.result ?? m.soFar, box = $("match"), done = !!m.result, link = `https://morphliquidity.fun/beat?m=${m.id}`;
  const head = m.void ? "Not judged" : done ? (r.winner === "you" ? `${esc(m.name)} beat the Hive` : r.winner === "hive" ? "The Hive won" : "It's a draw") : now < m.start ? "Locked in" : now < m.end ? "Running" : "Being judged";
  const sub = m.void ? esc(m.void) : done ? "24 hours of real trading" : now < m.start ? `Starts ${time(m.start)}, ends ${time(m.end)}` : now >= m.end ? "The 24 hours are over. The result comes once all the trading data is in, usually within the hour." : `Ends ${time(m.end)}. ${r ? "The score so far:" : "First score after an hour of trading."}`;
  const side = (n: string, s: any, p: number, x: any, win: boolean, by = "") => `<div class="side${win ? " win" : ""}"><small>${n}</small><b>${x ? pct(x.pct) : "–"}</b><small>${s ? what(s, p) + by : "Secret until the match starts"}</small>${x ? `<small>against holding · ${x.fees.toFixed(4)} SOL fees · moved ${x.moves}×</small>` : ""}</div>`;
  const say = done ? (r.winner === "you" ? `I beat the Hive on ${coinOf(m)}: ${pct(r.you.pct)} vs ${pct(r.hive.pct)} in 24 hours. Practice match, no real money.` : r.winner === "hive" ? `The Hive got me on ${coinOf(m)}. Think you can beat it?` : `I drew with the Hive on ${coinOf(m)}.`) : `I'm up against the Hive on ${coinOf(m)}. 24 hours, same coin, same practice SOL.`;
  box.innerHTML = `<h2 style="margin:0;font-size:26px">${head} <span class="mute" style="font-weight:400">· ${esc(coinOf(m))}</span></h2><p class="mute" style="margin:6px 0 0">${sub}</p>
    <div class="vs">${side(esc(m.name), m.you, m.youPct, r?.you, done && r.winner === "you")}${side("The Hive", m.hive, m.hivePct, r?.hive, done && r.winner === "hive", m.hive?.by ? ` · ${esc(m.hive.by)}'s shape` : "")}</div>
    <div class="btn-row"><a class="btn soft" target="_blank" rel="noopener" href="https://x.com/intent/post?text=${encodeURIComponent(say)}&url=${encodeURIComponent(link)}">Share on X</a><a class="btn" href="/api/beat-card?m=${m.id}" target="_blank" rel="noopener">See the card</a><a class="btn" href="/beat">New match</a></div>
    <p class="small mute" style="margin:12px 0 0">Practice match. No real money. Keep this link to see the result: <a href="/beat?m=${m.id}">morphliquidity.fun/beat?m=${m.id}</a></p>`;
  box.hidden = false; $("game").hidden = true;
}
const id = new URLSearchParams(location.search).get("m") || "";
async function loadMatch(i: string) {
  try { const r = await fetch(`/api/beat?m=${encodeURIComponent(i)}`), j = await r.json(); if (!r.ok) throw new Error(j.error); showMatch(j.match); }
  catch (e: any) { $("msg").textContent = e.message || "Couldn't open that match."; }
}
$("go").onclick = async () => {
  const b = $("go"), msg = $("msg"); b.disabled = true; msg.textContent = "Reading the coin and asking the Hive…";
  try {
    const r = await fetch("/api/beat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ coin: $("coin").value, kind, width: Number($("width").value), name: $("name").value }) }), j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "That didn't work. Try again in a minute.");
    history.replaceState(null, "", `/beat?m=${j.match.id}`); msg.textContent = ""; showMatch(j.match); $("match").scrollIntoView({ block: "start" }); board();
  } catch (e: any) { msg.textContent = e.message; } finally { b.disabled = false; }
};
const row = (a: string, b: string, href = "") => `<${href ? `a href="${href}"` : "div"} class="card rw"><span>${a}</span><span>${b}</span></${href ? "a" : "div"}>`, none = (t: string) => `<p class="mute" style="margin:0">${t}</p>`;
async function board() {
  try {
    const r = await fetch("/api/beat"), d = await r.json(); if (!r.ok) throw 0;
    $("t-you").textContent = d.totals.you; $("t-hive").textContent = d.totals.hive; $("t-open").textContent = d.openCount;
    $("players").innerHTML = d.players.map((p: any, i: number) => row(`${i + 1}. <b>${esc(p.name)}</b>`, `${p.won} won · ${p.lost} lost${p.drew ? ` · ${p.drew} drawn` : ""}`)).join("") || none("Nobody yet. The first result lands a day after the first match.");
    $("champs").innerHTML = d.champs.map((c: any) => row(`<b>${esc(c.name)}</b>`, `${esc(c.kind)}${c.symbol ? `, won on $${esc(c.symbol)}` : ""}`)).join("") || none("None yet. Be the first.");
    const line = (m: any) => row(`<b>${esc(m.name)}</b> vs the Hive · ${esc(coinOf(m))}`, m.void ? "Not judged" : m.result ? `${m.result.winner === "you" ? "Won" : m.result.winner === "hive" ? "Lost" : "Draw"} ${pct(m.result.you.pct)} vs ${pct(m.result.hive.pct)}` : m.end < Date.now() / 1000 ? "Being judged" : `Ends ${time(m.end)}`, `/beat?m=${encodeURIComponent(m.id)}`);
    $("matches").innerHTML = [...d.open, ...d.recent].map(line).join("") || none("No matches yet.");
  } catch { if (!$("players").innerHTML) $("players").innerHTML = none("Couldn't load the board just now."); }
}
if (id) loadMatch(id); board(); setInterval(() => { if (!document.hidden) { board(); const i = new URLSearchParams(location.search).get("m"); if (i) loadMatch(i); } }, 120_000);
