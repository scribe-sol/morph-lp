import "./ref";
// /stats (also /proof): the whole project added up, day by day, and per coin with links to check on-chain.
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (v: number, d = 4) => (v == null || !isFinite(v) ? "—" : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: d }));
const sgn = (v: number, d = 4) => (v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmt(Math.abs(v), d));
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

// ---------- Project stats (/api/project-stats): the honest tripod first, then the rest, each with its sample size ----------
const CA = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const GROUPS: [string, string][] = [["traction", "Traction"], ["capital", "Capital"], ["performance", "Performance"], ["leaderboard", "Leaderboard"], ["engine", "Engine"], ["other", "Other"]];
const SIGNED = new Set(["vsHoldSol", "vsHoldMedianPct", "priceMoveSol", "feesMinusIlSol", "vs5050Sol", "swarmMeasuredSol", "evolution2MedianPct"]);
const nOf = (st: any) => (st?.n == null ? "" : `n = ${fmt(st.n, 0)}`);
function val(st: any, v: any = st?.value): string {
  if (v == null) return "—";
  if (st.id === "swarmWinRates") return `Scalper ${fmt(v.scalper, 0)}% · Flank ${fmt(v.flank, 0)}% · Backstop ${fmt(v.backstop, 0)}%`;
  if (st.unit === "USD") return `$${fmt(v, Math.abs(v) >= 100 ? 0 : 2)}`;
  const d = st.unit === "%" ? 2 : st.unit === "SOL" ? 4 : 0;
  const s = SIGNED.has(st.id) ? sgn(v, d) : fmt(v, d);
  const span = (x: string) => (SIGNED.has(st.id) ? `<span class="${cls(v)}">${x}</span>` : x);
  return span(st.unit === "%" ? `${s}%` : st.unit === "SOL" ? `${s} SOL` : s);
}
function scopeLine(st: any): string {
  const b = st?.byScope; if (!b) return "";
  const one = (k: string, name: string) => {
    const x = b[k]; if (!x) return "";
    const extra = x.pct != null ? ` (${sgn(x.pct, 2)}%)` : x.wallets != null ? ` · ${fmt(x.wallets, 0)} wallet${x.wallets === 1 ? "" : "s"}` : "";
    return `${name}: ${val(st, x.value)}${extra}${x.n != null ? ` · n = ${fmt(x.n, 0)}` : ""}`;
  };
  return [one("users", "Users"), one("project", "Ours"), one("all", "All")].filter(Boolean).join("<br>");
}
function extraLine(st: any): string {
  switch (st.id) {
    case "vsHoldSol": return st.pct != null ? `${sgn(st.pct, 2)}% · ${fmt(st.totalSol, 2)} SOL now (with what was sent out, after network fees) vs ${fmt(st.holdSol, 2)} SOL held` : "";
    case "vsHoldMedianPct": return st.beating != null ? `${fmt(st.beating, 0)} of ${fmt(st.n, 0)} keepers ahead of holding` : "";
    case "vs5050Sol": return st.pct != null ? `${sgn(st.pct, 2)}%` : "";
    case "swarmMeasuredSol": return st.feesSol != null ? `${fmt(st.feesSol)} SOL fees − ${fmt(st.lossSol)} SOL price-move loss` : "";
    case "positionSize": return st.average != null ? `median ${fmt(st.value)} SOL · average ${fmt(st.average)} SOL` : "";
    case "remorphCost24h": return st.avgSol != null ? `${fmt(st.count, 0)} re-morphs · ${fmt(st.avgSol, 5)} SOL each on average` : "";
    case "compoundedSol": return st.compounds ? `${fmt(st.compounds, 0)} times` : "";
    // pool volume: everyone's trading in the pools Morph's keepers run (Meteora's figures), never "volume through Morph"
    case "volume24hUsd": case "volume7dUsd": return st.value == null ? "" : [
      "all traders in these pools, not only Morph",
      st.valueSol != null ? `${fmt(st.valueSol, 2)} SOL` : "",
      st.of != null ? `${fmt(st.n, 0)} of ${fmt(st.of, 0)} pools` : "",
      st.feesUsd != null ? `LP fees traders paid $${fmt(st.feesUsd, 0)}` : "",
      st.id === "volume7dUsd" ? "days a Morph keeper ran there" : "",
      st.note ? esc(st.note) : "",
    ].filter(Boolean).join(" · ");
    case "newPositions7d": return st.previous7d != null ? `week before: ${fmt(st.previous7d, 0)}` : st.trackedSince ? `since ${esc(st.trackedSince)}` : "";
    case "newPositions24h": return st.note ? esc(st.note) : "";
    case "keepers24h": case "keepers7d": return st.wallets != null ? `${fmt(st.wallets, 0)} unique wallet${st.wallets === 1 ? "" : "s"}` : "";
    case "newWallets7d": return st.previous7d != null ? `week before: ${fmt(st.previous7d, 0)}` : st.trackedSince ? `since ${esc(st.trackedSince)}` : "";
    case "retention7d": return st.n ? `${fmt(st.retained, 0)} of ${fmt(st.n, 0)} keepers` : "";
    case "inRange24h": case "inRange7d": case "inRange30d": return st.mean != null ? `median keeper · mean ${fmt(st.mean, 1)}%` : "";
    case "guardianPulls": return `${fmt(st.ok, 0)} went through · ${fmt(st.last7d, 0)} in the last 7 days${st.capped ? " · may undercount" : ""}`;
    case "ladderMoves7d": return st.lowerBound ? "at least this many" : "";
    case "treasuryPaidSol": return st.referrerPaidSol != null ? `plus ${fmt(st.referrerPaidSol)} SOL to referrers` : "";
    case "referrals": return `${fmt(st.coinsReferred, 0)} coins referred · ${fmt(st.keepersPayingReferrer, 0)} keepers paying a referrer`;
    case "evolution2MedianPct": return st.lp ? `${fmt(st.lp.breakEvenPct, 0)}% of ${fmt(st.lp.windows, 0)} weeks at or above holding · old Morph ${sgn(st.lp.oldMorphMedianOfCoinsPct, 2)}%` : "";
    case "fittestSpreadSol": return st.max != null ? `largest ${fmt(st.max)} SOL` : "";
    case "hostedKeepers": return st.byStatus ? Object.entries(st.byStatus).map(([k, v]) => `${esc(k)} ${v}`).join(" · ") : "";
    default: return "";
  }
}
function card(st: any, pill = ""): string {
  const x = extraLine(st), sc = scopeLine(st);
  return `<div class="card"><small>${esc(st.label)}</small><b>${val(st)}</b>${pill}${x ? `<small>${x}</small>` : ""}${sc ? `<small>${sc}</small>` : ""}<small>${nOf(st)}${st.n != null ? " · " : ""}${esc(st.window)}</small></div>`;
}
// plain text (a ticker is whatever its creator typed): escaped where it goes into the page
const coinLabel = async (p: any) => (!p ? "—" : p.mint === CA ? "Morph" : p.symbol ? `$${p.symbol}` : p.mint ? await sym(p.mint) : short(String(p.pool ?? "")));
async function lbRows(list: any[], what: (p: any) => string) {
  if (!list?.length) return `<p class="mute">None yet.</p>`;
  const names = await Promise.all(list.map(coinLabel));
  return `<div class="tw"><table class="proof"><tbody>${list.map((p, i) => `<tr><td>${esc(names[i])}${p.scope === "project" ? " <span class=\"pill pill-info\">ours</span>" : ""}</td><td>${what(p)}</td></tr>`).join("")}</tbody></table></div>`;
}

// every wallet+pool Morph built a shape for, from Meteora's data (netlify/lib/shapepnl.mjs): profit, not "vs holding"
function shapesHtml(sh: any): string {
  const u = sh?.byScope?.users, o = sh?.byScope?.project;
  if (!u) return "";
  const c = (k: string, v: string, p = "") => `<div class="card"><small>${k}</small><b>${v}</b>${p ? `<small>${p}</small>` : ""}</div>`;
  const pnl = (v: number) => `<span class="${cls(v)}">${sgn(v)} SOL</span>`;
  const top = (sh.top || []).map((r: any) => `<tr><td>${esc(r.symbol ? `${r.ticker ? "$" : ""}${r.symbol}` : short(String(r.pool)))}<small>${r.open ? "position open" : "closed"}</small></td><td>${pnl(r.pnlSol)}${r.pct != null ? ` <small>${sgn(r.pct, 2)}%</small>` : ""}</td><td>${fmt(r.feesSol)} SOL fees</td><td><a href="https://app.meteora.ag/dlmm/${esc(r.pool)}" target="_blank" rel="noopener">Pool</a></td></tr>`).join("");
  const m = sh.summary || {};
  const fresh = `${fmt((m.looked ?? 0) + (m.cached ?? 0), 0)} wallets read in the last 10 minutes${m.stale ? ` · ${fmt(m.stale, 0)} from an older read` : ""}${m.failed ? ` · ${fmt(m.failed, 0)} couldn't be read` : ""}`;
  return `<h3>Wallets that built a Morph shape, from Meteora's data</h3><p class="mute">${esc(sh.definition)} ${esc(fresh)}.</p><div class="card-grid">`
    + c("Users' PNL (Meteora)", pnl(u.pnlSol), `${fmt(u.winning, 0)} of ${fmt(u.pools, 0)} in profit · ${fmt(u.wallets, 0)} wallet${u.wallets === 1 ? "" : "s"}`)
    + c("Users' LP fees", `${fmt(u.feesSol)} SOL`, `${fmt(u.depositedSol, 2)} SOL put in · ${fmt(u.valueSol, 2)} SOL in now`)
    + (o ? c("Ours", pnl(o.pnlSol), `${fmt(o.feesSol)} SOL fees · ${fmt(o.pools, 0)} pool${o.pools === 1 ? "" : "s"}`) : "")
    + `</div>${top ? `<h3>Users' best by PNL</h3><div class="tw"><table class="proof"><tbody>${top}</tbody></table></div>` : ""}`;
}

async function projectStats() {
  try {
    const d = await (await fetch("/api/project-stats")).json();
    if (d.error) throw new Error(d.error);
    const S = d.stats || {};
    const v = S.vsHoldSol || {};
    const pill = v.value == null ? "" : v.value > 0 ? `<span class="pill pill-good">ahead of holding</span>` : v.value < 0 ? `<span class="pill pill-bad">behind holding</span>` : `<span class="pill">even with holding</span>`;
    $("ps-tripod").innerHTML = card(S.putInSol || {}) + card(S.feesSol || {}) + card(v, pill);
    const u = v.byScope?.users;
    const ledger = S.priceMoveSol?.value != null ? `LP fees ${sgn(S.feesSol?.value)} SOL, price moves (impermanent loss) ${sgn(S.priceMoveSol.value)} SOL, network fees ${sgn(-(S.networkFeesSol?.value ?? 0))} SOL: together ${sgn(v.value)} SOL against holding.` : "";
    $("ps-verdict").innerHTML = v.value == null ? `<div class="notice notice-info">No keeper with a Truth Card has reported in the last ${fmt(d.window?.days, 0)} days yet.</div>`
      : `<div class="notice ${v.value < 0 || (u?.value ?? 0) < 0 ? "notice-bad" : "notice-good"}"><b>${v.value < 0 ? "Behind holding" : v.value > 0 ? "Ahead of holding" : "Even with holding"}: ${sgn(v.value)} SOL (${sgn(v.pct, 2)}%) across ${fmt(v.n, 0)} keeper${v.n === 1 ? "" : "s"}.</b> ${ledger}${u?.n ? ` Users only: ${sgn(u.value)} SOL (${sgn(u.pct, 2)}%), n = ${fmt(u.n, 0)}.` : ""} ${fmt(d.sample?.unverified ?? 0, 0)} unverified report${d.sample?.unverified === 1 ? "" : "s"} left out.</div>`
      + ((d.flags || []).length ? `<div class="notice notice-info">Concentrated: ${(d.flags as any[]).map((f) => `${esc(f.stat)} (one users' keeper is ${fmt(f.share * 100, 0)}% of it, n = ${fmt(f.n, 0)})`).join(", ")}. One position moves these totals a lot; the medians are steadier.</div>` : "");
    const lb = d.leaderboards || {};
    const groups = await Promise.all(GROUPS.map(async ([g, title]) => {
      const cards = Object.values(S).filter((st: any) => st.group === g).map((st: any) => card(st)).join("");
      let extra = "";
      if (g === "leaderboard") {
        extra = `<h3>Top by LP fees</h3>${await lbRows(lb.topByFees, (p) => `${fmt(p.feesSol)} SOL fees · vs holding <span class="${cls(p.vsHoldSol)}">${sgn(p.vsHoldPct, 2)}%</span>`)}`
          + `<h3>Top by vs holding</h3>${await lbRows(lb.topByVsHoldPct, (p) => `<span class="${cls(p.vsHoldSol)}">${sgn(p.vsHoldPct, 2)}% (${sgn(p.vsHoldSol)} SOL)</span> · ${fmt(p.days, 1)} days`)}`
          + `<h3>Users' best and worst position vs holding</h3>${await lbRows((() => {
            const w = lb.biggestWin?.users, l = lb.biggestLoss?.users;
            const same = w && l && w.pool === l.pool && w.vsHoldSol === l.vsHoldSol;
            return [w && { ...w, tag: "Best" }, l && !same && { ...l, tag: "Worst" }].filter(Boolean);
          })(), (p) => `${p.tag}: <span class="${cls(p.vsHoldSol)}">${sgn(p.vsHoldSol)} SOL (${sgn(p.vsHoldPct, 2)}%)</span> · fees ${fmt(p.feesSol)} SOL · price moves ${sgn(p.priceMoveSol)} SOL`)}`;
      }
      return cards || extra ? `<h3>${title}</h3><div class="card-grid">${cards}</div>${extra}` : "";
    }));
    $("ps-groups").innerHTML = groups.join("") + shapesHtml(d.shapes);
    $("ps-nc").innerHTML = `<dl>${(d.notComputable || []).map((x: any) => `<dt>${esc(x.label)}</dt><dd>${esc(x.reason)} Needs: ${esc(x.needs)}</dd>`).join("")}</dl>`;
    $("ps-defs").innerHTML = Object.values(S).map((st: any) => `<dt>${esc(st.label)}</dt><dd>${esc(st.definition)} Window: ${esc(st.window)}.</dd>`).join("")
      + `<dt>Who counts</dt><dd>Only verified keepers: a coin Morph built liquidity for, or a hosted keeper. A users' keeper must also pass an on-chain check: its wallet holds Meteora DLMM positions in the pools it reports on, worth at least about what it reports, with no in/out figures far beyond that size (looked up at most once an hour; a keeper caught mid re-morph or after a sharp price move can sit out a run and comes back with its next report). One row per pool and keeper wallet; a hosted keeper counts for the wallet that owns it. Ours = ${esc(d.scope?.project)}.</dd>`;
  } catch (e: any) { $("ps-tripod").innerHTML = `<div class="card"><small>Couldn't load project stats (${esc(e?.message ?? e)}). Retrying…</small></div>`; }
}
projectStats(); setInterval(projectStats, 600_000);
