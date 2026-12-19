// Discover (/discover): trending coins (Jupiter's 1h lists, quality-filtered) with a coin/SOL Meteora pool, their checks, a 1 SOL fee estimate, and a one-tap
// "Add liquidity" into /app. Reads /api/discover (netlify/functions/discover.mjs). Everything from the API is data:
// it is escaped before it touches the page, and links are built here from addresses that are checked first.
import { riskChip } from "./arena-view.mjs";
import { marketsLineHtml } from "./venues-view.mjs";
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const addr = (v: unknown) => (typeof v === "string" && B58.test(v) ? v : "");

// plain numbers everywhere: $1.2M, 0.00123, 3,650% (never 1.2e-3)
export const usd = (v: any) => {
  const n = Number(v); if (v == null || !Number.isFinite(n)) return "?";
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, "")}K`; // $15K, not $15.0K
  return `$${Math.round(n)}`;
};
export const sol = (v: any) => {
  const n = Number(v); if (v == null || !Number.isFinite(n)) return "?";
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const d = Math.min(12, 2 - Math.floor(Math.log10(a)));
  return n.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
};
const pctTxt = (v: any) => { const n = Number(v); if (v == null || !Number.isFinite(n)) return "?"; return `${n > 0 ? "+" : ""}${Math.abs(n) >= 100 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1)}%`; };
const pctCls = (v: any) => (Number(v) > 0 ? "up" : Number(v) < 0 ? "dn" : "");
const apr = (v: any) => { const n = Number(v); return v == null || !Number.isFinite(n) ? "?" : `${Math.round(n).toLocaleString("en-US")}%`; };
const ago = (ms: number) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };

const VERDICT: Record<string, string> = { good: "Fees look good", thin: "Fees are thin", poor: "Fees too low", unknown: "No estimate" };
const MARK: Record<string, string> = { pass: "✓", fail: "✕", unknown: "?" };
const CHEV = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
const EMPTY_IC = `<span class="eic" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg></span>`;

let minMc = 20_000, hideFailed = true;
let data: any = null, loading = false;

// ---- pieces shared by the picks and the full list ----
// a soft colour per coin (from its symbol) behind the first letter; the icon, when there is one, sits on top and is
// removed if it doesn't load, so a missing or broken icon always shows the letter
const hue = (t: string) => { let h = 0; for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
function iconOf(c: any) {
  const sym = String(c.symbol || "?");
  const letter = esc(sym.slice(0, 1).toUpperCase());
  const img = typeof c.icon === "string" && /^https:\/\//.test(c.icon) ? `<img src="${esc(c.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
  return `<span class="ic" aria-hidden="true" style="--h:${hue(sym)}">${letter}${img}</span>`;
}
const symOf = (c: any, mint: string) => (c.symbol ? `$${c.symbol}` : `${mint.slice(0, 4)}…${mint.slice(-4)}`);
const VCLS: Record<string, string> = { good: "pill-good", thin: "pill-warn", poor: "pill-bad", unknown: "" };
function estimate(c: any) {
  const p = c.profit || {};
  const v = VERDICT[p.verdict] ? p.verdict : "unknown";
  const big = p.feesPerDaySol != null
    ? `<div class="big">~${esc(sol(p.feesPerDaySol))} SOL<small> / day in fees</small></div>`
    : `<div class="none">No fee estimate for this pool right now</div>`;
  return `<div class="est">
      <div class="etop"><span class="lbl">Est. for 1 SOL</span><span class="pill ${VCLS[v]}">${esc(VERDICT[v])}</span></div>
      ${big}
      <details><summary>Why?</summary><ul>${(Array.isArray(p.reasons) ? p.reasons : []).map((r: any) => `<li>${esc(r)}</li>`).join("")}</ul></details>
    </div>`;
}
const addHref = (mint: string, pool: string) => `/app?pool=${pool}&ca=${mint}`;

const count = (v: any) => { const n = Number(v); return v == null || !Number.isFinite(n) ? "?" : Math.round(n).toLocaleString("en-US"); };
/** One plain line on why a coin is a pick, from its own numbers. */
export function whyPicked(c: any) {
  const bits: string[] = [];
  const real = Number(c.realBuying1hUsd), mc = Number(c.marketCapUsd), nb = Number(c.netBuyers1h);
  if (real > 0 && mc > 0 && real / mc >= 0.05) bits.push("Lots of real buying for its size");
  else if (real > 0) bits.push("Real buyers stepping in");
  if (nb >= 10) bits.push(`${count(nb)} net new buyers this hour`);
  const dayYield = Number(c.feeAprPct) / 365; // % of the pool paid in fees per day
  if (bits.length < 2 && dayYield >= 1) bits.push("high fees for its pool size");
  else if (bits.length < 2 && dayYield >= 0.3) bits.push("good fees for its pool size");
  if (!bits.length) bits.push(c.trending ? "Trending" : "Steady fees");
  bits.push(`all ${Number(c.total) || 0} checks passed`);
  const s = bits.join(" · ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function pick(c: any, i: number) {
  const mint = addr(c.mint), pool = addr(c.pool);
  if (!mint || !pool) return "";
  return `<article class="pick">
    <div class="head">${iconOf(c)}<div class="who"><div class="nm" title="${esc(symOf(c, mint))}">${esc(symOf(c, mint))}</div><div class="sub" title="${esc(c.name || "")}">${esc(c.name || "")}</div></div><span class="rank">#${i + 1} pick</span></div>
    <p class="why">${esc(whyPicked(c))}</p>
    ${estimate(c)}
    <div class="acts"><a class="btn primary block" href="${addHref(mint, pool)}">Add liquidity</a></div>
  </article>`;
}

function card(c: any, i: number) {
  const mint = addr(c.mint), pool = addr(c.pool);
  if (!mint || !pool) return "";
  const tone = c.failed > 0 ? "r" : c.passed === c.total ? "g" : "y";
  const unknown = Math.max(0, (Number(c.total) || 0) - (Number(c.passed) || 0) - (Number(c.failed) || 0));
  const pillText = c.failed > 0 ? `${c.failed} check${c.failed === 1 ? "" : "s"} failed` : c.passed === c.total ? `All ${Number(c.total) || 0} checks passed` : `${unknown} check${unknown === 1 ? "" : "s"} couldn't be read`;
  const checks = (Array.isArray(c.checks) ? c.checks : []).map((k: any) => {
    const st = ["pass", "fail", "unknown"].includes(k.status) ? k.status : "unknown";
    return `<li class="${st}"><span class="m" aria-label="${st}">${MARK[st]}</span><div><b>${esc(k.label)}</b><span>${esc(k.reason)}</span></div></li>`;
  }).join("");
  const tags = c.trending ? `<span class="pill pill-info" title="${c.realBuying1hUsd != null ? "On Jupiter's trending lists this hour" : "Trading in the last hour is faster than its 24h average"}">Trending</span>` : "";
  const nb = Number(c.netBuyers1h);
  const dex = typeof c.links?.dexscreener === "string" && c.links.dexscreener.startsWith("https://dexscreener.com/") ? c.links.dexscreener : `https://dexscreener.com/solana/${pool}`;
  return `<article class="dcard">
    <div class="head">${iconOf(c)}<div class="who"><div class="nm" title="${esc(symOf(c, mint))}">${esc(symOf(c, mint))}</div><div class="sub" title="${esc(c.name || "")}">${esc(c.name || "")}</div></div>${tags}</div>
    <button class="ckbtn ${tone}" type="button" aria-expanded="false" aria-controls="ck-${i}">${esc(pillText)}<span class="more">Details ${CHEV}</span></button>
    <div class="ckbox" id="ck-${i}" hidden>
      <ul class="checks">${checks}</ul>
      <div class="radar"><button class="linkbtn" type="button" data-radar="${pool}" data-mint="${mint}">Who holds this pool's liquidity? (Rug Radar)</button></div>
    </div>
    <dl class="stats">
      <div><dt>Market cap</dt><dd>${esc(usd(c.marketCapUsd))}</dd></div>
      ${c.realBuying1hUsd != null
        ? `<div><dt title="Buying and selling that Jupiter counts as real people, not bots, in the last hour">Real buying 1h</dt><dd>${esc(usd(c.realBuying1hUsd))}</dd></div>
      <div><dt title="Wallets that bought minus wallets that sold, in the last hour">Net buyers 1h</dt><dd class="${nb > 0 ? "up" : nb < 0 ? "dn" : ""}">${c.netBuyers1h == null ? "?" : `${nb > 0 ? "+" : ""}${esc(count(nb))}`}</dd></div>`
        : `<div><dt>Traded today</dt><dd>${esc(usd(c.volume24hUsd))}</dd></div>
      <div><dt title="The pool's last 24h fees divided by its size, for a year">Pool fee APR</dt><dd>${esc(apr(c.feeAprPct))}</dd></div>`}
      <div><dt>Pool size</dt><dd>${esc(usd(c.tvlUsd))}</dd></div>
      <div><dt>Price 1h</dt><dd class="${pctCls(c.priceChange1hPct)}">${esc(pctTxt(c.priceChange1hPct))}</dd></div>
      <div><dt>Price 24h</dt><dd class="${pctCls(c.priceChange24hPct)}">${esc(pctTxt(c.priceChange24hPct))}</dd></div>
    </dl>
    ${marketsLineHtml(c.markets, esc)}
    ${estimate(c)}
    <div class="acts"><a class="btn ${c.failed > 0 ? "soft" : "primary"} block" href="${addHref(mint, pool)}">Add liquidity</a></div>
    <div class="minor"><a href="https://app.meteora.ag/dlmm/${pool}" target="_blank" rel="noopener noreferrer">Pool on Meteora</a><a href="${esc(dex)}" target="_blank" rel="noopener noreferrer">Chart</a><span class="sc" title="${c.realBuying1hUsd != null ? "Real buying for the coin's size, boosted by a rising price and new buyers; 100 is the best coin right now with no failed check" : "Fees for the pool's size, trading, and checks passed"}">Score ${esc(c.score)}/100</span></div>
  </article>`;
}

/** Best picks: the top 3 by score that pass every check (unknown doesn't count as passed). Never padded. */
export function bestPicks(coins: any[]) {
  return coins.filter((c) => c && c.total > 0 && c.passed === c.total && c.failed === 0)
    .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)).slice(0, 3);
}

function render() {
  if (!data) return;
  const all: any[] = Array.isArray(data.coins) ? data.coins : [];
  // picks
  const picks = bestPicks(all);
  $("picks").innerHTML = picks.length ? picks.map(pick).join("") : `<div class="empty">${EMPTY_IC}<p><b>No coin passes every check right now.</b></p><p class="mute">So there are no picks. That's the checks doing their job; look again later, or browse the full list below.</p></div>`;
  $("picks-sub").textContent = picks.length === 3 ? "The top 3 coins by score that pass every check."
    : picks.length ? `Only ${picks.length === 1 ? "1 coin passes" : `${picks.length} coins pass`} every check right now, so ${picks.length === 1 ? "that's the only pick" : `there are only ${picks.length} picks`}.`
    : "The top coins by score that pass every check.";
  // full list
  const shown = all.filter((c) => !hideFailed || !(c.failed > 0));
  const hidden = all.length - shown.length;
  $("grid").innerHTML = shown.length ? shown.map(card).join("") : `<div class="empty">${EMPTY_IC}
      <p><b>No coins to show with these filters.</b></p>
      <p class="mute">Try a lower market cap${hidden ? ", or show the coins that failed a check (they're marked in red)" : ""}.</p>
      ${hidden ? `<button class="btn" type="button" id="showall">Show ${hidden} coin${hidden === 1 ? "" : "s"} that failed a check</button>` : ""}</div>`;
  document.getElementById("showall")?.addEventListener("click", () => setHide(false));
  const notes: string[] = (Array.isArray(data.notes) ? data.notes : []).slice(0, 5);
  const st = data.stats || {};
  const head = data.mode === "trending"
    ? `${Number(st.jupiterCoins) || 0} trending coins on Jupiter · ${Number(st.passedQuality) || 0} passed the quality filter · ${Number(st.withPool) || 0} have a Meteora pool · showing ${shown.length}${hidden ? ` (${hidden} hidden for a failed check)` : ""}.`
    : `Checked ${Number(data.checked) || 0} busy coins · showing ${shown.length}${hidden ? ` · ${hidden} hidden for a failed check` : ""}.`;
  const lines = [head, ...notes];
  $("notes").innerHTML = lines.map((s) => esc(s)).join("<br>");
  $("notes").hidden = false;
  // icons that fail to load are removed, leaving the coin's first letter underneath
  for (const img of Array.from(document.querySelectorAll(".ic img")) as HTMLImageElement[]) {
    if (img.complete && !img.naturalWidth) img.remove();
    else img.addEventListener("error", () => img.remove(), { once: true });
  }
}

async function load() {
  if (loading) return;
  loading = true;
  ($("refresh") as HTMLButtonElement).disabled = true;
  $("upd").textContent = "Loading…";
  if (data) { $("grid").setAttribute("aria-busy", "true"); $("picks").setAttribute("aria-busy", "true"); }
  try {
    const r = await fetch(`/api/discover?minMc=${minMc}`);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    data = d;
    render();
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (!data) {
      const box = `<div class="empty">${EMPTY_IC}<p><b>Couldn't load coins just now.</b></p><p class="mute">${esc(msg)}</p><button class="btn" type="button" data-retry="1">Try again</button></div>`;
      $("picks").innerHTML = box; $("grid").innerHTML = "";
      $("picks-sub").textContent = "";
    } else { $("notes").textContent = `Couldn't refresh just now (${msg}). Showing the last list.`; $("notes").hidden = false; }
  } finally {
    loading = false;
    ($("refresh") as HTMLButtonElement).disabled = false;
    $("grid").removeAttribute("aria-busy"); $("picks").removeAttribute("aria-busy");
    tick();
  }
}
function tick() { if (!loading) $("upd").textContent = data?.at ? `Updated ${ago(Number(data.at))}` : ""; }

function setHide(on: boolean) { hideFailed = on; $("f-hide").setAttribute("aria-pressed", String(on)); render(); }
function chips(groupId: string, attr: string, set: (v: number) => void) {
  $(groupId).addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest(`button[${attr}]`) as HTMLButtonElement | null;
    if (!b) return;
    for (const x of Array.from($(groupId).querySelectorAll("button"))) x.setAttribute("aria-pressed", String(x === b));
    set(Number(b.getAttribute(attr)) || 0);
    load();
  });
}

// tap the pill to open the checks; tap the Rug Radar link to read who holds the pool's liquidity (on demand)
async function onGridClick(e: Event) {
  const t = e.target as HTMLElement;
  if (t.closest("button[data-retry]")) { load(); return; }
  const pill = t.closest("button.ckbtn") as HTMLButtonElement | null;
  if (pill) {
    const box = document.getElementById(pill.getAttribute("aria-controls") || "");
    if (box) { box.hidden = !box.hidden; pill.setAttribute("aria-expanded", String(!box.hidden)); }
    return;
  }
  const rb = t.closest("button[data-radar]") as HTMLButtonElement | null;
  if (!rb) return;
  const pool = addr(rb.dataset.radar);
  const box = rb.parentElement!;
  if (!pool) return;
  box.innerHTML = `<span class="mute">Reading the pool's liquidity from Solana…</span>`;
  try {
    const r = await fetch(`/api/radar?pool=${pool}`); const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    const flags: any[] = Array.isArray(d.flags) ? d.flags : [], notes: any[] = Array.isArray(d.notes) ? d.notes : [];
    const top = Array.isArray(d.top) && d.top[0] ? `<p class="mute">The biggest liquidity wallet holds ${esc(d.top[0].sharePct)}% of it${d.top[0].dev ? " (it launched the coin)" : ""}.</p>` : "";
    box.innerHTML = `<b>Rug Radar</b>: ${esc(sol(d.totalSol))} SOL of liquidity from ${esc(d.wallets)} wallet${d.wallets === 1 ? "" : "s"}.
      <ul class="checks" style="margin-top:8px">${flags.map((f) => `<li class="fail"><span class="m">✕</span><div><span>${esc(f)}</span></div></li>`).join("")}${notes.map((f) => `<li class="unknown"><span class="m">i</span><div><span>${esc(f)}</span></div></li>`).join("")}</ul>${top}`;
  } catch (err: any) {
    box.innerHTML = `<span class="mute">Rug Radar couldn't read this pool just now (${esc(err?.message ?? err)}). It also runs when you open the coin in the app.</span>`;
  }
  riskInto(box, pool, addr(rb.dataset.mint));
}

// the Pool Risk Score under Rug Radar (/api/risk; it reads Rug Radar's cached answer, so it comes after it)
const RISK_PILL: Record<string, string> = { fewer: "pill-info", some: "pill-warn", high: "pill-bad", veryhigh: "pill-bad" };
async function riskInto(box: HTMLElement, pool: string, mint: string) {
  const el = document.createElement("div");
  el.className = "risk"; el.style.marginTop = "10px";
  el.innerHTML = `<span class="mute">Working out the risk score…</span>`;
  box.append(el);
  try {
    const r = await fetch(`/api/risk?pool=${pool}${mint ? `&mint=${mint}` : ""}`); const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    const c = riskChip(d), parts: any[] = Array.isArray(d.parts) ? d.parts : [];
    el.innerHTML = `<b>Risk score</b> <span class="pill ${RISK_PILL[c.cls] || ""}" title="${esc(c.title || "")}">${esc(c.text)}</span> <span class="mute">${esc(d.band?.label || "")} · higher means riskier</span>
      <ul class="checks" style="margin-top:8px">${parts.map((p) => `<li class="unknown"><span class="m">${esc(Math.round(Number(p.points) || 0))}</span><div><b>${esc(p.label)} (up to ${esc(p.max)})</b><span>${esc(p.detail)}</span></div></li>`).join("")}</ul>
      ${(Array.isArray(d.markets?.lines) ? d.markets.lines : []).slice(0, 2).map((l: any) => `<p class="mute" style="margin:6px 0 0">${esc(l)}</p>`).join("")}
      <p class="mute" style="margin:6px 0 0">${esc(d.disclaimer || "")} <a href="/arena#risk">How the score works</a></p>`;
  } catch (err: any) {
    el.innerHTML = `<span class="mute">Couldn't work out the risk score just now (${esc(err?.message ?? err)}).</span>`;
  }
}

if (typeof document !== "undefined" && document.getElementById("grid")) {
  chips("f-mc", "data-mc", (v) => { minMc = v; });
  $("f-hide").addEventListener("click", () => setHide(!hideFailed));
  $("refresh").addEventListener("click", load);
  $("grid").addEventListener("click", onGridClick);
  $("picks").addEventListener("click", (e) => { if ((e.target as HTMLElement).closest("button[data-retry]")) load(); });
  setInterval(tick, 5000);
  setInterval(() => { if (document.visibilityState === "visible") load(); }, 180_000);
  load();
}
