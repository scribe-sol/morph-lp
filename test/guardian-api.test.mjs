// node test/guardian-api.test.mjs — /api/guardian signature checks, with an in-memory blob store and a test guardian key
import { outDir, load as loadBuilt } from "./built.mjs";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFileSync, mkdirSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { settingsMessage } from "../netlify/lib/guardian.mjs";

let n = 0; const t = async (name, f) => { await f(); n++; console.log("  ✓", name); };
const G = Keypair.generate(), W = Keypair.generate(), X = Keypair.generate();
const sign = (kp, text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), kp.secretKey.slice(0, 32)));
const OUT = outDir("gtest");
await build({
  entryPoints: ["netlify/functions/guardian.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/guardian.mjs`, logLevel: "error", banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" },
  plugins: [{ name: "mocks", setup(b) {
    b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__blobs ||= new Map(); export const getStore = ({ name }) => ({
      get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null, setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); } });`, loader: "js" }));
    b.onLoad({ filter: /netlify[\\/]lib[\\/]guardian\.mjs$/ }, (a) => ({ contents: readFileSync(a.path, "utf8").replace(/GUARDIAN_PUBKEY = "[^"]*"/, `GUARDIAN_PUBKEY = "${G.publicKey.toBase58()}"`), loader: "js" }));
  } }],
});
const fn = (await loadBuilt(`${OUT}/guardian.mjs`)).default;
const call = async (method, body, q = "") => { const r = await fn(new Request("https://x/api/guardian" + q, { method, body: body ? JSON.stringify(body) : undefined })); return { status: r.status, j: await r.json() }; };

await t("beat signed by the guardian is stored, with its events per wallet", async () => {
  const beat = JSON.stringify({ at: Date.now(), version: "1.0.0", balanceSol: 0.2, watching: 3, events: [{ id: "p1:1", at: Date.now(), kind: "pull", owner: W.publicKey.toBase58(), position: X.publicKey.toBase58(), pool: "pool", dropPct: 22.5, minutes: 9, ok: true, sigs: ["abc"] }] });
  const r = await call("POST", { beat, sig: sign(G, beat) });
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const again = await call("POST", { beat, sig: sign(G, beat) }); // same event again is not duplicated
  assert.equal(again.status, 200);
  assert.equal(JSON.parse(globalThis.__blobs.get(`guardian/ev:${W.publicKey.toBase58()}`)).length, 1);
});

await t("beat signed by anyone else is refused", async () => {
  const beat = JSON.stringify({ at: Date.now(), events: [] });
  assert.equal((await call("POST", { beat, sig: sign(W, beat) })).status, 401);
  const old = JSON.stringify({ at: Date.now() - 3600_000, events: [] });
  assert.equal((await call("POST", { beat: old, sig: sign(G, old) })).status, 400);
});

await t("a wallet sets its rule with a signed message; a wrong signature is refused", async () => {
  const owner = W.publicKey.toBase58(), at = Date.now(), s = { drop: 30, window: 5 };
  const bad = await call("POST", { action: "rule", owner, ...s, at, sig: sign(X, settingsMessage(owner, s, at)) });
  assert.equal(bad.status, 401);
  const forged = await call("POST", { action: "rule", owner, drop: 40, window: 5, at, sig: sign(W, settingsMessage(owner, s, at)) }); // signed 30, asks 40
  assert.equal(forged.status, 401);
  const ok = await call("POST", { action: "rule", owner, ...s, at, sig: sign(W, settingsMessage(owner, s, at)) });
  assert.equal(ok.status, 200); assert.deepEqual(ok.j.rule, s);
  const read = await call("GET", null, `?settings=1&owners=${owner},${X.publicKey.toBase58()}`);
  assert.deepEqual(Object.keys(read.j.settings), [owner]); assert.equal(read.j.settings[owner].drop, 30);
});

await t("status for a wallet: online, rule and its own events only", async () => {
  const r = await call("GET", null, `?owner=${W.publicKey.toBase58()}`);
  assert.equal(r.j.configured, true); assert.equal(r.j.guardian.online, true); assert.equal(r.j.rule.drop, 30);
  assert.equal(r.j.events.length, 1); assert.equal(r.j.events[0].dropPct, 22.5);
  const other = await call("GET", null, `?owner=${X.publicKey.toBase58()}`);
  assert.equal(other.j.events.length, 0); assert.equal(other.j.rule.auto, true);
});

await t("a wallet can switch back to Auto (Jarvis per coin) with a signed message", async () => {
  const owner = W.publicKey.toBase58(), at = Date.now();
  const ok = await call("POST", { action: "rule", owner, auto: true, at, sig: sign(W, settingsMessage(owner, { auto: true }, at)) });
  assert.equal(ok.status, 200, JSON.stringify(ok.j)); assert.deepEqual(ok.j.rule, { auto: true });
  const r = await call("GET", null, `?owner=${owner}`);
  assert.deepEqual(r.j.rule, { auto: true });
  const fresh = await call("GET", null, `?owner=${X.publicKey.toBase58()}`);
  assert.deepEqual(fresh.j.rule, { auto: true }); // never set: Auto by default
});

console.log(`guardian api: ${n} passed`);
