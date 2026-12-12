import { decode, render, Genes } from "../src/core/genome.js";
import type { Candles } from "../src/core/market.js";
import type { Score } from "../src/core/sim.js";
import { amountsFor, planSegments } from "../src/deploy/plan.js";

declare const solanaWeb3: any;
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(2)}%`;
const fmt = (v: number) => (v === 0 ? "0" : v < 0.001 ? v.toExponential(2) : v.toLocaleString(undefined, { maximumSignificantDigits: 6 }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface PoolInfo {
  address: string; binStep: number; activeBinId: number; price: number;
  mintX: string; mintY: string; decimalsX: number; decimalsY: number; baseFeePct: number;
  name?: string; symX?: string; symY?: string; reserveUsd?: number; priceUsdY?: number;
  depthY?: number[];
}

let pool: PoolInfo | null = null;
let candles: Candles | null = null;
let mode: "pool" | "synthetic" | null = null;
let worker: Worker | null = null;
let running = false, finished = false;
let GENS = 50;
let history: { best: number; mean: number }[] = [];
let ghosts: Genes[] = [];
let lastKey = "";
let champ: { genes: Genes; test: Score } | null = null;
let top: { genes: Genes; fitness: number; origin: string }[] = [];
let presets: { name: string; s: Score }[] = [];
let wallet: any = null;

const status = (msg: string, err = false) => { const s = $("status"); s.textContent = msg; s.className = "status" + (err ? " err" : ""); };

// ---------------- market data ----------------
async function gt(path: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`/api/gt/${path}`, { headers: { accept: "application/json" } });
    if (r.status === 429) { await sleep(4000); continue; }
    if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
    return r.json();
  }
  throw new Error("GeckoTerminal rate limit, try again in a minute");
}

async function loadPool() {
  const addr = ($("pool") as HTMLInputElement).value.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return status("That doesn't look like a Solana address.", true);
  setBusy(true);
  try {
    status("Reading pool from Meteora…");
    const r = await fetch(`/api/pool?address=${addr}`);
    const info = await r.json();
    if (!r.ok) throw new Error(info.error || "pool lookup failed");
    pool = info as PoolInfo;

    status("Fetching pool details from GeckoTerminal…");
    const pj = await gt(`networks/solana/pools/${addr}`);
    const a = pj?.data?.attributes ?? {};
    const baseMint = String(pj?.data?.relationships?.base_token?.data?.id ?? "").replace(/^solana_/, "");
    const baseIsX = baseMint === pool.mintX;
    const [symA, symB] = String(a.name ?? "").split(" / ").map((s: string) => s.trim().split(" ")[0]);
    pool.name = a.name;
    pool.symX = (baseIsX ? symA : symB) || "X";
    pool.symY = (baseIsX ? symB : symA) || "Y";
    pool.reserveUsd = Number(a.reserve_in_usd) || 0;
    pool.priceUsdY = Number(baseIsX ? a.quote_token_price_usd : a.base_token_price_usd) || 0;

    // price of X in Y (direction matters) + USD volume, 2 pages of 5-minute candles
    const side = baseIsX ? "base" : "quote";
    const priceRows: number[][] = [], volRows: number[][] = [];
    let before = "";
    for (let page = 0; page < 2; page++) {
      status(`Fetching trading history ${page + 1}/2…`);
      const q = `aggregate=5&limit=1000${before}`;
      const p = await gt(`networks/solana/pools/${addr}/ohlcv/minute?${q}&currency=token&token=${side}`);
      await sleep(2100);
      const v = await gt(`networks/solana/pools/${addr}/ohlcv/minute?${q}&currency=usd&token=${side}`);
      const pl: number[][] = p?.data?.attributes?.ohlcv_list ?? [];
      const vl: number[][] = v?.data?.attributes?.ohlcv_list ?? [];
      if (!pl.length) break;
      priceRows.push(...pl); volRows.push(...vl);
      before = `&before_timestamp=${pl[pl.length - 1][0]}`;
      if (page < 1) await sleep(2100);
    }
    const vol = new Map(volRows.map((r) => [r[0], r[5]]));
    priceRows.sort((x, y) => x[0] - y[0]);
    const rows = priceRows.filter((r, i) => r[4] > 0 && (i === 0 || r[0] !== priceRows[i - 1][0]));
    if (rows.length < 300) throw new Error(`only ${rows.length} candles of history; pick a pool with more trading`);
    candles = { close: rows.map((r) => r[4]), volumeUsd: rows.map((r) => vol.get(r[0]) ?? 0), reserveUsd: pool.reserveUsd || 1 };

    mode = "pool";
    $("ysym").textContent = pool.symY!;
    const days = (rows.at(-1)![0] - rows[0][0]) / 86400;
    $("poolcard").style.display = "flex";
    $("poolcard").innerHTML = [
      `<span><b>${esc(pool.name ?? "pool")}</b></span>`,
      `<span>bin step <b>${pool.binStep} bps</b></span>`,
      `<span>base fee <b>${pool.baseFeePct.toFixed(2)}%</b></span>`,
      `<span>TVL <b>$${Math.round(pool.reserveUsd!).toLocaleString()}</b></span>`,
      `<span>price <b>${fmt(pool.price)} ${esc(pool.symY)}</b></span>`,
      `<span>history <b>${rows.length} candles · ${days.toFixed(1)} days</b></span>`,
    ].join("");
    status("Pool loaded. Press Evolve.");
    resetRun();
  } catch (e: any) {
    status(e.message || String(e), true);
  } finally { setBusy(false); }
}

function useSynthetic() {
  mode = "synthetic"; pool = null; candles = null;
  $("poolcard").style.display = "none";
  $("ysym").textContent = "token Y";
  status("Simulated markets across five regimes: range, trend up, trend down, chop and jumps. Deploying needs a real pool.");
  resetRun();
}

function setBusy(b: boolean) { ($("load") as HTMLButtonElement).disabled = b; ($("synthetic") as HTMLButtonElement).disabled = b; }

// ---------------- evolution ----------------
function resetRun() {
  worker?.terminate(); worker = null;
  running = false; finished = false; history = []; ghosts = []; lastKey = ""; champ = null; top = []; presets = [];
  ($("run") as HTMLButtonElement).disabled = !mode;
  syncButtons(); drawAll();
}

function start() {
  if (!mode) return;
  GENS = Math.max(10, Math.min(150, Number(($("gens") as HTMLInputElement).value) || 50));
  const risk = Number(($("risk") as HTMLInputElement).value);
  const sim: Record<string, number | number[]> = {};
  if (pool) {
    sim.binStep = pool.binStep / 10_000;
    sim.baseFee = pool.baseFeePct / 100;
    const budget = Number(($("budget") as HTMLInputElement).value) || 0;
    const usd = budget * (pool.priceUsdY || 0);
    if (usd > 0 && pool.reserveUsd) sim.myShare = Math.min(0.25, Math.max(0.0005, usd / pool.reserveUsd));
    // score against the pool's real liquidity around price, as a fraction of TVL
    if (pool.depthY && pool.priceUsdY && pool.reserveUsd) (sim as any).extProfile = pool.depthY.map((v) => (v * pool!.priceUsdY!) / pool!.reserveUsd!);
  }
  history = []; ghosts = []; lastKey = ""; champ = null; finished = false;
  worker?.terminate();
  worker = new Worker("/worker.js");
  worker.onmessage = onWorker;
  worker.postMessage({ type: "start", candles: candles ?? undefined, sim, gens: GENS, pop: 40, seed: (Math.random() * 1e9) | 0, risk });
  running = true; syncButtons();
}

function onWorker(e: MessageEvent) {
  const m = e.data;
  if (m.type === "error") { status(m.message, true); running = false; syncButtons(); return; }
  if (m.type === "presets") { presets = m.rows; return; }
  if (m.type === "done") { running = false; finished = true; syncButtons(); drawAll(); return; }
  if (m.type === "gen") {
    history.push({ best: m.best.score.fitness, mean: m.mean });
    const key = m.best.genes.join();
    if (key !== lastKey) { if (lastKey) ghosts.push(lastKey.split(",").map(Number)); if (ghosts.length > 6) ghosts.shift(); lastKey = key; }
    champ = { genes: m.best.genes, test: m.test };
    top = m.top;
    $("k-gen").textContent = `${m.generation} / ${GENS}`;
    drawAll();
  }
}

function syncButtons() {
  const run = $("run") as HTMLButtonElement, stop = $("stop") as HTMLButtonElement;
  run.textContent = finished ? "Evolve again" : "Evolve";
  run.disabled = !mode || running;
  stop.disabled = !worker || finished;
  stop.textContent = running || !worker ? "Pause" : "Resume";
  ($("deploybtn") as HTMLButtonElement).disabled = !(pool && champ && !running);
}

// ---------------- drawing ----------------
function shapePath(w: Float64Array, W: number, H: number, maxBins: number, max: number) {
  const R = (w.length - 1) / 2, bw = W / (2 * maxBins + 1), cx = W / 2;
  let d = `M${cx - (R + 0.5) * bw},${H}`;
  for (let i = 0; i < w.length; i++) { const x0 = cx + (i - R - 0.5) * bw, y = H - (w[i] / max) * (H - 8); d += `L${x0},${y}L${x0 + bw},${y}`; }
  return d + `L${cx + (R + 0.5) * bw},${H}Z`;
}

function drawHero() {
  const svg = $("hero") as unknown as SVGSVGElement;
  const W = svg.clientWidth || 800, H = svg.clientHeight || 300;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const MB = 69;
  let s = "";
  for (let b = -60; b <= 60; b += 10) {
    const x = W / 2 + (b * W) / (2 * MB + 1);
    s += `<line x1="${x}" x2="${x}" y1="${H}" y2="${H - (b % 30 === 0 ? 12 : 6)}" class="tick"/>`;
    if (b % 30 === 0 && b !== 0) s += `<text x="${x}" y="${H - 16}" class="tl" text-anchor="middle">${b > 0 ? "+" : ""}${b} bins</text>`;
  }
  if (champ) {
    const best = render(decode(champ.genes));
    const all = [best, ...ghosts.map((g) => render(decode(g)))];
    const max = Math.max(...all.map((w) => Math.max(...w))) * 1.05;
    ghosts.forEach((g, i) => { s += `<path d="${shapePath(render(decode(g)), W, H, MB, max)}" class="ghost" style="opacity:${0.08 + (i / ghosts.length) * 0.22}"/>`; });
    s += `<path d="${shapePath(best, W, H, MB, max)}" class="best"/>`;
  }
  s += `<line x1="${W / 2}" x2="${W / 2}" y1="0" y2="${H}" class="ptr"/><text x="${W / 2 + 6}" y="14" class="pl">price now</text>`;
  svg.innerHTML = s;
}

function drawChart() {
  const svg = $("chart") as unknown as SVGSVGElement;
  const W = svg.clientWidth || 600, H = svg.clientHeight || 180;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (history.length < 2) { svg.innerHTML = `<text x="4" y="${H / 2}" class="tl">Waiting for a run</text>`; return; }
  const vals = history.flatMap((h) => [h.best, h.mean]);
  const lo = Math.min(...vals), hi = Math.max(...vals), pad = (hi - lo) * 0.1 || 0.01;
  const y = (v: number) => H - 18 - ((v - lo + pad) / (hi - lo + 2 * pad)) * (H - 30);
  const x = (i: number) => 4 + (i / GENS) * (W - 8);
  const line = (k: "best" | "mean") => history.map((h, i) => `${i ? "L" : "M"}${x(i)},${y(h[k])}`).join("");
  svg.innerHTML = `<path d="${line("mean")}" class="lmean"/><path d="${line("best")}" class="lbest"/>` +
    `<text x="4" y="${H - 4}" class="tl">gen 0</text><text x="${W - 4}" y="${H - 4}" class="tl" text-anchor="end">gen ${GENS}</text>` +
    `<text x="${Math.max(80, x(history.length - 1) - 4)}" y="${Math.max(12, y(history.at(-1)!.best) - 8)}" class="tl" text-anchor="end">best ${pct(history.at(-1)!.best)}</text>`;
}

function drawPop() {
  $("pop").innerHTML = top.map((ind, i) => {
    const w = render(decode(ind.genes));
    return `<figure><svg viewBox="0 0 120 48"><path d="${shapePath(w, 120, 48, 69, Math.max(...w))}" class="${i ? "mini" : "best"}"/></svg><figcaption>${pct(ind.fitness)} · ${esc(ind.origin.replace(/-R\d+/, ""))}</figcaption></figure>`;
  }).join("");
}

function drawBoard() {
  if (!champ || !presets.length) { $("board").innerHTML = ""; for (const k of ["k-score", "k-edge", "k-vs"]) $(k).textContent = "—"; return; }
  const rows = [{ name: "Morph evolved", s: champ.test, me: true }, ...presets.map((p) => ({ name: `Meteora ${p.name.replace("-R", " ±")} bins`, s: p.s, me: false }))];
  const lo = Math.min(...rows.map((r) => r.s.fitness), 0), hi = Math.max(...rows.map((r) => r.s.fitness), 0), span = hi - lo || 1;
  $("board").innerHTML = rows.sort((a, b) => b.s.fitness - a.s.fitness).map((r) => {
    const left = ((Math.min(r.s.fitness, 0) - lo) / span) * 100, width = (Math.abs(r.s.fitness) / span) * 100;
    return `<div class="row${r.me ? " me" : ""}"><span class="nm">${esc(r.name)}</span><span class="track"><i style="left:${left}%;width:${Math.max(width, 0.5)}%"></i><b style="left:${(-lo / span) * 100}%"></b></span><span class="v">${pct(r.s.fitness)}</span><span class="sub">return ${pct(r.s.meanExcess)} · σ ${pct(r.s.stdExcess)} · worst ${pct(r.s.worst)} · fees ${pct(r.s.meanFees)}</span></div>`;
  }).join("");
  const bp = presets.reduce((a, b) => (a.s.fitness > b.s.fitness ? a : b));
  $("k-score").textContent = pct(champ.test.fitness);
  $("k-edge").textContent = pct(champ.test.meanExcess);
  $("k-vs").textContent = pct(champ.test.fitness - bp.s.fitness);
  $("k-vs").className = champ.test.fitness >= bp.s.fitness ? "up" : "down";
}

function currentLegs() {
  if (!champ) return null;
  const plan = planSegments(decode(champ.genes), 6);
  const budget = Number(($("budget") as HTMLInputElement).value) || 0;
  const legs = pool ? amountsFor(plan, budget, pool.price) : plan.segments.map((s) => ({ ...s, amountX: 0, amountY: 0 }));
  return { plan, legs };
}

function drawDeploy() {
  const c = currentLegs();
  if (!c) { $("legs").innerHTML = ""; $("need").innerHTML = ""; $("fid").textContent = "—"; syncButtons(); return; }
  const { plan, legs } = c;
  const R = plan.halfWidth;
  $("fid").textContent = `${(plan.fidelity * 100).toFixed(1)}%`;
  const sx = esc(pool?.symX ?? "X"), sy = esc(pool?.symY ?? "Y");
  $("legs").innerHTML = legs.map((l) => {
    const left = ((l.fromOffset + R) / (2 * R + 1)) * 100, w = ((l.toOffset - l.fromOffset + 1) / (2 * R + 1)) * 100;
    const amt = pool ? `${l.amountX > 0 ? fmt(l.amountX) + " " + sx : ""}${l.amountX > 0 && l.amountY > 0 ? " + " : ""}${l.amountY > 0 ? fmt(l.amountY) + " " + sy : ""}` : `${(l.valueShare * 100).toFixed(1)}%`;
    return `<div class="leg"><span>bins ${l.fromOffset > 0 ? "+" : ""}${l.fromOffset} to ${l.toOffset > 0 ? "+" : ""}${l.toOffset}</span><span class="v">${amt}</span><span class="track"><i style="left:${left}%;width:${w}%"></i></span></div>`;
  }).join("");
  if (pool) {
    const tx = legs.reduce((s, l) => s + l.amountX, 0), ty = legs.reduce((s, l) => s + l.amountY, 0);
    $("need").innerHTML = `<span>You'll need <b>${fmt(tx)} ${sx}</b> and <b>${fmt(ty)} ${sy}</b></span><span class="mute">plus a little SOL for fees and position rent (refunded when you close).</span>`;
  } else $("need").innerHTML = "";
  syncButtons();
}

function drawAll() { drawHero(); drawChart(); drawPop(); drawBoard(); drawDeploy(); if (!champ) $("k-gen").textContent = "—"; }

// ---------------- wallet & deploy ----------------
function provider() {
  const w = window as any;
  return w.phantom?.solana ?? w.solflare ?? w.backpack ?? w.solana ?? null;
}

async function connect() {
  const p = provider();
  if (!p) {
    const here = encodeURIComponent(location.href), ref = encodeURIComponent(location.origin);
    $("deploynote").innerHTML = `No Solana wallet found in this browser. On desktop, install Phantom or Solflare. On a phone, <a href="https://phantom.app/ul/browse/${here}?ref=${ref}">open Morph inside Phantom</a>.`;
    return;
  }
  try {
    const r = await p.connect();
    wallet = p;
    const pk = (r?.publicKey ?? p.publicKey).toString();
    $("wallet").textContent = `${pk.slice(0, 4)}…${pk.slice(-4)}`;
  } catch { /* user closed the popup */ }
}

const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const bytesToB64 = (u: Uint8Array) => { let s = ""; for (const x of u) s += String.fromCharCode(x); return btoa(s); };

async function deploy() {
  const c = currentLegs();
  if (!pool || !c) return;
  if (!wallet) await connect();
  if (!wallet) return;
  const btn = $("deploybtn") as HTMLButtonElement;
  const log = $("txlog");
  const legs = c.legs.filter((l) => l.amountX > 0 || l.amountY > 0);
  if (!legs.length) { log.textContent = "Set a budget above zero first."; return; }
  const ok = await confirmBox(`Open ${legs.length} Meteora positions in ${esc(pool.name ?? "this pool")}? Your wallet will ask you to approve ${legs.length} transaction${legs.length > 1 ? "s" : ""}. Review them there before signing.`);
  if (!ok) return;
  btn.disabled = true;
  try {
    log.innerHTML = "<div>Building transactions…</div>";
    const user = wallet.publicKey.toString();
    const r = await fetch("/api/build", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pool: pool.address, user, slippagePct: 1, legs: legs.map((l) => ({ fromOffset: l.fromOffset, toOffset: l.toOffset, amountX: l.amountX, amountY: l.amountY })) }),
    });
    const built = await r.json();
    if (!r.ok) throw new Error(built.error || "could not build transactions");
    const txs = built.txs.map((b: string) => solanaWeb3.Transaction.from(b64ToBytes(b)));
    log.innerHTML += "<div>Waiting for your wallet…</div>";
    const signed = wallet.signAllTransactions ? await wallet.signAllTransactions(txs) : [await wallet.signTransaction(txs[0])];
    log.innerHTML += "<div>Sending…</div>";
    const s = await fetch("/api/send", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ txs: signed.map((t: any) => bytesToB64(t.serialize())) }),
    });
    const sent = await s.json();
    if (!s.ok) throw new Error(sent.error || "send failed");
    log.innerHTML = sent.results.map((x: any, i: number) => x.ok
      ? `<div>Position ${i + 1} opened · <a href="https://solscan.io/tx/${esc(x.sig)}" target="_blank" rel="noopener">view on Solscan</a></div>`
      : `<div class="status err">Position ${i + 1} failed: ${esc(typeof x.err === "string" ? x.err : JSON.stringify(x.err))}</div>`).join("") +
      `<div class="mute">Manage your positions on <a href="https://app.meteora.ag/dlmm/${esc(pool.address)}" target="_blank" rel="noopener">Meteora</a>.</div>`;
  } catch (e: any) {
    log.innerHTML += `<div class="status err">${esc(e?.message ?? e)}</div>`;
  } finally { btn.disabled = false; syncButtons(); }
}

function confirmBox(html: string): Promise<boolean> {
  return new Promise((res) => {
    const d = document.createElement("dialog");
    d.style.cssText = "border:1px solid var(--line);border-radius:12px;background:var(--bg);color:var(--ink);max-width:440px;padding:22px";
    d.innerHTML = `<p style="margin-top:0">${html}</p><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn" value="no">Cancel</button><button class="btn primary" value="yes">Continue</button></div>`;
    document.body.append(d);
    d.addEventListener("click", (e) => { const v = (e.target as HTMLButtonElement).value; if (v) { d.close(); d.remove(); res(v === "yes"); } });
    d.addEventListener("cancel", () => { d.remove(); res(false); });
    d.showModal();
  });
}

// ---------------- wiring ----------------
{
  $("load").addEventListener("click", loadPool);
  $("pool").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") loadPool(); });
  $("synthetic").addEventListener("click", useSynthetic);
  $("run").addEventListener("click", start);
  $("stop").addEventListener("click", () => {
    if (!worker) return;
    if (running) { worker.postMessage({ type: "pause" }); running = false; } else { worker.postMessage({ type: "resume" }); running = true; }
    syncButtons();
  });
  const rk = $("risk") as HTMLInputElement;
  rk.addEventListener("input", () => { $("riskv").textContent = Number(rk.value).toFixed(1); });
  $("budget").addEventListener("input", drawDeploy);
  $("wallet").addEventListener("click", connect);
  $("deploybtn").addEventListener("click", deploy);
  const q = new URLSearchParams(location.search).get("pool");
  if (q) { ($("pool") as HTMLInputElement).value = q; loadPool(); }
  const ro = new ResizeObserver(() => { drawHero(); drawChart(); });
  ro.observe($("hero")); ro.observe($("chart"));
  drawAll(); syncButtons();
}
