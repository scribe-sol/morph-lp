// Stores a new coin's image + metadata JSON on this site (Netlify Blobs), served by /api/meta/<mint>.
import { getStore } from "@netlify/blobs";
import { HttpError } from "./dlmm.mjs";

export const clip = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");

export async function storeMeta(b, mint, createdOn) {
  const name = clip(b.name, 32), symbol = clip(b.symbol, 10).toUpperCase();
  if (!name || !symbol) throw new HttpError(400, "name and ticker are required");
  const m = /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(b.image || "");
  if (!m) throw new HttpError(400, "image must be a PNG, JPG, GIF or WebP");
  const img = Buffer.from(m[3], "base64");
  if (img.length > 4_000_000) throw new HttpError(400, "image must be under 4 MB");
  let banner = null; // optional wide picture for the coin's page (Morph Liquidity)
  if (b.banner) {
    const w = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(b.banner), data = w && Buffer.from(w[3], "base64");
    if (!w || data.length > 500_000) throw new HttpError(400, "the banner must be a PNG, JPG or WebP under 500 KB");
    banner = { type: w[1], data };
  }
  const store = getStore({ name: "pump-meta", consistency: "strong" });
  if (await store.get(`meta/${mint}`)) throw new HttpError(409, "metadata for this coin address already exists");
  // the on-chain link can never change, so it points at the site's permanent netlify.app address
  const site = "https://morph-lp.netlify.app";
  await store.set(`img/${mint}`, img, { metadata: { type: m[1] } });
  if (banner) await store.set(`banner/${mint}`, banner.data, { metadata: { type: banner.type } });
  await store.setJSON(`meta/${mint}`, {
    name, symbol, description: clip(b.description, 500), image: `${site}/api/meta/${mint}/image`, showName: true, createdOn,
    twitter: clip(b.twitter, 200), telegram: clip(b.telegram, 200), website: clip(b.website, 200),
    ...(banner ? { banner: `${site}/api/meta/${mint}/banner` } : {}),
  });
  return { name, symbol, uri: `${site}/api/meta/${mint}` };
}
