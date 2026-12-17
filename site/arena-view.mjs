// The Arena page's HTML pieces (site/arena.ts draws them). Pure, so test/arena.test.mjs can check them without a browser.
// Everything from the API is data: escaped before it touches the page; links are built here from checked values only.
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const REF = /^g[0-9a-f]{12}$/;
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** +1.23% / −4.5% / 0%; plain numbers, never scientific notation. */
export function fmtPct(v, digits = 2) {
  const x = n(v); if (x == null) return "—";
  const a = Math.abs(x), d = a >= 100 ? 0 : digits;
  const s = a.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: d });
  return `${x > 0 ? "+" : x < 0 ? "−" : ""}${s}%`;
}
/** Plain SOL amounts: 12.3, 0.0451, 0.00000797 (never 7.97e-6). */
export function fmtSol(v) {
  const x = n(v); if (x == null) return "—"; if (x === 0) return "0";
  const a = Math.abs(x);
  if (a >= 1) return x.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const d = Math.min(12, 2 - Math.floor(Math.log10(a)));
  return x.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
export const fmtDays = (v) => { const x = n(v); if (x == null) return "—"; const d = x >= 10 ? Math.round(x) : Math.round(x * 10) / 10; return `${d} day${d === 1 ? "" : "s"}`; };
/** 5 hours / 2.5 days: a streak's length in plain words. */
export const fmtHours = (v) => { const x = n(v); if (x == null) return "—"; if (x < 48) { const h = Math.round(x * 10) / 10; return `${h} hour${h === 1 ? "" : "s"}`; } return `${Math.round((x / 24) * 10) / 10} days`; };
const cls = (v) => (n(v) > 0 ? "up" : n(v) < 0 ? "dn" : "");
const short = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : "");
export const nameOf = (e) => (e?.symbol ? `$${e.symbol}` : e?.mint && B58.test(e.mint) ? short(e.mint) : `Pool ${short(e?.pool) || "?"}`);

const ago = (ms, now) => { const m = Math.max(0, Math.round((now - ms) / 60_000)); return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

// why a row is under review, in plain words (the API's review reasons; anything else is shown generically)
export const REVIEW_WHY = {
  aboveFees: "Its vs-holding result is far above what its LP fees explain.",
  valueAboveChain: "Its reported value is well above what its positions are worth on-chain.",
  holdBelowDeposits: "Its reported 'put in' is well under what the chain shows it deposited.",
  feesAboveChain: "Its reported LP fees are well above the fees its wallet claimed on-chain plus the fees still waiting in its positions.",
  outAboveChain: "It reports sending out much more than its wallet's transactions show leaving its positions.",
};
export const reviewTitle = (e) => {
  const why = (Array.isArray(e?.review) ? e.review : []).map((r) => REVIEW_WHY[r]).filter(Boolean);
  return `Under review: shown, but not ranked and not eligible for a badge. ${why.length ? why.join(" ") : "A number the on-chain checks can't back."}`;
};

/** One board row. opts: { now, season: true to show the season numbers, compact: rookies } */
export function rowHtml(e, i, { now = Date.now(), season = false } = {}) {
  if (!e || !B58.test(e.pool || "")) return "";
  const pool = e.pool;
  const tags = [e.hosted ? `<span class="tag">Hosted</span>` : `<span class="tag">Self-run</span>`];
  if (e.team) tags.push(`<span class="tag team" title="Run by Morph's own wallets">Morph team</span>`);
  if (e.status === "stopped") tags.push(`<span class="tag" title="No report in the last 24 hours">Stopped</span>`);
  if (e.underReview) tags.push(`<span class="tag warn" title="${esc(reviewTitle(e))}">Under review</span>`);
  if (e.checkingHistory) tags.push(`<span class="tag" title="Its deposit history is still being read from the chain. Until then its own reported 'put in' is used, and it can't win a badge.">Checking history</span>`);
  if (!e.team && n(e.onchainSol) != null) tags.push(`<span class="tag" title="What its positions were worth when Morph last checked them on Solana">On-chain ${esc(fmtSol(e.onchainSol))} SOL</span>`);
  if (e.holdBasis === "chain") tags.push(`<span class="tag" title="Its reported 'put in' was lower than its deposits read from the chain, so the chain's number is used">Put in: from chain</span>`);
  const unranked = e.underReview && e.rank == null;
  const vs = season ? e.seasonVsHoldPct : e.vsHoldPct, vsSol = season ? e.seasonVsHoldSol : e.vsHoldSol;
  const g = e.genome && typeof e.genome === "object" ? e.genome : null;
  const follow = g && typeof e.follow === "string" && /^\/genomes\?g=g[0-9a-f]{12}$/.test(e.follow) ? e.follow : null;
  const gen = g ? `<div class="gen"><span>Genome: <b>${esc(g.name)}</b>${g.ref && REF.test(g.ref) ? ` <span class="mute">(${esc(g.ref)})</span>` : ""}</span>${follow ? `<a href="${follow}">Follow this genome →</a>` : ""}</div>` : "";
  return `<article class="row" data-pool="${pool}"${e.mint && B58.test(e.mint) ? ` data-mint="${e.mint}"` : ""}>
    <span class="rk"${unranked ? ` title="Under review: not ranked"` : ""}>${unranked ? "–" : `#${esc(e.rank ?? i + 1)}`}</span>
    <div class="who"><div class="nm" title="${esc(nameOf(e))}">${esc(nameOf(e))}</div>
      <div class="sub"><a href="https://app.meteora.ag/dlmm/${pool}" target="_blank" rel="noopener noreferrer">pool ${esc(short(pool))}</a>${tags.join("")}</div></div>
    <button class="rchip" type="button" data-risk="${pool}" aria-expanded="false" disabled>Risk …</button>
    <dl class="nums">
      <div><dt>${season ? "Vs holding, this season" : "Vs holding"}</dt><dd class="${cls(vs)}">${esc(fmtPct(vs))}<small>${esc(fmtSol(vsSol))} SOL</small></dd></div>
      <div><dt>Fees per SOL</dt><dd>${esc(fmtSol(e.feesPerSol))}<small>${e.feesPerSolDay != null ? `${esc(fmtSol(e.feesPerSolDay))} a day` : "&nbsp;"}</small></dd></div>
      <div><dt>${season ? "Days this season" : "Days live"}</dt><dd>${esc(fmtDays(season ? e.seasonDays : e.days))}<small>${e.lastReportAt ? `report ${esc(ago(e.lastReportAt, now))}` : "&nbsp;"}</small></dd></div>
    </dl>
    ${gen}
  </article>`;
}

const ICONS = {
  bestVsHold: `<path d="M4 17l5-5 4 4 7-7"/><path d="M15 9h5v5"/>`,
  streak: `<path d="M3 12h4l3-7 4 14 3-7h4"/>`,
  newcomer: `<path d="M12 4v16M4 12h16"/>`,
};
const svg = (inner) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
export const BADGES = [
  ["bestVsHold", "Best vs holding", "Most added vs simply holding during the season (7+ days on its Truth Card, and 7+ days since Morph first saw it)."],
  ["streak", "Longest in-range streak", "Longest unbroken stretch this season with the price inside its shape. It restarts if the price leaves the shape, the keeper stops checking, or an hourly on-chain look finds the price outside."],
  ["newcomer", "Best newcomer", "Best vs holding among keepers new this season (at least 1 day old, counted from when Morph first saw it)."],
];
const dayFmt = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The season box: upcoming (with a countdown) or live (with the three badges). */
export function seasonHtml(s, now = Date.now()) {
  if (!s || typeof s !== "object") return "";
  const label = esc(s.label || `Season ${Number(s.n) || 1}`);
  if (!s.live) {
    const days = Math.max(0, Math.ceil((Number(s.startsAt) - now) / 86_400_000));
    return `<div class="st"><h2>${label} starts ${esc(dayFmt(Number(s.startsAt)))}</h2><span class="pill pill-info">${days === 0 ? "Starts today" : `In ${days} day${days === 1 ? "" : "s"}`}</span></div>
      <p class="when">4 weeks, ${esc(dayFmt(Number(s.startsAt)))} to ${esc(dayFmt(Number(s.endsAt) - 1))} (UTC). Until then, here's the all-time board.</p>
      <div class="badges">${BADGES.map(([id, t, d]) => `<div class="badge"><div class="bt"><span class="bi">${svg(ICONS[id])}</span>${esc(t)}</div><div class="bd">${esc(d)}</div><div class="bv mute">Opens ${esc(dayFmt(Number(s.startsAt)))}</div></div>`).join("")}</div>`;
  }
  const b = s.badges || {};
  const val = (id, e) => id === "streak" ? `${esc(fmtHours(e.streakHours))} in range${e.streakLive ? ", still going" : ""}` : `${esc(fmtPct(e.seasonVsHoldPct))} vs holding (${esc(fmtSol(e.seasonVsHoldSol))} SOL)`;
  return `<div class="st"><h2>${label}</h2><span class="pill pill-info">Day ${esc(s.day ?? "?")} of 28</span></div>
    <p class="when">${esc(dayFmt(Number(s.startsAt)))} to ${esc(dayFmt(Number(s.endsAt) - 1))} (UTC). Badges use reports sent during the season only, and go to keepers still reporting in its last 24 hours.</p>
    <div class="badges">${BADGES.map(([id, t, d]) => {
      const e = b[id];
      return `<div class="badge"><div class="bt"><span class="bi">${svg(ICONS[id])}</span>${esc(t)}</div><div class="bd">${esc(d)}</div>${e
        ? `<div class="bw">${esc(nameOf(e))}</div><div class="bv ${id === "streak" ? "" : cls(e.seasonVsHoldPct)}">${val(id, e)}</div>`
        : `<div class="bv mute">No keeper qualifies yet.</div>`}</div>`;
    }).join("")}</div>`;
}

/** The last finished season's badge winners (a stored record from /api/arena's lastSeason), one line each. */
export function lastSeasonHtml(ls) {
  if (!ls || typeof ls !== "object" || !ls.badges || typeof ls.badges !== "object") return "";
  const b = ls.badges;
  const items = BADGES.map(([id, t]) => {
    const e = b[id];
    const v = !e ? "nobody qualified" : id === "streak" ? `${nameOf(e)}, ${fmtHours(e.streakHours)} in range` : `${nameOf(e)}, ${fmtPct(e.seasonVsHoldPct)} vs holding`;
    return `<li><b>${esc(t)}:</b> ${esc(v)}</li>`;
  }).join("");
  return `<div class="last"><h3>Season ${esc(Number(ls.n) || "?")} results</h3><ul>${items}</ul></div>`;
}

/** The risk chip's text and class from an /api/risk answer. Never says "safe". */
export function riskChip(r) {
  const s = n(r?.score);
  if (s == null) return { text: "Risk ?", cls: "" };
  const id = ["fewer", "some", "high", "veryhigh"].includes(r?.band?.id) ? r.band.id : "";
  return { text: `Risk ${Math.round(s)}/100`, cls: id, title: `${r?.band?.label || ""}: higher means riskier` };
}
/** The parts under the chip, in plain words. */
export function riskPartsHtml(r) {
  const parts = Array.isArray(r?.parts) ? r.parts : [];
  return `<p class="mute" style="margin:0 0 8px"><b>${esc(r?.band?.label || "Risk")}</b> · ${esc(Math.round(n(r?.score) ?? 0))} out of 100, higher means riskier.</p>
    <ul class="parts">${parts.map((p) => {
      const pts = n(p.points) ?? 0, max = n(p.max) || 1;
      return `<li><b>${esc(p.label)}</b><i>${esc(Math.round(pts * 10) / 10)} of ${esc(max)}</i><div class="bar"><em style="width:${Math.max(0, Math.min(100, Math.round((pts / max) * 100)))}%"></em></div><span>${esc(p.detail)}</span></li>`;
    }).join("")}</ul>
    <p class="small mute" style="margin:8px 0 0">${esc(r?.disclaimer || "This score is never a promise that a pool is safe.")}</p>`;
}
