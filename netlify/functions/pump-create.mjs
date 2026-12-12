// POST /api/pump-create
// { publicKey, mint, name, symbol, description?, twitter?, telegram?, website?, image (data URL), devBuySol }
// 1) uploads the image + metadata to pump.fun's IPFS endpoint
// 2) asks PumpPortal's local-transaction API for an unsigned "create" transaction
// The browser signs it with the new mint keypair and the user's wallet; nothing is signed here.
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

  // 1) metadata → IPFS (pump.fun)
  const form = new FormData();
  form.append("file", new Blob([img], { type: m[1] }), `logo.${m[2] === "jpeg" ? "jpg" : m[2]}`);
  form.append("name", name);
  form.append("symbol", symbol);
  form.append("description", clip(b.description, 500));
  form.append("twitter", clip(b.twitter, 200));
  form.append("telegram", clip(b.telegram, 200));
  form.append("website", clip(b.website, 200));
  form.append("showName", "true");
  const ipfs = await fetch("https://pump.fun/api/ipfs", { method: "POST", body: form });
  if (!ipfs.ok) throw new HttpError(502, `pump.fun metadata upload failed (${ipfs.status})`);
  const meta = await ipfs.json();
  if (!meta?.metadataUri) throw new HttpError(502, "pump.fun did not return a metadata link");

  // 2) unsigned create transaction (PumpPortal local API)
  const r = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicKey: user,
      action: "create",
      tokenMetadata: { name, symbol, uri: meta.metadataUri },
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
  return { tx, metadataUri: meta.metadataUri, mint };
});

export const config = { path: "/api/pump-create" };
