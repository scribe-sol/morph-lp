// The one confirmation before a one-click deploy on /app (site/app.ts morphIt).
//
// Deploy used to stop up to three times before the wallet opened: once for warning signs (Rug Radar, coin read),
// once for the pool economics ("not a fee opportunity" / "won't pay much"), then the final summary. Now there is one
// dialog, the final summary, and it ends with a short "Good to know" list: every warning sign and the fee read, one
// plain line each. Nothing is hidden and nothing is called safe; it just isn't asked three times.
//
// Pure functions (no DOM), so the wording is tested in test/deploy-confirm.test.mjs.

/** A plain percentage, never scientific notation: -4.86%, 0.0012%. Mirrors app.ts pctP. */
export function pctPlain(v) {
  const a = Math.abs(v), s = a.toFixed(a > 0 && a < 0.01 ? 4 : 2);
  return `${v < 0 && Number(s) !== 0 ? "-" : ""}${s}%`;
}

// Severe flags: the ones that can take the coin itself away from a holder (can't sell, frozen, minted into nothing).
// Neither readCoin nor Rug Radar keeps a severity level, so these are matched by their own wording:
//   readCoin:  "price sites flag it as a honeypot ...", "the dev can still mint more ...", "the dev can still freeze ..."
//   Rug Radar: "the mint authority is live: ...", "the freeze authority is live: ...",
//              "the wallet that launched the coin cut its liquidity ..." (the launch wallet pulling liquidity: a slow rug)
// They keep their own "Deploy anyway?" confirm before the summary. Every other flag only goes into Good to know.
const SEVERE = [/honeypot/i, /can't sell|cannot sell|not be able to sell/i, /can still (mint|freeze)/i, /(mint|freeze) authority is live/i, /^the wallet that launched the coin cut its liquidity/i];
export function severeFlags(flags = []) {
  return flags.filter((f) => SEVERE.some((r) => r.test(String(f))));
}

/** The separate confirm for severe flags (HTML for confirmBox), or null when there are none. Calm, plain, honest. */
export function severeConfirmHtml(flags, esc) {
  const sev = severeFlags(flags);
  if (!sev.length) return null;
  return `<b>Before you go on:</b> ${sev.map((f) => esc(sentence(f))).join(" ")}<br><br>Liquidity in this pool holds the coin, so this would affect you too. Deploy anyway?`;
}

/** A flag phrase as a sentence: capital first letter, one full stop. */
function sentence(t) {
  const s = String(t ?? "").trim().replace(/[.;:,\s]+$/, "");
  return s ? `${s[0].toUpperCase()}${s.slice(1)}.` : "";
}

/**
 * The "Good to know" lines (plain text, not HTML) for the final deploy summary.
 *   flags:        warning signs from the coin read and Rug Radar (readCoin's flags), as phrases
 *   verdict:      poolEconomics' verdict for the planned position: "pays" | "thin" | "no-fees"
 *   positionType: poolEconomics' position type ("sit-out" means the pool reads as not worth joining now)
 *   netDayPct:    estimated net % a day after impermanent loss (null if unknown)
 *   regime:       poolEconomics' regime ("dead" etc.); regimeLine: its plain-words reason
 *   profitWarn:   profitSummary's warning when fees likely won't cover running costs (null otherwise); shown only when
 *                 the fee read itself didn't already say the pool won't pay
 * Order: warning signs first (they're about the coin and the pool), then the fee read.
 */
export function goodToKnow({ flags = [], verdict = null, positionType = null, netDayPct = null, regime = null, regimeLine = "", profitWarn = null } = {}) {
  const out = [];
  for (const f of flags) { const s = sentence(f); if (s && !out.includes(s)) out.push(s); }
  const net = netDayPct != null && Number.isFinite(netDayPct) ? `about ${pctPlain(netDayPct)} a day after impermanent loss` : null;
  const why = sentence(regimeLine);
  if (verdict === "no-fees" || positionType === "sit-out") {
    // the same facts the old "Deposit anyway" box gave, in one line: Morph's own read is to wait
    const detail = verdict === "no-fees" && regime !== "dead" && net ? `It would earn ${net}.` : why || (net ? `It would earn ${net}.` : "");
    out.push(`Not a fee opportunity right now, so Morph's read is to wait, not deposit now.${detail ? ` ${detail}` : ""}`);
  } else if (verdict === "thin") {
    out.push(`This pool won't pay much at this size${net ? ` (${net})` : ""}. A smaller amount costs less to try.`);
  }
  // the running-cost check says much the same as a "no fees" or "thin" read: one fee line is enough
  if (profitWarn && verdict !== "no-fees" && verdict !== "thin" && positionType !== "sit-out") {
    const w = sentence(String(profitWarn).replace(/^Heads up:\s*/i, ""));
    if (w) out.push(w);
  }
  return out;
}

/** The "Good to know" section as HTML for confirmBox (spans only: the dialog wraps its text in a <p>). esc: HTML escape. */
export function goodToKnowHtml(lines, esc) {
  if (!lines?.length) return "";
  return `<span style="display:block;margin-bottom:4px"><b>Good to know</b></span>` +
    lines.map((l) => `<span style="display:block;font-size:.92em;color:var(--mute);margin-top:3px">· ${esc(l)}</span>`).join("");
}

/** The whole summary: the deploy lines (already HTML), then Good to know. One dialog, one answer. */
export function deploySummaryHtml(lines, good, esc) {
  const g = goodToKnowHtml(good, esc);
  return [...lines.filter(Boolean), ...(g ? [g] : [])].join("<br><br>");
}
