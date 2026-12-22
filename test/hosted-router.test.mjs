// The Multi-pool Router on hosted keepers: the other pool is fixed when the keeper wallet is made. The owner signs it
// (netlify/lib/hosted.mjs), the site checks it on chain (functions/hosted.mjs), Morph Guardian checks it again before
// it writes it into the wallet's Turnkey policy (guardian-src/hosted.mjs routerChecks), the keeper runs it as its
// Backstop pool and its own transaction check takes no other pool (keeper-src/txguard.mjs guardPools), a withdraw or a
// new keeper wallet reads every pool the policy names, and the site offers it only once Guardian 1.4.2+ reports "router".
// Run: node --test test/hosted-router.test.mjs
import { outDir, load as loadBuilt } from "./built.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { MintLayout, MINT_SIZE } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";
import { build } from "esbuild";
import bs58 from "bs58";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { hostedMessage, cleanHostedOptions, hostedSettingsSummary, renewsKeeper, atlasReady, ROUTER_GUARDIAN, ROUTER_NOT_YET, ROUTER_NOT_WITH_ATLAS, ROUTER_MIN_SOL, routerThin, routerPoolClosed } from "../netlify/lib/hosted.mjs";
import { hostedKeeperSettings, poolsOf, startHosted } from "../guardian-src/hosted.mjs";
import { routerCases, routerPolicyVersion, selftestRouterFile } from "../guardian-src/selftest.mjs";
import { checkTx, guardPools } from "../keeper-src/txguard.mjs";
import { routerAwayBins, ROUTER_MAX_OFF } from "../keeper-src/router.mjs";
process.env.MORPH_HOSTED_MAX = "1000"; // these tests share one store; the cap has its own (test/hosted-press.test.mjs)

const SOL = "So11111111111111111111111111111111111111112", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", DLMM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const pk = () => Keypair.generate().publicKey.toBase58();
const COIN = pk(), RP = pk(), RP2 = pk();

// ---------------- the signed options ----------------
test("options: routerPools is a list of 1 pool address, only with the Router on, never with the Sniper / DLMM Pro; signed as its own line", () => {
  assert.deepEqual(cleanHostedOptions({ router: true, routerPools: [RP] }), { options: { router: true, routerPools: [RP] }, error: null });
  for (const bad of [[], [RP, RP2], [RP, RP], ["nope"], RP, [1]]) assert.match(cleanHostedOptions({ router: true, routerPools: bad }).error, /routerPools must be 1 to 1 pool addresses/, JSON.stringify(bad));
  assert.equal(cleanHostedOptions({ routerPools: [RP] }).error, "Router pools only come with the Router on");
  assert.equal(cleanHostedOptions({ router: false, routerPools: [RP] }).error, "Router pools only come with the Router on");
  assert.equal(cleanHostedOptions({ router: true, routerPools: [RP], sniper: true }).error, ROUTER_NOT_WITH_ATLAS);
  assert.equal(cleanHostedOptions({ router: true, routerPools: [RP], dlmmPro: RP2 }).error, ROUTER_NOT_WITH_ATLAS);
  const p = { owner: pk(), pool: pk(), at: 1 };
  const plain = hostedMessage("enroll", { ...p, router: true });
  assert.ok(!plain.includes("router pools"), "a request without them signs what it always did");
  assert.ok(plain.includes("Meteora moves in this pool only, money out only to my wallet.\n"));
  const m = hostedMessage("enroll", { ...p, router: true, routerPools: [RP] });
  assert.ok(m.includes("Meteora moves in this pool and the multi-pool router pools below only, money out only to my wallet.\n"), "the first line names the Router pools too");
  assert.ok(m.includes(`multi-pool router pools: ${RP} (my keeper wallet may also make Meteora moves in these pools; money out only to my wallet)\n`));
  assert.deepEqual(hostedSettingsSummary({ router: true, routerPools: [RP] }), { router: true, routerPools: [RP] });
  assert.deepEqual(hostedSettingsSummary({ routerPools: ["bad"] }), {});
});

test("feature flag: the Router is offered only on Guardian 1.4.2+ that reports router (its own self-test passed)", () => {
  assert.equal(ROUTER_GUARDIAN, "1.4.2");
  assert.equal(atlasReady(null).router, false);
  assert.equal(atlasReady({ version: "1.4.1", features: ["router", "sniper"] }).router, false);
  assert.equal(atlasReady({ version: "1.4.2", features: ["sniper", "dlmmPro"] }).router, false);
  assert.equal(atlasReady({ version: "1.4.2", features: ["router"] }).router, true);
  assert.deepEqual(atlasReady({ version: "1.4.2", features: ["router"] }), { sniper: false, dlmmPro: false, router: true });
});

test("renewsKeeper: Router pools on a withdrawn keeper wallet made without them make a new one; with them, the wallet starts again", () => {
  const now = 10_000_000, w = { keeper: pk(), status: "withdrawn", settings: { mix: "sol", router: true } };
  assert.equal(renewsKeeper(w, { router: true, routerPools: [RP] }, now), true);
  assert.equal(renewsKeeper(w, { router: true }, now), false, "the Router box alone keeps the wallet (it only reports there)");
  assert.equal(renewsKeeper({ ...w, settings: { routerPools: [RP] } }, { router: true, routerPools: [RP] }, now), false);
  for (const status of ["running", "ready", "withdrawing", "creating", "failed"]) assert.equal(renewsKeeper({ ...w, status }, { router: true, routerPools: [RP] }, now), false, status);
  assert.equal(renewsKeeper({ ...w, request: { at: now - 1000 } }, { router: true, routerPools: [RP] }, now), false, "a request still waiting");
});

// ---------------- the keeper ----------------
test("keeper: a hosted Router wallet doesn't move into or within the other pool while its price is over 3 bins from the main pool's; self-run unchanged", () => {
  const hosted = { hosted: { routerPools: [RP] } };
  assert.equal(ROUTER_MAX_OFF, 3);
  assert.equal(routerAwayBins(hosted, 100, 103), 0);
  assert.equal(routerAwayBins(hosted, 100, 97), 0);
  assert.equal(routerAwayBins(hosted, 100, 104), 4);
  assert.equal(routerAwayBins(hosted, 120, 100), 20);
  assert.equal(routerAwayBins({ backstopPool: { enabled: true, pool: RP } }, 120, 100), 0, "self-run Backstop: as before");
  assert.equal(routerAwayBins({ hosted: { keeper: pk() } }, 120, 100), 0, "hosted without Router pools: as before");
  // wired before every move into or within the other pool: deploy (also the Fee Ladder's up move), re-centre, Fee Ladder down, first move
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.match(src, /const away = routerAwayBins\(cfg, a2, mainActive\);\n\s*if \(away\) throw Object\.assign\(new Error\(awayLine\(away\)\), \{ routerAway: true \}\);/);
  assert.match(src, /Router: other pool's price is \$\{n\} bins away from the main pool; not moving there this round/);
  assert.match(src, /< cap && !routerAway\(bpPos\.activeBinId, pos\.activeBinId\);/);
  assert.match(src, /if \(plan\.dir === "up"\) \{ if \(!routerAway\(bpPos\.activeBinId, pos\.activeBinId\)\) ladderUp =/);
  assert.match(src, /plan\.dir === "down" && !recentred && .* < cap && !routerAway\(bpPos\.activeBinId, pos\.activeBinId\) && /);
  assert.match(src, /migrate = !cfg\.hosted\?\.routerPools \|\| !routerAway\(/);
  assert.match(src, /bpFails: \(state\.bpFails \|\| 0\) \+ \(e\.routerAway \? 0 : 1\)/, "a price gap isn't a failed try");
});

test("Router pool checks: thin next to the main pool, disabled or not activated yet refuses", async () => {
  assert.equal(routerThin(10, 30), null);
  assert.equal(routerThin(4.9, 1), "holds under 5 SOL");
  assert.equal(routerThin(7, 30), "holds under 25% of the main pool's SOL");
  assert.equal(routerThin(10, NaN), "holds under 25% of the main pool's SOL", "main pool unreadable: refused");
  const slot = async () => 1000;
  assert.equal(await routerPoolClosed({ status: 0, activationType: 0, activationPoint: 0 }, slot), null);
  assert.equal(await routerPoolClosed({ status: 1, activationType: 0, activationPoint: 0 }, slot), "is disabled");
  assert.equal(await routerPoolClosed({ status: 0, activationType: 0, activationPoint: 999 }, slot), null);
  assert.equal(await routerPoolClosed({ status: 0, activationType: 0, activationPoint: 1001 }, slot), "isn't open for trading yet");
  assert.equal(await routerPoolClosed({ status: 0, activationType: 1, activationPoint: Math.floor(Date.now() / 1000) + 3600 }, slot), "isn't open for trading yet");
  assert.equal(await routerPoolClosed({ status: 0, activationType: 1, activationPoint: 5 }, slot), null);
});

test("keeper guard: a hosted keeper takes only its own pool and its wallet's Router pools; self-run keepers unchanged", () => {
  const POOL = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", OTHER = "DJD7PcRvHXgftTFwgWV2mihbAMLsPrgKPNSVnPxKJ8vR";
  assert.deepEqual(guardPools({ pool: POOL, hosted: { keeper: pk() } }, { bpPool: OTHER }), [POOL], "no Router pools: its own pool only");
  assert.deepEqual(guardPools({ pool: POOL, hosted: { routerPools: [OTHER] }, backstopPool: { pool: RP } }, { bpPool: RP2 }), [POOL, OTHER], "nothing from state or other settings");
  assert.deepEqual(guardPools({ pool: POOL, backstopPool: { pool: RP } }, { bpPool: RP2 }), [POOL, RP2, RP], "self-run: as before");
  assert.deepEqual(guardPools({ pool: POOL }, null), [POOL]);
  const K = pk(), cases = Object.fromEntries(routerCases({ keeper: K, owner: pk(), pool: POOL, routerPool: OTHER }).map(([n, , t]) => [n, t]));
  const hosted = { me: K, pools: guardPools({ pool: POOL, hosted: { routerPools: [OTHER] } }) };
  assert.equal(checkTx(cases["Router: open a position in the Router pool (as Morph's deploy builds it)"], hosted), null);
  assert.equal(checkTx(cases["Router: withdraw, claim fees and close a position in the Router pool"], hosted), null);
  assert.match(checkTx(cases["Router: open a position in a pool that isn't on the list"], hosted), /a Meteora pool that isn't this keeper's/);
  assert.match(checkTx(cases["Router: withdraw from a pool that isn't on the list"], hosted), /a Meteora pool that isn't this keeper's/);
  // a hosted keeper made without Router pools refuses the Router pool too
  assert.match(checkTx(cases["Router: open a position in the Router pool (as Morph's deploy builds it)"], { me: K, pools: guardPools({ pool: POOL, hosted: {} }) }), /a Meteora pool that isn't this keeper's/);
  const src = readFileSync(new URL("../keeper-src/entry.mjs", import.meta.url), "utf8");
  assert.match(src, /pools: guardPools\(cfg, state\) \}\);/);
});

test("settings: a keeper wallet made with a Router pool runs it as its Backstop pool; one made without gets exactly what it always had", () => {
  const rec = { owner: pk(), pool: pk(), coin: COIN, keeper: pk(), subOrgId: "s", settings: { mix: "sol", router: true } };
  const o = { site: "https://s", dir: "/g" };
  const before = hostedKeeperSettings(rec, o);
  assert.deepEqual(before.backstopPool, { enabled: false });
  assert.ok(!("routerPools" in before.hosted));
  assert.deepEqual(before.router, { enabled: true });
  assert.deepEqual(hostedKeeperSettings({ ...rec, routerPools: [] }, o), before);
  assert.deepEqual(hostedKeeperSettings({ ...rec, routerPools: ["junk", rec.pool] }, o), before, "junk or its own pool is never a Router pool");
  const s = hostedKeeperSettings({ ...rec, routerPools: [RP] }, o);
  assert.deepEqual(s.backstopPool, { enabled: true, pool: RP });
  assert.deepEqual(s.hosted.routerPools, [RP]);
  assert.deepEqual({ ...s, backstopPool: before.backstopPool, hosted: before.hosted }, before, "nothing else changes");
  // the Router box off: the volume weighting stops; the other pool (and anything in it) stays looked after
  const offS = hostedKeeperSettings({ ...rec, routerPools: [RP], settings: { ...rec.settings, router: false } }, o);
  assert.deepEqual(offS.router, { enabled: false }); assert.deepEqual(offS.backstopPool, { enabled: true, pool: RP });
  assert.deepEqual(poolsOf({ pool: "A", routerPools: [RP] }), ["A", RP]);
  assert.deepEqual(poolsOf({ pool: "A" }), ["A"]);
});

// ---------------- /api/hosted (Netlify blobs and the chain mocked) ----------------
const OUT = outDir("hosted-router-test");
mkdirSync(OUT, { recursive: true });
const GK = Keypair.generate();
// the chain as the site sees it: globalThis.__rtChain = { [address]: { owner, x, y, solRes, rewards } }
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onResolve({ filter: /\/lib\/dlmm\.mjs$/ }, () => ({ path: "dlmm", namespace: "mock" }));
  b.onResolve({ filter: /\/lib\/guardian\.mjs$/ }, () => ({ path: "guardian", namespace: "mock" }));
  b.onLoad({ filter: /^guardian$/, namespace: "mock" }, () => ({ contents: `export const GUARDIAN_PUBKEY = "${GK.publicKey.toBase58()}";`, loader: "js" }));
  b.onLoad({ filter: /^blobs$/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__rtBlobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null,
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
  b.onLoad({ filter: /^dlmm$/, namespace: "mock" }, () => ({ contents: `export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
    export const handle = (fn) => async (req) => { try { return new Response(JSON.stringify(await fn(req))); } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: e instanceof HttpError ? e.status : 502 }); } };
    const b58 = (s) => ({ toBase58: () => s, equals: () => false });
    const chain = () => globalThis.__rtChain || {};
    export const connection = async () => ({ getBalance: async () => 1e9, getSlot: async () => 1000, getAccountInfo: async (p) => { const c = chain()[p.toBase58()]; return c ? { owner: b58(c.owner || "${DLMM_ID}"), data: Buffer.alloc(0) } : null; } });
    export const loadPool = async (a) => { const c = chain()[a]; if (!c) throw new HttpError(404, "not a Meteora DLMM pool");
      return { dlmm: { tokenX: { publicKey: b58(c.x), owner: b58("${TOKEN}"), mint: {}, amount: BigInt(c.x === "${SOL}" ? c.solRes : 0) },
        tokenY: { publicKey: b58(c.y), owner: b58("${TOKEN}"), mint: {}, amount: BigInt(c.y === "${SOL}" ? c.solRes : 0) },
        lbPair: { binStep: c.binStep ?? 100, status: c.status ?? 0, activationType: 0, activationPoint: c.activationPoint ?? 0, rewardInfos: c.rewards ? [{ mint: b58("${pk()}") }] : [] }, getActiveBin: async () => ({ pricePerToken: "0.001" }) } }; };
    export const withPriority = (tx) => tx;`, loader: "js" }));
} };
let fn = null;
async function call(req) {
  if (!fn) {
    await build({ entryPoints: ["netlify/functions/hosted.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/hosted.mjs`, logLevel: "error",
      banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
    fn = (await loadBuilt(`${OUT}/hosted.mjs`)).default;
  }
  const r = await fn(req);
  return { status: r.status, j: await r.json() };
}
const api = (body) => call(new Request("https://x/api/hosted", { method: "POST", body: JSON.stringify(body) }));
const blobs = () => (globalThis.__rtBlobs ||= new Map());
const beat = (version, features = ["router"]) => blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version, features }));
const signedReq = (k, pool, action, extra = {}, at = Date.now()) => {
  const { options } = cleanHostedOptions(extra);
  const msg = hostedMessage(action, { owner: k.publicKey.toBase58(), pool, at, ...options });
  return { action, owner: k.publicKey.toBase58(), pool, at, sig: bs58.encode(ed25519.sign(new TextEncoder().encode(msg), k.secretKey.slice(0, 32))), ...extra };
};
const stored = (owner, pool) => JSON.parse(blobs().get(`hosted/${owner}:${pool}`) || "null");
const pair = (o = {}) => ({ x: COIN, y: SOL, solRes: 10e9, ...o });

test("api enroll: a Router pool is checked on chain (a DLMM pool, the same pair in the same order, no farming, at least 5 SOL) and kept with the signed request", async () => {
  beat(ROUTER_GUARDIAN);
  const POOL = pk();
  globalThis.__rtChain = { [POOL]: pair(), [RP]: pair() };
  const k = Keypair.generate(), owner = k.publicKey.toBase58();
  const r = await api(signedReq(k, POOL, "enroll", { router: true, routerPools: [RP], mix: "sol" }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.deepEqual(stored(owner, POOL).signed.routerPools, [RP]);
  assert.deepEqual(stored(owner, POOL).settings.routerPools, [RP]);
  assert.equal(stored(owner, POOL).settings.router, true);
  const refused = async (chain, said, extra = {}) => {
    globalThis.__rtChain = { [POOL]: pair(), ...chain };
    const kk = Keypair.generate();
    const x = await api(signedReq(kk, POOL, "enroll", { router: true, routerPools: [RP], mix: "sol", ...extra }));
    assert.equal(x.status, 400, `${said}: ${JSON.stringify(x.j)}`); assert.match(x.j.error, said);
    assert.equal(stored(kk.publicKey.toBase58(), POOL), null, "nothing stored");
  };
  await refused({}, /isn't a Meteora DLMM pool/);
  await refused({ [RP]: pair({ owner: TOKEN }) }, /isn't a Meteora DLMM pool/);
  await refused({ [RP]: pair({ x: SOL, y: COIN }) }, /same coin\/SOL pair/);
  await refused({ [RP]: pair({ x: pk() }) }, /same coin\/SOL pair/);
  await refused({ [RP]: pair({ rewards: true }) }, /farming rewards/);
  await refused({ [RP]: pair({ binStep: 25 }) }, /same bin step/);
  await refused({ [RP]: pair({ solRes: ROUTER_MIN_SOL * 1e9 - 1 }) }, /holds under 5 SOL/);
  await refused({ [RP]: pair({ status: 1 }) }, /The Router's other pool is disabled\./);
  await refused({ [RP]: pair({ activationPoint: 1001 }) }, /The Router's other pool isn't open for trading yet\./);
  await refused({ [POOL]: pair({ solRes: 41e9 }), [RP]: pair() }, /holds under 25% of the main pool's SOL/);
  globalThis.__rtChain = { [POOL]: pair() };
  const self = await api(signedReq(Keypair.generate(), POOL, "enroll", { router: true, routerPools: [POOL] }));
  assert.equal(self.status, 400); assert.match(self.j.error, /must be another pool/);
});

test("api: Router pools wait for Guardian 1.4.2 with router reported; never on a resume; never without the Router on", async () => {
  const POOL = pk();
  globalThis.__rtChain = { [POOL]: pair(), [RP]: pair() };
  for (const [v, f] of [["1.4.1", ["router"]], ["1.4.2", ["sniper", "dlmmPro"]], ["1.4.2", []]]) {
    beat(v, f);
    const k = Keypair.generate();
    const r = await api(signedReq(k, POOL, "enroll", { router: true, routerPools: [RP] }));
    assert.equal(r.status, 409, `${v} ${f}`); assert.equal(r.j.error, ROUTER_NOT_YET); assert.equal(stored(k.publicKey.toBase58(), POOL), null);
  }
  beat(ROUTER_GUARDIAN);
  const k = Keypair.generate();
  const res = await api(signedReq(k, POOL, "resume", { router: true, routerPools: [RP] }));
  assert.equal(res.status, 400); assert.match(res.j.error, /set when the keeper wallet is made/);
  const noR = await api({ ...signedReq(k, POOL, "enroll", { router: true, routerPools: [RP] }), router: undefined });
  assert.equal(noR.status, 400); assert.equal(noR.j.error, "Router pools only come with the Router on");
  // an enroll without Router pools is unchanged (no routerPools anywhere)
  const plain = await api(signedReq(k, POOL, "enroll", { router: true, mix: "sol" }));
  assert.equal(plain.status, 200); assert.equal(stored(k.publicKey.toBase58(), POOL).settings.routerPools, undefined); assert.equal(stored(k.publicKey.toBase58(), POOL).signed.routerPools, undefined);
});

test("api: Router pools on a withdrawn keeper made without them make a new keeper wallet (old one kept); one made with them keeps its wallet", async () => {
  beat(ROUTER_GUARDIAN);
  const mk = (settings) => {
    const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk(), kw = pk();
    const rec = { owner, pool, mintX: COIN, mintY: SOL, status: "withdrawn", keeper: kw, subOrgId: "00000000-0000-0000-0000-000000000000", createdAt: 5, updatedAt: 6, guardianAt: Date.now() - 1000,
      note: "", request: null, settings, signed: { action: "withdraw", owner, pool, at: Date.now() - 2000, sig: "x" } };
    blobs().set(`hosted/${owner}:${pool}`, JSON.stringify(rec));
    globalThis.__rtChain = { [pool]: pair(), [RP]: pair() };
    return { k, owner, pool, kw, rec };
  };
  const a = mk({ mix: "sol", router: true });
  const r = await api(signedReq(a.k, a.pool, "enroll", { router: true, routerPools: [RP], mix: "sol" }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = stored(a.owner, a.pool);
  assert.equal(s.status, "creating"); assert.equal(s.keeper, undefined); assert.deepEqual(s.old, [a.rec]); assert.deepEqual(s.settings.routerPools, [RP]);
  // the same checks as a first enroll: a thin pool keeps the old wallet as it was
  const t = mk({ mix: "sol" }), before = blobs().get(`hosted/${t.owner}:${t.pool}`);
  globalThis.__rtChain[RP] = pair({ solRes: 1e9 });
  const r2 = await api(signedReq(t.k, t.pool, "enroll", { router: true, routerPools: [RP] }));
  assert.equal(r2.status, 400); assert.equal(blobs().get(`hosted/${t.owner}:${t.pool}`), before);
  // made with them: a normal enroll on an existing wallet (nothing replaced)
  const b = mk({ mix: "sol", router: true, routerPools: [RP] }), before2 = blobs().get(`hosted/${b.owner}:${b.pool}`);
  assert.equal((await api(signedReq(b.k, b.pool, "enroll", { router: true, routerPools: [RP] }))).status, 200);
  assert.equal(blobs().get(`hosted/${b.owner}:${b.pool}`), before2);
});

test("api find: offers the deepest (first in the TVL-sorted list) other pool of the same pair that passes the checks, only once the Router is open", async (t) => {
  const POOL = pk(), THIN = pk(), BUSY = pk(), FLIP = pk(), OK2 = pk();
  const STEP = pk();
  globalThis.__rtChain = { [POOL]: pair(), [THIN]: pair({ solRes: 1e9 }), [BUSY]: pair(), [FLIP]: pair({ x: SOL, y: COIN }), [OK2]: pair(), [STEP]: pair({ binStep: 20 }) };
  const row = (address, vol, x = COIN, y = SOL) => ({ address, name: "X-SOL", tvl: 1000, volume: { "24h": vol }, token_x: { address: x }, token_y: { address: y } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => String(u).includes("/pools?query=")
    ? new Response(JSON.stringify({ data: [row(POOL, 10), row(THIN, 999), row(FLIP, 500, SOL, COIN), row(OK2, 50), row(STEP, 700), row(BUSY, 100)] }))
    : new Response("null");
  t.after(() => { globalThis.fetch = realFetch; });
  beat(ROUTER_GUARDIAN);
  const r = await call(new Request(`https://x/api/hosted?find=${COIN}`));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  assert.equal(r.j.pool, POOL); assert.equal(r.j.atlas.router, true);
  assert.deepEqual(r.j.routerPools, [OK2], "the thin one and the flipped pair are skipped; 24h volume doesn't count (BUSY and STEP trade more)");
  beat("1.4.1");
  assert.deepEqual((await call(new Request(`https://x/api/hosted?find=${COIN}`))).j.routerPools, []);
});

// ---------------- Morph Guardian: checked again on chain before the wallet is made ----------------
const prog = dlmmPkg.createProgram(new Connection("http://127.0.0.1:1"));
const lbData = async ({ x, y, resX, resY, binStep = 100, status = 0, activationPoint = 0 }) => {
  const c = prog.coder.accounts, lb = c.decode("lbPair", Buffer.concat([c.accountDiscriminator("lbPair"), Buffer.alloc(c.size("lbPair") - 8)]));
  Object.assign(lb, { tokenXMint: new PublicKey(x), tokenYMint: new PublicKey(y), reserveX: new PublicKey(resX), reserveY: new PublicKey(resY), binStep, status, activationPoint: new BN(activationPoint) });
  return c.encode("lbPair", lb);
};
const mintData = () => { const b = Buffer.alloc(MINT_SIZE); MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1000n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, b); return b; };

async function guardianTick(t, { signed, rec = null, chain, positions = {}, router = true }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "router-g-")), site = "https://site.test";
  mkdirSync(join(dir, "hosted"));
  writeFileSync(join(dir, "turnkey-key.json"), JSON.stringify({ publicKey: "02" + randomBytes(32).toString("hex"), privateKey: randomBytes(32).toString("hex") }));
  if (router) writeFileSync(selftestRouterFile(dir), JSON.stringify({ pass: true, policyVersion: routerPolicyVersion() }));
  if (rec) writeFileSync(join(dir, "hosted", `${rec.owner}_${rec.pool}.json`), JSON.stringify(rec));
  const posts = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === `${site}/api/hosted?guardian=1`) return new Response(JSON.stringify({ keepers: [{ owner: signed.owner, pool: signed.pool, status: "creating", keeper: null, signed }] }));
    if (u === `${site}/api/hosted` && init.method === "POST") { posts.push(JSON.parse(init.body).update); return new Response("{}"); }
    if (u.startsWith(`${site}/api/positions?`)) return new Response(JSON.stringify({ positions: positions[new URL(u).searchParams.get("pool")] || [] }));
    throw new Error(`unexpected fetch ${u}`);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const conn = {
    getBalance: async () => 0, getMultipleAccountsInfo: async (keys) => keys.map(() => null),
    getAccountInfo: async (p) => chain.accounts[p.toBase58()] || null, getSlot: async () => 1000,
    getTokenAccountBalance: async (p) => ({ value: { amount: String(chain.balances[p.toBase58()] ?? 0) } }),
  };
  startHosted({ dir, cfg: { site, turnkeyOrgId: "test-org" }, me: Keypair.generate(), conn, say: () => {} });
  for (let i = 0; i < 20000 && !posts.length; i++) await new Promise((r) => setImmediate(r));
  const journal = existsSync(join(dir, "hosted", "journal.jsonl")) ? readFileSync(join(dir, "hosted", "journal.jsonl"), "utf8") : "";
  return { posts, journal, files: readdirSync(join(dir, "hosted")) };
}
async function world({ rpX = COIN, rpY = SOL, rpSol = 10e9, rpOwner = DLMM_ID, rpBinStep = 100, mainSol = 20e9, rpStatus = 0, rpActivation = 0 } = {}) {
  const POOL = pk(), resX = pk(), resY = pk(), rresX = pk(), rresY = pk();
  const accounts = {
    [POOL]: { owner: new PublicKey(DLMM_ID), data: await lbData({ x: COIN, y: SOL, resX, resY }) },
    [RP]: { owner: new PublicKey(rpOwner), data: await lbData({ x: rpX, y: rpY, resX: rresX, resY: rresY, binStep: rpBinStep, status: rpStatus, activationPoint: rpActivation }) },
    [COIN]: { owner: new PublicKey(TOKEN), data: mintData(), lamports: 1e6, executable: false },
  };
  return { POOL, chain: { accounts, balances: { [rresY]: rpSol, [rresX]: rpSol, [resY]: mainSol } } };
}

test("guardian: Router pools are checked on chain again before any wallet is made; a mismatch, a thin pool or no Router self-test refuses", async (t) => {
  const go = async (t2, w, said, opts = {}) => {
    const k = Keypair.generate();
    const signed = signedReq(k, w.POOL, "enroll", { router: true, routerPools: [RP], mix: "sol" });
    const r = await guardianTick(t2, { signed, chain: w.chain, ...opts });
    assert.equal(r.posts.length, 1); assert.equal(r.posts[0].status, "failed");
    assert.match(r.posts[0].note, said);
    assert.ok(!r.journal.includes('"step":"create"'), "refused before the wallet is made");
    return r;
  };
  await t.test("the same pair, other order", async (t2) => go(t2, await world({ rpX: SOL, rpY: COIN }), /isn't the same coin\/SOL pair/));
  await t.test("another coin", async (t2) => go(t2, await world({ rpX: pk() }), /isn't the same coin\/SOL pair/));
  await t.test("not a DLMM pool", async (t2) => go(t2, await world({ rpOwner: TOKEN }), /isn't a Meteora DLMM pool/));
  await t.test("another bin step", async (t2) => go(t2, await world({ rpBinStep: 80 }), /same bin step as the main pool/));
  await t.test("thin", async (t2) => go(t2, await world({ rpSol: ROUTER_MIN_SOL * 1e9 - 1 }), /holds under 5 SOL/));
  await t.test("thin next to the main pool", async (t2) => go(t2, await world({ mainSol: 41e9 }), /holds under 25% of the main pool's SOL/));
  await t.test("disabled", async (t2) => go(t2, await world({ rpStatus: 1 }), /the Router's other pool is disabled/));
  await t.test("not activated yet", async (t2) => go(t2, await world({ rpActivation: 1001 }), /the Router's other pool isn't open for trading yet/));
  await t.test("no Router self-test here", async (t2) => go(t2, await world(), /isn't open for hosted keepers yet/, { router: false }));
  // all good: the checks pass and it goes on to make the wallet (Turnkey isn't reachable in the test, so that fails later)
  await t.test("all good", async (t2) => {
    const w = await world(), k = Keypair.generate();
    const r = await guardianTick(t2, { signed: signedReq(k, w.POOL, "enroll", { router: true, routerPools: [RP], mix: "sol" }), chain: w.chain });
    assert.ok(r.journal.includes('"step":"create"'), JSON.stringify(r.posts));
  });
});

test("guardian: a new keeper wallet is refused while the old one holds a position in its Router pool", async (t) => {
  const w = await world(), k = Keypair.generate(), owner = k.publicKey.toBase58();
  const rec = { owner, pool: w.POOL, keeper: pk(), subOrgId: "00000000-0000-0000-0000-000000000000", coin: COIN, coinProgram: TOKEN, mintX: COIN, mintY: SOL,
    createdAt: 5, stopped: true, withdrawn: true, wFailAt: 0, handled: Date.now() - 60_000, routerPools: [RP], settings: { mix: "sol", router: true } };
  const r = await guardianTick(t, { signed: signedReq(k, w.POOL, "enroll", { sniper: true, mix: "sol" }), rec, chain: w.chain, positions: { [RP]: [{ position: "p" }] } });
  assert.equal(r.posts.length, 1); assert.equal(r.posts[0].status, "failed"); assert.equal(r.posts[0].keeper, rec.keeper);
  assert.match(r.posts[0].note, /still holds 1 pool position\./);
  assert.deepEqual(r.files.filter((f) => f.endsWith(".json") && f.startsWith(owner)), [`${owner}_${w.POOL}.json`], "nothing renamed");
});

test("/run and docs: the Router box says not yet until Guardian can take it; the other pool goes with a new keeper wallet only", () => {
  const run = readFileSync(new URL("../site/run.ts", import.meta.url), "utf8");
  assert.match(run, /const ROUTER_NOT_YET_NOTE = "Hosted keepers: not yet\./);
  assert.match(run, /routerCheckbox\("h-router", `<span id="h-router-note">\$\{esc\(ROUTER_NOT_YET_NOTE\)\}<\/span>`\)/);
  assert.match(run, /const routerPoolsFor = \(pool: string\) => \(atlas\.router && !!routerBox\(\)\?\.checked && found\?\.pool === pool && Array\.isArray\(found\.routerPools\) \? found\.routerPools : \[\]\);/);
  assert.match(run, /if \(out\.router === true && rp\.length\) out\.routerPools = rp;/);
  // only inside the enroll branch
  const i = run.indexOf("if (action === \"enroll\") {"), j = run.indexOf("out.routerPools = rp"), e = run.indexOf("// the SOL-only wall needs SOL: also with");
  assert.ok(i > 0 && i < j && j < e);
  const docs = readFileSync(new URL("../site/docs.html", import.meta.url), "utf8");
  assert.match(docs, /Hosted keepers \(Run it here\):<\/b> a keeper wallet's Turnkey policy names every pool it may use/);
  assert.match(docs, /same coin\/SOL pair and bin step that is open for trading, with at least 5 SOL in it and at least a quarter of the main pool's SOL, at most 1 pool/);
  assert.match(docs, /the other pool can be thinner than the main pool, so its price is easier to push; the keeper won't move into or within it while its price is more than 3 bins away from the main pool's/);
});
