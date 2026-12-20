// Shape Genome UI shared by /app, /keeper, /run and /live (phase 4, Species): pick a genome (Copy-Swarm board, a
// ?genome=<id> link, or a .json file), show its shape, and hand the choice to keeper settings.
// Everything from outside goes through normalizeGenome() (netlify/lib/genome.mjs), which clamps it to the keeper's limits.
import { normalizeGenome, AGENTS, GENOME_KIND } from "../netlify/lib/genome.mjs";
import { shortGenomeId } from "./genome-shape.mjs";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAMES: Record<string, string> = { scalper: "Scalper", flank: "Flank", backstop: "Backstop" };
const GENOME_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}:[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const plain = (x: number, d = 2) => (Number.isFinite(x) ? (Math.round(x * 10 ** d) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: d }) : "—");
// plain decimal with 4 significant digits for small numbers (0.00003, not 0 or 3e-5), never scientific notation
export const fmtSmall = (v: number) => (!Number.isFinite(v) ? "—" : !v ? "0" : Math.abs(v) < 0.001
  ? v.toFixed(Math.min(20, 3 - Math.floor(Math.log10(Math.abs(v))))).replace(/0+$/, "")
  : v.toLocaleString("en-US", { maximumSignificantDigits: 4, useGrouping: false }));
const short = (a: string) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "");

export interface GenomeChoice {
  genome: any;              // normalized genome
  id: string | null;        // Copy-Swarm id "<pool>:<owner>" when it came from the board or a link
  source: "link" | "board" | "file";
  problems: string[];       // what normalizeGenome clamped or dropped
  entry?: any;              // the board entry (results, copies, owner, pool), when known
}

export const validGenomeId = (s: string | null | undefined) => !!s && GENOME_ID.test(s);

/** What goes into keeper settings: the id for a board genome, the genome itself for a file. */
export const genomeSetting = (c: GenomeChoice | null) => (!c ? undefined : c.id ?? c.genome);

/** The genome's shape: each agent's half-width and share, as small bars. */
export function shapeHtml(g: any): string {
  if (!g?.widths || !g?.weights) return "";
  const max = Math.max(...AGENTS.map((a) => Number(g.widths[a]) || 0), 1);
  return `<div class="gshape">${AGENTS.map((a) => {
    const w = Number(g.widths[a]) || 0, s = Number(g.weights[a]) || 0;
    return `<div class="grow2"><b>${NAMES[a]}</b><span class="gbar" title="half-width ${w} bins"><i style="width:${Math.round((w / max) * 100)}%"></i></span><span>±${w} bins</span><span class="gpct">${plain(s * 100, 1)}%</span></div>`;
  }).join("")}</div>`;
}

/** Results line from a board entry (plain numbers). */
export function resultsHtml(r: any): string {
  if (!r) return "";
  const bits: string[] = [];
  if (r.vsHoldPct != null) bits.push(`${r.vsHoldPct >= 0 ? "+" : ""}${plain(r.vsHoldPct)}% vs holding`);
  if (r.feesPerSolDay != null) bits.push(`${fmtSmall(Number(r.feesPerSolDay))} SOL fees per SOL a day`);
  if (r.generations != null) bits.push(`${Math.round(r.generations)} generations`);
  if (r.days != null) bits.push(`${plain(r.days, 1)} days`);
  return bits.length ? `<small class="mute">${bits.join(" · ")}</small>` : "";
}

/** Who made it and on which pool, in short form. */
export function originHtml(c: { genome: any; id?: string | null; entry?: any }): string {
  const pool = c.entry?.pool || c.genome?.origin?.pool, owner = c.entry?.owner || c.genome?.origin?.owner;
  if (!pool && !owner) return "";
  return `<small class="mute">Evolved by ${owner ? `<span class="mono">${esc(short(owner))}</span>` : "an unknown wallet"}${pool ? ` on pool <a href="https://app.meteora.ag/dlmm/${esc(pool)}" target="_blank" rel="noopener" class="mono">${esc(short(pool))}</a>` : ""}${c.genome?.origin?.generation != null ? `, generation ${esc(c.genome.origin.generation)}` : ""}</small>`;
}

/** The genome as a downloadable .json file. */
export function downloadGenome(g: any, name = "genome") {
  const blob = new Blob([JSON.stringify(g, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${String(name).replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "genome"}.morph-genome.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export async function fetchGenome(id: string): Promise<GenomeChoice> {
  const r = await fetch(`/api/genomes?id=${encodeURIComponent(id)}`);
  const j = await r.json().catch(() => ({}));
  if (r.status === 404 || j?.none) throw new Error("No genome with that id on Copy-Swarm.");
  if (!r.ok) throw new Error(j?.error || "Couldn't read the genome.");
  const { genome, problems } = normalizeGenome(j.genome);
  if (!genome) throw new Error(`That isn't a usable genome (${problems.join("; ")}).`);
  return { genome, id, source: "link", problems, entry: j.entry };
}

// A file genome handed from one page to the next (e.g. /app → /keeper), in this browser only
const HANDOFF = "morph:genome:file";
export function stashFileGenome(g: any) { try { localStorage.setItem(HANDOFF, JSON.stringify(g)); } catch { /* storage off */ } }
function readStashedGenome(): any { try { return JSON.parse(localStorage.getItem(HANDOFF) || "null"); } catch { return null; } }
/** The ?genome= value that carries this choice to another page ("file" = the stashed file in this browser). */
export function genomeParam(c: GenomeChoice | null): string {
  if (!c) return "";
  if (c.id) return `&genome=${encodeURIComponent(c.id)}`;
  stashFileGenome(c.genome);
  return "&genome=file";
}

export const GENOME_CSS = `
.gpick{border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-top:12px;background:var(--card)}
.gpick summary{cursor:pointer;font-size:15px;min-height:28px}
.gpick .grow3{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:10px}
.gpick select{min-height:40px;max-width:100%;flex:1;min-width:220px}
.gpick .gsel{margin-top:12px;padding-top:10px;border-top:1px solid var(--line)}
.gpick .gprob{color:var(--warn);font-size:13px;margin:6px 0 0;padding-left:18px}
.gshape{display:grid;gap:6px;margin:8px 0;max-width:520px}
.grow2{display:grid;grid-template-columns:80px 1fr 80px 56px;gap:8px;align-items:center;font-size:14px;font-variant-numeric:tabular-nums}
.grow2 b{font-weight:500}.gpct{text-align:right;color:var(--acc)}
.gbar{height:8px;border-radius:4px;background:var(--line);overflow:hidden}.gbar i{display:block;height:100%;background:var(--acc)}
.gpick small,.gcard small{display:block;line-height:1.4}
.gpick .mono,.gcard .mono{font-family:ui-monospace,monospace;font-size:.95em}
.gpick .warn{color:#ff8a80}
.gopt{display:flex;align-items:flex-start;gap:8px;font-size:15px;margin-top:10px}
.gopt input{width:18px;height:18px;margin-top:2px;accent-color:var(--acc);flex:none}
.gopt input[type=text]{width:100%;height:auto;margin-top:6px} /* a text box inside an option (the DLMM Pro pool): full width, not checkbox-sized */
.gopt small{display:block;color:var(--mute);font-size:13px;line-height:1.35}
`;
/** The opt-in Multi-pool Router checkbox (off by default). extra: a sentence added to the explanation. */
export function routerCheckbox(id: string, extra = "") {
  ensureGenomeCss();
  return `<label class="gopt"><input type="checkbox" id="${id}"> <span>Multi-pool Router <span class="mute">(off unless you tick it)</span><small>Moves liquidity between this coin's pools, toward where its volume trades.${extra ? ` ${extra}` : ""}</small></span></label>`;
}
let cssOn = false;
export function ensureGenomeCss() {
  if (cssOn) return; cssOn = true;
  const st = document.createElement("style"); st.textContent = GENOME_CSS; document.head.append(st);
}

/**
 * The "Start from a genome" picker. Renders into `box`; calls onChange with the choice (or null when cleared).
 * initial: a ?genome= value (a Copy-Swarm id, or "file" for one handed over in this browser).
 * note: a line under the chosen genome saying how this page uses it.
 */
export function genomePicker(box: HTMLElement, opts: { onChange: (c: GenomeChoice | null) => void; initial?: string | null; note?: string; title?: string }) {
  ensureGenomeCss();
  const uid = Math.random().toString(36).slice(2, 8);
  box.innerHTML = `<details class="gpick" id="gp-${uid}"><summary>${esc(opts.title || "Start from a genome")} <span class="mute">(optional)</span></summary>
    <p class="small mute" style="margin:8px 0 0">A genome is a Swarm shape another pool evolved: each agent's width and share of the liquidity. Pick one from <a href="/genomes">Copy-Swarm</a>, or load a genome file.</p>
    <div class="grow3"><select id="gp-sel-${uid}" aria-label="Genomes on Copy-Swarm"><option value="">Top genomes on Copy-Swarm…</option></select>
      <label class="btn" style="cursor:pointer">Load a file<input id="gp-file-${uid}" type="file" accept=".json,application/json" hidden></label>
      <button class="btn" type="button" id="gp-clr-${uid}" hidden>Clear</button></div>
    <div id="gp-out-${uid}" class="gsel" hidden></div></details>`;
  const det = box.querySelector(`#gp-${uid}`) as HTMLDetailsElement;
  const sel = box.querySelector(`#gp-sel-${uid}`) as HTMLSelectElement;
  const file = box.querySelector(`#gp-file-${uid}`) as HTMLInputElement;
  const clr = box.querySelector(`#gp-clr-${uid}`) as HTMLButtonElement;
  const out = box.querySelector(`#gp-out-${uid}`) as HTMLElement;
  let board: any[] = [], loaded = false, current: GenomeChoice | null = null;
  // a ?genome= link: "none" (no link, or the user picked something since), "loading", "done" or "failed" (+ why)
  let link: { state: "none" | "loading" | "done" | "failed"; error: string; wait: Promise<GenomeChoice | null> } = { state: "none", error: "", wait: Promise.resolve(null) };
  const userPick = () => { link = { state: "none", error: "", wait: Promise.resolve(null) }; }; // a late link answer is then ignored

  const show = (c: GenomeChoice | null, err = "") => {
    current = c; clr.hidden = !c;
    if (!c) { out.hidden = !err; out.innerHTML = err ? `<p class="small warn" style="margin:0">${esc(err)}</p>` : ""; opts.onChange(null); return; }
    const copies = c.entry?.copies != null ? ` · copied ${Math.round(c.entry.copies)} time${c.entry.copies === 1 ? "" : "s"}` : "";
    out.hidden = false;
    out.innerHTML = `<b>${esc(c.genome.name)}</b> <span class="mute small">${c.id ? `Copy-Swarm ${esc(shortGenomeId(c.id))}` : "from a file"}${copies}</span>
      ${shapeHtml(c.genome)}${originHtml(c)}${resultsHtml(c.entry?.results || c.genome.results)}
      ${c.problems.length ? `<ul class="gprob">${c.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
      ${opts.note ? `<p class="small mute" style="margin:8px 0 0">${opts.note}</p>` : ""}`;
    opts.onChange(c);
  };
  const loadBoard = async () => {
    if (loaded) return; loaded = true;
    try {
      const r = await fetch("/api/genomes"); const j = await r.json();
      board = Array.isArray(j?.genomes) ? j.genomes.slice(0, 30) : [];
      sel.innerHTML = `<option value="">${board.length ? "Top genomes on Copy-Swarm…" : "No genomes on Copy-Swarm yet"}</option>` + board.map((e, i) => {
        const r = e.results || {};
        const tail = [r.vsHoldPct != null ? `${r.vsHoldPct >= 0 ? "+" : ""}${plain(r.vsHoldPct)}% vs holding` : "", r.days != null ? `${plain(r.days, 1)} days` : ""].filter(Boolean).join(", ");
        return `<option value="${i}">${esc(String(e.name || "Untitled").slice(0, 40))} · ${esc(shortGenomeId(e.id))}${tail ? ` (${esc(tail)})` : ""}</option>`;
      }).join("");
      if (current?.id) { const i = board.findIndex((e) => e.id === current!.id); if (i >= 0) sel.value = String(i); }
    } catch { sel.innerHTML = `<option value="">Couldn't load Copy-Swarm right now</option>`; loaded = false; }
  };
  det.addEventListener("toggle", () => { if (det.open) loadBoard(); });
  sel.addEventListener("change", () => {
    userPick();
    const e = board[Number(sel.value)];
    if (sel.value === "" || !e) return show(null);
    const { genome, problems } = normalizeGenome(e.genome);
    if (!genome) return show(null, "That genome couldn't be read.");
    show({ genome, id: validGenomeId(e.id) ? e.id : null, source: "board", problems, entry: e });
  });
  file.addEventListener("change", async () => {
    const f = file.files?.[0]; file.value = "";
    if (!f) return;
    userPick();
    if (f.size > 64_000) return show(null, "That file is too big to be a genome.");
    const { genome, problems } = normalizeGenome(await f.text());
    if (!genome) return show(null, `That file isn't a genome: ${problems.join("; ")}.`);
    sel.value = "";
    show({ genome, id: null, source: "file", problems });
  });
  clr.addEventListener("click", () => { userPick(); sel.value = ""; show(null); });

  // ?genome=<id> or ?genome=file
  const init = (opts.initial || "").trim();
  const failed = (why: string) => { link = { state: "failed", error: why, wait: Promise.resolve(null) }; det.open = true; show(null, why); };
  if (init === "file") {
    const { genome, problems } = normalizeGenome(readStashedGenome());
    if (genome) { det.open = true; link = { state: "done", error: "", wait: Promise.resolve(null) }; show({ genome, id: null, source: "file", problems }); }
    else failed("The genome file from the last page isn't in this browser any more. Load it again.");
  } else if (validGenomeId(init)) {
    det.open = true; out.hidden = false; out.innerHTML = `<p class="small mute" style="margin:0">Reading genome ${esc(shortGenomeId(init))}…</p>`;
    const wait: Promise<GenomeChoice | null> = fetchGenome(init).then((c) => {
      if (link.wait !== wait) return current; // the user picked or cleared meanwhile: keep their choice
      link = { state: "done", error: "", wait }; show(c);
      return c;
    }, (e) => {
      if (link.wait !== wait) return current;
      const why = e?.message || "Couldn't read that genome.";
      link = { state: "failed", error: why, wait }; show(null, why);
      return null;
    });
    link = { state: "loading", error: "", wait };
  } else if (init) failed("That genome link isn't a Copy-Swarm id (<pool>:<owner>).");

  return {
    get: () => current,
    clear: () => { userPick(); sel.value = ""; show(null); },
    /** The ?genome= link's state, so a page doesn't act before it has loaded (or without saying it failed). */
    link: () => ({ state: link.state, error: link.error, wait: link.wait }),
  };
}

export { GENOME_KIND };
