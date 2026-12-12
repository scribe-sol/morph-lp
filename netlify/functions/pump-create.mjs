// POST /api/pump-create
// { publicKey, mint, name, symbol, description?, twitter?, telegram?, website?, image (data URL), devBuySol }
// 1) stores the image + metadata JSON on this site (served by /api/meta/<mint>)
// 2) asks PumpPortal's local-transaction API for an unsigned "create" transaction
// The browser signs it with the new mint keypair and the user's wallet; nothing is signed here.
import { getStore } from "@netlify/blobs";
import { handle, HttpError, pubkey } from "../lib/dlmm.mjs";

const clip = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const user = pubkey(b.publicKey, "wallet").toBase58();
  const mint = pubkey(b.mint, "mint").toBase58();
  const name = clip(b.name, 32), symbol = clip(b.symbol, 10).toUpperCase();
  if (!name || !symbol) throw new HttpError(400, "name and ticker are required");
  const m = /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(b.image || "");
  if (!m) throw new HttpError(400, "image must be a PNG, JPG, GIF or WebP");
  const img = Buffer.from(m[3], "base64");
  if (img.length > 4_000_000) throw new HttpError(400, "image must be under 4 MB");
  const devBuy = Math.max(0, Math.min(50, Number(b.devBuySol) || 0));

  // 1) metadata: pump.fun retired its public upload, so Morph hosts the image and
  //    metadata JSON itself (Netlify Blobs) at a permanent URL on this site.
  const store = getStore({ name: "pump-meta", consistency: "strong" });
  if (await store.get(`meta/${mint}`)) throw new HttpError(409, "metadata for this coin address already exists");
  // A coin's metadata link is written on-chain once and can never change, so it must point at an
  // address that never moves or expires: the site's own netlify.app address, not a custom domain.
  const site = "https://morph-lp.netlify.app";
  await store.set(`img/${mint}`, img, { metadata: { type: m[1] } });
  const meta = {
    name, symbol,
    description: clip(b.description, 500),
    image: `${site}/api/meta/${mint}/image`,
    showName: true,
    createdOn: "https://pump.fun",
    twitter: clip(b.twitter, 200),
    telegram: clip(b.telegram, 200),
    website: clip(b.website, 200),
  };
  await store.setJSON(`meta/${mint}`, meta);
  const metadataUri = `${site}/api/meta/${mint}`;

  // 2) unsigned create transaction (PumpPortal local API)
  const r = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicKey: user,
      action: "create",
      tokenMetadata: { name, symbol, uri: metadataUri },
      mint,
      denominatedInSol: "true",
      amount: devBuy,
      slippage: 10,
      priorityFee: 0.0005,
      pool: "pump",
    }),
  });
  if (!r.ok) throw new HttpError(502, `PumpPortal could not build the launch (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const tx = Buffer.from(await r.arrayBuffer()).toString("base64");
  return { tx, metadataUri, mint };
});

export const config = { path: "/api/pump-create" };
