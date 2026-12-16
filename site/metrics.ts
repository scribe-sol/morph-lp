import "./ref";
// /metrics: does Morph beat holding 50/50? Live pools (keeper reports) and the Evolution 2 backtest on unseen coins.
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number, d = 4) => (v == null || !isFinite(v) ? "—" : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: d }));
const sgn = (v: number, d = 2) => (v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v), d));
const cls = (v: number) => (v > 0 ? "pos" : v < 0 ? "neg" : "");
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
// a bar centred on zero: right and accent for beating holding, left and red for trailing it
const bar = (pct: number, scale = 10) => {
  const w = Math.min(50, (Math.abs(pct) / scale) * 50);
  return `<div class="bar"><em></em><i style="${pct >= 0 ? `left:50%;width:${w}%;background:var(--acc)` : `right:50%;width:${w}%;background:#b3261e`}"></i></div>`;
};

// the keeper owner's own benchmark (holding SOL, the coin, or the mix put in), shown under the 50/50 numbers
const BASIS: Record<string, string> = { sol: "Holding SOL", token: "Holding the coin", mix: "Holding what went in" };
const basisLine = (c: any) => (c.holdBasisSol != null && c.vsBasisSol != null && BASIS[c.holdBasis]
  ? `<small>${BASIS[c.holdBasis]}: ${fmt(c.holdBasisSol)} SOL · <span class="${cls(c.vsBasisSol)}">${sgn(c.vsBasisSol, 4)} SOL</span>${c.vsBasisPct != null ? ` (${sgn(c.vsBasisPct)}%)` : ""}</small>` : "");

async function live() {
  try {
    const d = await (await fetch("/api/stats")).json();
    const rows = (d.coins || []).filter((c: any) => c.valueSol != null);
    const syms = await Promise.all(rows.map((c: any) => (c.mint ? fetch(`/api/meta/${c.mint}`).then((r) => r.json()).then((j) => j.symbol || short(c.mint)).catch(() => short(c.mint)) : Promise.resolve(short(c.pool)))));
    $("live").innerHTML = rows.length ? rows.map((c: any, i: number) => {
      const has = c.vs5050Sol != null;
      const total = (Number(c.valueSol) || 0) + (Number(c.outSol) || 0);
      return `<tr><td><a href="${c.mint ? `/live?coin=${esc(c.mint)}${c.owner ? `&owner=${esc(c.owner)}` : ""}` : "#"}">${esc(syms[i])}</a>${c.active ? "" : "<small>keeper offline</small>"}</td>
        <td>${fmt(total)} SOL</td><td>${has ? `${fmt(c.hold5050Sol)} SOL` : "—"}</td>
        <td>${has ? `<b class="${cls(c.vs5050Sol)}">${sgn(c.vs5050Sol, 4)} SOL</b><small>${sgn(c.vs5050Pct)}%</small>${bar(c.vs5050Pct, 50)}` : `<small>tracking starts with the keeper's next update</small>`}${basisLine(c)}</td>
        <td class="${cls(c.priceChangePct)}">${c.priceChangePct == null ? "—" : `${sgn(c.priceChangePct, 1)}%`}</td>
        <td>${fmt(c.feesSinceSol)} SOL</td><td class="mute">${c.truthSince ? new Date(c.truthSince).toLocaleDateString([], { month: "short", day: "numeric" }) : "—"}</td></tr>`;
    }).join("") : `<tr><td colspan="7" class="mute">No keeper has reported yet.</td></tr>`;
  } catch { $("live").innerHTML = `<tr><td colspan="7" class="mute">Couldn't load the live pools. Try again in a minute.</td></tr>`; }
}

const cache: Record<string, any> = {};
async function backtest(mode: string) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", (b as HTMLElement).dataset.m === mode));
  try {
    const r = cache[mode] ??= await (await fetch(`/metrics/${mode}.json`)).json();
    const e = r.evolved.test, o = r.oldMorph.test;
    const pass = e.medianOfCoinsPct > 0 && e.breakEvenPct >= 80;
    const st = (t: string, v: string, s: string, c = "") => `<div class="stat"><small>${t}</small><b class="${c}">${v}</b><span>${s}</span></div>`;
    $("sum").innerHTML = st("Evolution 2, median of coins", `${sgn(e.medianOfCoinsPct)}%`, `vs holding 50/50 · ${e.breakEvenPct}% of ${e.windows} weeks at or above`, cls(e.medianOfCoinsPct))
      + st("Old Morph, median of coins", `${sgn(o.medianOfCoinsPct)}%`, `${o.breakEvenPct}% of weeks at or above holding`, cls(o.medianOfCoinsPct))
      + st("Bar to go live", "8 of 10", "weeks at or above holding, and a positive median")
      + st("Status", pass ? "Passed" : "Not live yet", pass ? "clears both bars on unseen coins" : `${e.breakEvenPct}% of weeks so far`, pass ? "pos" : "");
    const old = new Map(o.perCoin.map((c: any) => [c.coin, c]));
    $("bt").innerHTML = e.perCoin.slice().sort((a: any, b: any) => a.coin.localeCompare(b.coin)).map((c: any) => {
      const p: any = old.get(c.coin) || {};
      return `<tr><td>${esc(c.coin)}</td><td><b class="${cls(c.medianVsHoldPct)}">${sgn(c.medianVsHoldPct)}%</b>${bar(c.medianVsHoldPct)}</td><td>${c.breakEvenPct}%</td>
        <td class="${cls(p.medianVsHoldPct)}">${sgn(p.medianVsHoldPct)}%</td><td>${p.breakEvenPct ?? "—"}%</td><td class="${cls(c.worstPct)}">${sgn(c.worstPct)}%</td>
        <td>${c.timeOutOfPoolPct}%</td><td class="mute">${sgn(c.medianPriceMovePct, 1)}%</td></tr>`;
    }).join("");
    $("verdict").innerHTML = mode === "lp"
      ? `<b>What it learned:</b> in any LP it mostly sits out holding 50/50 and steps in when the market is calm. That turns the big losses into near zero (see ANSEM, ZEC, ZCAT) but also gives up most of the wins (MASK, TTWO). Better than the old Morph, not yet good enough to switch on.`
      : `<b>What it learned:</b> when the liquidity has to stay in the coin's pool (it never exits and never sells the coin), the evolved settings did a little worse than the old Morph on coins they hadn't seen, so live keepers keep the current Morph. The losses here come mostly from pumps, where any LP sells the coin on the way up. That's the next thing being tested.`;
  } catch { $("bt").innerHTML = `<tr><td colspan="8" class="mute">Couldn't load the results.</td></tr>`; }
}

document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => backtest((b as HTMLElement).dataset.m!)));
live(); backtest("lp");
