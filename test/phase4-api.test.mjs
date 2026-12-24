// node test/phase4-api.test.mjs — /api/genomes, /api/webhooks and webhook delivery from /api/swarm, with an in-memory
// blob store and a fake fetch (offline: no network, no RPC)
import { outDir, load as loadBuilt } from "./built.mjs";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdirSync, readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";

let n = 0; const t = async (name, f) => { await f(); n++; console.log("  ✓", name); };
const W = Keypair.generate(), X = Keypair.generate(), P = Keypair.generate(), Q = Keypair.generate();
const sign = (kp, text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), kp.secretKey.slice(0, 32)));
const pk = (kp) => kp.publicKey.toBase58();
const OUT = outDir("p4test");
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__blobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null,
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
} };
const fns = {};
for (const f of ["genomes", "webhooks", "swarm"]) {
  await build({ entryPoints: [`netlify/functions/${f}.mjs`], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/${f}.mjs`, logLevel: "error",
    banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
  fns[f] = (await loadBuilt(`${OUT}/${f}.mjs`)).default;
}
const call = async (f, method, body, q = "") => { const r = await fns[f](new Request(`https://x/api/${f}${q}`, { method, body: body ? JSON.stringify(body) : undefined })); return { status: r.status, j: r.status === 204 ? null : await r.json(), h: r.headers }; };
const sent = [];
globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body), ua: init.headers["user-agent"] }); return { ok: true, status: 200 }; };
const blobs = globalThis.__blobs ||= new Map();
// W on pool P and X on pool Q are registered Morph coins (their dev wallets built a Morph deploy): verified lineages
for (const [p, o] of [[P, W], [Q, X]]) blobs.set(`coins/${pk(p)}:${pk(o)}`, JSON.stringify({ pool: pk(p), owner: pk(o), mint: pk(Keypair.generate()) }));
// once /api/swarm uses planVerified / refuses hook bodies (see lib/webhooks.mjs), the tests for that run too
const swarmSrc = readFileSync("netlify/functions/swarm.mjs", "utf8");
const swarmVerifies = /planVerified/.test(swarmSrc), swarmRefusesHooks = /isHookBody/.test(swarmSrc);
const hookBody = (kp, o = {}) => JSON.stringify({ kind: "morph-webhook-add", owner: pk(kp), url: "https://8.8.8.8/hook/secret", events: ["generation", "genome-copied"], at: Date.now(), ...o });

const genome = { kind: "morph-genome", name: "Gen 7", widths: { scalper: 12, flank: 30, backstop: 48 }, weights: { scalper: 0.5, flank: 0.3, backstop: 0.2 }, traits: { turnover: 3, hourlyVolPct: 4, binStep: 100 } };
const report = (pool, owner, o = {}) => ({ pool, owner, at: Date.now(), generation: 7, startedAt: Date.now() - 20 * 60_000, minutes: 60,
  instinct: { feesTotal: 0.3, lossTotal: 0.1 }, armor: { truth: { valueSol: 10, holdSol: 9 }, range: { outSince: null } }, quiet: { sleep: false }, genome, ...o });
const post = (kp, r) => { const s = JSON.stringify(r); return call("swarm", "POST", { report: s, sig: sign(kp, s) }); };

await t("webhook add: signed by the owner, https public url; listed with the url masked", async () => {
  const body = hookBody(W);
  assert.equal((await call("webhooks", "POST", { body, sig: sign(X, body) })).status, 401);
  const noKind = JSON.stringify({ owner: pk(W), url: "https://8.8.8.8/hook/secret", events: ["generation"], at: Date.now() });
  assert.equal((await call("webhooks", "POST", { body: noKind, sig: sign(W, noKind) })).status, 400, "kind required");
  const r = await call("webhooks", "POST", { body, sig: sign(W, body) });
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.count, 1);
  assert.equal(r.h.get("access-control-allow-origin"), "*");
  assert.equal((await call("webhooks", "POST", { body, sig: sign(W, body) })).status, 409, "the same signed body can't be used twice");
  const bad = hookBody(W, { url: "https://10.0.0.1/x", events: ["generation"], at: Date.now() + 1 });
  assert.equal((await call("webhooks", "POST", { body: bad, sig: sign(W, bad) })).status, 400);
  const l = await call("webhooks", "GET", null, `?owner=${pk(W)}`);
  assert.deepEqual(l.j.hooks.map((h) => h.url), ["https://8.8.8.8/…"]);
});

await t("swarm reports: first report fires nothing; a new generation fires the owner's hook; storing still works", async () => {
  assert.equal((await post(W, report(pk(P), pk(W), { generation: 6 }))).status, 200);
  assert.equal(sent.length, 0);
  const r = await post(W, report(pk(P), pk(W)));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(sent.length, 1); assert.equal(sent[0].body.event, "generation"); assert.equal(sent[0].body.pool, pk(P)); assert.match(sent[0].ua, /morph/);
  assert.equal(JSON.parse(blobs.get(`swarm/${pk(P)}:${pk(W)}`)).generation, 7);
});

await t("a copy's first report fires genome-copied to the parent's owner, and the board counts the copy", async () => {
  sent.length = 0;
  const kid = report(pk(Q), pk(X), { genome: { ...genome, name: "Copy", parent: { pool: pk(P), owner: pk(W) } }, seededFrom: { id: `${pk(P)}:${pk(W)}`, name: "Gen 7", pool: pk(P), owner: pk(W) } });
  assert.equal((await post(X, kid)).status, 200);
  assert.deepEqual(sent.map((s) => s.body.event), ["genome-copied"]);
  assert.equal(sent[0].body.owner, pk(W)); assert.equal(sent[0].body.data.copiedBy, pk(X));
  const b = await call("genomes", "GET");
  assert.equal(b.status, 200); assert.equal(b.h.get("access-control-allow-origin"), "*");
  assert.equal(b.j.genomes.length, 2);
  const parent = b.j.genomes.find((e) => e.id === `${pk(P)}:${pk(W)}`);
  assert.equal(parent.copies, 1); assert.equal(parent.results.vsHoldPct, 11.11);
  assert.equal(b.j.genomes.find((e) => e.id === `${pk(Q)}:${pk(X)}`).parentId, `${pk(P)}:${pk(W)}`);
  assert.ok(blobs.has("genomes/board"), "board cached");
});

await t("GET ?id returns the genome to seed from; unknown id is 404 { none: true }; bad id 400", async () => {
  const r = await call("genomes", "GET", null, `?id=${pk(P)}:${pk(W)}`);
  assert.equal(r.status, 200); assert.equal(r.j.genome.kind, "morph-genome"); assert.equal(r.j.genome.origin.pool, pk(P)); assert.equal(r.j.entry.copies, 1);
  const none = await call("genomes", "GET", null, `?id=${pk(Q)}:${pk(W)}`);
  assert.equal(none.status, 404); assert.deepEqual(none.j, { none: true });
  assert.equal((await call("genomes", "GET", null, "?id=nope")).status, 400);
});

await t("library: { genomes: [{ id, name, genome, score, similarity }] }, excluding the asker", async () => {
  const r = await call("genomes", "GET", null, `?library=1&turnover=3&hourlyVolPct=4&binStep=100&exclude=${pk(Q)}:${pk(X)}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.j.genomes.map((g) => g.id), [`${pk(P)}:${pk(W)}`]);
  assert.deepEqual(Object.keys(r.j.genomes[0]).sort(), ["genome", "id", "name", "score", "similarity"]);
  assert.equal(r.j.genomes[0].similarity, 1);
});

await t("webhook remove: signed remove body; an add body can't be replayed as a remove", async () => {
  const captured = hookBody(W, { events: ["generation"], at: Date.now() - 5000 }); // signed earlier, never sent (or seen in transit)
  const addBody = hookBody(W, { events: ["generation"], at: Date.now() + 2 });
  assert.equal((await call("webhooks", "DELETE", { body: addBody, sig: sign(W, addBody) })).status, 400);
  const body = JSON.stringify({ kind: "morph-webhook-remove", owner: pk(W), url: "https://8.8.8.8/hook/secret", at: Date.now() + 3 });
  const r = await call("webhooks", "DELETE", { body, sig: sign(W, body) });
  assert.equal(r.status, 200); assert.equal(r.j.removed, 1);
  assert.equal((await call("webhooks", "GET", null, `?owner=${pk(W)}`)).j.hooks.length, 0);
  // replay: an older signed add can't put the hook back after the remove, even within 10 minutes
  assert.equal((await call("webhooks", "POST", { body: captured, sig: sign(W, captured) })).status, 409);
  assert.equal((await call("webhooks", "DELETE", { body, sig: sign(W, body) })).status, 409);
  assert.equal((await call("webhooks", "GET", null, `?owner=${pk(W)}`)).j.hooks.length, 0);
});

await t("unverified wallets: not ranked, copies not counted, still readable by id", async () => {
  const Z = Keypair.generate(), R = Keypair.generate(), F = Keypair.generate(); // throwaway wallets, no Morph coin
  sent.length = 0;
  globalThis.fetch = async (url, init) => { sent.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200 }; };
  const before = await call("genomes", "GET", null, `?id=${pk(P)}:${pk(W)}`);
  // a fake #1 (made-up Truth Card) and a fake copy of P:W
  assert.equal((await post(Z, report(pk(R), pk(Z), { armor: { truth: { valueSol: 10, holdSol: 1 } }, instinct: { feesTotal: 50 } }))).status, 200);
  assert.equal((await post(F, report(pk(Keypair.generate()), pk(F), { seededFrom: { id: `${pk(P)}:${pk(W)}`, pool: pk(P), owner: pk(W) } }))).status, 200);
  if (swarmVerifies) assert.ok(!sent.some((x) => x.body.event === "genome-copied"), "no genome-copied for an unverified copier");
  blobs.delete("genomes/board"); // rebuild now instead of in 10 minutes
  const b = await call("genomes", "GET");
  assert.ok(!b.j.genomes.some((e) => e.owner === pk(Z) || e.owner === pk(F)), "unverified genomes aren't on the board");
  assert.equal(b.j.genomes.find((e) => e.id === `${pk(P)}:${pk(W)}`).copies, before.j.entry.copies, "the fake copy isn't counted");
  const lib = await call("genomes", "GET", null, "?library=1&turnover=3&hourlyVolPct=4&binStep=100");
  assert.ok(!lib.j.genomes.some((e) => e.id === `${pk(R)}:${pk(Z)}`));
  const one = await call("genomes", "GET", null, `?id=${pk(R)}:${pk(Z)}`);
  assert.equal(one.status, 200); assert.equal(one.j.entry.verified, false); assert.equal(one.j.entry.onBoard, false);
  assert.equal(before.j.entry.verified, true);
});

await t("a hosted keeper's reports are verified (owner = the hosted record's keeper wallet)", async () => {
  const K = Keypair.generate(), HP = Keypair.generate();
  blobs.set(`hosted/${pk(W)}:${pk(HP)}`, JSON.stringify({ owner: pk(W), pool: pk(HP), keeper: pk(K), status: "running" }));
  // stored directly: /api/swarm needs the guardian's signature for a hosted report
  blobs.set(`swarm/${pk(HP)}:${pk(K)}`, JSON.stringify(report(pk(HP), pk(K))));
  blobs.delete("genomes/board");
  const b = await call("genomes", "GET");
  assert.ok(b.j.genomes.some((e) => e.id === `${pk(HP)}:${pk(K)}`));
  const one = await call("genomes", "GET", null, `?id=${pk(HP)}:${pk(K)}`);
  assert.equal(one.j.entry.verified, true);
});

await t("a webhook body can't be posted to /api/swarm as a report (once swarm.mjs refuses hook bodies)", async () => {
  if (!swarmRefusesHooks) return;
  const body = hookBody(W, { pool: pk(P), at: Date.now() + 10 });
  assert.equal((await call("swarm", "POST", { report: body, sig: sign(W, body) })).status, 400);
});

await t("a webhook endpoint that throws doesn't stop the report being stored", async () => {
  globalThis.fetch = async () => { throw new Error("down"); };
  const body = hookBody(W, { url: "https://8.8.4.4/h", events: ["generation"], at: Date.now() + 20 });
  assert.equal((await call("webhooks", "POST", { body, sig: sign(W, body) })).status, 200);
  const r = await post(W, report(pk(P), pk(W), { generation: 8 }));
  assert.equal(r.status, 200); assert.equal(JSON.parse(blobs.get(`swarm/${pk(P)}:${pk(W)}`)).generation, 8);
});

await t("one genome by id also carries the rest of that keeper's setup (Copy this setup)", async () => {
  const [p, o, k] = [Keypair.generate(), Keypair.generate(), Keypair.generate()].map(pk);
  blobs.set(`swarm/${p}:${k}`, JSON.stringify(report(p, k, { mix: "sol" })));
  assert.deepEqual((await call("genomes", "GET", null, `?id=${p}:${k}`)).j.setup, { mix: "sol", solBelow: false, volShape: false }); // a downloaded keeper
  blobs.set(`hosted/${o}:${p}`, JSON.stringify({ owner: o, pool: p, keeper: k, status: "running", settings: { mix: "both", solBelow: true, volShape: true, deposit: { sol: 5 } } }));
  assert.deepEqual((await call("genomes", "GET", null, `?id=${p}:${k}`)).j.setup, { mix: "both", solBelow: true, volShape: true });
  blobs.delete(`swarm/${p}:${k}`); blobs.delete(`hosted/${o}:${p}`);
});

console.log(`phase4 api: ${n} passed`);
