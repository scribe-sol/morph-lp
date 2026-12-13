// Builds the static site into site/dist, and pre-bundles the serverless functions
// into netlify/dist-functions (fully self-contained, so Netlify ships them as-is).
import { buildSync } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
const out = "site/dist";
mkdirSync(out, { recursive: true });
for (const name of ["app", "worker", "landing", "launch", "live", "coins", "evm", "replay"]) {
  buildSync({ entryPoints: [`site/${name}.ts`], bundle: true, minify: true, format: "iife", target: "es2020", outfile: `${out}/${name}.js` });
}
for (const f of readdirSync("site")) if (/\.(html|css|png|jpg|webp|svg|txt)$/.test(f)) copyFileSync(`site/${f}`, `${out}/${f}`);
console.log("site:", readdirSync(out).join(" "));

const fnOut = "netlify/dist-functions";
mkdirSync(fnOut, { recursive: true });
for (const f of readdirSync("netlify/functions").filter((f) => f.endsWith(".mjs"))) {
  buildSync({ entryPoints: [`netlify/functions/${f}`], bundle: true, platform: "node", format: "esm", target: "node20", outfile: `${fnOut}/${f}`, logLevel: "error" });
}
console.log("functions:", readdirSync(fnOut).join(" "));
