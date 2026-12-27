// GET /api/beat-card?m=<id> → a match's 1200x630 PNG share card · &format=json → { title, description } for the page's tags
import { beatStore } from "./beat.mjs";
import { cardOf, isId } from "../lib/beat.mjs";
import { renderCard } from "../lib/og-render.mjs";

export async function card(req, store = beatStore()) {
  const q = new URL(req.url).searchParams, id = q.get("m"), m = isId(id) ? await store.get(`m/${id}`, { type: "json" }).catch(() => null) : null;
  if (!m) return new Response(null, { status: 302, headers: { location: "/og/default.png", "cache-control": "public, max-age=60" } });
  if (!["json", null].includes(q.get("format"))) return new Response("bad format", { status: 400 });
  const c = cardOf(m), s = m.result || m.void ? 86400 : 300;
  const headers = (t) => ({ "content-type": t, "cache-control": "public, max-age=300", "netlify-cdn-cache-control": `public, durable, s-maxage=${s}`, "netlify-vary": "query=m|format", "x-content-type-options": "nosniff" });
  if (q.get("format") === "json") return new Response(JSON.stringify({ title: `${c.title}: ${c.lines[0]}`, description: `${c.sub}. A free practice match on Morph.` }), { headers: headers("application/json") });
  return new Response(renderCard(c), { headers: headers("image/png") });
}
export default (req) => card(req);

export const config = { path: "/api/beat-card" };
