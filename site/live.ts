// Public live view of a coin's Morph liquidity, read from Solana.
import { normalizeGenome } from "../netlify/lib/genome.mjs";
import { shapeHtml, downloadGenome, ensureGenomeCss } from "./genome-ui";
import { normalizeHookState, truthCard, rangeBars, coinPriceAtTick, feeLabel, lockStatus, tapeLabel, txLink, addrLink, isAddr, shortAddr, mergeChains, fmtNum, referenceGap, betaLabel, ticksToPct, liveUrl } from "./evm-hook-lib.mjs";
import { liveShareUrl, truthImageLayout } from "../netlify/lib/share.mjs";
import { HOLDER_TEXT } from "../netlify/lib/holder.mjs";
import { venuesPanelHtml } from "./venues-view.mjs";
// /live            → MORPH
// /live?coin=MINT  → any coin deployed with Morph (its dev wallet's positions in its coin/SOL pool)
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number) => (v === 0 ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString(undefined, { maximumSignificantDigits: 5 }));
const SOL = "So11111111111111111111111111111111111111112";
const q = new URLSearchParams(location.search);
const COIN = (q.get("coin") || "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe").replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");

const isB58 = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const SHORT = `${COIN.slice(0, 4)}…${COIN.slice(-4)}`;
let poolAddr = (q.get("pool") || "").replace(/[^1-9A-HJ-NP-Za-km-z]/g, ""), dev = "", sym = SHORT, lastOk = 0;
/** A symbol to show: plain (no "$"), never empty or the word "coin"; the short mint (first 4…last 4) when none is known. */
async function j(url: string, init?: RequestInit) { const r = await fetch(url, init); const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`); return b; }
const plainSym = (s: unknown) => { const t = typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().replace(/^\$+/, "").trim().slice(0, 16) : ""; return t && !/^(coin|unknown|token)$/i.test(t) ? t : ""; };

async function setup() {
  // ?owner=<wallet>: show a community LP's own Morph positions and Swarm instead of the dev's
  const ownerQ = (q.get("owner") || "").replace(/[^1-9A-HJ-NP-Za-km-z]/g, "");
  const owner = isB58(ownerQ) ? ownerQ : "";
  // who launched the coin is only needed without &owner= (it can take a while to trace, so it isn't waited on otherwise)
  const coinP = owner ? Promise.resolve(null) : j(`/api/coin?mint=${COIN}`).catch(() => null);
  // the pool the owner's keeper runs (else the coin's deepest Meteora coin/SOL pool; &pool= always wins) and the symbol
  const find = await j(`/api/live-find?mint=${COIN}${owner ? `&owner=${owner}` : ""}${isB58(poolAddr) ? `&pool=${poolAddr}` : ""}`).catch(() => null);
  sym = plainSym(find?.symbol) || SHORT;
  $("title").textContent = `${sym} · Morph liquidity`;
  document.title = `${sym} live · Morph liquidity`;
  const coin: any = await coinP;
  // a hosted keeper runs from its own keeper wallet: with the owner's wallet in the link, show that keeper wallet's positions
  const hostedKeeper = !isB58(poolAddr) && find?.source === "hosted" && isB58(find?.keeper || "") ? find.keeper : "";
  dev = hostedKeeper || owner || (isB58(coin?.creator || "") ? coin.creator : "") || (isB58(find?.owner || "") ? find.owner : "");
  // Which pool: &pool= always. The dev's view (no owner): Morph's standard 1% coin/SOL pool as before, else one on Morph's
  // coins list, else the coin's deepest Meteora coin/SOL pool. With an owner: the pool the owner's keeper runs, else the
  // deepest Meteora coin/SOL pool, else the standard pool.
  // The standard pool is checked on-chain (asking as the wallet only checks; nothing is built or signed).
  let stdTried = false;
  const stdPool = async () => {
    if (stdTried) return ""; stdTried = true;
    const cp = await j("/api/create-pool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: dev, mintX: COIN, mintY: SOL, binStep: 100, feeBps: 100, price: coin?.priceSol || 1e-9 }) }).catch(() => null);
    return cp?.exists && isB58(cp.pool || "") ? cp.pool : "";
  };
  const morphFound = ["keeper", "hosted", "registry"].includes(find?.source) && isB58(find?.pool || "");
  // no known launch wallet: the owner came from Morph's coins list, so its pool does too (the standard pool may be someone else's)
  if (!isB58(poolAddr) && !owner && !isB58(coin?.creator || "") && morphFound) poolAddr = find.pool;
  if (!isB58(poolAddr) && !owner && dev) poolAddr = await stdPool();
  if (!isB58(poolAddr) && morphFound) poolAddr = find.pool;
  if (!isB58(poolAddr) && isB58(find?.pool || "")) poolAddr = find.pool;
  if (!isB58(poolAddr) && dev) poolAddr = await stdPool();
  if (!isB58(poolAddr)) throw new Error("Couldn't find a Meteora coin/SOL pool for this coin. If it has one, add &pool=<pool address> to the link.");
  if (!dev) throw new Error("Couldn't tell whose liquidity to show for this coin. Add &owner=<wallet> to the link.");
  $("links").innerHTML = [
    `<a href="https://app.meteora.ag/dlmm/${poolAddr}" target="_blank" rel="noopener">Pool on Meteora</a>`,
    `<a href="https://solscan.io/account/${poolAddr}" target="_blank" rel="noopener">Pool on Solscan</a>`,
    COIN.endsWith("pump") ? `<a href="https://pump.fun/coin/${COIN}" target="_blank" rel="noopener">${esc(sym)} on pump.fun</a>` : `<a href="https://dexscreener.com/solana/${COIN}" target="_blank" rel="noopener">${esc(sym)} on DexScreener</a>`,
    `<span class="mute">CA <span class="mono">${COIN}</span></span>`,
    `<span class="mute">This page is ${esc(sym)}'s own dashboard: bookmark it.</span>`,
  ].join("");
}

function draw(depth: number[], sideY: number[], ranges: [number, number][]) {
  const c = $("lchart") as HTMLCanvasElement, dpr = devicePixelRatio || 1;
  const W = c.clientWidth, H = c.clientHeight; c.width = W * dpr; c.height = H * dpr;
  const g = c.getContext("2d")!; g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  // show the part of the pool that holds liquidity, plus some room
  let lo = 70, hi = 70;
  depth.forEach((v, i) => { if (v > 0) { lo = Math.min(lo, i); hi = Math.max(hi, i); } });
  lo = Math.max(0, Math.min(lo, 70) - 6); hi = Math.min(140, Math.max(hi, 70) + 6);
  const n = hi - lo + 1, bw = W / n, max = Math.max(...depth.slice(lo, hi + 1), 1e-12), base = H - 22, top = 26;
  for (let i = lo; i <= hi; i++) {
    const v = depth[i]; if (v <= 0) continue;
    const h = (v / max) * (base - top), x = (i - lo) * bw;
    const yShare = depth[i] > 0 ? Math.min(1, sideY[i] / depth[i]) : 0;
    g.fillStyle = "#efe6d8"; g.fillRect(x + 1, base - h, Math.max(1, bw - 2), h);
    if (yShare > 0) { g.fillStyle = "#9d74f0"; g.fillRect(x + 1, base - h * yShare, Math.max(1, bw - 2), h * yShare); }
  }
  g.strokeStyle = "#efe6d8"; g.lineWidth = 1.5; g.beginPath(); g.moveTo(0, base + 0.5); g.lineTo(W, base + 0.5); g.stroke();
  const px = (70 - lo + 0.5) * bw;
  g.strokeStyle = "#b99cff"; g.lineWidth = 3; g.beginPath(); g.moveTo(px, top - 18); g.lineTo(px, base); g.stroke();
  g.fillStyle = "#9d74f0"; g.font = "500 13px Geist, sans-serif"; g.fillText("price now", px + 8, top - 6);
  g.fillStyle = "#a59dac"; g.font = "12px Geist, sans-serif";
  g.fillText(`${lo - 70} bins`, 4, H - 4); const r = `+${hi - 70} bins`; g.fillText(r, W - g.measureText(r).width - 4, H - 4);
  void ranges;
}

async function tick() {
  try {
    const [pool, pos] = await Promise.all([j(`/api/pool?address=${poolAddr}`), j(`/api/positions?pool=${poolAddr}&owner=${dev}`)]);
    const xIsCoin = pool.mintX !== SOL, s = pos.summary;
    const priceSol = xIsCoin ? pool.price : 1 / pool.price;
    $("s-price").textContent = `${fmt(priceSol)} SOL`;
    if (s) {
      const coinAmt = xIsCoin ? s.amountX : s.amountY, solAmt = xIsCoin ? s.amountY : s.amountX;
      const totalSol = solAmt + coinAmt * priceSol;
      $("s-liq").textContent = `${fmt(totalSol)} SOL`;
      $("s-liq").title = `${fmt(solAmt)} SOL + ${fmt(coinAmt)} ${sym}`;
      const inRange = pos.activeBinId >= s.lowerBinId && pos.activeBinId <= s.upperBinId;
      $("s-status").textContent = inRange ? "In range" : "Re-morph due";
      $("s-status").className = inRange ? "ok" : "warn";
      const fCoin = xIsCoin ? s.feeX : s.feeY, fSol = xIsCoin ? s.feeY : s.feeX;
      $("s-fees").textContent = `${fmt(fSol + fCoin * priceSol)} SOL`;
      $("s-fees").title = `${fmt(fSol)} SOL + ${fmt(fCoin)} ${sym}`;
    } else { $("s-liq").textContent = "0"; $("s-status").textContent = "No positions"; $("s-status").className = "warn"; $("s-fees").textContent = "—"; }
    if (pool.volatility) {
      const f = pool.volatility.factor, pct = Math.round((f - 1) * 100);
      $("s-vol").textContent = Math.abs(pct) < 2 ? "Normal" : pct > 0 ? `${pct}% wider` : `${-pct}% tighter`;
      $("s-vol").title = `Pool volatility ${(pool.volatility.ratio * 100).toFixed(0)}%: calm pools get a tighter shape, wild pools a wider one`;
    }
    $("s-npos").textContent = String(pos.positions.length);
    $("ptable").innerHTML = pos.positions.length ? pos.positions.map((p: any) => {
      const a = p.lowerBinId - pos.activeBinId, b = p.upperBinId - pos.activeBinId;
      const c = xIsCoin ? p.amountX : p.amountY, so = xIsCoin ? p.amountY : p.amountX;
      const fc = xIsCoin ? p.feeX : p.feeY, fs = xIsCoin ? p.feeY : p.feeX;
      const hold = [so > 0 ? `${fmt(so)} SOL` : "", c > 0 ? `${fmt(c)} ${esc(sym)}` : ""].filter(Boolean).join(" + ") || "0";
      return `<tr><td>${a > 0 ? "+" : ""}${a} to ${b > 0 ? "+" : ""}${b}</td><td>${hold}</td><td>${fmt(fs)} SOL + ${fmt(fc)} ${esc(sym)}</td><td><a href="https://solscan.io/account/${esc(p.address)}" target="_blank" rel="noopener">${esc(p.address.slice(0, 4))}…${esc(p.address.slice(-4))}</a></td></tr>`;
    }).join("") : `<tr><td colspan="4" class="mute">No Morph positions right now.</td></tr>`;
    draw(pool.depthY, pool.sideY || pool.depthY.map(() => 0), pos.positions.map((p: any) => [p.lowerBinId, p.upperBinId]));
    lastOk = Date.now(); $("live").className = "dot";
  } catch (e: any) {
    if (Date.now() - lastOk > 60000) $("live").className = "dot off";
    $("sub").textContent = `Couldn't read Solana just now (${e?.message ?? e}). Retrying…`;
  }
}

const WHAT: Record<string, string> = {
  pool: "Pool created on Meteora",
  deploy: "Morph liquidity deployed",
  remorph: "Re-morphed: shape moved to the new price",
  remove: "Liquidity pulled (re-morph started)",
  swap: "Balancing swap",
  fees: "Creator fees claimed into liquidity",
};
const ago = (t: number) => { const s = Math.max(0, Date.now() / 1000 - t); return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : new Date(t * 1000).toLocaleDateString(); };
// the keeper's signed report lists the transactions it sent and what it was doing at the time (its "tape")
const why = new Map<string, string>();
async function radar() {
  try {
    const r = await j(`/api/radar?pool=${poolAddr}`);
    if (r.error) throw new Error(r.error);
    const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
    const top = (r.top || []).map((o: any) => `<tr><td><a href="https://solscan.io/account/${esc(o.owner)}" target="_blank" rel="noopener">${esc(short(o.owner))}</a>${o.dev ? " <small>(launched the coin)</small>" : ""}</td><td>${fmt(o.valueSol)} SOL</td><td>${o.sharePct}%</td><td>${o.lockedSol > 0 ? `${fmt(o.lockedSol)} SOL` : "none"}</td></tr>`).join("");
    const bonded = (r.bonds || []).map((b: any) => `<p style="margin:4px 0"><b style="background:#2e7d32;color:#fff;padding:1px 8px;border-radius:9px">Bonded</b> ${fmt(b.valueSol)} SOL locked for ${b.lockDays} days, unlocks ${esc(new Date(b.unlockAt).toISOString().slice(0, 10))}. Nobody can withdraw it before then; the keeper can still reshape it.</p>`).join("");
    const tb = document.getElementById("truthbond"); if (tb) tb.innerHTML = bonded;
    $("radar").innerHTML = `${bonded}${(r.flags || []).map((f: string) => `<p style="color:#ff8a80;margin:4px 0">⚠ ${esc(f)}</p>`).join("")}${(r.notes || []).map((n: string) => `<p style="margin:4px 0">${esc(n)}</p>`).join("")}
      ${!(r.flags || []).length ? `<p style="margin:4px 0">No red flags right now.</p>` : ""}
      <p class="mute" style="margin:4px 0">${fmt(r.totalSol)} SOL of liquidity in ${r.positions} positions from ${r.wallets} wallet${r.wallets === 1 ? "" : "s"}. Mint authority ${r.mintAuthority ? "live" : "revoked"}, freeze authority ${r.freezeAuthority ? "live" : "revoked"}.${r.watchingSince ? ` Watching for slow withdrawals since ${esc(r.watchingSince)}.` : ""}</p>
      ${top ? `<table class="pos" style="margin-top:8px"><thead><tr><th>Wallet</th><th>Liquidity</th><th>Share</th><th>Locked</th></tr></thead><tbody>${top}</tbody></table>` : ""}`;
  } catch { $("radar").textContent = "Couldn't read the pool right now. It retries in a few minutes."; }
}
// where the coin trades and whether it graduated (/api/venues, read-only): a coin with no Meteora pool yet gets the
// offer to set one up in /app, where the wallet approves each step
// Atlas (beta): "Deploy Morph shape here (beta)" on verified Raydium CLMM / Orca coin/SOL rows. Its code is its own
// bundle (/atlas.js, from site/atlas.ts), loaded only once such a row is on the page; without one nothing more is
// downloaded.
let atlasVenues: any = null, atlasMounted = false;
async function venues() {
  const box = document.getElementById("venues"); if (!box) return;
  try {
    const v = await j(`/api/venues?mint=${COIN}`); box.className = ""; box.innerHTML = venuesPanelHtml(v, { currentPool: isB58(poolAddr) ? poolAddr : "" });
    atlasVenues = v;
    if (!atlasMounted && box.querySelector("button[data-atlas-pool]")) {
      atlasMounted = true;
      const s = document.createElement("script");
      s.src = "/atlas.js";
      s.onload = () => (window as any).morphAtlas?.mountAtlas(box, { coin: COIN, sym: () => sym, venues: () => atlasVenues, currentPool: () => (isB58(poolAddr) ? poolAddr : "") });
      s.onerror = () => { atlasMounted = false; s.remove(); };
      document.head.appendChild(s);
    }
  }
  catch { if (!box.innerHTML || box.textContent === "Loading…") box.textContent = "Couldn't read this coin's markets just now. It retries in a few minutes."; }
}
async function history() {
  try {
    const h = await j(`/api/history?pool=${poolAddr}&owner=${dev}`);
    if (!h.complete) setTimeout(history, 4000); // still reading older transactions
    $("s-rm").textContent = String(h.remorphs);
    j(`/api/creator-fees?creator=${dev}`).then((c) => { $("s-cf").textContent = `${fmt(c.claimable)} SOL`; }).catch(() => {});
    const rows = h.rows.filter((r: any) => WHAT[r.kind]);
    $("htable").innerHTML = rows.length ? rows.map((r: any) =>
      `<tr><td>${ago(r.time)}</td><td>${WHAT[r.kind]}</td><td class="mute">${esc(why.get(r.sig) || "")}</td><td><a href="https://solscan.io/tx/${esc(r.sig)}" target="_blank" rel="noopener">${esc(r.sig.slice(0, 6))}…${esc(r.sig.slice(-4))}</a></td></tr>`).join("")
      : `<tr><td colspan="4" class="mute">Nothing yet.</td></tr>`;
  } catch { /* keep the last good log */ }
}


async function swarm() {
  try {
    const r = await j(`/api/swarm?pool=${poolAddr}&owner=${dev}`);
    for (const t of r.tape || []) if (t && t.sig) why.set(String(t.sig), String(t.why || ""));
    if (r.none || !r.agents) return noKeeper();
    keeperPanel(r);
    armor(r.armor);
    species(r);
    if (r.engine) { engineView(r.engine); instinct(null); phase2(r); return; }
    const mins = Math.max(0, Math.round((r.nextEvolutionAt - Date.now()) / 60000));
    $("swgen").textContent = `· generation ${r.generation} · next evolution in ${mins} min`;
    const last = r.history?.[r.history.length - 1];
    $("swarm").innerHTML = r.agents.map((a: any) => {
      const was = last?.weightsBefore?.[a.id], d = was != null ? Math.round((a.weight - was) * 100) : 0;
      return `<div class="agent"><div class="ahead"><b>${esc(a.name)}</b><span class="pct">${Math.round(a.weight * 100)}%</span></div>
        <div class="bar"><i style="width:${Math.round(a.weight * 100)}%"></i></div><small>${esc(a.role)}</small>
        <dl>${a.id === "backstop" && r.backstopPool ? `<dt>Pool</dt><dd><a href="https://app.meteora.ag/dlmm/${esc(r.backstopPool)}" target="_blank" rel="noopener">own 2% fee pool</a></dd>` : ""}<dt>Band width</dt><dd>${a.halfWidth} bins each side</dd><dt>Fees this generation</dt><dd>${fmt(a.feesThisGen)} SOL</dd>
        <dt>Fees all time</dt><dd>${fmt(a.feesTotal)} SOL</dd>${a.lossThisGen != null ? `<dt title="What price moves took from this agent's positions this generation: holding what they had vs what they hold now, both at today's price">Lost to price moves</dt><dd>${fmt(a.lossThisGen)} SOL</dd><dt>Net this generation</dt><dd class="${a.feesThisGen - a.lossThisGen >= 0 ? "ok" : "warn"}">${sgn(a.feesThisGen - a.lossThisGen)} SOL</dd>` : ""}<dt>Last evolution</dt><dd>${last ? (d > 0 ? "+" : "") + d + " pts" : "first generation"}</dd></dl></div>`;
    }).join("");
    memory(r.memory);
    instinct(r.instinct);
    phase2(r);
  } catch { /* keep the last report */ }
}
// A keeper on the website engine has no Swarm: show what its last search picked instead of agents
function engineView(e: any) {
  const p = (x: number | null) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`);
  $("swgen").textContent = e.at ? `· website engine · last search ${since(Number(e.at))}` : "· website engine";
  if (!e.at) { $("swarm").innerHTML = `<p class="mute">${e.why ? `The keeper couldn't search yet: ${esc(e.why)}. It keeps the base shape until it can.` : "The keeper is running its first search on this pool's candles…"}</p>`; return; }
  const name = e.picked === "evolved" ? "Evolved shape" : `Meteora ${esc(String(e.picked).replace("-R", " ±"))} bins`;
  $("swarm").innerHTML = `<div class="agent"><div class="ahead"><b>Website engine</b><span class="pct">${name}</span></div><small>No Swarm in this mode. The keeper runs the website's shape search on this pool's own candles and keeps whichever shape did best on the newest 30% it didn't learn from.</small>
    <dl><dt>Shape</dt><dd>${e.halfWidth != null ? `${2 * e.halfWidth + 1} bins, ${e.pieces} pieces` : "—"}</dd><dt>Re-morphs at</dt><dd>${e.trigger != null ? `${Math.round(e.trigger * 100)}% of the way to the edge` : "—"}</dd>
    <dt>Searched</dt><dd>${e.generations} generations on ${e.candles} candles</dd><dt>Held-out score vs holding</dt><dd>${p(e.fitness)}</dd>
    <dt>${e.picked === "evolved" ? "Best Meteora shape" : "Evolved shape"}</dt><dd>${p(e.picked === "evolved" ? e.presetFitness : e.evolvedFitness)}</dd>
    <dt>In range (held-out)</dt><dd>${e.inRange != null ? Math.round(e.inRange * 100) + "%" : "—"}</dd></dl>${e.why ? `<p class="mute small">Last search attempt failed (${esc(e.why)}), so it kept this shape.</p>` : ""}
    <p class="mute small">Scores are from past candles, not a promise. The Truth Card (Armor tab) shows how the live liquidity is really doing.</p></div>`;
  memory(null);
}
// ---- tabs (also from the address: /live?coin=MINT#keeper) ----
function showTab(name: string) {
  document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll<HTMLElement>(".tabp").forEach((p) => { p.hidden = p.dataset.panel !== name; });
  if (name === "liquidity" && !isAddr(q.get("hook") || "")) tick();
}
document.querySelectorAll<HTMLButtonElement>(".tabs button").forEach((b) => b.addEventListener("click", () => { showTab(b.dataset.tab!); history_replace(b.dataset.tab!); }));
function history_replace(t: string) { try { window.history.replaceState(null, "", `${location.pathname}${location.search}#${t}`); } catch {} }
{ const t = location.hash.slice(1); if (["liquidity", "swarm", "armor", "keeper", "activity"].includes(t)) showTab(t); }
window.addEventListener("hashchange", () => { const t = location.hash.slice(1); if (["liquidity", "swarm", "armor", "keeper", "activity"].includes(t)) showTab(t); });

const keeperUrl = () => `/keeper?mint=${COIN}${(q.get("owner") || "") ? `&owner=${encodeURIComponent(q.get("owner")!)}` : ""}`;
const since = (ms: number) => { const s = Math.max(0, (Date.now() - ms) / 1000); return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`; };
function noKeeper() {
  $("s-keeper").textContent = "Not set up"; $("s-keeper").className = "warn"; $("kpsum").textContent = "";
  const box = `<div class="kempty"><b>No keeper is reporting for ${esc(sym)} yet.</b><p class="mute" style="margin:6px 0 0">Without one, this coin's liquidity only moves when someone re-morphs it by hand. The keeper runs on your own computer and shows up here once it starts.</p><a class="btn primary" href="${keeperUrl()}">Set up the keeper</a></div>`;
  $("s-inr").textContent = "—";
  $("kpanel").innerHTML = box; $("swarm").innerHTML = box; $("swgen").textContent = ""; $("memory").innerHTML = `<p class="mute">Starts once the keeper is running.</p>`; $("memsum").textContent = "";
}
function keeperPanel(r: any) {
  const fresh = Date.now() - Number(r.at) < 12 * 60_000;
  $("s-keeper").textContent = fresh ? "Online" : "Offline"; $("s-keeper").className = fresh ? "ok" : "warn";
  $("kpsum").textContent = `· ${fresh ? "online" : "offline"}, last check-in ${since(Number(r.at))}`;
  const cards: string[] = [];
  const card = (t: string, v: string, p = "") => cards.push(`<div class="kcard"><small>${t}</small><b>${v}</b>${p ? `<p>${p}</p>` : ""}</div>`);
  card("Status", fresh ? `<span class="ok">Online</span>` : `<span class="warn">Offline</span>`, fresh ? `Checked in ${since(Number(r.at))}.` : `Last seen ${since(Number(r.at))}. Is the keeper window still open on your computer?`);
  if (r.startedAt) card("Running since", new Date(r.startedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }));
  const mins = Math.max(0, Math.round((r.nextEvolutionAt - Date.now()) / 60000));
  if (r.engine) card("Shape", "Website engine", r.engine.at ? `Last search ${since(Number(r.engine.at))}: ${r.engine.picked === "evolved" ? "evolved shape" : `Meteora ${esc(String(r.engine.picked).replace("-R", " ±"))} bins`}.` : "First search running.");
  else card("Swarm", `Generation ${r.generation}`, `Next evolution in ${mins} min (every ${r.minutes || 60} min).`);
  if (r.jarvis?.streak) { const s = r.jarvis.streak; const w = Object.entries(s).filter(([, n]: any) => n > 0).map(([k, n]: any) => `${k[0].toUpperCase() + k.slice(1)} ${n}`).join(", "); const nb = newbornLine(r.jarvis); card("Jarvis", w ? "Strikes" : "No strikes", (w || "Every agent earned last generation.") + (nb ? `<br>${nb}` : "")); }
  // SOL-only wall (policy.solBelow): the keeper reports solBelow only while it's on
  if (r.solBelow && typeof r.solBelow === "object") {
    const b = Number(r.solBelow.boughtCoin), avg = Number(r.solBelow.avgCostSol), parked = Number(r.solBelow.parkedCoin);
    const bought = b > 0 && avg > 0 ? `Bought on dips so far: ${fmt(b)} coin at an average of ${fmt(avg)} SOL${r.solBelow.reoffer ? ", offered back only at or above that price." : ", held in the wallet."}` : "Nothing bought on dips yet.";
    card("Mode", "SOL-only wall", `SOL sits below the price as a wall that buys dips; none of the coin held before is put above the price. ${bought}${parked > 0 ? ` ${fmt(parked)} coin is set aside in the wallet; this mode never sells it.` : ""} <a href="/docs#sol-wall">How it works</a>`);
  }
  // Wall settings on paper (policy.wallShadow): reported only while it's on; read-only, the keeper never changes a setting from it
  if (r.wallShadow && typeof r.wallShadow === "object" && r.solBelow) {
    const w = r.wallShadow, st = String(w.status || "");
    const head = st === "proven" ? "Another setting did better on paper" : st === "current" ? "Your settings are best so far" : st === "collecting" ? "Collecting prices" : "Not scored this time";
    const raw = typeof w.line === "string" ? w.line.replace(/^Wall settings on paper: /, "") : `collecting this pool's prices (${Number(w.days) || 0} of 8 days so far).`;
    const line = raw.charAt(0).toUpperCase() + raw.slice(1);
    card("Wall settings on paper", head, `${esc(line)} Paper results on past prices, not a promise. <a href="/docs#wall-paper">How it works</a>`);
  }
  if (r.router) card("Multi-pool Router", r.router.enabled === false ? "Off" : "On", r.router.enabled === false ? "Liquidity stays in this pool." : routerShares(r.router));
  if (r.feeSplit?.holder && typeof r.feeSplit.holder === "object") {
    // holder rate (Phase 9): the keeper reports it only while it applies; Morph's cut = treasury + referrer
    const f = r.feeSplit, p1 = (x: any) => `${Math.round((Number(x) || 0) * 1000) / 10}`;
    card("LP fee split · Holder rate", `${p1(f.pool)} / ${p1(f.owner)} / ${p1(f.treasury)}${Number(f.referral) > 0 ? ` / ${p1(f.referral)}` : ""}`, `Back into the shape / to the wallet / Morph treasury${Number(f.referral) > 0 ? " / referrer" : ""}. Holder rate: Morph's cut is ${p1(f.holder.holderCut)}% instead of ${p1(f.holder.normalCut)}% for wallets holding ${HOLDER_TEXT.min} Morph or more. <a href="/docs#holder-perks">How it works</a>. Sent to the treasury so far: ${fmt(f.toTreasury || 0)} SOL.`);
  } else if (r.feeSplit) card("LP fee split", `${Math.round(r.feeSplit.pool * 100)} / ${Math.round(r.feeSplit.owner * 100)} / ${Math.round(r.feeSplit.treasury * 100)}`, `Back into the shape / to the wallet / Morph treasury. Sent to the treasury so far: ${fmt(r.feeSplit.toTreasury || 0)} SOL.`);
  if (r.armor) card("Armor", "On", `Range Rescue, auto-compound and the Truth Card. Time in range today: ${r.armor.range?.pct24h ?? "tracking"}${r.armor.range?.pct24h != null ? "%" : ""}.`);
  else card("Armor", "Not yet", `This keeper is an older version. <a href="${keeperUrl()}">Download the new one</a> and swap the program file (keep your key and state).`);
  if (!r.engine) card("Backstop's own pool", r.backstopPool ? "On" : "Off", r.backstopPool ? `<a href="https://app.meteora.ag/dlmm/${esc(r.backstopPool)}" target="_blank" rel="noopener">View the pool</a>` : "");
  if (r.lastStand) card("Last Stand", r.lastStand.enabled ? (r.lastStand.awake ? `<span class="warn">Awake</span>` : "Watching") : "Off", r.lastStand.enabled ? `${esc(r.lastStand.why || "")}${r.lastStand.totalCoin ? ` · burned ${fmt(r.lastStand.totalCoin)} so far` : ""}` : "");
  if (r.quiet) card("Quiet mode", r.quiet.on ? "On" : "Off", esc(r.quiet.why || ""));
  if (r.quiet && "sleep" in r.quiet) card("Sleep mode", r.quiet.sleep ? `<span class="warn">Asleep</span>` : "Awake", r.quiet.sleep ? `Since ${r.quiet.sleepSince ? new Date(r.quiet.sleepSince).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "recently"}. One tight band at price, evolution paused until volume is back over 35% of normal.` : "Winds the shape down when an hour trades under 15% of normal.");
  $("kpanel").innerHTML = `<div class="kgrid">${cards.join("")}</div><p class="mute small" style="margin-top:14px">Want different settings? <a href="${keeperUrl()}">Download the keeper again</a> with new settings and swap the folder (keep your key file).</p>`;
}
// ---- Species (phase 4): the Swarm's genome, where it was seeded from, inherited newborns, the Multi-pool Router ----
// All optional: a report from an older keeper has none of these fields and this section stays empty.
const shortA = (a: string) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : String(a || ""));
const pctOf = (v: any) => { const n = Number(v); if (!Number.isFinite(n)) return "—"; return `${Math.round((n <= 1 ? n * 100 : n) * 10) / 10}%`; };
const AGENT_NAME: Record<string, string> = { scalper: "Scalper", flank: "Flank", backstop: "Backstop" };
/** "Newborn Flank took its width from genome X (a coin 82% alike)", for the latest inherited death. */
function newbornLine(jv: any): string {
  const d = (jv?.deaths || []).slice().reverse().find((x: any) => x && x.inheritedFrom);
  if (!d) return "";
  const f = d.inheritedFrom, sim = Number(f.similarity);
  return `Newborn ${esc(AGENT_NAME[d.agent] || d.agent || "agent")} took its width${d.newWidth != null ? ` (${esc(d.newWidth)} bins)` : ""} from genome <a href="/genomes">${esc(f.name || shortA(f.id || ""))}</a>${Number.isFinite(sim) ? ` (a coin ${Math.round((sim <= 1 ? sim * 100 : sim))}% alike)` : ""}.`;
}
// the keeper reports percents (volSharePct 0-100); older shapes used fractions (0-1)
const frac = (pct: any, f: any) => (pct != null && Number.isFinite(Number(pct)) ? Number(pct) / 100 : f ?? null);
function routerShares(rt: any): string {
  const pools = Array.isArray(rt?.pools) ? rt.pools : [];
  if (!pools.length) return "Watching where this coin's volume trades.";
  // venue pools (Raydium CLMM / Orca, Phase 10) link to Solscan and carry their venue's name; the venue line says what the Router would move
  const venue = typeof rt?.venue?.line === "string" ? `<br>${esc(rt.venue.line)}` : "";
  return pools.slice(0, rt?.venue ? 6 : 4).map((p: any) => `${p.venue ? `${esc(p.venue)} ` : ""}<a href="${p.role === "venue" ? "https://solscan.io/account/" : "https://app.meteora.ag/dlmm/"}${esc(p.pool)}" target="_blank" rel="noopener">${esc(shortA(p.pool))}</a>${p.feePct != null ? ` (${esc(p.feePct)}% fee)` : ""}: volume ${pctOf(frac(p.volSharePct, p.volumeShare))}, ours ${pctOf(frac(p.ourSharePct, p.ourShare))}${frac(p.targetPct, p.target) != null ? `, target ${pctOf(frac(p.targetPct, p.target))}` : ""}`).join("<br>") + venue;
}
let copiesAt = 0, copies: number | null = null;
async function loadCopies() {
  if (Date.now() - copiesAt < 10 * 60_000) return;
  copiesAt = Date.now();
  try {
    const r = await fetch(`/api/genomes?id=${encodeURIComponent(`${poolAddr}:${dev}`)}`);
    if (!r.ok) return;
    const b = await r.json();
    if (b?.entry?.copies != null) { copies = Number(b.entry.copies); const el = document.getElementById("gcopies"); if (el) el.textContent = String(copies); }
  } catch { /* the board is optional */ }
}
function species(r: any) {
  const el = $("species");
  const { genome: g } = r.genome ? normalizeGenome(r.genome) : { genome: null };
  const nb = newbornLine(r.jarvis);
  if (!g && !r.seededFrom && !nb && !r.router) { el.innerHTML = ""; return; }
  ensureGenomeCss();
  const sf = r.seededFrom;
  const seeded = sf ? `<dt>Seeded from</dt><dd><a href="/genomes">${esc(sf.name || "a genome")}</a>${sf.pool ? ` · pool <a href="https://app.meteora.ag/dlmm/${esc(sf.pool)}" target="_blank" rel="noopener">${esc(shortA(sf.pool))}</a>` : ""}</dd>` : "";
  let h = "";
  if (g) {
    loadCopies();
    h += `<div class="agent gcard" style="margin-top:12px"><div class="ahead"><b>Genome</b><span class="pct" style="font-size:18px">${esc(g.name)}</span></div>
      <small>The Swarm's shape as a portable file: each agent's half-width and share of the liquidity. Other pools can start from it on Copy-Swarm.</small>
      ${shapeHtml(g)}
      <dl><dt>Generation</dt><dd>${esc(r.generation ?? (g as any).origin?.generation ?? "—")}</dd>${seeded}<dt>Copies</dt><dd id="gcopies">${copies != null ? copies : "—"}</dd></dl>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px"><button class="btn" id="gdl">Download genome</button><a class="btn" href="/genomes">View on Copy-Swarm</a></div></div>`;
  } else if (sf) h += `<p class="small mute" style="margin:12px 0 0">Seeded from <a href="/genomes">${esc(sf.name || "a genome")}</a>${sf.pool ? ` (pool ${esc(shortA(sf.pool))})` : ""}.</p>`;
  if (nb) h += `<p class="small" style="margin:10px 0 0">${nb}</p>`;
  if (r.router) h += `<p class="small" style="margin:10px 0 0"><b>Multi-pool Router:</b> ${r.router.enabled === false ? "off (liquidity stays in this pool)." : `on${r.router.moves === "report-only" ? " (report only)" : ""}.<br>${routerShares(r.router)}`}</p>`;
  el.innerHTML = h;
  document.getElementById("gdl")?.addEventListener("click", () => downloadGenome(g, `${sym}-${g!.name}`));
}

// ---- Instinct: fees vs what price moves took (markout), and the pool's price vs the wider market ----
function instinct(x: any) {
  const el = $("instinct");
  if (!x) { el.innerHTML = ""; return; }
  const st = (t: string, v: string, p = "") => `<div class="stat"><small>${t}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
  // Fees and losses are compared over the same window only: this generation. (The keeper's fee total is
  // all-time while its loss total starts when Instinct was switched on, so those two aren't put side by side.)
  const net = (x.feesGen || 0) - (x.lossGen || 0);
  const since = x.since ? new Date(x.since).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  el.innerHTML = st("Scored on", x.netFitness ? "Fees minus price-move losses" : "Fees only", "Instinct: capital follows what each agent really nets")
    + st("This generation", `${fmt(x.feesGen || 0)} / ${fmt(x.lossGen || 0)} SOL`, "fees earned / lost to price moves")
    + st("Net this generation", `<span class="${net >= 0 ? "ok" : "warn"}">${sgn(net)} SOL</span>`, (x.feesGen || 0) > 0 ? `price moves took ${Math.round(((x.lossGen || 0) / x.feesGen) * 100)}% of fees` : "")
    + st("Fees all time", `${fmt(x.feesTotal)} SOL`, since ? `lost to price moves since ${since}: ${fmt(x.lossTotal)} SOL` : "")
    + st("Pool vs market price", x.gapPct == null ? "—" : `${x.gapPct > 0 ? "+" : ""}${x.gapPct}%`, "Jupiter's price for the coin; a big gap invites arbitrage");
}

// Fee Ladder, Launch Armor, JIT Watch (phase 2)
function phase2(r: any) {
  const el = $("p2");
  const st = (t: string, v: string, p = "", tip = "") => `<div class="stat"${tip ? ` title="${esc(tip)}"` : ""}><small>${t}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
  const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60_000); return m < 60 ? `${m} min ago` : `${Math.round(m / 60)}h ago`; };
  let h = "";
  const l = r.ladder;
  if (l && l.target != null) {
    const mv = (l.moves || [])[l.moves.length - 1];
    h += st("Fee Ladder", `${l.share != null ? Math.round(l.share * 100) : "—"}% in 2% pool`, `market ${esc(l.rung || "normal")}, target ${Math.round(l.target * 100)}%${mv ? ` · last move ${mv.dir} ${ago(mv.at)}` : ""}`,
      "How much of the liquidity sits in the Backstop's 2% fee pool. Calm market: less (most trades happen in the main pool). Wild market: more (each trade that reaches it pays more).");
  }
  const la = r.launch;
  if (la) h += st("Launch Armor", la.on ? `<span class="ok">On</span>` : "Off", la.on ? `${Math.round((la.k - 1) * 100)}% wider shape, ${la.hoursLeft}h left` : `for a pool's first ${la.hours}h`,
    "During a pool's first hours: a wider shape easing back to normal, a few minutes between price re-morphs, more slippage room, no market-maker top-ups.");
  const j = r.jit;
  if (j && j.checked != null) h += st("JIT Watch", `${j.lastHour} in the last hour`, `${j.last24h} in 24h${j.last24h ? ` from ${j.wallets24h} wallet${j.wallets24h === 1 ? "" : "s"}` : ""} · ${j.checked} pool txs read`,
    "Just-in-time liquidity: a wallet adds liquidity right at price, lets a swap trade through it and pulls it out seconds later, taking that swap's fees from the LPs who were there all along.");
  el.innerHTML = h;
}

// ---- Armor: Truth Card, time in range, alerts ----
const sgn = (x: number, d = 4) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${fmt(Math.abs(Math.round(x * 10 ** d) / 10 ** d))}`;
function armor(a: any) {
  if (!a) { $("s-inr").textContent = "—"; return; }
  const rg = a.range || {};
  $("s-inr").textContent = rg.pct24h == null ? "Tracking…" : `${rg.pct24h}%`;
  $("s-inr").className = rg.pct24h == null ? "" : rg.pct24h >= 95 ? "ok" : rg.pct24h < 80 ? "warn" : "";
  const st = (t: string, v: string, p = "") => `<div class="stat"><small>${t}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
  const pc = (x: any) => (x == null ? "Tracking…" : `${x}%`);
  $("range").innerHTML = st("Last 24 hours", pc(rg.pct24h)) + st("Last 7 days", pc(rg.pct7d)) + st("Last 30 days", pc(rg.pct30d), "Phase 1 gate: 95%")
    + st("Right now", rg.outSince ? `<span class="warn">Out of range</span>` : `<span class="ok">In range</span>`, rg.outSince ? `since ${new Date(rg.outSince).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "")
    + st("Range Rescues", String(rg.rescues || 0), `${rg.episodes || 0} time${rg.episodes === 1 ? "" : "s"} out of range`);
  const t = a.truth;
  if (t) {
    const H = headline(t);
    const cls = H.vs > 0 ? "pos" : H.vs < 0 ? "neg" : "";
    const day = (ms: number) => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
    const basisNote = H.basis ? `<div class="h50"><span class="mute">${H.basis === "sol" ? "Everything put in, kept as SOL" : H.basis === "token" ? `Everything put in, kept as ${esc(sym)} bought at the time` : "Everything put in, kept as it went in (SOL as SOL, coin as coin)"}: ${fmt(t.holdBasisSol)} SOL now${t.basisSource === "deposit" ? ", counted from your deposit" : ", counted from when tracking started"}${t.hbLegacy && t.hbSince ? `. Additions before ${day(t.hbSince)} count at that day's price` : ""}</span></div>` : "";
    $("trsum").textContent = `· since ${new Date(t.since).toLocaleDateString([], { month: "short", day: "numeric" })} (${t.days} days)`;
    const it = (k: string, v: string) => `<div><small>${k}</small><span class="v">${v}</span></div>`;
    $("truth").innerHTML = `<div class="tcard"><div class="big"><b class="${cls}">${sgn(H.vs)} SOL</b><span class="mute">${H.label}${H.pct != null ? ` (${sgn(H.pct, 2)}%)` : ""}</span></div>
      ${basisNote}${t.vs5050Sol != null ? `<div class="h50"><b class="${t.vs5050Sol > 0 ? "pos" : t.vs5050Sol < 0 ? "neg" : ""}">${sgn(t.vs5050Sol)} SOL</b><span class="mute">vs holding the deposits 50/50${t.vs5050Pct != null ? ` (${sgn(t.vs5050Pct, 2)}%)` : ""}: the LP + everything taken out${t.networkFeesSol ? " − network fees" : ""} (${fmt(t.valueSol + t.outSol - (t.networkFeesSol || 0))} SOL) against each deposit kept as half SOL, half ${esc(sym)} (${fmt(t.hold5050Sol)} SOL now)${t.h50Legacy ? `. Additions before ${new Date(t.h50Since).toLocaleDateString([], { month: "short", day: "numeric" })} count from that day` : ""}</span></div>` : ""}
      ${it("Value now", `${fmt(t.valueSol)} SOL`)}${it("Holding instead", `${fmt(H.hold)} SOL`)}${it("LP fees earned", `${fmt(t.feesSol)} SOL`)}
      ${it("Taken out", `${fmt(t.outSol)} SOL`)}${it("Put in since", `${fmt(t.putInSol)} SOL${t.putInCoin ? ` + ${fmt(t.putInCoin)} ${esc(sym)}` : ""}`)}${it("Creator fees added", `${fmt(t.creatorFeesSol)} SOL`)}
      ${it("Fees compounded", `${fmt(t.compoundedSol)} SOL in ${t.compounds}`)}${t.networkFeesSol != null ? it("Network fees paid", `${fmt(t.networkFeesSol)} SOL (already taken off)`) : ""}${t.dustSol || t.dustCoin ? it("Waiting in wallet", `${fmt(t.dustSol)} SOL${t.dustCoin ? ` + ${fmt(t.dustCoin)} ${esc(sym)}` : ""} (re-morph leftovers, counted in value)`) : ""}${t.burnedFromWallet?.coin ? it("Burned from wallet", `${fmt(t.burnedFromWallet.coin)} ${esc(sym)} by Last Stand (not part of the result)`) : ""}${it("Price since start", t.priceChangePct == null ? "—" : `${sgn(t.priceChangePct, 2)}%`)}${it("Time in range (24h)", pc(rg.pct24h))}</div>
      <div class="tact"><button class="btn" id="tdl">Download card</button><button class="btn" id="tshare" type="button">Copy share link</button></div>`;
    $("tdl").addEventListener("click", () => cardImage(t, rg));
    $("tshare").addEventListener("click", () => copyShare("armor"));
  }
  const ev = (a.events || []).slice().reverse();
  $("alerts").innerHTML = ev.length ? ev.map((e: any) => `<tr><td style="white-space:nowrap" class="mute">${since(e.at)}</td><td>${esc(e.text)}</td></tr>`).join("") : `<tr><td class="mute">Nothing yet.</td></tr>`;
}
// the headline: vs holding the mix the user chose (holdBasis) when the keeper reports it, else vs holding what went in
function headline(t: any) {
  if (t.vsBasisSol != null && t.holdBasisSol != null) {
    const b = t.holdBasis === "sol" || t.holdBasis === "token" ? t.holdBasis : "mix";
    return { vs: t.vsBasisSol, pct: t.vsBasisPct ?? null, hold: t.holdBasisSol, basis: b,
      label: b === "sol" ? "vs holding SOL" : b === "token" ? "vs holding the coin" : "vs holding what you put in" };
  }
  return { vs: t.vsHoldSol, pct: t.vsHoldPct ?? null, hold: t.holdSol, basis: "", label: "vs simply holding" };
}
// a shareable 1200×675 image of the card
function cardImage(t: any, rg: any) {
  const c = document.createElement("canvas"); c.width = 1200; c.height = 675;
  const g = c.getContext("2d")!;
  g.fillStyle = "#0b0a0f"; g.fillRect(0, 0, 1200, 675);
  const ink = "#efe6d8", acc = "#9d74f0", mute = "#a59dac";
  const done = (logo?: HTMLImageElement) => {
    if (logo) g.drawImage(logo, 60, 48, 190, 190 * logo.height / logo.width);
    g.fillStyle = ink; g.font = "700 46px Geist, sans-serif"; g.fillText(`${sym} Truth Card`, 290, 100);
    // coins on share.mjs HIDE_VS_HOLD_COINS (Morph's own): LP fees as the big number, no vs-holding line or holding cell
    const L = truthImageLayout(COIN);
    g.fillStyle = mute; g.font = "24px Geist, sans-serif"; g.fillText(`${L.subtitle} · since ${new Date(t.since).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}`, 290, 140);
    const H = headline(t);
    if (L.big === "fees") {
      g.fillStyle = ink; g.font = "700 96px Geist, sans-serif"; g.fillText(`${fmt(t.feesSol)} SOL`, 60, 320);
      g.fillStyle = mute; g.font = "28px Geist, sans-serif"; g.fillText("LP fees earned", 64, 365);
    } else {
      g.fillStyle = H.vs >= 0 ? acc : "#ff8a80"; g.font = "700 96px Geist, sans-serif";
      g.fillText(`${sgn(H.vs)} SOL`, 60, 320);
      g.fillStyle = mute; g.font = "28px Geist, sans-serif"; g.fillText(`${H.basis ? H.label.replace("the coin", sym) : "vs holding"}${H.pct != null ? ` (${sgn(H.pct, 2)}%)` : ""}`, 64, 365);
    }
    const all: Record<string, [string, string]> = { value: ["Value now", `${fmt(t.valueSol)} SOL`], hold: ["Holding instead", `${fmt(H.hold)} SOL`], fees: ["LP fees earned", `${fmt(t.feesSol)} SOL`],
      range: ["Time in range 24h", rg.pct24h == null ? "tracking" : `${rg.pct24h}%`], compounded: ["Fees compounded", `${fmt(t.compoundedSol)} SOL`], price: ["Price since start", t.priceChangePct == null ? "—" : `${sgn(t.priceChangePct, 2)}%`] };
    const cells: [string, string][] = L.cells.map((k: string) => all[k]);
    cells.forEach(([k, v], i) => {
      const x = 60 + (i % 3) * 370, y = 440 + Math.floor(i / 3) * 100;
      g.fillStyle = mute; g.font = "22px Geist, sans-serif"; g.fillText(k, x, y);
      g.fillStyle = ink; g.font = "500 34px Geist, sans-serif"; g.fillText(v, x, y + 42);
    });
    g.fillStyle = acc; g.font = "500 24px Geist, sans-serif"; g.fillText("morphliquidity.fun/live", 60, 640);
    c.toBlob((b) => { if (!b) return; const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = `${sym}-truth-card.png`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10_000); });
  };
  const img = new Image(); img.onload = () => done(img); img.onerror = () => done(); img.src = "/logo-light.png";
}
function memory(m: any) {
  if (!m) return;
  const t = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const pc = (x: number) => (x * 100).toFixed(2) + "%";
  $("memsum").textContent = `· ${m.remembered} shape${m.remembered === 1 ? "" : "s"} remembered`;
  const cur = m.current ? `<div class="stat"><small>Live shape (since ${t(m.current.at)})</small><b>${fmt(m.current.fees)} SOL</b><small>Scalper ${m.current.widths?.scalper} · price in band ${m.current.inRangePct ?? "—"}%</small></div>` : "";
  const best = m.best ? `<div class="stat"><small>Best shape so far</small><b>${pc(m.best.score)}/hr</b><small>Scalper ${m.best.widths?.scalper}, Flank ${m.best.widths?.flank} · ${t(m.best.at)}</small></div>` : "";
  const stats = `<div class="stats">${cur}<div class="stat"><small>Avg earned per SOL per hour</small><b>${pc(m.avgScore || 0)}</b><small>last 10: ${pc(m.recentScore || 0)}</small></div>${best}${m.lean ? `<div class="stat"><small>Whole shape this ${esc(m.lean.block)}</small><b>${m.lean.k > 1 ? Math.round((m.lean.k - 1) * 100) + "% wider" : m.lean.k < 1 ? Math.round((1 - m.lean.k) * 100) + "% tighter" : "normal width"}</b><small>${esc(m.lean.why)}</small></div>` : ""}<div class="stat"><small>Price escaped within 8 min</small><b>${m.escapedFastPct}%</b><small>of shapes</small></div></div>`;
  const lessons = (m.lessons || []).length ? `<ul class="mem-l">${m.lessons.slice().reverse().map((l: any) => `<li><span class="mute">${t(l.at)}</span> ${esc(l.text)}</li>`).join("")}</ul>` : "";
  const rows = (m.recent || []).slice().reverse().map((x: any) => `<tr><td>${t(x.at)}</td><td>${x.minutes} min</td><td>${x.scalper} / ${x.flank}</td><td>${fmt(x.fees)} SOL</td><td>${pc(x.score)}/hr</td><td>${x.inRangePct}%</td><td>${esc(x.ended)}</td></tr>`).join("");
  $("memory").innerHTML = stats + lessons + (rows ? `<table class="pos"><thead><tr><th>Shape</th><th>Lived</th><th>Scalper / Flank width</th><th>Fees</th><th>Per SOL/hr</th><th>In band</th><th>Ended by</th></tr></thead><tbody>${rows}</tbody></table>` : "");
}
// /live?chain=&hook=&coin=  → a Morph Hook (beta) pool on an EVM chain (read from /api/evm-hook)
const HOOK = isAddr(q.get("hook") || "") && isAddr(q.get("coin") || "") && !!q.get("chain");
if (HOOK) hookLive();
else setInterval(() => { $("s-upd").textContent = lastOk ? `${Math.round((Date.now() - lastOk) / 1000)}s ago` : "—"; }, 1000);
if (!HOOK) setup().then(() => { tick(); swarm().then(history); radar(); venues(); setInterval(tick, 15000); setInterval(history, 60000); setInterval(swarm, 30000); setInterval(radar, 300000); setInterval(venues, 300000); addEventListener("resize", () => tick()); })
  .catch((e) => { $("sub").textContent = String(e?.message ?? e); $("live").className = "dot off"; venues(); });

// ---- share link: a clean URL whose preview card shows this pool's numbers (netlify/lib/share.mjs, /api/og) ----
function shareUrl(hash = "") {
  if (HOOK) {
    const ts = Number(q.get("ts") || 0);
    return `${location.origin}${liveUrl({ chain: q.get("chain")!.replace(/[^\w-]/g, ""), hook: q.get("hook")!, coin: q.get("coin")!, tickSpacing: Number.isInteger(ts) && ts > 0 ? ts : undefined })}${hash ? `#${hash}` : ""}`;
  }
  // the wallet the page shows (the dev's, a Guardian-hosted keeper's or the link's owner), so the card shows its report
  const ownerQ = q.get("owner") || "";
  const owner = isB58(dev) ? dev : isB58(ownerQ) ? ownerQ : "";
  return liveShareUrl({ coin: COIN, pool: isB58(poolAddr) ? poolAddr : "", owner }, location.origin, hash);
}
function shareToast(text: string) {
  document.getElementById("sharetoast")?.remove();
  const t = document.createElement("div");
  t.id = "sharetoast"; t.className = "toast"; t.setAttribute("role", "status"); t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2400);
}
async function copyShare(hash = "") {
  const url = shareUrl(hash);
  try { await navigator.clipboard.writeText(url); shareToast("Share link copied."); }
  catch { window.prompt("Copy this link", url); }
}
document.getElementById("sharelink")?.addEventListener("click", () => copyShare());

// ---- badge for the coin's community ----
{
  const img = document.getElementById("badge") as HTMLImageElement | null, code = document.getElementById("badgecode") as HTMLTextAreaElement | null;
  if (img && code && !HOOK) {
    const src = `${location.origin}/api/badge?coin=${COIN}`, link = `${location.origin}/live?coin=${COIN}`;
    img.src = src;
    code.value = `<a href="${link}"><img src="${src}" alt="Morph liquidity" height="22"></a>`;
    code.addEventListener("focus", () => code.select());
  }
}

// ---------------- Morph Hook (beta) pool view ----------------
async function hookLive() {
  const chain = q.get("chain")!, hook = q.get("hook")!, coin = q.get("coin")!, ts = Number(q.get("ts") || 0);
  const tsQ = Number.isInteger(ts) && ts > 0 ? `&tickSpacing=${ts}` : "";
  $("solview").hidden = true; $("hookview").hidden = false;
  let chains = mergeChains(null);
  try { const r = await j("/api/evm-hook"); chains = mergeChains(r.chains || r); } catch { /* defaults */ }
  const c: any = chains[chain] || { name: chain, native: "ETH", explorer: "" };
  $("sub").textContent = `Read from ${c.name} every 20 seconds: this pool's Uniswap v4 liquidity${c.hook && c.hook.toLowerCase() === hook.toLowerCase() ? ", held by Morph Hook and shaped by its keeper" : ""}.`;
  const ex = c.explorer || "";
  const link = (a: string) => { const u = addrLink(ex, a); return u ? `<a href="${u}" target="_blank" rel="noopener">${esc(shortAddr(a))}</a>` : `<span class="mono">${esc(shortAddr(a))}</span>`; };
  const txa = (h: string) => { if (!h) return ""; const u = txLink(ex, h); return u ? `<a href="${u}" target="_blank" rel="noopener">${esc(h.slice(0, 8))}…${esc(h.slice(-4))}</a>` : `<span class="mono">${esc(h.slice(0, 8))}…</span>`; };
  const when = (t: number) => (t ? ago(t > 1e12 ? t / 1000 : t) : "—");
  let first = true, ok = 0;
  const load = async () => {
    try {
      const raw = await j(`/api/evm-hook?chain=${encodeURIComponent(chain)}&coin=${coin}&hook=${hook}${tsQ}&t=${Date.now()}`);
      const s: any = normalizeHookState(raw);
      if (!s.coin.address) s.coin.address = coin;
      const nat = s.native.symbol || c.native, sym = plainSym(s.coin.symbol) || shortAddr(s.coin.address || coin);
      if (first) {
        $("title").textContent = s.official ? `${sym} · Morph Hook (beta)` : `${sym} · v4 hook pool (not Morph Hook)`;
        document.title = s.official ? `${sym} live · Morph Hook on ${c.name}` : `${sym} live · v4 hook pool (not Morph Hook)`;
        first = false;
      }
      // a hook address that isn't the chain's Morph Hook: say so plainly, above everything else
      const hn = document.querySelector("#hookview .hnote") as HTMLElement | null;
      if (hn && !s.official) { hn.classList.add("warn"); hn.textContent = `This hook (${hook}) is not Morph Hook on ${c.name}. Morph didn't build or review it: the numbers below are read from the chain as they are, and none of Morph Hook's limits or guarantees apply.`; $("sub").textContent = `Read from ${c.name} every 20 seconds: this pool's Uniswap v4 liquidity, as the chain reports it.`; }
      if (!s.exists) { $("h-truth").innerHTML = `<p class="mute">No Morph Hook pool for this coin on ${esc(c.name)} yet. <a href="/evm?mode=hook&chain=${esc(chain)}&coin=${esc(coin)}">Create one on /evm</a>.</p>`; $("live").className = "dot off"; return; }
      hookDraw(s, nat, sym, c, link, txa, when, raw);
      ok = Date.now(); $("live").className = "dot";
    } catch (e: any) {
      if (Date.now() - ok > 60000) $("live").className = "dot off";
      $("sub").textContent = `Couldn't read ${c.name} just now (${e?.message ?? e}). Retrying…`;
      if (!ok) $("h-truth").innerHTML = `<p class="mute">Morph Hook's pool reader isn't answering yet. This page fills in once it does.</p>`;
    }
  };
  $("h-links").innerHTML = [
    `<a href="/evm?mode=hook&chain=${esc(chain)}&coin=${esc(coin)}">Manage on /evm</a>`,
    addrLink(ex, hook) ? `<a href="${addrLink(ex, hook)}" target="_blank" rel="noopener">Hook contract</a>` : "",
    addrLink(ex, coin) ? `<a href="${addrLink(ex, coin)}" target="_blank" rel="noopener">Coin on the explorer</a>` : "",
    `<span class="mute">CA <span class="mono">${esc(coin)}</span></span>`, `<a href="/docs#hook">How Morph Hook works</a>`,
  ].filter(Boolean).join("");
  await load(); setInterval(load, 20000); addEventListener("resize", () => { if (lastHook) drawHookChart(lastHook); });
}
let lastHook: any = null;
function hookDraw(s: any, nat: string, sym: string, c: any, link: (a: string) => string, txa: (h: string) => string, when: (t: number) => string, raw: any) {
  const now = Date.now() / 1000, lk = lockStatus(s.lockUntil, now), tc = truthCard(s);
  const st = (t: string, v: string, p = "") => `<div class="stat"><small>${t}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
  const rep = raw.keeperReport || raw.report || null, fresh = rep?.at ? Date.now() - Number(rep.at) < 12 * 60_000 : null;
  $("h-stats").innerHTML = st("Price", s.price != null && isFinite(s.price) ? `${fmtNum(s.price)} ${esc(nat)}` : "—")
    + st("Value now", tc ? `${fmtNum(tc.value)} ${esc(nat)}` : "—")
    + st("Fee now", feeLabel(s.fee))
    + st("Lock", lk.locked ? "Locked" : "Unlocked", esc(lk.text))
    + st("Ranges", String(s.ranges.length))
    + st("Last reshape", s.lastReshape ? when(s.lastReshape) : "Not yet")
    + st("Keeper", s.keeper ? link(s.keeper) : `<span class="warn">Not set</span>`, fresh == null ? "" : fresh ? `online, checked in ${when(Number(rep.at))}` : `offline, last seen ${when(Number(rep.at))}`)
    + st("Owner", s.owner ? link(s.owner) : "—")
    + (s.paused ? st("Status", `<span class="warn">Paused</span>`, s.claimReady && s.exists && !lk.locked && s.idle.coin + s.idle.native > 0 ? "the owner exited; funds wait in the vault to be claimed" : "the owner paused reshapes and fee changes") : "")
    + (s.pendingOwner ? st("New owner pending", link(s.pendingOwner), "when it accepts, the keeper is cleared") : "")
    + (betaLabel(s.beta?.open ?? null) ? st("Beta", esc(betaLabel(s.beta?.open ?? null).replace(/^Beta: /, "")), s.beta?.open === false ? "only allow-listed wallets can create pools" : "") : "");
  // slow reference vs the market
  const ref = s.reference, kb = s.keeperBounds, an = s.anchor, ed = s.keeperEdges;
  const gap = ref ? referenceGap(kb ? kb.tick : s.tick, kb ? kb.ref : ref.tick) : null;
  const readyAt = kb?.keeperReadyAt || 0, waitMin = readyAt ? Math.max(0, Math.ceil((readyAt - Date.now() / 1000) / 60)) : 0;
  const waitingOwner = an ? an.spotInBand === false : false, bud = an?.budget || null, frozen = !!bud?.frozen;
  // budget meter: reference movement since the owner's last approval, out of 2 × the band
  const meter = bud ? `<span style="display:block;height:8px;border-radius:4px;background:var(--line);margin:6px 0 2px;overflow:hidden"><i style="display:block;height:100%;width:${Math.min(100, Math.max(0, bud.pct))}%;background:${bud.warn ? "var(--bad)" : "var(--acc)"}"></i></span>` : "";
  const pr = (x: number) => `${fmtNum(x)} ${esc(nat)}`;
  $("h-ref").innerHTML = ref
    ? st("Market price", s.price != null && isFinite(s.price) ? pr(s.price) : "—", s.tick != null ? `tick ${kb ? kb.tick : s.tick}` : "")
      + st("Reference price (time-weighted)", pr(ref.price), `tick ${kb ? kb.ref : ref.tick}${ref.advancing === false ? (frozen ? " · not moving: its budget is spent until the owner approves" : " · not moving: the price is outside the vault's ranges") : ref.advancing ? " · moving: the price sits in the vault's liquidity" : ""}`)
      + (an ? st("Anchor band", `${pr(an.band.priceLow)} to ${pr(an.band.priceHigh)}`, `±${an.drift} ticks (about ±${an.driftPct.toFixed(2)}%) around ${pr(an.price)}, set by the owner; the reference can't leave it`) : "")
      + (bud ? st("Reference budget", `${bud.pct}% used`, `${meter}${bud.used} of ${bud.total} ticks since the owner's last approval (2 × the band)${frozen ? ". Spent: the reference is paused until the owner compares with the outside market and approves" : bud.warn ? ". Getting close: the owner should check the market soon" : ""}`) : "")
      + (an ? st("Keeper", waitingOwner ? `<span class="warn">Waiting for owner approval</span>` : frozen ? `<span class="warn">Reference paused</span>` : `<span class="ok">Inside the band</span>`,
        waitingOwner ? "the price left the anchor band: the keeper is paused until the owner checks the market and approves the new price level"
          : frozen ? "the keeper still reshapes around the paused reference; the owner should compare with the outside market and approve" : "the price is inside the owner's anchor band") : "")
      + (gap ? st("Gap to reference", `${gap.ticks} ticks`, `about ${gap.pct.toFixed(2)}%`) : "")
      + (kb ? st("Keeper may place", kb.near ? `<span class="ok">Around the price</span>` : `<span class="warn">Only below and above</span>`,
        kb.near ? `the price is within ${kb.d} tick${kb.d === 1 ? "" : "s"} (about ${ticksToPct(kb.d).toFixed(2)}%) of the reference: one range may hold both`
          : `the price is more than ${kb.d} tick${kb.d === 1 ? "" : "s"} from the reference: buys only up to ${ed ? pr(ed.bidPrice) : "the lower price"} and sells only from ${ed ? pr(ed.askPrice) : "the higher price"}, right at those edges with no gap`) : "")
      + st("Keeper reshapes", waitingOwner ? `<span class="warn">Paused</span>` : waitMin > 0 ? "In a few minutes" : `<span class="ok">Allowed</span>`,
        waitingOwner ? "until the owner approves the new price level" : waitMin > 0 ? `at most one per 10 minutes (every window while away from the reference): next in about ${waitMin} min` : "at most one per 10 minutes (every window while away from the reference)")
    : `<p class="mute">The hook's reference price isn't available from the pool reader yet.</p>`;
  // Truth Card
  if (tc) {
    const cls = tc.vs > 0 ? "pos" : tc.vs < 0 ? "neg" : "";
    const it = (k: string, v: string) => `<div><small>${k}</small><span class="v">${v}</span></div>`;
    $("h-trsum").textContent = s.deposited.native + s.deposited.coin > 0 ? `· in ${nat}, at ${s.truth?.priceBasis === "spot" ? "today's pool price" : "the hook's reference price"}` : "";
    $("h-truth").innerHTML = s.deposited.native + s.deposited.coin > 0 ? `<div class="tcard"><div class="big"><b class="${cls}">${sgn(tc.vs)} ${esc(nat)}</b><span class="mute">vs holding what was deposited${tc.vsPct != null ? ` (${sgn(tc.vsPct, 2)}%)` : ""}</span></div>
      ${it("Value now", `${fmtNum(tc.value)} ${esc(nat)}`)}${it("Holding instead", `${fmtNum(tc.hold)} ${esc(nat)}`)}${it("LP fees earned", `${fmtNum(tc.fees)} ${esc(nat)}`)}
      ${it("Deposited", `${fmtNum(s.deposited.native)} ${esc(nat)} + ${fmtNum(s.deposited.coin)} ${esc(sym)}`)}${it("In ranges", `${fmtNum(s.inPositions.native)} ${esc(nat)} + ${fmtNum(s.inPositions.coin)} ${esc(sym)}`)}
      ${it("Waiting in the vault", `${fmtNum(s.idle.native)} ${esc(nat)} + ${fmtNum(s.idle.coin)} ${esc(sym)}`)}${s.claims.coin + s.claims.native > 0 ? it("Exited, waiting to be claimed", `${fmtNum(s.claims.native)} ${esc(nat)} + ${fmtNum(s.claims.coin)} ${esc(sym)}`) : ""}${it("Fees earned", `${fmtNum(s.feesEarned.native)} ${esc(nat)} + ${fmtNum(s.feesEarned.coin)} ${esc(sym)}`)}</div>`
      : `<p class="mute">Nothing deposited yet.</p>`;
  } else $("h-truth").innerHTML = `<p class="mute">Waiting for a price to value the liquidity.</p>`;
  // ranges
  $("h-lg-n").textContent = `${nat} side`; $("h-lg-c").textContent = `${sym} side`;
  const pAt = (t: number) => coinPriceAtTick(t, s.coinIs, s.coin.decimals, s.native.decimals);
  const tot = s.ranges.reduce((a: number, r: any) => a + (r.liquidity || 0), 0);
  const holds = (r: any) => r.coin != null || r.native != null ? [r.native > 0 ? `${fmtNum(r.native)} ${esc(nat)}` : "", r.coin > 0 ? `${fmtNum(r.coin)} ${esc(sym)}` : ""].filter(Boolean).join(" + ") || "0"
    : tot > 0 ? `${((r.liquidity / tot) * 100).toFixed(1)}% of liquidity` : "0";
  $("h-ranges").innerHTML = s.ranges.length ? s.ranges.map((r: any) => {
    const a = pAt(r.tickLower), b = pAt(r.tickUpper), lo = Math.min(a, b), hi = Math.max(a, b);
    const inR = s.tick != null && s.tick >= r.tickLower && s.tick < r.tickUpper;
    return `<tr><td${inR ? ' class="ok"' : ""}>${fmtNum(lo)} to ${fmtNum(hi)} ${esc(nat)}${inR ? " · at price" : ""}</td><td>${r.tickLower} → ${r.tickUpper}</td><td>${r.weightBps ? (r.weightBps / 100).toFixed(1) + "%" : "—"}</td><td>${holds(r)}</td></tr>`;
  }).join("") : `<tr><td colspan="4" class="mute">No ranges yet. The keeper's first reshape puts the vault's funds into ranges.</td></tr>`;
  lastHook = s; drawHookChart(s);
  // fee
  const fh = s.feeHistory.length ? s.feeHistory : s.tape.filter((e: any) => /fee/i.test(e.kind) && e.data?.fee != null).map((e: any) => ({ fee: Number(e.data.fee), from: e.data.from ?? null, at: e.at, block: e.block, tx: e.tx }));
  const at = (e: any) => (e.at ? when(e.at) : e.block != null ? `block ${e.block}` : "—");
  const order = (x: any, y: any) => (y.at || 0) - (x.at || 0) || (y.block || 0) - (x.block || 0);
  $("h-fee").innerHTML = st("Fee now", feeLabel(s.fee)) + st("Bounds", s.minFee != null ? `${feeLabel(s.minFee)} to ${feeLabel(s.maxFee)}` : "—", "set by the owner")
    + st("Last change", s.lastFeeChange ? when(s.lastFeeChange) : "Not yet") + st("Changes", String(fh.length));
  $("h-feehist").innerHTML = fh.length ? fh.slice().sort(order).slice(0, 50).map((f: any) => `<tr><td>${at(f)}</td><td>${f.from != null ? `${feeLabel(f.from)} → ` : ""}${feeLabel(f.fee)}</td><td>${txa(f.tx)}</td></tr>`).join("")
    : `<tr><td colspan="3" class="mute">No fee changes yet. The pool started at ${feeLabel(s.fee)}.</td></tr>`;
  // tape
  const why = new Map<string, string>(); for (const t of (raw.keeperReport || raw.report)?.tape || []) if (t?.tx || t?.hash) why.set(String(t.tx || t.hash).toLowerCase(), String(t.why || ""));
  const detail = (e: any) => {
    const d = e.data || {}, k = String(e.kind).toLowerCase();
    if (why.get(String(e.tx).toLowerCase())) return esc(why.get(String(e.tx).toLowerCase()));
    if (k.includes("reshape")) return `${(d.ranges || []).length || d.rangeCount || "?"} range${((d.ranges || []).length || d.rangeCount) === 1 ? "" : "s"}`;
    if (k.includes("fee") && d.fee != null) return `${d.from != null ? `${feeLabel(d.from)} → ` : ""}${feeLabel(d.fee)}`;
    if (k.includes("deposit") && d.amounts) return [d.amounts.native > 0 ? `${fmtNum(d.amounts.native)} ${esc(nat)}` : "", d.amounts.coin > 0 ? `${fmtNum(d.amounts.coin)} ${esc(sym)}` : ""].filter(Boolean).join(" + ");
    if (k.includes("lock") && d.until) return `until ${new Date(Number(d.until) * 1000).toISOString().slice(0, 10)}`;
    const amt = (x: any) => (x ? [x.native > 0 ? `${fmtNum(x.native)} ${esc(nat)}` : "", x.coin > 0 ? `${fmtNum(x.coin)} ${esc(sym)}` : ""].filter(Boolean).join(" + ") : "");
    if ((k.includes("withdrawn") || k.includes("exited")) && d.amounts) return amt(d.amounts);
    if (k.includes("claimed") && d.amount != null) return `${fmtNum(d.amount)} ${esc(d.symbol || "")}${d.to ? ` to ${esc(shortAddr(d.to))}` : ""}`;
    if (k.includes("configured")) return d.keeper ? `keeper ${esc(shortAddr(d.keeper))}${d.minFee != null ? `, fee ${feeLabel(d.minFee)} to ${feeLabel(d.maxFee)}` : ""}` : "keeper cleared";
    if (k.includes("paused")) return d.paused ? "paused" : "unpaused";
    if (k.includes("anchorset")) return `${d.price != null ? `anchor at ${fmtNum(d.price)} ${esc(nat)}` : `anchor tick ${d.anchorTick}`}${d.drift != null ? `, band ±${d.drift} ticks (about ±${ticksToPct(d.drift).toFixed(2)}%)` : ""}`;
    return "";
  };
  $("h-tape").innerHTML = s.tape.length ? s.tape.slice().sort(order).slice(0, 100).map((e: any) => `<tr><td>${at(e)}</td><td>${esc(tapeLabel(e.kind))}</td><td class="mute">${detail(e)}</td><td>${txa(e.tx)}</td></tr>`).join("")
    : `<tr><td colspan="4" class="mute">Nothing yet.</td></tr>`;
  if (s.historyComplete === false) $("h-tape").insertAdjacentHTML("beforeend", `<tr><td colspan="4" class="mute small">Showing recent blocks only; older events are on the explorer under the hook contract.</td></tr>`);
}
function drawHookChart(s: any) {
  const cv = $("hchart") as HTMLCanvasElement, dpr = devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d")!; g.scale(dpr, dpr); g.clearRect(0, 0, W, H);
  const w0 = rangeBars(s.ranges, s.tick), rt = s.reference?.tick, ab = s.anchor?.band;
  const { bars } = w0;
  let min = rt != null ? Math.min(w0.min, rt - 10) : w0.min, max = rt != null ? Math.max(w0.max, rt + 10) : w0.max;
  if (ab && isFinite(ab.tickLower) && isFinite(ab.tickUpper)) { min = Math.min(min, ab.tickLower - 10); max = Math.max(max, ab.tickUpper + 10); }
  const base = H - 22, top = 26, span = Math.max(1, max - min);
  // price rises left to right: when the coin is currency1, its price falls as the tick rises, so flip
  const X = (t: number) => (s.coinIs === 1 ? (max - t) / span : (t - min) / span) * W;
  const mx = Math.max(1e-30, ...bars.map((b) => b.liquidity || b.weightBps));
  // the owner's anchor band, behind the ranges
  if (ab && isFinite(ab.tickLower) && isFinite(ab.tickUpper)) {
    const x0 = X(ab.tickLower), x1 = X(ab.tickUpper);
    g.fillStyle = s.anchor?.spotInBand === false ? "rgba(255,138,128,0.12)" : "rgba(217,119,6,0.10)"; g.fillRect(Math.min(x0, x1), top - 4, Math.abs(x1 - x0), base - top + 4);
    g.fillStyle = "#f59e0b"; g.font = "12px Geist, sans-serif"; g.fillText(s.anchor?.spotInBand === false ? "anchor band (price outside)" : "anchor band", Math.min(x0, x1) + 4, base - 6);
  }
  for (const b of bars) {
    const v = b.liquidity || b.weightBps, h = (v / mx) * (base - top);
    const x0 = X(b.tickLower), x1 = X(b.tickUpper), x = Math.min(x0, x1), w = Math.max(1, Math.abs(x1 - x0) - 1);
    const above = s.tick != null && b.tickLower > s.tick, below = s.tick != null && b.tickUpper <= s.tick;
    // above the current tick a range holds only currency0, below only currency1
    const holdsNative = (above && s.coinIs === 1) || (below && s.coinIs === 0), holdsCoin = (above && s.coinIs === 0) || (below && s.coinIs === 1);
    g.fillStyle = holdsNative ? "#9d74f0" : holdsCoin ? "#efe6d8" : "#b99cff";
    g.fillRect(x, base - h, w, h);
  }
  g.strokeStyle = "#efe6d8"; g.lineWidth = 1.5; g.beginPath(); g.moveTo(0, base + 0.5); g.lineTo(W, base + 0.5); g.stroke();
  const pAt = (t: number) => coinPriceAtTick(t, s.coinIs, s.coin.decimals, s.native.decimals);
  g.fillStyle = "#a59dac"; g.font = "12px Geist, sans-serif";
  const left = fmtNum(pAt(s.coinIs === 1 ? max : min)), right = fmtNum(pAt(s.coinIs === 1 ? min : max));
  g.fillText(left, 4, H - 4); g.fillText(right, W - g.measureText(right).width - 4, H - 4);
  if (s.tick != null) {
    const px = X(s.tick);
    g.strokeStyle = "#b99cff"; g.lineWidth = 3; g.beginPath(); g.moveTo(px, top - 18); g.lineTo(px, base); g.stroke();
    g.fillStyle = "#9d74f0"; g.font = "500 13px Geist, sans-serif"; g.fillText("price now", Math.min(px + 8, W - 70), top - 6);
  }
  if (s.reference?.tick != null) {
    const rx = X(s.reference.tick);
    g.strokeStyle = "#d97706"; g.lineWidth = 2; g.setLineDash?.([5, 4]); g.beginPath(); g.moveTo(rx, top - 4); g.lineTo(rx, base); g.stroke(); g.setLineDash?.([]);
    g.fillStyle = "#d97706"; g.font = "12px Geist, sans-serif"; g.fillText("reference", Math.min(rx + 6, W - 64), top + 10);
  }
    if (!bars.length) { g.fillStyle = "#a59dac"; g.font = "14px Geist, sans-serif"; g.fillText("No ranges yet", 12, top + 20); }
}
