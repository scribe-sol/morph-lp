// Netlify Edge Function on /live: link previews for one coin's dashboard.
// Link-preview crawlers (X, Discord, Telegram...) read the page's tags and don't run its script, so for a crawler
// asking for /live?coin=<mint>&pool=<pool>&owner=<wallet> this puts that coin's share card (/api/og?...), its clean
// URL, and the title and description from /api/og (short time limit; if that's slow the page's own text stays) in the
// page's tags. People, links without those params, with a bad address, or for a Morph Hook (EVM) pool get the page
// untouched, and if this function ever fails Netlify serves the page as it is (onError: "bypass").
import { isPreviewBot, liveShareUrl, ogImageUrl, parseShare, rewriteMeta, shareQuery } from "../lib/share.mjs";

export default async (req, context) => {
  const url = new URL(req.url);
  const p = parseShare(url.searchParams);
  if (!p.any || !p.ok || !isPreviewBot(req.headers.get("user-agent"))) return; // the static page, as it is
  const res = await context.next();
  if (res.status !== 200 || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  let meta = null;
  try {
    const r = await fetch(new URL(`/api/og?${shareQuery(p)}&format=json`, url), { signal: AbortSignal.timeout(2500) });
    if (r.ok) { const j = await r.json(); if (j && typeof j.title === "string" && typeof j.description === "string") meta = j; }
  } catch { /* the page's own title and description stay */ }
  const html = rewriteMeta(await res.text(), { title: meta?.title, description: meta?.description, url: liveShareUrl(p), image: ogImageUrl(p) });
  const headers = new Headers(res.headers);
  for (const h of ["content-length", "content-encoding", "etag"]) headers.delete(h);
  return new Response(html, { status: 200, headers });
};

export const config = { path: "/live", onError: "bypass" };
