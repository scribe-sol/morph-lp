// node --test test/volshape-setting.test.mjs — the volatility shape (keeper swarm.volShape) as a choice on the site: only
// true / false is taken, the owner's signature covers it, it waits for a guardian that knows it, and off is byte for
// byte the settings.json it was. Offline.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { volShapeSwarm, VOL_SHAPE_GUARDIAN, VOL_SHAPE_NOT_YET, guardianHasVolShape } from "../netlify/lib/volswitch.mjs";
import { hostedMessage, cleanHostedOptions, hostedSettingsSummary } from "../netlify/lib/hosted.mjs";
import { hostedKeeperSettings } from "../guardian-src/hosted.mjs";
import { volShapeOn } from "../keeper-src/volshape.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const pk = () => Keypair.generate().publicKey.toBase58();
const sign = (kp, text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), kp.secretKey.slice(0, 32)));

test("only exactly true turns it on; bad values are refused; left out, the signed message is unchanged", () => {
  assert.deepEqual(volShapeSwarm(true), { volShape: true });
  for (const v of [false, undefined, null, "true", 1, {}]) assert.deepEqual(volShapeSwarm(v), {});
  assert.deepEqual(cleanHostedOptions({ volShape: false }), { options: { volShape: false }, error: null });
  for (const bad of ["true", 1, 0, {}, []]) assert.equal(cleanHostedOptions({ volShape: bad }).error, "volShape must be true or false");
  const p = { owner: pk(), pool: pk(), at: 5 }, base = hostedMessage("resume", p);
  assert.ok(!/Volatility/.test(base));
  assert.match(hostedMessage("resume", { ...p, volShape: true }), /\nVolatility shape: on \(.*\)\ntime: 5$/);
  assert.match(hostedMessage("resume", { ...p, volShape: false }), /\nVolatility shape: off\ntime: 5$/);
  assert.deepEqual(hostedSettingsSummary({ volShape: true }), { volShape: true });
  assert.deepEqual(hostedSettingsSummary({ volShape: "yes" }), {});
});

test("hosted settings.json: off is what it always was, on adds swarm.volShape only, and the keeper reads it", () => {
  const rec = (settings) => ({ owner: "o", pool: "p", coin: "c", keeper: "k", subOrgId: "s", settings });
  const ctx = { site: "https://morphliquidity.fun", dir: "/srv/guardian" };
  const off = hostedKeeperSettings(rec({ mix: "sol" }), ctx);
  assert.deepEqual(off.swarm, { enabled: true, generationMinutes: 60, netFitness: true });
  for (const v of [false, "true", 1]) assert.equal(JSON.stringify(hostedKeeperSettings(rec({ mix: "sol", volShape: v }), ctx)), JSON.stringify(off));
  const on = hostedKeeperSettings(rec({ mix: "sol", volShape: true }), ctx);
  assert.ok(volShapeOn(on) && !volShapeOn(off));
  assert.deepEqual({ ...on, swarm: null }, { ...off, swarm: null });
});

test("the guardian: this build knows the switch, takes only the signed one, restarts between rounds", () => {
  const v = src("guardian-src/guardian.mjs").match(/const VERSION = "([^"]+)";/)[1];
  assert.ok(guardianHasVolShape(v)); assert.ok(!guardianHasVolShape("1.4.3")); assert.ok(!guardianHasVolShape(null));
  const g = src("guardian-src/hosted.mjs");
  assert.match(g, /if \(typeof options\.volShape === "boolean"\) out\.volShape = options\.volShape;/);
  assert.match(g, /if \(running && \(volChanged \|\| sniperChanged/);
});

test("the pages: off unless ticked, hidden on /run until the guardian knows it", () => {
  const run = src("site/run.ts"), k = src("site/keeper.ts");
  assert.match(run, /id="h-vol-l" style="display:none"><input type="checkbox" id="h-vol">/);
  assert.match(run, /if \(volTouched && volReady\)/);
  assert.match(k, /id: "ks-vol"[^\n]*def: false/);
  assert.match(k, /\.\.\.volShapeSwarm\(kc\("ks-vol", false\)\)/);
  assert.match(src("site/docs.html"), /<h2 id="vol-shape">/);
  // the guardian reads only the newest signed request: every switch change carries the keeper's other switches too
  assert.equal((run.match(/cleanHostedOptions\(\{ \.\.\.switchesOf\(pool\), /g) || []).length, 4);
  assert.match(run, /if \(!fresh\) Object\.assign\(out, switchesOf\(pool\)\);/);
});

const blobs = (globalThis.__vsBlobs ||= new Map());
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__vsBlobs; export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null, setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
} };
test("api: refused with an older guardian, stored with a new one, and an unsigned switch doesn't count", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "vs-")), "hosted.mjs");
  await build({ entryPoints: ["netlify/functions/hosted.mjs"], bundle: true, platform: "node", format: "esm", outfile: out, logLevel: "error",
    banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
  const fn = (await import(pathToFileURL(out).href)).default;
  const api = async (body) => { const r = await fn(new Request("https://x/api/hosted", { method: "POST", body: JSON.stringify(body) })); return { status: r.status, j: await r.json() }; };
  const kp = Keypair.generate(), owner = kp.publicKey.toBase58(), pool = pk(), key = `hosted/${owner}:${pool}`;
  blobs.set(key, JSON.stringify({ owner, pool, mintX: pk(), mintY: pk(), status: "running", keeper: pk(), createdAt: 1, updatedAt: 1, settings: { mix: "sol" } }));
  const req = (extra, at, send = extra) => ({ action: "resume", owner, pool, at, sig: sign(kp, hostedMessage("resume", { owner, pool, at, ...extra })), ...send });
  const t = Date.now();
  blobs.set("guardian/beat", JSON.stringify({ at: t, version: "1.4.3" }));
  const no = await api(req({ volShape: true }, t));
  assert.equal(no.status, 409); assert.equal(no.j.error, VOL_SHAPE_NOT_YET);
  blobs.set("guardian/beat", JSON.stringify({ at: t, version: VOL_SHAPE_GUARDIAN }));
  assert.equal((await api(req({}, t, { volShape: true }))).status, 401);
  const yes = await api(req({ volShape: true }, t + 1));
  assert.equal(yes.status, 200, JSON.stringify(yes.j));
  assert.deepEqual(JSON.parse(blobs.get(key)).settings, { mix: "sol", volShape: true });
  assert.equal(JSON.parse(blobs.get(key)).signed.volShape, true);
});
