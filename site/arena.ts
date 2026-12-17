// Arena (/arena): the Truth Card Leaderboard, the current Season and its badges, and a Pool Risk Score chip per row.
// Reads /api/arena (netlify/functions/arena.mjs) and /api/risk (netlify/functions/risk.mjs, one pool at a time, a few
// in parallel). The HTML pieces live in site/arena-view.mjs (tested in test/arena.test.mjs).
import { esc, rowHtml, seasonHtml, lastSeasonHtml, riskChip, riskPartsHtml } from "./arena-view.mjs";

const $ = (id: string) => document.getElementById(id)!;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EMPTY = (title: string, body: string) => `<div class="empty"><p><b>${esc(title)}</b></p><p class="mute">${esc(body)}</p></div>`;
let data: any = null;
const risks = new Map<string, any>(); // pool -> /api/risk answer (or { error })

function render() {
  const now = Date.now();
  $("season").innerHTML = seasonHtml(data.season, now) + lastSeasonHtml(data.lastSeason);
  const board: any[] = Array.isArray(data.board) ? data.board : [];
  const rookies: any[] = Array.isArray(data.rookies) ? data.rookies : [];
  const standings: any[] = Array.isArray(data.season?.standings) ? data.season.standings : [];
  $("board").innerHTML = board.length ? board.map((e, i) => rowHtml(e, i, { now })).join("")
    : EMPTY("No keeper has 7 days on its Truth Card yet.", "Keepers show up here once they've run a week with at least 0.1 SOL in their positions, checked on-chain. Newer ones are in Rookies below.");
  $("rookies").innerHTML = rookies.length ? rookies.map((e, i) => rowHtml(e, i, { now })).join("")
    : EMPTY("No rookies right now.", "A keeper with under 7 days on its Truth Card shows up here.");
  ($("standings-sec") as HTMLElement).hidden = !data.season?.live;
  if (data.season?.live) $("standings").innerHTML = standings.length ? standings.map((e, i) => rowHtml(e, i, { now, season: true })).join("")
    : EMPTY("Nothing measured this season yet.", "A keeper counts once it has reported during the season and has a daily snapshot from before it began (or started this season).");
  const c = data.counts || {};
  const bits = [`${Number(c.verified) || 0} verified keepers`, `${Number(c.ranked) || 0} on the board`, `${Number(c.rookies) || 0} rookies`];
  if (c.tooSmall) bits.push(`${Number(c.tooSmall)} under 0.1 SOL on-chain`);
  if (c.underReview) bits.push(`${Number(c.underReview)} under review`);
  if (c.checkingHistory) bits.push(`${Number(c.checkingHistory)} still having their deposit history read`);
  if (c.noTruthCard) bits.push(`${Number(c.noTruthCard)} without a Truth Card yet`);
  $("notes").textContent = bits.join(" · ") + ".";
  ($("notes") as HTMLElement).hidden = false;
  loadRisks();
}

function paintChip(btn: HTMLButtonElement, r: any) {
  if (!r || r.error) { btn.textContent = "Risk ?"; btn.title = r?.error ? `Couldn't read the risk score: ${r.error}` : ""; btn.disabled = true; return; }
  const c = riskChip(r);
  btn.textContent = c.text; btn.title = c.title || ""; btn.className = `rchip ${c.cls}`; btn.disabled = false;
}

// risk chips: read only for rows on (or near) the screen, 3 at a time; each answer is cached at the CDN for 10 minutes,
// so a long board doesn't ask Solana about every pool at once
const queue: string[] = [];
let busy = 0;
async function pump() {
  while (busy < 3 && queue.length) {
    const pool = queue.shift()!;
    if (risks.has(pool)) continue;
    busy++;
    risks.set(pool, null); // asked
    const row = document.querySelector(`article[data-pool="${pool}"]`) as HTMLElement | null;
    const mint = row?.dataset.mint && B58.test(row.dataset.mint) ? `&mint=${row.dataset.mint}` : "";
    (async () => {
      try {
        const r = await fetch(`/api/risk?pool=${pool}${mint}`); const d = await r.json().catch(() => ({}));
        risks.set(pool, r.ok ? d : { error: d.error || `HTTP ${r.status}` });
        if (r.ok && Array.isArray(d.formula) && d.formula.length) $("formula").innerHTML = d.formula.map((s: string) => `<li>${esc(s)}</li>`).join("");
      } catch (e: any) { risks.set(pool, { error: String(e?.message ?? e) }); }
      for (const b of Array.from(document.querySelectorAll(`button[data-risk="${pool}"]`)) as HTMLButtonElement[]) paintChip(b, risks.get(pool));
      busy--; pump();
    })();
  }
}
const seen = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    seen!.unobserve(en.target);
    const pool = (en.target as HTMLElement).dataset.pool || "";
    if (B58.test(pool) && !risks.has(pool) && !queue.includes(pool)) queue.push(pool);
  }
  pump();
}, { rootMargin: "200px 0px" }) : null;
function loadRisks() {
  for (const b of Array.from(document.querySelectorAll("button[data-risk]")) as HTMLButtonElement[]) {
    const pool = b.dataset.risk || "";
    if (risks.get(pool)) paintChip(b, risks.get(pool));
  }
  for (const row of Array.from(document.querySelectorAll("article.row[data-pool]")) as HTMLElement[]) {
    const pool = row.dataset.pool || "";
    if (!B58.test(pool) || risks.has(pool)) continue;
    if (seen) seen.observe(row); else if (!queue.includes(pool)) queue.push(pool);
  }
  pump();
}

// tap a chip to see its parts
document.addEventListener("click", (ev) => {
  const btn = (ev.target as HTMLElement).closest("button[data-risk]") as HTMLButtonElement | null;
  if (!btn || btn.disabled) return;
  const row = btn.closest("article.row") as HTMLElement | null; if (!row) return;
  const open = row.querySelector(".rbox");
  if (open) { open.remove(); btn.setAttribute("aria-expanded", "false"); return; }
  const r = risks.get(btn.dataset.risk || ""); if (!r || r.error) return;
  const box = document.createElement("div"); box.className = "rbox"; box.innerHTML = riskPartsHtml(r);
  row.append(box); btn.setAttribute("aria-expanded", "true");
});

async function load() {
  try {
    const r = await fetch("/api/arena"); const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    data = d; render();
  } catch (e: any) {
    if (!data) {
      $("board").innerHTML = EMPTY("Couldn't load the board just now.", String(e?.message ?? e));
      $("season").innerHTML = `<p class="mute" style="margin:0">Season 1 starts Dec 21.</p>`;
      $("rookies").innerHTML = "";
    }
  }
}

if (typeof document !== "undefined" && document.getElementById("board")) {
  if (location.hash === "#risk") (document.getElementById("risk") as HTMLDetailsElement | null)?.setAttribute("open", ""); // Discover's "How the score works"
  load(); setInterval(() => { if (document.visibilityState === "visible") load(); }, 300_000); }
