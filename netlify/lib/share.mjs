// Share links: what a link to a Morph page unfurls into on X, Discord and Telegram.
// Plain JS with no imports, so the edge function (netlify/edge-functions/live-share.js, Deno), the card function
// (netlify/functions/og.mjs, Node) and the /live page (site/live.ts) all use the same rules.
//
// /live?coin=&pool=&owner=  → the page's preview card is /api/og?<same>, a PNG with that pool's numbers from the
// keeper's latest signed report (Netlify Blobs "swarm"). Only addresses are taken from the link, each checked strictly;
// anything else in the link is dropped from the shared URL.

export const SITE = "https://morphliquidity.fun";
export const MORPH_MINT = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
/** Morph's own pool (same seed entry as /api/badge), always known even before the coins list loads. */
export const SEED = [{ pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", mint: MORPH_MINT }];
/**
 * Coins whose share card and link preview leave out the vs-holding number (owner's choice, Dec 18): they show the LP
 * fees, time in range and value only. Only the card and the preview text; the /live page itself still shows it.
 */
export const HIDE_VS_HOLD_COINS = [MORPH_MINT];
export const hidesVsHold = (coin) => HIDE_VS_HOLD_COINS.includes(coin);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** A Solana address: base58 only, 32 to 44 characters. Nothing is trimmed or cleaned: a bad value is refused. */
export const isAddr = (s) => typeof s === "string" && B58.test(s);
const KEYS = ["coin", "pool", "owner"];

/**
 * A /live link's search params → { any, ok, coin, pool, owner }. any: the link names a coin, pool or owner.
 * ok: every one it names is a valid address (else nothing from the link is used). coin defaults to Morph's own coin,
 * as on the page. Morph Hook (EVM) links (hook= / chain=) are not handled here: ok false.
 */
export function parseShare(params) {
  const get = (k) => { const v = params.get(k); return v == null ? null : v; };
  const vals = Object.fromEntries(KEYS.map((k) => [k, get(k)]));
  const any = KEYS.some((k) => vals[k] != null);
  const evm = params.get("hook") != null || params.get("chain") != null;
  const ok = !evm && KEYS.every((k) => vals[k] == null || isAddr(vals[k]));
  return { any, ok, coin: ok && vals.coin ? vals.coin : MORPH_MINT, pool: ok && vals.pool ? vals.pool : "", owner: ok && vals.owner ? vals.owner : "" };
}

/** The clean query for a share: coin, then pool and owner when known, nothing else. */
export function shareQuery({ coin, pool, owner } = {}) {
  const q = [];
  if (isAddr(coin)) q.push(`coin=${coin}`);
  if (isAddr(pool)) q.push(`pool=${pool}`);
  if (isAddr(owner)) q.push(`owner=${owner}`);
  return q.join("&");
}
export const liveShareUrl = (p, origin = SITE, hash = "") => { const q = shareQuery(p); return `${origin}/live${q ? `?${q}` : ""}${hash ? `#${hash}` : ""}`; };
export const ogImageUrl = (p, origin = SITE) => { const q = shareQuery(p); return `${origin}/api/og${q ? `?${q}` : ""}`; };

export const shortAddr = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : String(a || ""));

/** SOL amounts in plain decimals (never 1e-7 style): 1,234 · 12.35 · 1.235 · 0.0421; 0 when it rounds to nothing. */
export function plainNum(v) {
  const x = Math.abs(Number(v));
  if (!Number.isFinite(x)) return "0";
  const s = x >= 100 ? Math.round(x).toLocaleString("en-US") : x >= 10 ? x.toFixed(2) : x >= 1 ? x.toFixed(3) : x.toFixed(4);
  return Number(s.replace(/,/g, "")) === 0 ? "0" : s;
}
/** Signed: +0.0421 / −0.0421 (a real minus sign) / 0. */
export function signedNum(v) {
  const s = plainNum(v);
  return s === "0" ? "0" : `${Number(v) > 0 ? "+" : "−"}${s}`;
}
/** A percentage to one decimal, signed: +3.1% / −12% / 0%. */
export function pctText(v) {
  if (v == null || v === "" || !Number.isFinite(Number(v))) return null;
  const r = Math.round(Math.abs(Number(v)) * 10) / 10;
  if (r === 0) return "0%";
  return `${Number(v) > 0 ? "+" : "−"}${r.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
}

const feesOf = (r) => Number(r?.instinct?.feesTotal) || (r?.agents || []).reduce((t, a) => t + (Number(a?.feesTotal) || 0), 0);
/** Of several keeper reports for a coin, the one that earned the most fees (as /api/badge picks). */
export function pickReport(reports) {
  return (reports || []).filter((r) => r && typeof r === "object").sort((a, b) => feesOf(b) - feesOf(a))[0] || null;
}

/** The Truth Card's headline, as /live shows it: vs the mix the owner chose when reported, else vs simply holding. */
function headline(t) {
  if (t.vsBasisSol != null && t.holdBasisSol != null) {
    const b = t.holdBasis;
    return { vs: Number(t.vsBasisSol), pct: t.vsBasisPct, label: b === "sol" ? "vs holding SOL" : b === "token" ? "vs holding the coin" : "vs holding what went in" };
  }
  return { vs: Number(t.vsHoldSol), pct: t.vsHoldPct, label: "vs simply holding" };
}

const day = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * What the card and the link preview say. report: the keeper's latest report (or null), symbol: a clean symbol (or
 * null), coin: the mint. → { title, sub, big?, cells?, lines?, footer, asOf?, metaTitle, metaDescription }
 */
export function cardModel({ report = null, symbol = null, coin = null, now = Date.now() } = {}) {
  const sym = symbol || (isAddr(coin) ? shortAddr(coin) : "");
  const base = { title: sym || "Morph liquidity", titleAlt: isAddr(coin) ? shortAddr(coin) : "Morph liquidity", sub: "Morph liquidity, read live from Solana", footer: "morphliquidity.fun/live", metaTitle: sym ? `${sym} live · Morph liquidity` : "Live · Morph liquidity" };
  const generic = { ...base, lines: ["Watch this coin's Morph liquidity live:", "its shape, positions and fees."],
    metaDescription: sym ? `Watch ${sym}'s Morph liquidity live on Solana: its shape around the price, positions and fees.`
      : "Watch a coin's Morph liquidity live on Solana: its shape around the price, positions and fees." };
  if (!report || !sym) return generic;
  const t = report.armor?.truth || null, inr = report.armor?.range?.pct24h;
  const at = Number(report.at);
  const stale = !(at > 0) || now - at > 60 * 60_000;
  const by = isAddr(report.owner) ? `Reported by ${shortAddr(report.owner)}` : "";
  const asOf = at > 0 ? `${by ? `${by} · ` : ""}${stale ? "last report" : "as of"} ${day(at)}` : by || undefined;
  const inrText = inr == null || !Number.isFinite(Number(inr)) ? "tracking" : `${Math.round(Number(inr))}%`;
  // coins on HIDE_VS_HOLD_COINS: LP fees, time in range and value, never the vs-holding line
  if (t && hidesVsHold(coin)) {
    const fees = Number(t.feesSol) || 0, value = t.valueSol == null || t.valueSol === "" ? NaN : Number(t.valueSol);
    return { ...base, asOf,
      big: { text: `${plainNum(fees)} SOL`, tone: "flat", label: `LP fees earned${t.days ? ` · ${t.days} day${t.days === 1 ? "" : "s"}` : ""}` },
      cells: [["In range (24h)", inrText], ...(Number.isFinite(value) ? [[stale ? "Value" : "Value now", `${plainNum(value)} SOL`]] : [])],
      metaDescription: `${sym} on Morph: ${plainNum(fees)} SOL in LP fees, ${inrText === "tracking" ? "time in range still tracking" : `${inrText} in range over 24h`}${Number.isFinite(value) ? `, worth ${plainNum(value)} SOL ${stale ? "at the last report" : "now"}` : ""}.${stale ? " From the keeper's last report." : ""}` };
  }
  if (t && Number.isFinite(headline(t).vs)) {
    const H = headline(t), pct = pctText(H.pct), fees = Number(t.feesSol) || 0;
    return { ...base, asOf,
      big: { text: `${signedNum(H.vs)} SOL`, tone: plainNum(H.vs) === "0" ? "flat" : H.vs > 0 ? "pos" : "neg", label: `${H.label.replace("the coin", () => sym)}${pct ? ` (${pct})` : ""}${t.days ? ` · ${t.days} day${t.days === 1 ? "" : "s"}` : ""}` },
      cells: [["LP fees earned", `${plainNum(fees)} SOL`], ["In range (24h)", inrText], [stale ? "Value" : "Value now", `${plainNum(t.valueSol)} SOL`]],
      metaDescription: `${sym} on Morph: ${signedNum(H.vs)} SOL ${H.label.replace("the coin", () => sym)}${pct ? ` (${pct})` : ""}, ${plainNum(fees)} SOL in LP fees, ${inrText === "tracking" ? "time in range still tracking" : `${inrText} in range over 24h`}.${stale ? " From the keeper's last report." : ""}` };
  }
  const fees = feesOf(report);
  return { ...base, asOf,
    big: { text: `${plainNum(fees)} SOL`, tone: "flat", label: "LP fees earned by the keeper" },
    cells: inrText === "tracking" ? [] : [["In range (24h)", inrText]],
    metaDescription: `${sym} on Morph: ${plainNum(fees)} SOL in LP fees earned by the keeper${inrText === "tracking" ? "" : `, ${inrText} in range over 24h`}.${stale ? " From the keeper's last report." : ""}` };
}

/**
 * What the /live Truth Card download (site/live.ts cardImage) draws for a coin. Coins on HIDE_VS_HOLD_COINS get the LP
 * fees as the big number and no vs-holding headline or "Holding instead" cell; others are as before.
 * → { hide, subtitle, big: "vs" | "fees", cells: keys in order (value, hold, fees, range, compounded, price) }
 */
export function truthImageLayout(coin) {
  const hide = hidesVsHold(coin);
  return hide
    ? { hide, subtitle: "Morph liquidity", big: "fees", cells: ["value", "range", "compounded", "price"] }
    : { hide, subtitle: "Morph liquidity vs simply holding", big: "vs", cells: ["value", "hold", "fees", "range", "compounded", "price"] };
}

/** Run a promise-returning function with a time limit; null on timeout or error. */
export function within(ms, f) {
  return new Promise((res) => {
    const t = setTimeout(() => res(null), ms);
    Promise.resolve().then(f).then((v) => { clearTimeout(t); res(v ?? null); }, () => { clearTimeout(t); res(null); });
  });
}

/**
 * Find the report and symbol for a share, from public read-only sources only. deps (each may throw or be slow):
 *   registry() → [{ pool, owner, mint }]  Morph's coins list
 *   meteoraPools(mint) → [{ pool, symbol }]  the coin's Meteora coin/SOL pools (public API, no key)
 *   symbol(mint) → string | null  a clean symbol (Morph's launch metadata)
 *   report(key) → report | null
 * A pool from the link is only used when it is the coin's (on Morph's list or on Meteora for that coin), so a link
 * can't put one pool's numbers under another coin's name. Reports are only read for a wallet the link names (the page's
 * share button always names the wallet it shows, a Guardian-hosted keeper's wallet included) or one on Morph's list for
 * that pool: anyone can sign a report for their own wallet on any pool, so "whoever reported on this pool" is never used.
 * → { report, symbol }
 */
export async function loadShare(p, deps, ms = 1500) {
  const regP = within(ms, () => deps.registry());
  const metP = within(ms, () => deps.meteoraPools(p.coin));
  const symP = within(ms, () => deps.symbol(p.coin));
  const reg = [...SEED, ...((await regP) || [])].filter((e) => e && e.mint === p.coin && isAddr(e.pool) && isAddr(e.owner));
  const met = (await metP) || [];
  let keys = [];
  if (p.pool) {
    const known = reg.some((e) => e.pool === p.pool) || met.some((r) => r && r.pool === p.pool);
    // no owner in the link: only the wallets on Morph's list for this pool
    const listed = reg.filter((e) => e.pool === p.pool).map((e) => `${e.pool}:${e.owner}`);
    if (known) keys = p.owner ? [`${p.pool}:${p.owner}`] : listed;
  } else keys = reg.filter((e) => !p.owner || e.owner === p.owner).map((e) => `${e.pool}:${e.owner}`);
  keys = [...new Set(keys)].slice(0, 8);
  const reps = await Promise.all(keys.map((k) => within(ms, () => deps.report(k)).then((r) => (r && `${r.pool}:${r.owner}` === k ? r : null))));
  const sym = (await symP) || met.find((r) => r && r.symbol)?.symbol || (p.coin === MORPH_MINT ? "MORPH" : null);
  return { report: pickReport(reps), symbol: typeof sym === "string" && sym ? sym : null };
}

/** Link-preview crawlers (they read the page's tags; they don't run its script). */
export const isPreviewBot = (ua) => /twitterbot|discordbot|telegrambot|slackbot|facebookexternalhit|facebot|linkedinbot|whatsapp|skypeuripreview|redditbot|embedly|mastodon|bluesky|cardyb|googlebot|bingbot|applebot|iframely|vkshare|pinterest|tumblr|snapchat|signal/i.test(String(ua || ""));

const escAttr = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escText = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Put share tags into a page: { title, description, url, image } (any left out stays as it is). Each existing tag's
 * content is replaced; a missing one is added before </head>.
 */
export function rewriteMeta(html, m) {
  let out = String(html);
  const set = (attr, key, val) => {
    if (val == null) return;
    const re = new RegExp(`<meta\\s+${attr}="${key.replace(/:/g, "\\:")}"\\s+content="[^"]*"\\s*/?>`, "i");
    const tag = `<meta ${attr}="${key}" content="${escAttr(val)}">`;
    out = re.test(out) ? out.replace(re, () => tag) : out.replace(/<\/head>/i, () => `${tag}\n</head>`);
  };
  if (m.title != null) out = out.replace(/<title>[^<]*<\/title>/i, () => `<title>${escText(m.title)}</title>`);
  set("name", "description", m.description);
  set("property", "og:title", m.title);
  set("property", "og:description", m.description);
  set("property", "og:url", m.url);
  set("property", "og:image", m.image);
  return out;
}
