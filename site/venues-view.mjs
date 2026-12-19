// How Discover and /live show where a coin trades and whether it has graduated (roadmap Phase 8 "Atlas"), from
// /api/venues (netlify/functions/venues.mjs) or Discover's per-coin `markets`. Pure: every string from the API is escaped
// here, links are built only from checked addresses. Unit-tested in test/venues.test.mjs.
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const addr = (v) => (typeof v === "string" && B58.test(v) ? v : "");
export const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Plain money: $1.2M, $250K, $950. Never scientific notation. */
export function usdPlain(v) {
  const n = Number(v); if (v == null || !Number.isFinite(n)) return "?";
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, "")}K`;
  return `$${Math.round(n)}`;
}
/** Plain SOL amount (0.00123, never 1.23e-3). */
export function solPlain(v) {
  const n = Number(v); if (v == null || !Number.isFinite(n)) return "?";
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: 3 });
  const d = Math.min(12, 2 - Math.floor(Math.log10(a)));
  return n.toFixed(d).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}
const hoursText = (h) => (!Number.isFinite(Number(h)) ? "" : Number(h) < 1 ? "under an hour ago" : Number(h) < 48 ? `${Math.round(Number(h))} hours ago` : `${Math.round(Number(h) / 24)} days ago`);

/** "Graduated from the pump.fun curve to PumpSwap 5 hours ago" (or "" when not graduated). */
export function graduationText(g) {
  if (!g || typeof g !== "object") return "";
  const from = typeof g.launchpad === "string" ? g.launchpad : typeof g.from === "string" ? g.from : "";
  if (!from) return "";
  const stage = g.stage || (g.from ? "graduated" : "");
  if (stage === "curve") return `Still on the ${from} launch curve.`;
  if (stage === "graduating") return `Finished the ${from} launch curve; its new pool is opening.`;
  if (stage !== "graduated") return "";
  const to = typeof g.to === "string" ? g.to : g.pool?.label || "";
  const when = hoursText(g.hoursAgo);
  return `Graduated from the ${from} curve${to ? ` to ${to}` : ""}${when ? ` ${when}` : ""}.`;
}

/** Discover's card line from a coin's `markets` ({ main, venues, graduated }); "" when there's nothing to say. */
export function marketsLineHtml(m, esc = escHtml) {
  if (!m || typeof m !== "object") return "";
  const bits = [];
  const venues = Array.isArray(m.venues) ? m.venues.filter((v) => typeof v === "string").slice(0, 5) : [];
  const main = m.main && typeof m.main.label === "string" ? m.main.label : "";
  if (main) bits.push(`Main market: <b>${esc(main)}</b>${m.main.sharePct != null && Number.isFinite(Number(m.main.sharePct)) ? ` (${esc(Math.round(Number(m.main.sharePct)))}% of liquidity)` : ""}`);
  const rest = venues.filter((v) => v !== main);
  if (rest.length) bits.push(`also ${rest.map(esc).join(", ")}`);
  const g = m.graduated;
  // the tag is for the first days after graduation only (as the docs say)
  const fresh = g && Number.isFinite(Number(g.hoursAgo)) && Number(g.hoursAgo) < 72;
  const grad = fresh ? `<span class="pill pill-warn" title="${esc(graduationText({ ...g, stage: "graduated" }))}">Graduated ${esc(hoursText(g.hoursAgo) || "")}</span>` : "";
  if (!bits.length && !grad) return "";
  return `<p class="mkts small mute" style="margin:6px 0 0">${grad}${grad && bits.length ? " " : ""}${bits.join(" · ")}</p>`;
}

/** A row Atlas (beta) may deploy on: a Raydium CLMM or Orca coin/SOL pool that Solana vouched for. */
export const atlasEligible = (r) => !!r && !!addr(r.pool) && r.readOnly === true && r.checked === "chain" && r.quote === "SOL" && (r.venue === "raydium-clmm" || r.venue === "orca");

const VERDICT = { good: "fees look good", thin: "fees are thin", poor: "fees too low", unknown: "no estimate" };
/**
 * /live's "Where it trades" panel from an /api/venues answer. currentPool: the pool this page shows (marked "this page").
 * Verified coin/SOL Raydium CLMM and Orca rows get "Deploy Morph shape here (beta)" (site/atlas-deploy.ts handles the
 * click); other Raydium CLMM and Orca rows say plainly that they're read-only. Returns HTML. A panel without such a row
 * is exactly what it was before Atlas (test/venue-raydium.test.mjs checks this).
 */
export function venuesPanelHtml(v, { currentPool = "", esc = escHtml } = {}) {
  if (!v || typeof v !== "object" || !Array.isArray(v.venues)) return `<p class="mute">Couldn't read this coin's markets just now.</p>`;
  const out = [];
  const g = graduationText(v.graduation);
  if (g) out.push(`<p style="margin:4px 0">${esc(g)}</p>`);
  const main = v.main && typeof v.main === "object" ? v.main : null;
  if (main && main.label) out.push(`<p style="margin:4px 0">Main market: <b>${esc(main.label)}</b>${main.tvlUsd != null ? `, ${esc(usdPlain(main.tvlUsd))} of liquidity` : ""}${main.sharePct != null ? ` (${esc(Math.round(Number(main.sharePct)))}% of the coin's total)` : ""}.${addr(main.pool) && addr(main.pool) === currentPool ? " That's the pool on this page." : addr(currentPool) && !main.curve ? " The pool on this page follows its price through arbitrage." : ""}</p>`);
  const offer = v.offer && typeof v.offer === "object" ? v.offer : null;
  const link = offer && typeof offer.link === "string" && /^\/(app|live)\?[A-Za-z0-9=&]+$/.test(offer.link) ? offer.link : "";
  if (offer && offer.kind !== "running" && offer.kind !== "none" && offer.text) {
    out.push(`<p style="margin:8px 0">${esc(offer.text)}${link ? ` <a class="btn primary" style="margin-left:6px" href="${esc(link)}">${offer.kind === "create" ? "Set up Morph here" : "Add Morph liquidity"}</a>` : ""}</p>`);
  }
  const shown = v.venues.filter((r) => r && addr(r.pool)).slice(0, 10);
  const rows = shown.map((r) => {
    const pool = addr(r.pool);
    const what = [r.feePct != null && Number.isFinite(Number(r.feePct)) ? `${esc(Number(r.feePct))}% fee` : "", r.binStep ? `bin step ${esc(r.binStep)}` : "", r.tickSpacing ? `tick spacing ${esc(r.tickSpacing)}` : ""].filter(Boolean).join(", ");
    const tags = [pool === currentPool ? "this page" : "", r.morph ? "Morph" : "", r.curve ? "launch curve" : "", atlasEligible(r) ? "Morph can open its shape here from your wallet; its keeper doesn't manage these positions yet" : r.readOnly ? "read-only: Morph doesn't deploy here yet" : ""].filter(Boolean).map((t) => `<small class="mute">(${esc(t)})</small>`).join(" ");
    const est = r.readOnly && r.profit && r.profit.feesPerDaySol != null ? `~${esc(solPlain(r.profit.feesPerDaySol))} SOL/day for 1 SOL (${esc(VERDICT[r.profit.verdict] || VERDICT.unknown)})` : "";
    const act = atlasEligible(r) ? ` <button type="button" class="btn" data-atlas-pool="${pool}" data-atlas-venue="${r.venue === "orca" ? "orca" : "raydium"}">Deploy Morph shape here (beta)</button>` : "";
    return `<tr><td>${esc(r.label || "Other")} ${tags}${act}</td><td>${esc(usdPlain(r.tvlUsd))}</td><td>${r.volume24hUsd != null ? esc(usdPlain(r.volume24hUsd)) : "?"}</td><td class="mute">${what}${what && est ? " · " : ""}${est}</td><td><a href="https://solscan.io/account/${pool}" target="_blank" rel="noopener">${pool.slice(0, 4)}…${pool.slice(-4)}</a></td></tr>`;
  }).join("");
  if (rows) out.push(`<table class="pos" style="margin-top:8px"><thead><tr><th>Market</th><th>Liquidity</th><th>Traded 24h</th><th>Details</th><th>Pool</th></tr></thead><tbody>${rows}</tbody></table>`);
  if (shown.some(atlasEligible)) out.push(`<p class="mute small" style="margin:6px 0 0">Morph can open its shape in the Raydium CLMM and Orca coin/SOL pools marked above, from your own wallet (beta). Morph's keeper doesn't manage those positions yet. The fee estimate uses the same simple model as Discover (your share of the pool's last 24h fees, minus running costs) and leaves out price moves.</p>`);
  else if (v.venues.some((r) => r && r.readOnly)) out.push(`<p class="mute small" style="margin:6px 0 0">Raydium CLMM and Orca pools are shown read-only. The fee estimate uses the same simple model as Discover (your share of the pool's last 24h fees, minus running costs) and leaves out price moves.</p>`);
  for (const n of (Array.isArray(v.notes) ? v.notes : []).slice(0, 3)) out.push(`<p class="mute small" style="margin:4px 0">${esc(n)}</p>`);
  return out.join("") || `<p class="mute">No markets found for this coin yet.</p>`;
}
