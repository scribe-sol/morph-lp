// GET /api/og?coin=<mint>[&pool=<pool>][&owner=<wallet>]          → a 1200x630 PNG share card for /live links
// GET /api/og?coin=<mint>[&pool=<pool>][&owner=<wallet>]&format=json → { title, description } for the page's tags
// The numbers come from the keeper's latest signed report (Netlify Blobs "swarm"), the coin's symbol from Morph's
// launch metadata or Meteora's public pool list (no API key). Read-only, every outside read has a short time limit,
// and anything missing or slow gives the plain card instead. Rules and wording: netlify/lib/share.mjs.
import "../lib/shim.mjs"; // livefind.mjs loads @solana/web3.js (CommonJS), which needs require() in the bundle
import { getStore } from "@netlify/blobs";
import { listCoins } from "../lib/registry.mjs";
import { cardModel, loadShare, parseShare } from "../lib/share.mjs";
import { renderCard } from "../lib/og-render.mjs";
import { cleanSymbol, meteoraSearchUrl, solPoolsOf } from "../lib/livefind.mjs";

const T = 1500; // each read
const GOOD = 600, PLAIN = 120; // seconds a card is cached: with numbers, and the plain card (numbers may arrive soon)
// the coins list reads every entry, so a warm instance shares one read for a minute
let coinsAt = 0, coinsP = null;
const coins = () => { if (!coinsP || Date.now() - coinsAt > 60_000) { coinsAt = Date.now(); coinsP = listCoins().catch((e) => { coinsP = null; throw e; }); } return coinsP; };

const deps = {
  registry: () => coins(),
  meteoraPools: async (mint) => {
    const r = await fetch(meteoraSearchUrl(mint), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(T) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return solPoolsOf(mint, await r.json());
  },
  symbol: async (mint) => cleanSymbol((await getStore({ name: "pump-meta" }).get(`meta/${mint}`, { type: "json" }))?.symbol),
  report: (key) => getStore({ name: "swarm" }).get(key, { type: "json" }),
};

const headers = (type, seconds) => ({
  "content-type": type,
  "cache-control": `public, max-age=${seconds}`,
  "netlify-cdn-cache-control": `public, durable, s-maxage=${seconds}, stale-while-revalidate=${seconds * 3}`,
  "netlify-vary": "query",
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
});

export default async (req) => {
  const url = new URL(req.url), json = url.searchParams.get("format") === "json";
  const p = parseShare(url.searchParams);
  let model = cardModel({}), good = false;
  if (p.ok) {
    const got = await loadShare(p, deps, T).catch(() => null);
    model = cardModel({ report: got?.report || null, symbol: got?.symbol || null, coin: p.coin });
    good = !!got?.report;
  }
  const secs = good ? GOOD : PLAIN;
  if (json) return new Response(JSON.stringify({ title: model.metaTitle, description: model.metaDescription }), { headers: headers("application/json", secs) });
  try {
    return new Response(renderCard(model), { headers: headers("image/png", secs) });
  } catch {
    // the drawing itself failed: send the static live card
    return new Response(null, { status: 302, headers: { location: "/og/live.png", "cache-control": "public, max-age=60" } });
  }
};

export const config = { path: "/api/og" };
