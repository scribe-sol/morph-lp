// GET /api/meta/<mint>        -> the coin's metadata JSON (the token's on-chain URI points here)
// GET /api/meta/<mint>/image  -> the coin's image
// GET /api/meta/<mint>/banner -> its banner, if it has one
import { getStore } from "@netlify/blobs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default async (req) => {
  const [, , , mint, part] = new URL(req.url).pathname.split("/");
  if (!B58.test(mint || "")) return new Response("not found", { status: 404 });
  const store = getStore({ name: "pump-meta", consistency: "strong" });
  const cors = { "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" };
  if (part === "image" || part === "banner") {
    const r = await store.getWithMetadata(`${part === "image" ? "img" : "banner"}/${mint}`, { type: "arrayBuffer" });
    if (!r) return new Response("not found", { status: 404 });
    return new Response(r.data, { headers: { ...cors, "content-type": r.metadata?.type || "image/png" } });
  }
  const meta = await store.get(`meta/${mint}`, { type: "json" });
  if (!meta) return new Response("not found", { status: 404 });
  return new Response(JSON.stringify(meta), { headers: { ...cors, "content-type": "application/json" } });
};

export const config = { path: ["/api/meta/:mint", "/api/meta/:mint/image", "/api/meta/:mint/banner"] };
