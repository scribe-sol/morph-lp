// Public list of every coin running on Morph liquidity (/coins).
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number) => (!v ? "0" : Math.abs(v) < 0.001 ? v.toFixed(Math.min(20, 2 - Math.floor(Math.log10(Math.abs(v))))) : v.toLocaleString(undefined, { maximumSignificantDigits: 4 }));
const short = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : fmt(v));
let lastOk = 0;

async function load() {
  try {
    const r = await fetch("/api/coins"); const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    $("t-n").textContent = String(d.total);
    $("t-liq").textContent = `${fmt(d.liquiditySol)} SOL`;
    $("t-in").textContent = `${d.coins.filter((c: any) => c.inRange).length} of ${d.total}`;
    $("grid").innerHTML = d.coins.length ? d.coins.map((c: any) => {
      const sym = c.symbol ? `$${c.symbol}` : `${c.mint.slice(0, 4)}…${c.mint.slice(-4)}`;
      return `<a class="coin" href="/live?coin=${esc(c.mint)}">
        <div class="head"><img src="${esc(c.image || "/logo.png")}" alt="" onerror="this.src='/logo.png'">
          <div><div class="nm">${esc(sym)}</div><div class="sub">${esc(c.name || "Coin on Morph")}${c.pools > 1 ? ` · ${c.pools} pools` : ""}</div></div>
          <span class="tag${c.inRange ? "" : " warn"}">${c.inRange ? "In range" : "Re-morph due"}</span></div>
        ${c.score != null ? `<div class="score" title="In range ${c.scoreParts?.inRange}/25 · Centred ${c.scoreParts?.centred}/20 · Depth ${c.scoreParts?.depth}/25 · Balance ${c.scoreParts?.balance}/15 · Width ${c.scoreParts?.width}/15"><div class="sh"><span>Morph Score</span><b>${c.score}<small>/100 · ${esc(c.grade)}</small></b></div><div class="sbar"><i style="width:${c.score}%"></i></div></div>` : ""}
        <dl><dt>Price</dt><dt>Morph liquidity</dt><dd>${fmt(c.priceSol)} SOL</dd><dd>${fmt(c.liquiditySol)} SOL</dd>
        <dt>SOL below price</dt><dt>Coin above price</dt><dd>${fmt(c.solBelow)}</dd><dd>${short(c.coinAbove)}</dd>
        <dt>Shape</dt><dt>Positions</dt><dd>${c.width} bins</dd><dd>${c.positions}</dd></dl></a>`;
    }).join("") : `<p class="mute">No coins with live Morph liquidity yet.</p>`;
    lastOk = Date.now();
  } catch (e: any) {
    if (!lastOk) $("grid").innerHTML = `<p class="mute">Couldn't read Solana just now (${esc(e?.message ?? e)}). Retrying…</p>`;
  }
}
setInterval(() => { $("t-upd").textContent = lastOk ? `${Math.round((Date.now() - lastOk) / 1000)}s ago` : "—"; }, 1000);
load(); setInterval(load, 30000);
