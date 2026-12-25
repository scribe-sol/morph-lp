// Sends the coin addresses that finder.mjs found (mints/<address>.json) to the site's stock, signed with the owner's stock key.
//   node stock-upload.mjs <mints folder> [site]        needs only Node, nothing to install
// The stock key is stock-key.pem next to the mints folder. The first run makes it and sends nothing: put the public half it
// prints in MORPH_STOCK_KEY on Netlify, then run it again. No key is ever printed. Running it twice adds nothing twice.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const BATCH = 20; // (the server takes up to 50 at a time; fewer stay inside its time limit)
const stop = (m) => { console.error(m); process.exit(1); };

const dir = process.argv[2] && resolve(process.argv[2]), site = process.argv[3] || "https://morphliquidity.fun";
if (!dir || !existsSync(dir)) stop("Say where the mints folder is: node stock-upload.mjs <mints folder>");
let url; try { url = new URL("/api/morph-launch", site); } catch { stop("That isn't a site address."); }
if (url.protocol !== "https:" && url.hostname !== "localhost") stop("Only an https site: these are keys.");

const pem = join(dirname(dir), "stock-key.pem");
const half = (key) => createPublicKey(key).export({ type: "spki", format: "der" }).subarray(12).toString("hex");
if (!existsSync(pem)) {
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(pem, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  console.log(`Made the stock key. Set MORPH_STOCK_KEY on Netlify to this (the public half): ${half(privateKey)}\nNothing was sent. Deploy, then run this again.`);
  process.exit(0);
}
let key; try { key = createPrivateKey(readFileSync(pem)); } catch { stop("stock-key.pem can't be read as a key."); }

const mints = [];
for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
  let m = null; try { m = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { /* counted as skipped below */ }
  if (m && `${m.address}.json` === f && /morph$/.test(m.address) && /^[0-9a-f]{64}$/.test(m.scalar)) mints.push({ address: m.address, scalar: m.scalar });
  else console.log(`Skipped ${f}: not an address file.`);
}
if (!mints.length) stop("No addresses to send.");
let added = 0;
for (let i = 0; i < mints.length; i += BATCH) {
  const batch = mints.slice(i, i + BATCH), at = Date.now(), sig = sign(null, Buffer.from(`${at}.${JSON.stringify(batch)}`), key).toString("base64");
  // redirect "error": the keys only ever go to the address typed above
  let r; for (;;) { r = await fetch(url, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ mints: batch, at, sig }) }).catch(() => null);
    if (r?.status !== 429 || Date.now() - at > 4 * 60_000) break; console.log("The site asks for a pause. Going on in 30 seconds."); await new Promise((ok) => setTimeout(ok, 30_000)); }
  const n = r?.ok ? (await r.json().catch(() => null))?.added : null; // (only a count is shown: never the server's own text)
  if (!Number.isInteger(n)) stop(`The site refused or didn't answer (${r?.status ?? "no connection"}) after ${added} new. ${r?.status === 403 ? "Check MORPH_STOCK_KEY and this PC's clock." : "Run it again: what went in already stays."}`);
  added += n;
}
console.log(`${mints.length} sent, ${added} new.`);
