// node --test test/solwall-setting.test.mjs — the SOL-only wall (keeper policy.solBelow) as a choice on the site:
// the server takes only true / false for it, the settings it writes are fixed (netlify/lib/solwall.mjs), and the
// choice reaches the keeper's settings.json for hosted keepers (guardian-src/hosted.mjs hostedKeeperSettings) and the
// self-run download (site/keeper.ts). Off: every settings file is exactly what it was before. Offline: no network, no RPC.
import { outDir, load as loadBuilt } from "./built.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair } from "@solana/web3.js";
import { SOL_WALL_POLICY, solWallPolicy, solWallOn, SOL_WALL_NEEDS_SOL, SOL_WALL_WHAT, SOL_WALL_TRADEOFF, SOL_WALL_GUARDIAN, SOL_WALL_NOT_YET, guardianHasSolWall } from "../netlify/lib/solwall.mjs";
import { hostedMessage, cleanHostedOptions, hostedSettingsSummary } from "../netlify/lib/hosted.mjs";
import { hostedKeeperSettings } from "../guardian-src/hosted.mjs";
import { startOptions } from "../site/hosted-flow.mjs";
import { solBelowOpts } from "../keeper-src/solbelow.mjs";
import { tkKeyFile } from "../guardian-src/turnkey.mjs";
import coinPolicy from "../site/policy/coin.json" with { type: "json" };

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const pk = () => Keypair.generate().publicKey.toBase58();
const sign = (kp, text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), kp.secretKey.slice(0, 32)));
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };

// ---------------- the fixed settings ----------------
test("solwall: on writes the owner's keeper values (solBelow, reoffer, chaseBins 10, chasePct 5); anything else writes nothing", () => {
  assert.deepEqual(solWallPolicy(true), { solBelow: true, reoffer: true, chaseBins: 10, chasePct: 5 });
  assert.deepEqual(SOL_WALL_POLICY, solWallPolicy(true));
  assert.ok(Object.isFrozen(SOL_WALL_POLICY));
  solWallPolicy(true).chaseBins = 99; // a copy each time: nobody can change the defaults
  assert.equal(SOL_WALL_POLICY.chaseBins, 10);
  for (const v of [false, undefined, null, "true", 1, {}, []]) assert.deepEqual(solWallPolicy(v), {}, String(v));
  // the keeper reads exactly what it writes
  const o = solBelowOpts({ coin: pk(), policy: { mode: "coin", ...solWallPolicy(true) } });
  assert.deepEqual(o, { on: true, reoffer: true, chaseBins: 10, chasePct: 5 });
  assert.equal(solBelowOpts({ coin: pk(), policy: { mode: "coin", ...solWallPolicy(false) } }).on, false);
  assert.ok(solWallOn({ policy: solWallPolicy(true) }) && !solWallOn({ policy: {} }) && !solWallOn({ policy: { ...solWallPolicy(true), enabled: false } }));
});

test("solwall: the site's words say what it does and the trade-off, plainly", () => {
  for (const s of ["wall under the price", "never sold into pumps", "at or above what it paid"]) assert.ok(SOL_WALL_WHAT.includes(s), s);
  for (const s of ["fewer fees", "bigger bet on the coin", "a long dump runs straight through it"]) assert.ok(SOL_WALL_TRADEOFF.includes(s), s);
  for (const s of [SOL_WALL_WHAT, SOL_WALL_TRADEOFF]) { assert.ok(!/audited|\$MORPH|e-\d/.test(s)); }
});

// ---------------- input validation (site and guardian share cleanHostedOptions) ----------------
test("hosted options: solBelow is true or false only; nothing else from the request reaches the options", () => {
  assert.deepEqual(cleanHostedOptions({ solBelow: true }), { options: { solBelow: true }, error: null });
  assert.deepEqual(cleanHostedOptions({ solBelow: false }), { options: { solBelow: false }, error: null });
  assert.deepEqual(cleanHostedOptions({}), { options: {}, error: null }, "left out: unchanged");
  for (const bad of ["true", "on", 1, 0, {}, [], { solBelow: true }]) {
    const r = cleanHostedOptions({ solBelow: bad });
    assert.equal(r.error, "solBelow must be true or false", JSON.stringify(bad));
    assert.deepEqual(r.options, {});
  }
  // a client can't pick the numbers or slip in other policy fields: they are never read
  const r = cleanHostedOptions({ solBelow: true, policy: { solBelow: true, allowExit: true, mode: "lp", chaseBins: 2 }, reoffer: false, chaseBins: 200, chasePct: 0, allowExit: true, coinCap: 1, marketMaker: { enabled: true } });
  assert.deepEqual(r, { options: { solBelow: true }, error: null });
});

test("hosted options: the wall needs SOL, so tokens-only with it on is refused; off is fine", () => {
  assert.deepEqual(cleanHostedOptions({ mix: "token", solBelow: true }), { options: {}, error: SOL_WALL_NEEDS_SOL });
  assert.deepEqual(cleanHostedOptions({ mix: "token", solBelow: false }).options, { mix: "token", solBelow: false });
  assert.deepEqual(cleanHostedOptions({ mix: "both", solBelow: true }).options, { mix: "both", solBelow: true });
  assert.throws(() => startOptions({ mix: "token", solBelow: true }), /needs a deposit with SOL/);
  assert.deepEqual(startOptions({ mix: "sol", solBelow: true }), { mix: "sol", solBelow: true });
  assert.deepEqual(startOptions({ mix: "sol" }), { mix: "sol" }, "left out on /app's one button: nothing added");
});

test("signed message: a line only when the switch is given, so older requests sign what they always did", () => {
  const owner = pk(), pool = pk();
  const base = hostedMessage("resume", { owner, pool, at: 5 });
  assert.equal(hostedMessage("resume", { owner, pool, at: 5, solBelow: undefined }), base);
  assert.equal(base, `Morph hosted keeper: resume\nStart my hosted Morph keeper again.\nwallet: ${owner}\npool: ${pool}\ntime: 5`);
  const on = hostedMessage("resume", { owner, pool, at: 5, solBelow: true }), off = hostedMessage("resume", { owner, pool, at: 5, solBelow: false });
  assert.ok(on.includes("\nSOL-only wall: on (SOL below price only; coin I already hold is never put above price)\ntime: 5"));
  assert.ok(off.includes("\nSOL-only wall: off\ntime: 5"));
  // the owner's signature binds the choice: a signature for "off" doesn't pass as "on" (the guardian checks this itself)
  const kp = Keypair.generate();
  const sigOff = sign(kp, hostedMessage("resume", { owner: kp.publicKey.toBase58(), pool, at: 5, ...cleanHostedOptions({ solBelow: false }).options }));
  assert.ok(verify(hostedMessage("resume", { owner: kp.publicKey.toBase58(), pool, at: 5, solBelow: false }), sigOff, kp.publicKey.toBase58()));
  assert.ok(!verify(hostedMessage("resume", { owner: kp.publicKey.toBase58(), pool, at: 5, solBelow: true }), sigOff, kp.publicKey.toBase58()));
});

test("site summary: solBelow shows only as a boolean", () => {
  assert.deepEqual(hostedSettingsSummary({ solBelow: true, mix: "sol" }), { mix: "sol", solBelow: true });
  assert.deepEqual(hostedSettingsSummary({ solBelow: false }), { solBelow: false });
  assert.deepEqual(hostedSettingsSummary({ solBelow: "yes" }), {});
});

// ---------------- the hosted keeper's settings.json (guardian) ----------------
// settingsFor as it was before the SOL-only wall option (verbatim, for the byte-for-byte check with it off)
function legacySettings(rec, { site, dir }) {
  return {
    site, pool: rec.pool, coin: rec.coin, devWallet: rec.keeper,
    hosted: { keeper: rec.keeper, owner: rec.owner, subOrgId: rec.subOrgId, turnkeyKeyFile: tkKeyFile(dir), guardianKeyFile: join(dir, "guardian-key.json") },
    checkEverySeconds: 60, trigger: 0.6, maxReMorphsPerDay: 8, slippagePct: 1,
    swarm: { enabled: true, generationMinutes: 60, netFitness: true }, jarvis: { enabled: true },
    creatorFeesToPool: false, topUpAtSol: 0, marketMaker: { enabled: false }, backstopPool: { enabled: false }, lastStand: { enabled: false },
    armor: { enabled: true, rangeRescue: true, rescuePerDay: 6, autoCompound: true, compoundAtSol: 0.03, compoundEveryHours: 3 },
    launchArmor: { enabled: true }, feeLadder: { enabled: false }, auto: { enabled: true, locked: [] },
    economics: { enabled: true }, economicsEveryHours: 6,
    walletSolReserve: 0.05, sweepMinSol: 0.02,
    inherit: { enabled: true },
    ...(rec.settings?.genome ? { genome: rec.settings.genome } : {}),
    router: { enabled: rec.settings?.router === true },
    ...(rec.settings?.mix ? {
      mix: rec.settings.mix, coinCap: 0,
      policy: { mode: "coin", ...(coinPolicy?.genes ? { genes: coinPolicy.genes } : {}), source: coinPolicy?.source || "default", allowExit: false },
    } : {}),
  };
}
const rec = (settings) => ({ owner: pk(), pool: pk(), coin: pk(), keeper: pk(), subOrgId: "00000000-0000-0000-0000-000000000000", settings });
const ctx = { site: "https://morphliquidity.fun", dir: "/srv/guardian", coinPolicy };

test("hosted settings: off (or never chosen) is byte-for-byte the settings.json it was before", () => {
  for (const s of [undefined, {}, { mix: "sol" }, { mix: "token" }, { mix: "both", router: true }, { genome: "a:b", router: false }, { mix: "sol", solBelow: false }, { solBelow: false }, { solBelow: "true" }, { solBelow: 1 }]) {
    const r = rec(s);
    assert.equal(JSON.stringify(hostedKeeperSettings(r, ctx), null, 2), JSON.stringify(legacySettings(r, ctx), null, 2), JSON.stringify(s));
    assert.equal(solBelowOpts(hostedKeeperSettings(r, ctx)).on, false);
  }
});

test("hosted settings: on puts the fixed wall settings into policy, and the keeper reads it as on", () => {
  for (const mix of ["sol", "both", undefined]) {
    const r = rec({ ...(mix ? { mix } : {}), solBelow: true });
    const s = hostedKeeperSettings(r, ctx);
    assert.equal(s.policy.solBelow, true); assert.equal(s.policy.reoffer, true);
    assert.equal(s.policy.chaseBins, 10); assert.equal(s.policy.chasePct, 5);
    // everything else in the policy is what a hosted keeper always runs: coin mode, never exits
    assert.equal(s.policy.mode, "coin"); assert.equal(s.policy.allowExit, false);
    assert.deepEqual(solBelowOpts(s), { on: true, reoffer: true, chaseBins: 10, chasePct: 5 });
    // only the policy block differs from the same keeper with it off
    const off = hostedKeeperSettings({ ...r, settings: { ...r.settings, solBelow: false } }, ctx);
    const { policy: p1, ...rest1 } = s, { policy: p0, ...rest0 } = off;
    assert.deepEqual(rest1, rest0);
    if (mix) assert.deepEqual(p1, { ...p0, ...SOL_WALL_POLICY });
    else assert.equal(p0, undefined, "a keeper from before the deposit choice gets a policy block only for the wall");
  }
});

// ---------------- the guardian's resume path: a running keeper restarts between rounds for the change ----------------
test("guardian: the signed switch reaches the record and a change restarts a running keeper between rounds", () => {
  const g = src("guardian-src/hosted.mjs");
  assert.match(g, /if \(typeof options\.solBelow === "boolean"\) out\.solBelow = options\.solBelow;/, "signedOptions passes the signed switch on");
  assert.match(g, /const wallChanged = typeof opts\.solBelow === "boolean" && opts\.solBelow !== \(rec\.settings\?\.solBelow === true\);/);
  assert.match(g, /restartFor: running && \(routerChanged \|\| wallChanged \|\| calmChanged\) \? rAt : 0/);
  assert.match(g, /const settingsFor = \(rec\) => hostedKeeperSettings\(rec, \{ site: cfg\.site, dir, coinPolicy, launchPolicy \}\);/);
  // the keeper does the switch-over itself once it starts with the wall on (the existing one-time "migrate" re-morph)
  const e = src("keeper-src/entry.mjs");
  assert.match(e, /const sbSwitch = !!sbOpt\.on && !state\.sbWall/);
  assert.match(e, /migrate \|\| sbSwitch \|\| deposit \? "migrate"/);
});

// ---------------- /api/hosted: the server refuses anything but a boolean, and never stores other fields ----------------
const OUT = outDir("solwall-test");
mkdirSync(OUT, { recursive: true });
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__sbBlobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null,
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
} };
let hosted = null;
async function api(body) {
  if (!hosted) {
    await build({ entryPoints: ["netlify/functions/hosted.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/hosted.mjs`, logLevel: "error",
      banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
    hosted = (await loadBuilt(`${OUT}/hosted.mjs`)).default;
  }
  const r = await hosted(new Request("https://x/api/hosted", { method: "POST", body: JSON.stringify(body) }));
  return { status: r.status, j: await r.json() };
}
const blobs = () => (globalThis.__sbBlobs ||= new Map());
// Morph Guardian's last heartbeat (functions/guardian.mjs stores it): the version decides whether the switch is taken
const guardianBeat = (version) => { if (version == null) blobs().delete("guardian/beat"); else blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version })); };
guardianBeat(SOL_WALL_GUARDIAN);
function keeperRec(owner, pool, settings) {
  const r = { owner, pool, mintX: pk(), mintY: "So11111111111111111111111111111111111111112", status: "running", keeper: pk(), createdAt: 1, updatedAt: 1, settings };
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify(r));
  return r;
}
const signed = (kp, pool, action, extra = {}, at = Date.now()) => {
  const { options } = cleanHostedOptions(extra);
  return { action, owner: kp.publicKey.toBase58(), pool, at, sig: sign(kp, hostedMessage(action, { owner: kp.publicKey.toBase58(), pool, at, ...options })), ...extra };
};

test("api: turning the wall on for a running keeper stores the signed switch only; other policy fields are dropped", async () => {
  const kp = Keypair.generate(), pool = pk();
  keeperRec(kp.publicKey.toBase58(), pool, { mix: "sol" });
  const body = { ...signed(kp, pool, "resume", { solBelow: true }), policy: { allowExit: true, mode: "lp" }, chaseBins: 2, reoffer: false, coinCap: 1 };
  const r = await api(body);
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const stored = JSON.parse(blobs().get(`hosted/${kp.publicKey.toBase58()}:${pool}`));
  assert.equal(stored.status, "running", "a settings change doesn't stop or restart anything on the site's side");
  assert.deepEqual(stored.settings, { mix: "sol", solBelow: true });
  assert.deepEqual(Object.keys(stored.signed).sort(), ["action", "at", "owner", "pool", "sig", "solBelow"]);
  assert.equal(r.j.keeper.settings.solBelow, true);
  // and back off
  const r2 = await api(signed(kp, pool, "resume", { solBelow: false }, Date.now() + 1));
  assert.equal(r2.status, 200);
  assert.equal(JSON.parse(blobs().get(`hosted/${kp.publicKey.toBase58()}:${pool}`)).settings.solBelow, false);
});

test("api: anything but true / false is refused before the signature is even checked", async () => {
  const kp = Keypair.generate(), pool = pk();
  keeperRec(kp.publicKey.toBase58(), pool, { mix: "sol" });
  for (const bad of ["true", 1, { on: true }]) {
    const r = await api({ ...signed(kp, pool, "resume"), solBelow: bad });
    assert.equal(r.status, 400); assert.match(r.j.error, /solBelow must be true or false/);
  }
  assert.equal(JSON.parse(blobs().get(`hosted/${kp.publicKey.toBase58()}:${pool}`)).settings.solBelow, undefined);
});

test("api: a switch that wasn't signed doesn't count (the signature covers it)", async () => {
  const kp = Keypair.generate(), pool = pk();
  keeperRec(kp.publicKey.toBase58(), pool, { mix: "sol" });
  const body = signed(kp, pool, "resume"); // signed without the switch
  const r = await api({ ...body, solBelow: true });
  assert.equal(r.status, 401);
});

test("api: a tokens-only keeper can't turn the wall on (no SOL to build it with)", async () => {
  const kp = Keypair.generate(), pool = pk();
  keeperRec(kp.publicKey.toBase58(), pool, { mix: "token" });
  const r = await api(signed(kp, pool, "resume", { solBelow: true }));
  assert.equal(r.status, 400); assert.equal(r.j.error, SOL_WALL_NEEDS_SOL);
  // switching the deposit choice to SOL in the same request is fine
  const r2 = await api(signed(kp, pool, "resume", { mix: "sol", solBelow: true }, Date.now() + 1));
  assert.equal(r2.status, 200, JSON.stringify(r2.j));
});

// ---------------- the pages ----------------
// ---------------- old guardian vs new site: the switch waits for a guardian that knows it ----------------
test("guardian version: only SOL_WALL_GUARDIAN or later counts, and this guardian build is one", () => {
  assert.equal(SOL_WALL_GUARDIAN, "1.3.0");
  for (const v of ["1.3.0", "1.3.1", "1.4.0", "2.0.0", "1.10.0"]) assert.ok(guardianHasSolWall(v), v);
  for (const v of ["1.2.2", "1.2.99", "0.9.9", "", null, undefined, "1.3", "1.3.0-beta", "x.y.z", "1.3.0.1"]) assert.ok(!guardianHasSolWall(v), String(v));
  const m = src("guardian-src/guardian.mjs").match(/const VERSION = "([^"]+)";/);
  assert.ok(m && guardianHasSolWall(m[1]), "guardian-src/guardian.mjs VERSION must be at least SOL_WALL_GUARDIAN");
});

test("api: with an older guardian (or none reporting) the switch is refused, on or off; requests without it work as before", async () => {
  try {
    for (const v of ["1.2.2", null]) {
      guardianBeat(v);
      const kp = Keypair.generate(), pool = pk(), owner = kp.publicKey.toBase58();
      keeperRec(owner, pool, { mix: "sol" });
      for (const on of [true, false]) {
        const r = await api(signed(kp, pool, "resume", { solBelow: on }));
        assert.equal(r.status, 409, String(v)); assert.equal(r.j.error, SOL_WALL_NOT_YET);
      }
      assert.equal(JSON.parse(blobs().get(`hosted/${owner}:${pool}`)).signed, undefined, "nothing stored");
      const ok = await api(signed(kp, pool, "resume", { router: true }));
      assert.equal(ok.status, 200, JSON.stringify(ok.j));
    }
  } finally { guardianBeat(SOL_WALL_GUARDIAN); }
});

test("api: an older signed start can't be posted again over a newer one (the switch can't be flipped back by replay)", async () => {
  const kp = Keypair.generate(), pool = pk(), owner = kp.publicKey.toBase58();
  keeperRec(owner, pool, { mix: "sol" });
  const t = Date.now();
  const on = signed(kp, pool, "resume", { solBelow: true }, t), off = signed(kp, pool, "resume", { solBelow: false }, t + 1000);
  assert.equal((await api(on)).status, 200);
  assert.equal((await api(off)).status, 200);
  const replay = await api(on);
  assert.equal(replay.status, 409);
  const stored = JSON.parse(blobs().get(`hosted/${owner}:${pool}`));
  assert.equal(stored.settings.solBelow, false); assert.equal(stored.signed.at, t + 1000); assert.equal(stored.signed.solBelow, false);
  // the same request twice is a replay too
  assert.equal((await api(off)).status, 409);
  // a withdraw is always taken, and an older start can't replace it
  const w = signed(kp, pool, "withdraw", {}, t + 2000);
  assert.equal((await api(w)).status, 200);
  assert.equal((await api(signed(kp, pool, "resume", { solBelow: true }, t + 1500))).status, 409);
  assert.equal(JSON.parse(blobs().get(`hosted/${owner}:${pool}`)).signed.action, "withdraw");
});

test("self-run keeper (/keeper): the box is off by default and only on / off goes into settings.policy", () => {
  const k = src("site/keeper.ts"), html = src("site/keeper.html");
  assert.match(html, /<div id="kwall"><\/div>/);
  assert.match(k, /chk\(\{ id: "ks-solwall", label: `\$\{SOL_WALL_LABEL\}[^`]*`, def: false,/);
  assert.match(k, /allowExit: false, \.\.\.solWallPolicy\(kc\("ks-solwall", false\)\) \};/, "kPolicy adds the fixed values only when ticked");
  assert.match(k, /if \(kc\("ks-solwall", false\) && kMix\(\) === "token"\)/);
  // what the download writes when ticked: the page's own policy object plus the wall
  const policy = { mode: "coin", genes: coinPolicy.genes, source: coinPolicy.source, allowExit: false, ...solWallPolicy(true) };
  assert.deepEqual(solBelowOpts({ coin: pk(), policy }), { on: true, reoffer: true, chaseBins: 10, chasePct: 5 });
});

test("/run: the box is off unless ticked, a running keeper's card changes it with a signed resume, /live shows the mode", () => {
  const run = src("site/run.ts"), live = src("site/live.ts"), docs = src("site/docs.html");
  assert.match(run, /<input type="checkbox" id="h-solwall">/, "unticked by default");
  assert.match(run, /if \(wallTouched && solWallReady\) \{\n\s+const want = !!wallBox\(\)\?\.checked;\n\s+if \(want !== \(!fresh && wallOf\(pool\)\)\) out\.solBelow = want;/);
  assert.match(run, /cleanHostedOptions\(\{ \.\.\.switchesOf\(pool\), solBelow: want \}\)/);
  // hidden until /api/hosted says the guardian knows it; cards get the button only then
  assert.match(run, /<label class="gopt" id="h-solwall-l" style="display:none">/);
  assert.match(run, /setSolWallReady\(j\.solWall\)/);
  assert.match(run, /\$\{solWallReady && k\.keeper && \["ready", "running"\]\.includes\(k\.status\) \? wallRow\(k\) : ""\}/);
  assert.match(run, /action: "resume", pool, options/);
  assert.match(live, /card\("Mode", "SOL-only wall"/);
  assert.match(docs, /<a href="#sol-wall">SOL-only wall \(beta\)<\/a>/);
  assert.match(docs, /<h2 id="sol-wall">SOL-only wall \(beta\)<\/h2>/);
});
