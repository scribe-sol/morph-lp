// Re-morph replay: pick any recent re-morph and watch the liquidity move from the old shape to the new one.
// Every shape is rebuilt from the Solana transactions that opened it (/api/replay).
// /replay            → Morph
// /replay?coin=MINT  → any coin deployed with Morph
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number) => (v === 0 ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString(undefined, { maximumSignificantDigits: 5 }));
const SOL = "So11111111111111111111111111111111111111112";
const q = new URLSearchParams(location.search);
const COIN = (q.get("coin") || "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe").replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");

type Leg = { pool: string; min: number; max: number; x: number; y: number };
type Ev = { time: number; sig: string; active: number; remorph: boolean; reshaped?: string[]; creatorFees: number; legs: Leg[] };

let mainPool = q.get("pool") || "", bpPool = "", dev = "", sym = "coin", decX = 6, decY = 9, binStep = 100;
let events: Ev[] = [], cur = -1, anim = 0, playing = false;

async function j(url: string, init?: RequestInit) { const r = await fetch(url, init); const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`); return b; }

// price of one coin in SOL at a bin (Meteora: (1 + binStep/10000)^bin, adjusted for decimals)
const priceAt = (bin: number) => Math.pow(1 + binStep / 1e4, bin) * Math.pow(10, decX - decY);

async function setup() {
  // coins without a known launch wallet: the wallet and pool come from Morph's coins list, as on /live
  const [coin, find] = await Promise.all([j(`/api/coin?mint=${COIN}`).catch(() => ({})), j(`/api/live-find?mint=${COIN}`).catch(() => null)]);
  dev = coin.creator || find?.owner || "";
  if (!dev) throw new Error("No Morph liquidity found for this coin.");
  const meta = await fetch(`/api/meta/${COIN}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  sym = meta?.symbol || find?.symbol || "coin";
  $("title").textContent = `${sym} · Re-morph replay`;
  document.title = `${sym} re-morph replay · Morph`;
  if (!mainPool && !coin.creator && find?.owner && find.pool) mainPool = find.pool;
  if (!mainPool) {
    const cp = await j("/api/create-pool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: dev, mintX: COIN, mintY: SOL, binStep: 100, feeBps: 100, price: coin.priceSol || 1e-9 }) });
    if (!cp.exists) throw new Error("This coin has no Morph pool yet.");
    mainPool = cp.pool;
  }
  const sw = await j(`/api/swarm?pool=${mainPool}&owner=${dev}`).catch(() => ({}));
  if (sw.backstopPool) bpPool = sw.backstopPool;
  const pool = await j(`/api/pool?address=${mainPool}`).catch(() => null);
  if (pool?.binStep) binStep = pool.binStep;
  if (pool?.decimalsX != null) decX = pool.decimalsX;
  if (pool?.decimalsY != null) decY = pool.decimalsY;
}

async function load() {
  const r = await j(`/api/replay?owner=${dev}&pools=${[mainPool, bpPool].filter(Boolean).join(",")}`);
  events = r.events || [];
  if (!events.length) { $("list").innerHTML = `<p class="mute">${r.complete ? "No re-morphs found yet." : `No re-morphs in the ${Number(r.decoded) || 0} transactions read so far. Refresh to read more.`}</p>`; return; }
  renderList();
  show(events.length - 1, false);
  if (!r.complete) $("note").textContent = "Still reading older transactions from Solana; refresh to see more.";
}

function totals(e: Ev) {
  let sol = 0, coin = 0, bpSol = 0, bpCoin = 0, lo = Infinity, hi = -Infinity;
  for (const l of e.legs) {
    const s = l.y / 10 ** decY, c = l.x / 10 ** decX;
    sol += s; coin += c; if (l.pool === bpPool) { bpSol += s; bpCoin += c; }
    lo = Math.min(lo, l.min); hi = Math.max(hi, l.max);
  }
  return { sol, coin, bpSol, bpCoin, lo, hi };
}

const kind = (e: Ev) => (e.reshaped && e.reshaped.length === 1 && e.reshaped[0] === bpPool ? "Backstop moved" : e.reshaped?.includes(bpPool) && !e.remorph ? "Backstop pool opened" : e.remorph ? "Re-morph" : "Deploy");
function renderList() {
  $("list").innerHTML = events.map((e, i) => {
    const t = totals(e), d = new Date(e.time * 1000);
    return `<button class="ev${i === cur ? " on" : ""}" data-i="${i}"><b>${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</b>
      <span>${kind(e)} · ${fmt(t.sol)} SOL${e.creatorFees > 0.0005 ? ` · +${fmt(e.creatorFees)} SOL fees` : ""}</span></button>`;
  }).reverse().join("");
  $("list").querySelectorAll<HTMLButtonElement>(".ev").forEach((b) => b.addEventListener("click", () => { playing = false; show(Number(b.dataset.i), true); }));
}

// SOL value held in each bin by a set of positions (Spot: spread evenly over each position's bins)
function binValues(e: Ev | null) {
  const m = new Map<number, { sol: number; coin: number; bp: boolean }>();
  if (!e) return m;
  for (const l of e.legs) {
    const n = l.max - l.min + 1, s = l.y / 10 ** decY / n, c = l.x / 10 ** decX / n;
    for (let b = l.min; b <= l.max; b++) {
      const v = m.get(b) || { sol: 0, coin: 0, bp: false };
      v.sol += s; v.coin += c * priceAt(b); v.bp = v.bp || l.pool === bpPool; m.set(b, v);
    }
  }
  return m;
}

function draw(from: Ev | null, to: Ev, k: number) {
  const c = $("chart") as HTMLCanvasElement, dpr = devicePixelRatio || 1;
  const W = c.clientWidth, H = c.clientHeight; c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext("2d")!; g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const A = binValues(from), B = binValues(to);
  const tt = totals(to), tf = from ? totals(from) : tt;
  const lo = Math.min(tt.lo, tf.lo) - 6, hi = Math.max(tt.hi, tf.hi) + 6;
  const ease = k * k * (3 - 2 * k);
  let max = 1e-12;
  for (const m of [A, B]) m.forEach((v) => { max = Math.max(max, v.sol + v.coin); });
  const n = hi - lo + 1, bw = W / n, base = H - 26, top = 30;
  const active = from ? from.active + (to.active - from.active) * ease : to.active;
  for (let b = lo; b <= hi; b++) {
    const a = A.get(b), z = B.get(b);
    const va = a ? a.sol + a.coin : 0, vz = z ? z.sol + z.coin : 0;
    const v = va * (1 - ease) + vz * ease; if (v <= 0) continue;
    const h = (v / max) * (base - top), x = (b - lo) * bw;
    const bp = (z?.bp && ease > 0.5) || (a?.bp && ease <= 0.5);
    g.fillStyle = bp ? "#d68c28" : b < active ? "#9d74f0" : "#efe6d8";
    g.globalAlpha = 0.35 + 0.65 * Math.max(z ? ease : 0, a ? 1 - ease : 0);
    g.fillRect(x + 0.5, base - h, Math.max(1, bw - 1), h);
  }
  g.globalAlpha = 1;
  g.strokeStyle = "#efe6d8"; g.lineWidth = 1.5; g.beginPath(); g.moveTo(0, base + 0.5); g.lineTo(W, base + 0.5); g.stroke();
  const px = (active - lo + 0.5) * bw;
  g.strokeStyle = "#b99cff"; g.lineWidth = 3; g.beginPath(); g.moveTo(px, top - 20); g.lineTo(px, base); g.stroke();
  g.fillStyle = "#9d74f0"; g.font = "500 13px Geist, sans-serif"; g.fillText("price", px + 8, top - 8);
  g.fillStyle = "#a59dac"; g.font = "12px Geist, sans-serif";
  const l1 = fmt(priceAt(lo)) + " SOL", r1 = fmt(priceAt(hi)) + " SOL";
  g.fillText(l1, 4, H - 6); g.fillText(r1, W - g.measureText(r1).width - 4, H - 6);
}

function show(i: number, animate: boolean) {
  if (i < 0 || i >= events.length) return;
  const from = cur >= 0 && animate ? events[cur] : i > 0 && animate ? events[i - 1] : null;
  cur = i; renderList();
  const e = events[i], t = totals(e), d = new Date(e.time * 1000);
  const prev = i > 0 ? events[i - 1] : null;
  const moved = prev ? e.active - prev.active : 0;
  $("info").innerHTML = `
    <div class="stat"><small>When</small><b>${esc(d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</b></div>
    <div class="stat"><small>Centred on price</small><b>${fmt(priceAt(e.active))} SOL</b></div>
    <div class="stat"><small>Price moved since last re-morph</small><b>${prev ? `${moved > 0 ? "+" : ""}${moved} bins` : "—"}</b></div>
    <div class="stat"><small>SOL in the shape</small><b>${fmt(t.sol)}</b></div>
    <div class="stat"><small>Coin in the shape</small><b>${fmt(t.coin)}</b></div>
    <div class="stat"><small>Creator fees put in</small><b>${e.creatorFees > 0 ? fmt(e.creatorFees) + " SOL" : "—"}</b></div>
    <div class="stat"><small>Shape width</small><b>${t.hi - t.lo + 1} bins</b></div>
    ${t.bpSol + t.bpCoin > 0 ? `<div class="stat"><small>In the Backstop's 2% pool</small><b>${fmt(t.bpSol)} SOL + ${fmt(t.bpCoin)}</b></div>` : ""}
    <div class="stat"><small>Transaction</small><b><a href="https://solscan.io/tx/${esc(e.sig)}" target="_blank" rel="noopener">Solscan ↗</a></b></div>`;
  cancelAnimationFrame(anim);
  if (!from) { draw(null, e, 1); return; }
  const t0 = performance.now(), dur = 2200;
  const step = (now: number) => {
    const k = Math.min(1, (now - t0) / dur);
    draw(from, e, k);
    if (k < 1) anim = requestAnimationFrame(step);
    else if (playing) setTimeout(() => { if (playing && cur < events.length - 1) show(cur + 1, true); else stopPlay(); }, 700);
  };
  anim = requestAnimationFrame(step);
}

function stopPlay() { playing = false; $("play").textContent = "▶ Play every re-morph"; }
$("play").addEventListener("click", () => {
  if (playing) { stopPlay(); return; }
  if (!events.length) return;
  playing = true; $("play").textContent = "■ Stop";
  cur = 0; show(0, false);
  setTimeout(() => { if (playing) show(1, true); }, 900);
});
$("prev").addEventListener("click", () => { stopPlay(); if (cur > 0) show(cur - 1, true); });
$("next").addEventListener("click", () => { stopPlay(); if (cur < events.length - 1) show(cur + 1, true); });
addEventListener("resize", () => { if (cur >= 0) draw(null, events[cur], 1); });

setup().then(load).catch((e) => { $("list").innerHTML = `<p class="mute">${esc(e?.message ?? e)}</p>`; });
