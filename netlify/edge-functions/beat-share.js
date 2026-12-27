// Netlify Edge Function on /beat: link previews for one match (as live-share.js does for /live). Only crawlers asking for
// /beat?m=<id> get the match's own card and words; people get the page untouched, and a failure serves the page as it is.
import { isPreviewBot, rewriteMeta, SITE } from "../lib/share.mjs";

export default async (req, context) => {
  const url = new URL(req.url), id = url.searchParams.get("m");
  if (!/^[0-9a-z]{16,24}$/.test(id || "") || !isPreviewBot(req.headers.get("user-agent"))) return;
  const res = await context.next();
  if (res.status !== 200 || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  let meta = null;
  try { const r = await fetch(new URL(`/api/beat-card?m=${id}&format=json`, url), { signal: AbortSignal.timeout(2500) }); const j = r.ok ? await r.json() : null; if (typeof j?.title === "string" && typeof j?.description === "string") meta = j; } catch { /* the page's own words stay */ }
  if (!meta) return res;
  const html = rewriteMeta(await res.text(), { ...meta, url: `${SITE}/beat?m=${id}`, image: `${SITE}/api/beat-card?m=${id}` });
  const headers = new Headers(res.headers);
  for (const h of ["content-length", "content-encoding", "etag"]) headers.delete(h);
  return new Response(html, { status: 200, headers });
};

export const config = { path: "/beat", onError: "bypass" };
