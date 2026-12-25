// Shareable PNL card for one pool on /me. Drawn on a canvas so it can be downloaded or copied as a picture.
// It never shows the wallet address. Numbers come from /api/pnl (Meteora's own indexer).
import { toast } from "./wallet";

export const W = 1200, H = 675;
// Morph's dark brand, the same as the Truth Card (netlify/functions/og.mjs)
export const C = { bg: "#0b0a10", glow: "rgba(124,77,255,0.34)", card: "rgba(255,255,255,0.05)", line: "rgba(255,255,255,0.09)", ink: "#f5ede0", mute: "rgba(245,237,224,0.6)", acc: "#c4a8ff", up: "#c4a8ff", down: "#ff8a7a" };

// plain decimals only, never scientific notation
function num(x: number, fixed?: number) {
  if (!Number.isFinite(x)) return "–";
  const a = Math.abs(x);
  const d = fixed ?? (a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 3 : a >= 0.01 ? 4 : a >= 0.0001 ? 5 : 6);
  return x.toLocaleString("en-US", { minimumFractionDigits: fixed ?? 0, maximumFractionDigits: d });
}
const signed = (x: number, s: string) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${num(Math.abs(x))}${s}`;
const pctTxt = (x: number | null) => x == null ? "" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x) >= 100 ? Math.round(Math.abs(x)) : Math.abs(x).toFixed(2)}%`;

let logo: HTMLImageElement | null = null;
function loadLogo(): Promise<HTMLImageElement | null> {
  if (logo) return Promise.resolve(logo);
  return new Promise((ok) => { const i = new Image(); i.onload = () => { logo = i; ok(i); }; i.onerror = () => ok(null); i.src = "/logo-light.png"; });
}

function round(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

// faint double helix behind the numbers, Morph's mark
function helix(ctx: CanvasRenderingContext2D) {
  ctx.save(); ctx.globalAlpha = 0.13; ctx.lineWidth = 6; ctx.lineCap = "round";
  for (const ph of [0, Math.PI]) {
    ctx.strokeStyle = ph ? C.ink : C.acc; ctx.beginPath();
    for (let x = 640; x <= W + 20; x += 6) { const y = 330 + Math.sin(x / 70 + ph) * 120; x === 640 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
    ctx.stroke();
  }
  ctx.lineWidth = 3; ctx.strokeStyle = C.ink;
  for (let x = 660; x <= W; x += 28) { ctx.beginPath(); ctx.moveTo(x, 330 + Math.sin(x / 70) * 120); ctx.lineTo(x, 330 + Math.sin(x / 70 + Math.PI) * 120); ctx.stroke(); }
  ctx.restore();
}

type Opts = { mode: "all" | "now"; unit: "SOL" | "USD"; hide: boolean };

// each draw waits for fonts and the logo first; only the newest one paints (an older one finishing late
// would paint over it, e.g. "Not indexed yet" on top of the real number)
let drawGen = 0;
/** An empty card in the site's style (also used by site/perps.ts), or null when a newer draw has started. */
export async function cardFrame(cv: HTMLCanvasElement) {
  const gen = ++drawGen;
  await (document as any).fonts?.ready;
  const lg = await loadLogo();
  if (gen !== drawGen) return null;
  const ctx = cv.getContext("2d")!; cv.width = W; cv.height = H;
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
  const g = ctx.createRadialGradient(W * 0.82, H * 0.35, 0, W * 0.82, H * 0.35, W * 0.7);
  g.addColorStop(0, C.glow); g.addColorStop(1, "rgba(124,77,255,0)"); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  helix(ctx);
  if (lg) ctx.drawImage(lg, 56, 44, 150, 150 * lg.height / lg.width);
  ctx.textAlign = "right"; ctx.fillStyle = C.acc; ctx.font = F(600, 26); ctx.fillText("morphliquidity.fun", W - 56, 84);
  ctx.textAlign = "left";
  return ctx;
}
export const F = (w: number, s: number) => `${w} ${s}px Geist, Inter, system-ui, sans-serif`;
/** Three boxes of a label and a number, and the footer line. */
export function cardStats(ctx: CanvasRenderingContext2D, stats: [string, string][], foot = "Liquidity that evolves its own shape") {
  const bw = (W - 112 - 2 * 20) / 3;
  stats.forEach(([k, val], i) => {
    const x = 56 + i * (bw + 20), y = 500;
    ctx.fillStyle = C.card; round(ctx, x, y, bw, 108, 18); ctx.fill(); ctx.strokeStyle = C.line; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = C.mute; ctx.font = F(500, 22); ctx.fillText(k, x + 24, y + 40);
    ctx.fillStyle = C.ink; ctx.font = F(600, 32); ctx.fillText(val.length > 18 ? val.slice(0, 17) + "…" : val, x + 24, y + 84);
  });
  ctx.fillStyle = C.mute; ctx.font = F(500, 20);
  ctx.fillText(new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }), 58, H - 26);
  ctx.textAlign = "right"; ctx.fillText(foot, W - 56, H - 26); ctx.textAlign = "left";
}
async function draw(cv: HTMLCanvasElement, p: any, d: any, o: Opts) {
  const ctx = await cardFrame(cv); if (!ctx) return;

  const pair = `${p.symX} / ${p.symY}`;
  ctx.fillStyle = C.ink; ctx.font = F(700, 52); ctx.fillText(pair.length > 22 ? pair.slice(0, 21) + "…" : pair, 56, 212);
  const tags = [o.mode === "all" ? "All time" : "Open positions", p.morph ? "Morph shape" : "Meteora DLMM", p.keeper?.at && Date.now() - p.keeper.at < 15 * 60000 ? "Keeper running 24/7" : ""].filter(Boolean);
  ctx.fillStyle = C.mute; ctx.font = F(500, 24); ctx.fillText(tags.join("  ·  "), 58, 252);

  const v = o.mode === "all" ? d?.all : d?.now;
  const usd = o.unit === "USD";
  const pnl = v ? (usd ? v.pnlUsd : v.pnlSol) : NaN;
  const pct = v ? v.pct : null;
  const unit = usd ? "" : " SOL";
  const money = (x: number) => usd ? `${x < 0 ? "−" : ""}$${num(Math.abs(x), 2)}` : `${num(x)} SOL`;
  const big = !v ? "Not indexed yet" : o.hide ? (pct == null ? "–" : pctTxt(pct)) : usd ? `${pnl > 0 ? "+" : pnl < 0 ? "−" : ""}$${num(Math.abs(pnl), 2)}` : signed(pnl, unit);
  ctx.fillStyle = !v ? C.mute : pnl > 0 ? C.up : pnl < 0 ? C.down : C.ink;
  ctx.font = F(700, !v ? 64 : big.length > 12 ? 96 : 124); ctx.fillText(big, 50, 400);
  if (v && !o.hide && pct != null) { ctx.font = F(600, 40); ctx.fillText(pctTxt(pct), 58, 458); }
  if (v && o.hide) { ctx.fillStyle = C.mute; ctx.font = F(500, 28); ctx.fillText("profit and loss", 58, 452); }

  // three stat boxes
  const stats: [string, string][] = !v ? [["Value now", money(usd ? p.valueSol * (d?.solPrice || 0) : p.valueSol)], ["Fees waiting", money(usd ? (p.feesSol || 0) * (d?.solPrice || 0) : p.feesSol || 0)], ["Range", p.inRange ? "In range" : "Out of range"]]
    : o.hide ? [["Range", p.inRange ? "In range" : "Out of range"], ["Positions", String(p.positions?.length ?? "–")], ["Bin step", String(p.binStep)]]
    : [["Value now", money(usd ? v.valueUsd : v.valueSol)], [o.mode === "all" ? "Fees earned" : "Fees waiting", money(usd ? v.feesUsd : v.feesSol)], ["Range", p.inRange ? "In range" : "Out of range"]];
  cardStats(ctx, stats);
}

/** Copy, download or post a finished card. a: "copy", "dl" or "x". */
export async function shareCard(cv: HTMLCanvasElement, a: string, name: string, text: string) {
  const blob: Blob | null = await new Promise((ok) => cv.toBlob(ok, "image/png"));
  if (!blob) return;
  if (a === "dl") { const u = URL.createObjectURL(blob); const l = document.createElement("a"); l.href = u; l.download = name; l.click(); setTimeout(() => URL.revokeObjectURL(u), 2000); return; }
  let copied = false;
  try { await navigator.clipboard.write([new (window as any).ClipboardItem({ "image/png": blob })]); copied = true; } catch {}
  if (a === "copy") { toast(copied ? "Card copied. Paste it anywhere." : "Your browser blocked copying. Use Download instead.", "info"); return; }
  // phones: share the picture straight to the X app if the browser can
  const file = new File([blob], name, { type: "image/png" });
  if ((navigator as any).canShare?.({ files: [file] }) && /Mobi|Android|iPhone/i.test(navigator.userAgent)) { try { await (navigator as any).share({ files: [file], text }); return; } catch {} }
  window.open(`https://x.com/intent/post?text=${encodeURIComponent(text)}`, "_blank", "noopener");
  toast(copied ? "Card copied. Paste it into your post (Ctrl/Cmd+V)." : "Download the card and add it to your post.", "info");
}

export async function openPnl(p: any, owner: string) {
  const dlg = document.createElement("dialog");
  dlg.className = "pnl";
  dlg.innerHTML = `<div class="ph"><b>PNL card</b><button class="x" value="x" aria-label="Close">×</button></div>
    <canvas width="${W}" height="${H}"></canvas>
    <div class="pc">
      <div class="seg" data-k="mode"><button value="all" class="on">All time</button><button value="now">Open now</button></div>
      <div class="seg" data-k="unit"><button value="SOL" class="on">SOL</button><button value="USD">USD</button></div>
      <label><input type="checkbox" data-k="hide"> Only show %</label>
    </div>
    <p class="mute pn">Loading your numbers from Meteora…</p>
    <div class="pa"><button class="btn" data-a="copy">Copy image</button><button class="btn" data-a="dl">Download</button><button class="btn primary" data-a="x">Post on X</button></div>`;
  document.body.append(dlg); dlg.showModal();
  const cv = dlg.querySelector("canvas") as HTMLCanvasElement;
  const note = dlg.querySelector(".pn") as HTMLElement;
  const o: Opts = { mode: "all", unit: "SOL", hide: false };
  let d: any = null;
  const redraw = () => draw(cv, p, d, o);
  redraw();
  try {
    const r = await fetch(`/api/pnl?owner=${encodeURIComponent(owner)}&pool=${encodeURIComponent(p.pool)}`);
    d = await r.json(); if (!r.ok) throw new Error(d.error || "couldn't load");
    note.innerHTML = !d.indexed
      ? "Meteora hasn't indexed these positions yet. New positions usually show up within a few minutes."
      : `All time counts every position this wallet ever had in this pool, including ones a keeper closed and reopened. Each deposit, withdrawal and fee is valued in SOL when it happened. Numbers from Meteora. Your wallet isn't on the card.`;
    if (d.indexed && !d.now) { o.mode = "all"; (dlg.querySelector('[data-k=mode] [value=now]') as HTMLButtonElement).disabled = true; }
  } catch (e: any) { note.textContent = `Couldn't load PNL right now (${String(e?.message ?? e)}). Try again in a minute.`; }
  redraw();

  dlg.addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    if (t === dlg || (t as HTMLButtonElement).value === "x") { dlg.close(); dlg.remove(); return; }
    const seg = t.closest(".seg") as HTMLElement | null;
    if (seg && t.tagName === "BUTTON") { (o as any)[seg.dataset.k!] = (t as HTMLButtonElement).value; seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === t)); redraw(); return; }
    const a = (t.closest("[data-a]") as HTMLElement | null)?.dataset.a; if (!a) return;
    const name = `morph-pnl-${String(p.symX).replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "pool"}.png`;
    const v = o.mode === "all" ? d?.all : d?.now;
    const line = v && v.pct != null ? `${pctTxt(v.pct)} on my ${p.symX} / ${p.symY} liquidity` : `My ${p.symX} / ${p.symY} liquidity`;
    await shareCard(cv, a, name, `${line}, shaped by Morph.\n\nmorphliquidity.fun`);
  });
  dlg.addEventListener("change", (e) => { const t = e.target as HTMLInputElement; if (t.dataset.k === "hide") { o.hide = t.checked; redraw(); } });
  dlg.addEventListener("cancel", () => dlg.remove());
}

export const pnlCss = `
dialog.pnl{border:1px solid var(--line);border-radius:16px;background:var(--bg);color:var(--ink);width:min(760px,94vw);padding:18px}
dialog.pnl::backdrop{background:#0006}
.pnl .ph{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}.pnl .ph b{font:600 18px Geist,sans-serif}
.pnl .x{border:0;background:none;font-size:28px;line-height:1;cursor:pointer;color:var(--mute)}
.pnl canvas{width:100%;height:auto;border-radius:12px;border:1px solid var(--line);display:block}
.pnl .pc{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin:12px 0 4px;font-size:14px}
.pnl .seg{display:inline-flex;border:1px solid var(--line);border-radius:999px;overflow:hidden}
.pnl .seg button{border:0;background:none;padding:7px 14px;font:500 14px Geist,sans-serif;cursor:pointer;color:var(--ink)}
.pnl .seg button.on{background:var(--acc-fill);color:#fff}.pnl .seg button:disabled{opacity:.4;cursor:default}
.pnl .pn{font-size:13px;margin:8px 0 12px}
.pnl .pa{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end}
`;
