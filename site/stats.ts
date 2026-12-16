import "./ref";
// /stats (also /proof): the whole project added up, day by day, and per coin with links to check on-chain.
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number, d = 4) => (v == null || !isFinite(v) ? "—" : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: d }));
const sgn = (v: number, d = 4) => (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v), d);
const cls = (v: number) => (v > 0 ? "pos" : v < 0 ? "neg" : "");
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const syms = new Map<string, string>();

async function sym(mint: string) {
  if (syms.has(mint)) return syms.get(mint)!;
  const s = await fetch(`/api/meta/${mint}`).then((r) => r.json()).then((j) => (j.symbol ? `$${j.symbol}` : short(mint))).catch(() => short(mint));
  syms.set(mint, s); return s;
}

// vs holding: against the mix the keeper's owner chose when the report has it, else against holding what went in
const BASIS: Record<string, string> = { sol: "vs holding SOL", token: "vs holding the coin", mix: "vs holding what went in" };
function vsCell(c: any) {
  const b = c.vsBasisSol != null && BASIS[c.holdBasis] ? c.holdBasis : "";
  const vs = b ? c.vsBasisSol : c.vsHoldSol, pct = b ? c.vsBasisPct : c.vsHoldPct;
  if (vs == null) return "—";
  return `<span class="${cls(vs)}">${sgn(vs)} SOL</span><small>${b ? `${BASIS[b]} · ` : ""}${pct != null ? `${sgn(pct, 2)}% · ` : ""}since ${new Date(c.truthSince).toLocaleDateString()}</small>`;
}

async function load() {
  try {
    const d = await (await fetch("/api/stats")).json();
    const t = d.totals || {};
    const st = (k: string, v: string, p = "") => `<div class="stat"><small>${k}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
    const wk = t.feesPrev7dSol > 0 ? `${sgn(((t.fees7dSol - t.feesPrev7dSol) / t.feesPrev7dSol) * 100, 1)}% vs the week before` : "";
    $("tot").innerHTML = st("LP fees earned, all time", `${fmt(t.feesSol)} SOL`)
      + st("LP fees, last 7 days", `${fmt(t.fees7dSol)} SOL`, wk || (d.dailyTrackedSince ? `daily tracking since ${d.dailyTrackedSince}` : ""))
      + st("LP fees, today", `${fmt(t.fees24hSol)} SOL`)
      + st("Lost to price moves", `${fmt(t.lostSol)} SOL`)
      + st("Net (fees minus losses)", `<span class="${cls(t.netSol)}">${sgn(t.netSol)} SOL</span>`)
      + (t.vsBasisSol != null
        ? st("Vs holding what each chose", `<span class="${cls(t.vsBasisSol)}">${sgn(t.vsBasisSol)} SOL</span>`, t.holdBasisSol ? `${fmt(t.valueSol, 2)} SOL now vs ${fmt(t.holdBasisSol, 2)} SOL held as SOL, coin or the mix put in` : "")
        : st("Vs simply holding", `<span class="${cls(t.vsHoldSol)}">${sgn(t.vsHoldSol)} SOL</span>`, t.holdSol ? `${fmt(t.valueSol, 2)} SOL now vs ${fmt(t.holdSol, 2)} SOL held` : ""))
      + st("Creator fees put into pools", `${fmt(t.creatorFeesSol)} SOL`)
      + st("Coins · keepers running", `${t.coins} · ${t.activeKeepers}`, `${t.keepers} reported in the last 14 days`);
    const days = d.daily || [];
    const max = Math.max(1e-9, ...days.map((x: any) => x.feesSol));
    $("chart").innerHTML = days.length ? days.map((x: any) => `<div style="height:${Math.max(1, (x.feesSol / max) * 100)}%" title="${esc(x.day)}: ${fmt(x.feesSol)} SOL from ${x.pools} pool${x.pools === 1 ? "" : "s"}"></div>`).join("") : `<p class="mute">The first day fills in tomorrow.</p>`;
    $("cdays").innerHTML = days.length ? `<span>${esc(days[0].day)}</span><span>${esc(days[days.length - 1].day)}</span>` : "";
    $("since").textContent = d.dailyTrackedSince ? `· since ${d.dailyTrackedSince}` : "";
    const rows = await Promise.all((d.coins || []).map(async (c: any) => {
      const name = c.mint ? await sym(c.mint) : short(c.pool);
      const live = c.mint ? `/live?coin=${esc(c.mint)}${c.owner ? `&owner=${esc(c.owner)}` : ""}` : null;
      return `<tr><td>${live ? `<a href="${live}">${esc(name)}</a>` : esc(name)}<small>${c.active ? "keeper running" : `last report ${new Date(c.at).toLocaleDateString()}`}${c.regime ? ` · ${esc(c.regime)}` : ""}</small></td>
        <td>${fmt(c.feesSol)} SOL</td>
        <td>${fmt(c.lostSol)} SOL${c.lossTrackedSince ? `<small>since ${new Date(c.lossTrackedSince).toLocaleDateString()}</small>` : ""}</td>
        <td class="${cls(c.netSol)}">${sgn(c.netSol)} SOL</td>
        <td>${vsCell(c)}</td>
        <td>${c.inRange24h == null ? "—" : `${c.inRange24h}%`}</td>
        <td>${live ? `<a href="${live}#activity">Every transaction</a><br>` : ""}<a href="https://solscan.io/account/${esc(c.owner)}" target="_blank" rel="noopener">Wallet on Solscan</a><br><a href="https://app.meteora.ag/dlmm/${esc(c.pool)}" target="_blank" rel="noopener">Pool on Meteora</a>${c.backstopPool ? ` · <a href="https://app.meteora.ag/dlmm/${esc(c.backstopPool)}" target="_blank" rel="noopener">2% pool</a>` : ""}</td></tr>`;
    }));
    $("rows").innerHTML = rows.join("") || `<tr><td colspan="7" class="mute">No keeper reports yet.</td></tr>`;
  } catch (e: any) { $("rows").innerHTML = `<tr><td colspan="7" class="mute">Couldn't load stats (${esc(e?.message ?? e)}). Retrying…</td></tr>`; }
}
load(); setInterval(load, 120_000);
