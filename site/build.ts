// Builds the static site into site/dist, and pre-bundles the serverless functions
// into netlify/dist-functions (fully self-contained, so Netlify ships them as-is).
import { buildSync, transformSync } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PAD_READY } from "../netlify/lib/morphterms.mjs";
import { PERPS_KEY, PERPS_OPEN } from "../netlify/lib/perpstest.mjs";
import { TEST_KEY, TEST_MIN_RAISE } from "../netlify/lib/morphtest.mjs";
const out = "site/dist";
// MORPH_SW_OFF=1: the service worker kill switch. /sw.js becomes site/sw-off.js (no fetch handler; clears Morph's caches
// and unregisters itself) and pages unregister any service worker instead of registering one (site/pwa.ts).
const SW_OFF = process.env.MORPH_SW_OFF === "1";
// Morph's launchpad: until it opens nothing on the site mentions it. Closed: no /pad page, no menu entry, and the parts of
// other pages between <!--pad--> and <!--/pad--> are left out.
const PAD_OPEN = process.env.MORPH_PAD_OPEN === "1" && PAD_READY, padOnly = (f: string) => !PAD_OPEN && /^pad\./.test(f);
// Morph Perps (paper trading, /perps): closed until MORPH_PERPS_OPEN=1 (netlify/lib/perpstest.mjs). Closed: no page and no menu entry.
// MORPH Eats (/eats): the same, until MORPH_EATS_OPEN=1. The owner's private copy, with his button, is built whenever he has a private page.
const EATS_OPEN = process.env.MORPH_EATS_OPEN === "1";
const closed = (f: string) => padOnly(f) || (!EATS_OPEN && /^eats\./.test(f)) || (!PERPS_OPEN && /^perps\./.test(f));
const padParts = (html: string, open = PAD_OPEN) => html.replace(/<!--pad-->([\s\S]*?)<!--\/pad-->/g, open ? "$1" : "");
mkdirSync(out, { recursive: true });
// Solana's web3.js, which builds and reads what wallets sign: served from our own site, never from someone else's. It must be
// exactly this file (@solana/web3.js 1.99.0, lib/index.iife.min.js as published on npm), or the build stops.
const WEB3_SHA384 = "DjHoHg45N+L5RZPO5p+uK874TyHExfoonwFDUKKpozAERZGg+SY8y+ntxvWd672b", web3 = readFileSync("node_modules/@solana/web3.js/lib/index.iife.min.js");
if (createHash("sha384").update(web3).digest("base64") !== WEB3_SHA384) throw new Error("@solana/web3.js isn't the file this site was checked with. Nothing was built.");
writeFileSync(`${out}/web3.js`, web3);
for (const f of readdirSync(out)) if (closed(f) || /^t-[0-9a-f]{24}\b/.test(f)) rmSync(`${out}/${f}`, { force: true });
for (const name of ["app", "worker", "landing", "launch", "live", "coins", "evm", "replay", "keeper", "stats", "refer", "me", "rescue", "menu", "metrics", "bond", "lock", "run", "genomes", "hive", "beat", "big", "one", "discover", ...(PAD_OPEN ? ["pad"] : []), ...(PERPS_OPEN ? ["perps"] : []), ...(EATS_OPEN ? ["eats"] : []), "telegram", "agent", "arena", "atlas"]) {
  buildSync({ entryPoints: [`site/${name}.ts`], bundle: true, minify: true, format: "iife", target: "es2020", outfile: `${out}/${name}.js`, define: { __SW_OFF__: JSON.stringify(SW_OFF), __PAD_OPEN__: JSON.stringify(PAD_OPEN), __PERPS_OPEN__: JSON.stringify(PERPS_OPEN), __PAD_TEST__: "null", __PERPS_KEY__: '""', __EATS_OPEN__: JSON.stringify(EATS_OPEN), __EATS_KEY__: '""', __PRIVATE_PAGE__: "false" } });
}
// Pages load faster: the Google Fonts stylesheet no longer holds up the first paint (it loads alongside and the text
// shows in the fallback font until Geist arrives, as display=swap already allowed), and styles.css is minified.
const FONT_CSS = "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;700&display=swap";
const FONT_LINK = `<link href="${FONT_CSS}" rel="stylesheet">`;
const FONT_FAST = `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n<link rel="preload" as="style" href="${FONT_CSS}">\n`
  + `<link rel="stylesheet" href="${FONT_CSS}" media="print" onload="this.media='all'">\n<noscript>${FONT_LINK}</noscript>`;
const fastHtml = (html: string) => html.split(FONT_LINK).join(FONT_FAST);
// The site's own scripts and styles get ?v=<content hash> in every page, so the installed app's service worker can keep
// them cache-first and a deploy still loads the new ones (a changed file is a new URL).
const hashOf = (b: string | Buffer) => createHash("sha256").update(b).digest("hex").slice(0, 10);
const versioned = (html: string) => html.replace(/(<(?:script|link)\b[^>]*?\s(?:src|href)=")\/([\w.-]+\.(?:js|css))"/g,
  (m, pre, f) => (existsSync(`${out}/${f}`) ? `${pre}/${f}?v=${hashOf(readFileSync(`${out}/${f}`))}"` : m));
const files = readdirSync("site");
for (const f of files) {
  if (f.endsWith(".css")) writeFileSync(`${out}/${f}`, transformSync(readFileSync(`site/${f}`, "utf8"), { loader: "css", minify: true }).code);
  else if (/\.(png|jpg|webp|svg|txt|webmanifest)$/.test(f)) copyFileSync(`site/${f}`, `${out}/${f}`);
}
for (const f of files) if (f.endsWith(".html") && !closed(f)) writeFileSync(`${out}/${f}`, versioned(fastHtml(padParts(readFileSync(`site/${f}`, "utf8")))));
// The private test pages (netlify/lib/morphtest.mjs), only while the launchpad is closed: the same two pages under a name
// nothing links to, kept out of search engines.
// The launch one also has the owner's two steps (site/pad-owner.ts).
if (!PAD_OPEN && PAD_READY && TEST_KEY) for (const [name, page] of [["pad-owner", `${TEST_KEY}-owner`], ["launch", TEST_KEY], ["pad", `${TEST_KEY}-coin`]]) {
  buildSync({ entryPoints: [`site/${name}.ts`], bundle: true, minify: true, format: "iife", target: "es2020", outfile: `${out}/${page}.js`, define: { __SW_OFF__: JSON.stringify(SW_OFF), __PAD_OPEN__: "true", __PRIVATE_PAGE__: "true", __PAD_TEST__: JSON.stringify({ key: TEST_KEY, minRaise: TEST_MIN_RAISE }) } });
  if (name === "pad-owner") continue; // (a script, not a page)
  const html = padParts(readFileSync(`site/${name}.html`, "utf8"), true).replace("<head>", '<head>\n<meta name="robots" content="noindex">').replace(`<script src="/${name}.js"></script>`, `<script src="/${page}.js"></script>${name === "launch" ? `\n<script src="/${TEST_KEY}-owner.js"></script>` : ""}`).replace(/href="\/pad"/g, `href="/${TEST_KEY}-coin.html"`).replace(/href="\/launch"/g, `href="/${TEST_KEY}.html"`);
  writeFileSync(`${out}/${page}.html`, versioned(fastHtml(html)));
}
if (TEST_KEY) {
  buildSync({ entryPoints: ["site/eats.ts"], bundle: true, minify: true, format: "iife", target: "es2020", outfile: `${out}/${TEST_KEY}-eats.js`, define: { __SW_OFF__: JSON.stringify(SW_OFF), __EATS_KEY__: JSON.stringify(TEST_KEY), __PRIVATE_PAGE__: "true" } });
  writeFileSync(`${out}/${TEST_KEY}-eats.html`, versioned(fastHtml(readFileSync("site/eats.html", "utf8").replace("<head>", '<head>\n<meta name="robots" content="noindex">\n<meta name="referrer" content="no-referrer">').replace('<script src="/eats.js">', `<script src="/web3.js"></script>\n<script src="/${TEST_KEY}-eats.js">`))));
}
// The private paper perps page (netlify/lib/perpstest.mjs), only while /perps is closed.
if (PERPS_KEY) {
  buildSync({ entryPoints: ["site/perps.ts"], bundle: true, minify: true, format: "iife", target: "es2020", outfile: `${out}/${PERPS_KEY}.js`, define: { __SW_OFF__: JSON.stringify(SW_OFF), __PERPS_KEY__: JSON.stringify(PERPS_KEY), __PRIVATE_PAGE__: "true" } });
  writeFileSync(`${out}/${PERPS_KEY}.html`, versioned(fastHtml(readFileSync("site/perps.html", "utf8").replace("<head>", '<head>\n<meta name="robots" content="noindex">\n<meta name="referrer" content="no-referrer">').replace('src="/perps.js"', `src="/${PERPS_KEY}.js"`))));
}
// the service worker (Install Morph as an app): its BUILD id is a hash of everything served from the site root, so each
// deploy that changes anything is a new service worker with a fresh cache
const rootFiles = readdirSync(out).filter((f) => f !== "sw.js" && /\.(html|js|css|png|jpg|webp|svg|webmanifest)$/.test(f)).sort();
const swBuild = hashOf(rootFiles.map((f) => `${f}:${hashOf(readFileSync(`${out}/${f}`))}`).join("\n") + readFileSync("site/sw.js", "utf8"));
writeFileSync(`${out}/sw.js`, SW_OFF ? readFileSync("site/sw-off.js", "utf8") : readFileSync("site/sw.js", "utf8").replace("__MORPH_BUILD__", swBuild));
if (SW_OFF) console.log("service worker: OFF (MORPH_SW_OFF=1), /sw.js unregisters itself");
// the public JS client (site/sdk/morph.mjs), served as-is at /sdk/morph.mjs
mkdirSync(`${out}/sdk`, { recursive: true });
for (const f of readdirSync("site/sdk")) if (f.endsWith(".mjs")) copyFileSync(`site/sdk/${f}`, `${out}/sdk/${f}`);
// link-preview cards (og:image on every page; made by scripts/og-images.py), served as-is at /og/<page>.png
mkdirSync(`${out}/og`, { recursive: true });
for (const f of readdirSync("site/og")) if (f.endsWith(".png")) copyFileSync(`site/og/${f}`, `${out}/og/${f}`);
// the published backtest results, served as-is for /metrics
mkdirSync(`${out}/metrics`, { recursive: true });
for (const f of readdirSync("results/evolution2")) if (f.endsWith(".json")) copyFileSync(`results/evolution2/${f}`, `${out}/metrics/${f}`);
// the Evolution 2 policy genes (scripts/export-policy.mjs), read by /keeper when it writes settings.json
mkdirSync(`${out}/policy`, { recursive: true });
if (existsSync("site/policy")) for (const f of readdirSync("site/policy")) if (f.endsWith(".json")) copyFileSync(`site/policy/${f}`, `${out}/policy/${f}`);
// the downloadable keeper program (keeper-src/), bundled into each dev's keeper folder by /keeper
mkdirSync(`${out}/keeper`, { recursive: true });
buildSync({ entryPoints: ["keeper-src/entry.mjs"], bundle: true, platform: "node", format: "esm", target: "node20", outfile: `${out}/keeper/morph-keeper.mjs`, logLevel: "error",
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
// the build id the keeper logs at start: a hash of the program itself, so a log says exactly which one was running
const keeperJs = readFileSync(`${out}/keeper/morph-keeper.mjs`, "utf8");
writeFileSync(`${out}/keeper/morph-keeper.mjs`, keeperJs.replace("__MORPH_KEEPER_BUILD__", hashOf(keeperJs)));
// the EVM keeper (keeper-evm/): BNB Chain + Robinhood Chain, bundled into EVM keeper folders by /keeper
buildSync({ entryPoints: ["keeper-evm/entry.mjs"], bundle: true, platform: "node", format: "esm", target: "node20", outfile: `${out}/keeper/morph-evm-keeper.mjs`, logLevel: "error",
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
// Morph Guardian (guardian-src/): the hosted program that runs on a server, plus its one-line installer
mkdirSync(`${out}/guardian`, { recursive: true });
buildSync({ entryPoints: ["guardian-src/guardian.mjs"], bundle: true, platform: "node", format: "esm", target: "node20", outfile: `${out}/guardian/morph-guardian.mjs`, logLevel: "error",
  banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
copyFileSync("guardian-src/install.sh", `${out}/guardian/install.sh`);
console.log("site:", readdirSync(out).filter((f) => !f.startsWith("t-")).join(" "));

const fnOut = "netlify/dist-functions";
mkdirSync(fnOut, { recursive: true });
// Raydium's SDK only makes a Token-2022 coin when it also has a transfer fee; launchpads like StonkFun require
// Token-2022 coins without one. Let an explicit token2022: true through (the instruction supports no fee).
const raydiumToken2022 = {
  name: "raydium-token2022",
  setup(b: any) {
    b.onLoad({ filter: /raydium-sdk-v2[\\/]lib[\\/].*\.(m?js)$/ }, (args: any) => {
      const src = readFileSync(args.path, "utf8");
      const out = src.replace(/(\w+)=!!(\w+),\1&&\((\w+)="cpmm"\)/g, "$1=!!$1||!!$2,$1&&($3=\"cpmm\")");
      return { contents: out, loader: "js" };
    });
  },
};
const { build } = await import("esbuild");
for (const f of readdirSync("netlify/functions").filter((f) => f.endsWith(".mjs"))) {
  await build({ entryPoints: [`netlify/functions/${f}`], bundle: true, platform: "node", format: "esm", target: "node20", outfile: `${fnOut}/${f}`, logLevel: "error", plugins: f === "launchlab-create.mjs" ? [raydiumToken2022] : [] });
}
console.log("functions:", readdirSync(fnOut).join(" "));
