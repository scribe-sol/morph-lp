// Copy-Swarm board (/genomes): every live Swarm's Shape Genome, ranked, with download / use / run / copy-id actions.
import { genomeRef, GENOME_REF } from "../netlify/lib/genomeref.mjs";
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// plain decimals, never scientific notation
const fmt = (v: number) => (!v ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString("en-US", { maximumSignificantDigits: 4, useGrouping: false }));
const short = (a: string | null | undefined) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "—");
const pct = (v: number | null | undefined) => (v == null ? "—" : `${v > 0 ? "+" : ""}${fmt(Math.round(v * 100) / 100)}%`);
const NAMES: Record<string, string> = { scalper: "Scalper", flank: "Flank", backstop: "Backstop" };
const slug = (s: string) => (s || "genome").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "genome";
let board: any[] = [];
let lastOk = 0;
let followed = false; // scroll to a ?g= card once, not on every refresh

function shape(g: any) {
  return `<div class="shape">${["scalper", "flank", "backstop"].map((id) => {
    const w = g?.widths?.[id], s = g?.weights?.[id];
    return `<div class="ag"><span>${NAMES[id]}</span><b>${w ?? "—"} bins</b><i>${s == null ? "—" : `${Math.round(s * 100)}%`}</i><em style="width:${Math.round((s || 0) * 100)}%"></em></div>`;
  }).join("")}</div>`;
}

function card(e: any, rank: number) {
  const r = e.results || {};
  const parent = e.parentId ? board.find((x) => x.id === e.parentId) : null;
  const lineage = e.parentId
    ? `<div class="lin">Seeded from ${parent ? `<a href="#g-${esc(e.parentId)}">${esc(parent.name)}</a>` : esc(e.parentName || "a genome")} <span class="mute">(${esc(short(e.parentId.split(":")[0]))} pool, by ${esc(short(e.parentId.split(":")[1]))})</span></div>`
    : `<div class="lin mute">Original lineage</div>`;
  const vsCls = r.vsHoldPct == null ? "" : r.vsHoldPct >= 0 ? " good" : " bad";
  return `<article class="g" id="g-${esc(e.id)}">
    <div class="gh"><span class="rk">#${rank}</span><div><div class="nm">${esc(e.name)}</div>
      <div class="sub">Coin ${e.mint ? `<a href="/live?coin=${esc(e.mint)}">${esc(short(e.mint))}</a>` : "—"} · <a href="https://app.meteora.ag/dlmm/${esc(e.pool)}" target="_blank" rel="noopener">pool ${esc(short(e.pool))}</a> · creator ${esc(short(e.owner))}</div></div>
      <span class="cp" title="Swarms seeded from this genome">${e.copies || 0} ${e.copies === 1 ? "copy" : "copies"}</span></div>
    ${shape(e.genome)}
    <dl><dt>vs holding</dt><dt>Fees per 1 SOL per day</dt><dd class="${vsCls.trim()}">${pct(r.vsHoldPct)}</dd><dd>${r.feesPerSolDay == null ? "—" : `${fmt(r.feesPerSolDay)} SOL`}</dd>
    <dt>Days running</dt><dt>Generations</dt><dd>${r.days == null ? "—" : fmt(Math.round(r.days * 10) / 10)}</dd><dd>${r.generations ?? "—"}</dd></dl>
    ${lineage}
    <div class="acts">
      <button class="btn sm" data-dl="${esc(e.id)}">Download genome</button>
      <a class="btn sm" href="/app?genome=${encodeURIComponent(e.id)}">Use on /app</a>
      <a class="btn sm" href="/run?genome=${encodeURIComponent(e.id)}">Run it here</a>
      <button class="btn sm" data-copy="${esc(e.id)}">Copy id</button>
    </div></article>`;
}

async function load() {
  try {
    const r = await fetch("/api/genomes"); const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    board = d.genomes || [];
    $("t-n").textContent = String(board.length);
    $("t-copies").textContent = String(board.reduce((t, e) => t + (e.copies || 0), 0));
    const best = board.find((e) => e.results?.vsHoldPct != null);
    $("t-best").textContent = best ? pct(best.results.vsHoldPct) : "—";
    $("grid").innerHTML = board.length ? board.map((e, i) => card(e, i + 1)).join("")
      : `<div class="empty"><b>No genomes on the board yet.</b><p class="mute">A genome shows up here once a keeper running the Swarm publishes its signed report with a Shape Genome. Swarms that haven't reported for 3 days drop off.</p><a href="/keeper">Set up a keeper →</a></div>`;
    lastOk = Date.now();
    if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
    // /genomes?g=<ref> (the Arena's "Follow this genome"): the card whose id has that short reference, no address in the URL
    const want = new URLSearchParams(location.search).get("g");
    const hit = want && GENOME_REF.test(want) ? board.find((e) => genomeRef(e.id) === want) : null;
    const el = hit ? document.getElementById(`g-${hit.id}`) : null;
    if (el) { el.classList.add("hl"); if (!followed) { followed = true; el.scrollIntoView({ block: "center" }); } }
  } catch (e: any) {
    if (!lastOk) $("grid").innerHTML = `<p class="mute">Couldn't load the board just now (${esc(e?.message ?? e)}). Retrying…</p>`;
  }
}

document.addEventListener("click", async (ev) => {
  const t = ev.target as HTMLElement;
  const dl = t.closest("[data-dl]") as HTMLElement | null;
  if (dl) {
    const e = board.find((x) => x.id === dl.dataset.dl); if (!e) return;
    const blob = new Blob([JSON.stringify(e.genome, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `morph-genome-${slug(e.name)}.json`;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return;
  }
  const cp = t.closest("[data-copy]") as HTMLElement | null;
  if (cp) {
    const id = cp.dataset.copy || "";
    try { await navigator.clipboard.writeText(id); cp.textContent = "Copied"; } catch { window.prompt("Genome id", id); }
    setTimeout(() => { cp.textContent = "Copy id"; }, 1500);
  }
});

// the numbers come from each keeper's own signed report (Morph doesn't check them on-chain); say so above the board
$("grid").insertAdjacentHTML("beforebegin", `<p class="mute small" id="self-reported">Results are the keepers' own signed reports. Only Morph coins and hosted keepers are ranked.</p>`);

setInterval(() => { $("t-upd").textContent = lastOk ? `${Math.round((Date.now() - lastOk) / 1000)}s ago` : "—"; }, 1000);
load(); setInterval(load, 120000);
