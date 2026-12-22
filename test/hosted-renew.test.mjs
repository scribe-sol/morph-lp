// A new keeper wallet for a pool that already has one (netlify/lib/hosted.mjs renewsKeeper, functions/hosted.mjs enroll,
// guardian-src/hosted.mjs canArchive): only for a keeper stopped with everything sent back, only when the request asks
// for the Sniper or DLMM Pro, the old record kept in `old` (listed, never run), and a guardian that knows to archive.
// Run: node --test test/hosted-renew.test.mjs
import { outDir, load as loadBuilt } from "./built.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, mkdtempSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { build } from "esbuild";
import bs58 from "bs58";
import { hostedMessage, guardianMessage, cleanHostedOptions, renewsKeeper, SIGN_WINDOW_MS, NEW_WALLET_GUARDIAN, NEW_WALLET_NOT_YET, SNIPER_NEEDS_NEW_WALLET, ROUTER_GUARDIAN, versionAtLeast } from "../netlify/lib/hosted.mjs";
import { canArchive, prepareArchive, startHosted } from "../guardian-src/hosted.mjs";
import { Connection } from "@solana/web3.js";
import BN from "bn.js";
import { proClient } from "../netlify/lib/dlmmpro.mjs";

const SOL = "So11111111111111111111111111111111111111112", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const DLMM_PRO = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n", PRO = "5yST1i8ay8fBuYAMtEDNxTEXAUTE7sYE3nbh3Kzo3LJJ";
const pk = () => Keypair.generate().publicKey.toBase58();
const COIN = pk();
process.env.MORPH_HOSTED_MAX = "1000"; // these tests share one store; the cap has its own (test/hosted-press.test.mjs)
const GK = Keypair.generate(); // stands in for Morph Guardian's key in the bundled API (lib/guardian.mjs mocked)

test("renewsKeeper: only a withdrawn keeper with no request waiting, and only for the Sniper (wallet without it) or DLMM Pro", () => {
  const now = 10_000_000;
  const w = { keeper: pk(), status: "withdrawn", settings: { mix: "sol" } };
  assert.equal(renewsKeeper(w, { sniper: true }, now), true);
  assert.equal(renewsKeeper(w, { dlmmPro: PRO }, now), true);
  for (const status of ["creating", "ready", "running", "withdrawing", "failed"]) assert.equal(renewsKeeper({ ...w, status }, { sniper: true, dlmmPro: PRO }, now), false, status);
  assert.equal(renewsKeeper({ ...w, keeper: null }, { sniper: true }, now), false);
  assert.equal(renewsKeeper(null, { sniper: true }, now), false);
  // nothing the old wallet can't do: the old wallet is kept (normal enroll)
  for (const o of [{}, { sniper: false }, { mix: "both" }, { solBelow: true }]) assert.equal(renewsKeeper(w, o, now), false, JSON.stringify(o));
  assert.equal(renewsKeeper({ ...w, settings: { sniperWallet: true } }, { sniper: true }, now), false, "a Sniper wallet just starts again");
  // a request still waiting (e.g. a resume the guardian may be taking): no
  assert.equal(renewsKeeper({ ...w, request: { action: "resume", at: now - 60_000 } }, { sniper: true }, now), false);
  assert.equal(renewsKeeper({ ...w, request: { action: "resume", at: now - SIGN_WINDOW_MS * 3 - 1 } }, { sniper: true }, now), true, "one too old for the guardian to act on");
});

test("guardian canArchive: stopped, not running, last withdraw finished, enroll signed after it; never otherwise", () => {
  const rec = { keeper: pk(), stopped: true, withdrawn: true, wFailAt: 0, handled: 1000 };
  assert.equal(canArchive(rec, 1001, false), true);
  assert.equal(canArchive({ ...rec, withdrawn: undefined }, 1001, false), true, "a record from before the flag, withdraw done");
  assert.equal(canArchive(rec, 1001, true), false, "running");
  assert.equal(canArchive({ ...rec, stopped: false }, 1001, false), false, "not stopped");
  assert.equal(canArchive({ ...rec, withdrawn: false }, 1001, false), false, "withdraw started / expired / failed");
  assert.equal(canArchive({ ...rec, wFailAt: 999 }, 1001, false), false, "withdraw failed");
  assert.equal(canArchive({ ...rec, broken: true }, 1001, false), false);
  assert.equal(canArchive(rec, 1000, false), false, "enroll not newer than the withdraw");
  assert.equal(canArchive(null, 1001, false), false);
});

test("guardian: archived record is renamed out of the way (never loaded, run or signed for); withdraw state kept in rec.withdrawn", () => {
  const src = readFileSync(new URL("../guardian-src/hosted.mjs", import.meta.url), "utf8");
  // only <owner>_<pool>.json is ever loaded; the archive gets another name
  assert.match(src, /const recFile = \(owner, pool\) => join\(HDIR, `\$\{owner\}_\$\{pool\}\.json`\);/);
  assert.match(src, /renameSync\(recFile\(rec\.owner, rec\.pool\), join\(HDIR, `\$\{rec\.owner\}_\$\{rec\.pool\}\.old-\$\{Number\(rec\.createdAt\) \|\| Date\.now\(\)\}\.json`\)\);/);
  assert.match(src, /if \(k\.status === "creating" && !k\.keeper && rec\.stopped === true\) \{/);
  assert.match(src, /if \(!canArchive\(rec, eAt, kids\.has\(rec\.keeper\)\)\) \{ await back\(/);
  // the chain is read and the new wallet's checks run before the record is renamed
  assert.ok(src.indexOf("const why = await prepareArchive(rec, {") < src.indexOf("renameSync(recFile(rec.owner, rec.pool)"));
  assert.match(src, /handled: wAt, wFailAt: 0, wTries: 0, withdrawn: true/);
  assert.equal((src.match(/stopped: true, withdrawn: false/g) || []).length, 2, "withdraw start and an expired withdraw");
  assert.match(src, /stopped: false, withdrawn: false, handled: rAt/);
  const g = readFileSync(new URL("../guardian-src/guardian.mjs", import.meta.url), "utf8").match(/const VERSION = "([^"]+)";/)[1];
  assert.ok(versionAtLeast(g, NEW_WALLET_GUARDIAN), "the site waits for this guardian version");
  assert.ok(versionAtLeast(g, ROUTER_GUARDIAN), "the site's Router gate waits for this guardian version");
  assert.equal(g, "1.6.0", "unfunded keepers stay ready (shown in its log and on the site's heartbeat)");
});

// ---------------- /api/hosted (Netlify blobs and the chain mocked) ----------------
const OUT = outDir("hosted-renew-test");
mkdirSync(OUT, { recursive: true });
// an open DLMM Pro pool account (no extensions, adding on), so the enroll access check lets it through
const proCoder = proClient(new Connection("http://127.0.0.1:1")).program.coder.accounts;
const PRO_DATA = Buffer.concat([proCoder.accountDiscriminator("pool"), Buffer.alloc(proCoder.size("pool") - 8)]).toString("base64");
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onResolve({ filter: /\/lib\/dlmm\.mjs$/ }, () => ({ path: "dlmm", namespace: "mock" }));
  b.onResolve({ filter: /\/lib\/guardian\.mjs$/ }, () => ({ path: "guardian", namespace: "mock" }));
  b.onLoad({ filter: /^guardian$/, namespace: "mock" }, () => ({ contents: `export const GUARDIAN_PUBKEY = "${GK.publicKey.toBase58()}";`, loader: "js" }));
  b.onLoad({ filter: /^blobs$/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__rwBlobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null,
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
  b.onLoad({ filter: /^dlmm$/, namespace: "mock" }, () => ({ contents: `export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
    export const handle = (fn) => async (req) => { try { return new Response(JSON.stringify(await fn(req))); } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: e instanceof HttpError ? e.status : 502 }); } };
    const b58 = (s) => ({ toBase58: () => s });
    export const connection = async () => ({ getBalance: async () => 1e9, getAccountInfo: async (p) => (p.toBase58() === "${PRO}" ? { owner: b58("${DLMM_PRO}"), data: globalThis.__rwPro || Buffer.from("${PRO_DATA}", "base64") }
      : p.toBase58() === "SysvarC1ock11111111111111111111111111111111" ? globalThis.__rwClock || null : null) });
    export const loadPool = async () => ({ dlmm: { tokenX: { publicKey: b58("${COIN}"), owner: b58("${TOKEN}"), mint: {} }, tokenY: { publicKey: b58("${SOL}"), owner: b58("${TOKEN}"), mint: {} } } });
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
const get = (q) => call(new Request(`https://x/api/hosted?${q}`));
const blobs = () => (globalThis.__rwBlobs ||= new Map());
const beat = (version) => blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version, features: ["sniper", "dlmmPro"] }));
const signedReq = (k, pool, action, extra = {}, at = Date.now()) => {
  const { options } = cleanHostedOptions(extra);
  const msg = hostedMessage(action, { owner: k.publicKey.toBase58(), pool, at, ...options });
  return { action, owner: k.publicKey.toBase58(), pool, at, sig: bs58.encode(ed25519.sign(new TextEncoder().encode(msg), k.secretKey.slice(0, 32))), ...extra };
};
const raw = (owner, pool) => blobs().get(`hosted/${owner}:${pool}`);
const stored = (owner, pool) => JSON.parse(raw(owner, pool));
function keeper(status, settings = { mix: "sol", solBelow: true }) {
  const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk(), kw = pk();
  const rec = { owner, pool, mintX: COIN, mintY: SOL, status, keeper: kw, subOrgId: "00000000-0000-0000-0000-000000000000", createdAt: 5, updatedAt: 6, guardianAt: Date.now() - 1000,
    note: "", request: null, settings, signed: { action: "withdraw", owner, pool, at: Date.now() - 2000, sig: "x" } };
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify(rec));
  return { k, owner, pool, kw, rec };
}

test("api: Start with the Sniper on a withdrawn keeper makes a new keeper wallet; the old record is kept whole and listed, never on the guardian's list as its own keeper", async () => {
  beat(NEW_WALLET_GUARDIAN);
  const { k, owner, pool, kw, rec } = keeper("withdrawn");
  const r = await api(signedReq(k, pool, "enroll", { sniper: true, mix: "sol" }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = stored(owner, pool);
  assert.equal(s.status, "creating"); assert.equal(s.keeper, undefined); assert.equal(s.subOrgId, undefined);
  assert.equal(s.signed.action, "enroll"); assert.equal(s.signed.sniper, true);
  assert.deepEqual(s.old, [rec], "the old record, whole");
  assert.equal(s.guardianAt, rec.guardianAt, "an old guardian update can't be replayed onto the new record");
  // what the new wallet runs comes from this request only (not the old wallet's SOL-only wall)
  assert.equal(s.settings.sniperWallet, true); assert.equal(s.settings.solBelow, undefined);
  assert.deepEqual(r.j.keeper.old, [{ keeper: kw, createdAt: 5, updatedAt: 6, status: "withdrawn" }]);
  // /run lists it read-only; the guardian sees one record for the pool, the new one (no keeper yet: it makes one)
  const mine = await get(`owner=${owner}`);
  assert.equal(mine.j.keepers.length, 1); assert.equal(mine.j.keepers[0].old[0].keeper, kw);
  const g = (await get("guardian=1")).j.keepers.filter((x) => x.owner === owner);
  assert.equal(g.length, 1); assert.equal(g[0].keeper, null); assert.equal(g[0].status, "creating");
  // the guardian's report for the new wallet is taken; then a later renewal keeps both old ones
  const at = Date.now();
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify({ ...stored(owner, pool), status: "withdrawn", keeper: pk(), request: null, signed: { ...s.signed, at: at + 1 } }));
  const r2 = await api(signedReq(k, pool, "enroll", { dlmmPro: PRO }, at + 2));
  assert.equal(r2.status, 200, JSON.stringify(r2.j));
  assert.equal(stored(owner, pool).old.length, 2); assert.equal(stored(owner, pool).old[0].keeper, kw);
  assert.equal(stored(owner, pool).settings.dlmmPro, PRO);
});

test("api: running, withdrawing, creating, ready or failed keepers are never replaced; a withdrawn one without Sniper / DLMM Pro asked keeps its wallet", async () => {
  beat(NEW_WALLET_GUARDIAN);
  for (const status of ["running", "withdrawing", "creating", "ready", "failed"]) {
    const { k, owner, pool } = keeper(status, { mix: "sol" });
    const before = raw(owner, pool);
    for (const extra of [{ sniper: true }, { dlmmPro: PRO }]) {
      const r = await api(signedReq(k, pool, "enroll", extra));
      assert.equal(r.status, 200, `${status} ${JSON.stringify(r.j)}`);
      assert.equal(raw(owner, pool), before, `${status}: nothing changed`);
    }
  }
  const { k, owner, pool } = keeper("withdrawn", { mix: "sol" });
  const before = raw(owner, pool);
  const r = await api(signedReq(k, pool, "enroll", { mix: "sol" }));
  assert.equal(r.status, 200); assert.equal(raw(owner, pool), before);
  // a resume asking for the Sniper says how to get it
  const r3 = await api(signedReq(k, pool, "resume", { sniper: true }));
  assert.equal(r3.status, 400); assert.equal(r3.j.error, SNIPER_NEEDS_NEW_WALLET); assert.match(r3.j.error, /Withdraw, then press Start with the Sniper ticked: you get a new keeper wallet\./);
});

test("api: a guardian that can't archive yet, an old enroll replayed, or a request still waiting: refused or unchanged", async () => {
  beat("1.4.0");
  let { k, owner, pool } = keeper("withdrawn", { mix: "sol" });
  let before = raw(owner, pool);
  const r = await api(signedReq(k, pool, "enroll", { sniper: true }));
  assert.equal(r.status, 409); assert.equal(r.j.error, NEW_WALLET_NOT_YET); assert.equal(raw(owner, pool), before);
  beat(NEW_WALLET_GUARDIAN);
  // signed before the withdraw (e.g. the first enroll, posted again): the replay check refuses it
  const old = signedReq(k, pool, "enroll", { sniper: true }, stored(owner, pool).signed.at - 1);
  assert.equal((await api(old)).status, 409); assert.equal(raw(owner, pool), before);
  // a resume still waiting
  ({ k, owner, pool } = keeper("withdrawn", { mix: "sol" }));
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify({ ...stored(owner, pool), request: { action: "resume", at: Date.now() - 1000 } }));
  before = raw(owner, pool);
  assert.equal((await api(signedReq(k, pool, "enroll", { sniper: true }))).status, 200); assert.equal(raw(owner, pool), before);
});

test("api: a first enroll is unchanged (no old list, nothing carried)", async () => {
  beat(NEW_WALLET_GUARDIAN);
  const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk();
  const r = await api(signedReq(k, pool, "enroll", { mix: "sol" }));
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = stored(owner, pool);
  assert.deepEqual(Object.keys(s).sort(), ["createdAt", "mintX", "mintY", "owner", "pool", "request", "settings", "signed", "status", "updatedAt"]);
  assert.deepEqual(r.j.keeper.old, []);
});

test("/run: Start again with the Sniper / DLMM Pro ticked asks for a new keeper wallet; earlier keeper wallets are listed read-only", () => {
  const src = readFileSync(new URL("../site/run.ts", import.meta.url), "utf8");
  assert.match(src, /const renewing = \(pool: string\) => renewsKeeper\(keepers\.find\(\(x\) => x\.pool === pool\), \{ sniper: atlas\.sniper && !!sniperBox\(\)\?\.checked, dlmmPro: atlas\.dlmmPro && !!proBox\(\)\?\.checked, routerPools: routerPoolsFor\(pool\) \}\);/);
  assert.match(src, /if \(kind === "resume" && renewing\(pool\)\) \{\n    if \(!confirm\(RENEW_CONFIRM\)\) return;/);
  // the main Start button asks the same before a new keeper wallet is made
  assert.match(src, /async function enroll\(\) \{[^]*?if \(renewing\(pool\) && !confirm\(RENEW_CONFIRM\)\) return;\n  if \(btn\) btn\.disabled = true;/);
  assert.match(src, /Router, SOL-only wall, volatility shape and genome settings don't carry over/);
  // a new keeper wallet's Router / SOL-only wall are compared with "off", not with the old wallet's settings
  assert.match(src, /if \(want !== \(!fresh && routerOf\(pool\)\)\) out\.router = want;/);
  assert.match(src, /if \(want !== \(!fresh && wallOf\(pool\)\)\) out\.solBelow = want;/);
  assert.match(src, /const j = await sign\("enroll", pool\); watchSetup\(pool, j\?\.keeper, j\?\.note, old\);/, "the old keeper wallet goes along, so the wait is for the new one");
  assert.match(src, /Earlier keeper wallet <a href="https:\/\/solscan\.io\/account\/\$\{esc\(o\.keeper\)\}"/);
  assert.match(src, /<a href="\/me\?wallet=\$\{esc\(o\.keeper\)\}">positions<\/a>/);
});

test("api: enroll with a DLMM Pro pool that isn't open yet is taken with a note; switched off is refused; a clock read that fails says try again", async () => {
  const sdk = (await import("../netlify/lib/dlmmpro-sdk.cjs")).default;
  // a pool with the ActivationAccess extension: open slot + TimeBased add point at 1_800_003_600 (2027-01-15 09:00 UTC)
  const timed = sdk.timeBasedActivationParameters({ swapPoint: new BN(1_800_003_600), addLiquidityPoint: new BN(1_800_003_600), removeLiquidityPoint: new BN(1_800_003_600) });
  const gated = async (poolStatus = 0) => {
    const o = proCoder.decode("pool", Buffer.from(PRO_DATA, "base64"));
    Object.assign(o, { poolStatus, activationType: 1, extensions: 1 << sdk.PoolExtension.ActivationAccess });
    const acts = [sdk.openActivationParameters(), timed].map((a) => Buffer.from([a.activationMode, ...a.data]));
    return Buffer.concat([await proCoder.encode("pool", o), Buffer.alloc(96), ...acts]);
  };
  const clock = Buffer.alloc(40); clock.writeBigInt64LE(1_800_000_000n, 32);
  const k = Keypair.generate(), pool = pk();
  try {
    globalThis.__rwPro = await gated(); globalThis.__rwClock = { data: clock };
    const r = await api(signedReq(k, pool, "enroll", { dlmmPro: PRO, mix: "sol" }));
    assert.equal(r.status, 200, JSON.stringify(r.j));
    assert.equal(r.j.note, "That DLMM Pro pool isn't open for new liquidity yet (opens 2027-01-15 09:00 UTC); your keeper can open there once it is.");
    assert.equal(stored(k.publicKey.toBase58(), pool).settings.dlmmPro, PRO);
    globalThis.__rwPro = await gated(1 << sdk.PoolStatus.AddLiquidity);
    const off = await api(signedReq(Keypair.generate(), pk(), "enroll", { dlmmPro: PRO, mix: "sol" }));
    assert.equal(off.status, 400); assert.match(off.j.error, /switched off/);
    globalThis.__rwPro = await gated(); globalThis.__rwClock = null;
    const t = await api(signedReq(Keypair.generate(), pk(), "enroll", { dlmmPro: PRO, mix: "sol" }));
    assert.equal(t.status, 503); assert.match(t.j.error, /Couldn't read the network clock just now/); assert.doesNotMatch(t.j.error, /Check the address/);
    // an open pool: no note
    globalThis.__rwPro = null;
    assert.equal((await api(signedReq(Keypair.generate(), pk(), "enroll", { dlmmPro: PRO, mix: "sol" }))).j.note, undefined);
  } finally { globalThis.__rwPro = null; globalThis.__rwClock = null; }
});

// ---------------- refusals: the old keeper wallet is handed back intact ----------------
test("guardian prepareArchive: refused while the old keeper wallet holds SOL, a token account, positions, orders or DLMM Pro positions; checks run last", async () => {
  const io = (o = {}) => {
    const seen = [];
    const f = (name, v) => async () => { seen.push(name); if (v instanceof Error) throw v; return v; };
    return { seen, io: { balance: f("balance", o.balance ?? 0), tokenAccount: f("tokenAccount", o.tokenAccount ?? false), positions: f("positions", o.positions ?? []),
      orders: f("orders", o.orders ?? []), pro: f("pro", o.pro ?? []), checks: f("checks", o.checks ?? undefined) } };
  };
  const lo = { limitOrders: true, dlmmPro: true };
  let x = io(); assert.equal(await prepareArchive(lo, x.io), null); assert.deepEqual(x.seen, ["balance", "tokenAccount", "positions", "orders", "pro", "checks"]);
  x = io(); assert.equal(await prepareArchive({}, x.io), null); assert.deepEqual(x.seen, ["balance", "tokenAccount", "positions", "checks"], "orders / DLMM Pro read only on wallets made with them");
  assert.equal(await prepareArchive(lo, io({ balance: 5000 }).io), null, "5000 lamports counts as empty, as the withdrawal's final check");
  const cases = [[{ balance: 12_345_000 }, "0.012345 SOL"], [{ balance: 5001 }, "0.000005001 SOL"], [{ tokenAccount: true }, "a token account"],
    [{ positions: [{}] }, "1 pool position."], [{ positions: [{}, {}] }, "2 pool positions"], [{ orders: [{ id: "o" }] }, "1 limit order"], [{ pro: [{ id: "p" }, { id: "q" }] }, "2 DLMM Pro positions"]];
  for (const [o, said] of cases) {
    x = io(o);
    const why = await prepareArchive(lo, x.io);
    assert.ok(why?.startsWith("No new keeper wallet was made: the old one still holds ") && why.includes(said) && why.endsWith("Withdraw again first."), `${JSON.stringify(o)}: ${why}`);
    assert.ok(!x.seen.includes("checks"));
  }
  assert.match(await prepareArchive(lo, io({ balance: 1e9, orders: [{}], pro: [{}] }).io), /holds 1 SOL, 1 limit order, 1 DLMM Pro position\./);
  // a wallet that gets the coin's pump.fun creator fees is never put aside: they can't be moved to a new one
  assert.match(await prepareArchive(lo, { ...io().io, fees: async () => true }), /creator fees, and that can't be moved/); assert.equal(await prepareArchive(lo, { ...io().io, fees: async () => false }), null);
  // a read that fails, or a check the new wallet would fail: refused too
  assert.equal(await prepareArchive(lo, io({ positions: new Error("couldn't read the keeper's positions (502)") }).io), "No new keeper wallet was made: couldn't read the keeper's positions (502)");
  assert.equal(await prepareArchive(lo, io({ checks: new Error("this pool doesn't take limit orders, so the Sniper can't run on it") }).io), "No new keeper wallet was made: this pool doesn't take limit orders, so the Sniper can't run on it");
});

const gUpdate = (up) => { const u = { ...up, at: up.at ?? Date.now() }; return { update: u, gsig: bs58.encode(ed25519.sign(new TextEncoder().encode(guardianMessage(u)), GK.secretKey.slice(0, 32))) }; };

test("api: the guardian hands the old keeper wallet back (refused archive): the old record comes back whole, not left in old; a new wallet's report doesn't", async () => {
  beat(NEW_WALLET_GUARDIAN);
  const { k, owner, pool, kw, rec } = keeper("withdrawn");
  assert.equal((await api(signedReq(k, pool, "enroll", { sniper: true, mix: "sol" }))).status, 200);
  const enrolled = stored(owner, pool);
  const note = "No new keeper wallet was made: the old one still holds 0.5 SOL. Withdraw again first.";
  const up = gUpdate({ owner, pool, status: "failed", keeper: kw, note });
  const r = await api(up);
  assert.equal(r.status, 200, JSON.stringify(r.j));
  const s = stored(owner, pool);
  const { signed: _s, request: _r, status: _st, note: _n, guardianAt: _g, updatedAt: _u, ...restOld } = rec;
  const { signed: _s2, request: _r2, status: _st2, note: _n2, guardianAt: _g2, updatedAt: _u2, ...restNow } = s;
  assert.deepEqual(restNow, restOld, "keeper, subOrgId, settings, createdAt... of the old record");
  assert.equal(s.keeper, kw); assert.equal(s.subOrgId, rec.subOrgId); assert.equal(s.old, undefined, "no duplicate left in old");
  assert.equal(s.status, "failed"); assert.equal(s.note, note); assert.equal(s.guardianAt, up.update.at); assert.ok(s.updatedAt >= enrolled.updatedAt);
  assert.deepEqual(s.signed, enrolled.signed, "the newest signed request stays (no replay of older ones)"); assert.equal(s.request, null);
  assert.deepEqual((await get(`owner=${owner}`)).j.keepers[0].old, []);
  // the refused enroll posted again is not a renewal any more (the keeper isn't "withdrawn"): nothing changes
  const before = raw(owner, pool);
  assert.equal((await api({ ...enrolled.signed })).status, 409); assert.equal(raw(owner, pool), before);

  // a refusal with nothing left in the old wallet (expired, the new wallet's checks): it stays "withdrawn" with the note,
  // so a new request makes the new wallet without another withdraw (the guardian's own record stays stopped + withdrawn)
  for (const why of ["Your request expired before Morph Guardian got to it. Your keeper wallet is unchanged; no new one was made.", "No new keeper wallet was made: not a Meteora DLMM pool"]) {
    const a = keeper("withdrawn");
    assert.equal((await api(signedReq(a.k, a.pool, "enroll", { sniper: true, mix: "sol" }))).status, 200);
    assert.equal((await api(gUpdate({ owner: a.owner, pool: a.pool, status: "failed", keeper: a.kw, note: why }))).status, 200);
    const back = stored(a.owner, a.pool);
    assert.equal(back.status, "withdrawn"); assert.equal(back.note, why); assert.equal(back.keeper, a.kw); assert.equal(back.request, null);
    assert.equal((await api(signedReq(a.k, a.pool, "enroll", { sniper: true, mix: "sol" }, back.signed.at + 1))).status, 200);
    const again = stored(a.owner, a.pool);
    assert.equal(again.status, "creating"); assert.equal(again.keeper, undefined); assert.equal(again.old.at(-1).keeper, a.kw);
  }

  // with earlier keeper wallets: only the last one comes back, the others stay listed
  const b = keeper("withdrawn"), older = { keeper: pk(), status: "withdrawn", createdAt: 1, updatedAt: 2 };
  blobs().set(`hosted/${b.owner}:${b.pool}`, JSON.stringify({ ...b.rec, old: [older] }));
  assert.equal((await api(signedReq(b.k, b.pool, "enroll", { dlmmPro: PRO }))).status, 200);
  assert.equal(stored(b.owner, b.pool).old.length, 2);
  assert.equal((await api(gUpdate({ owner: b.owner, pool: b.pool, status: "failed", keeper: b.kw, note: "x" }))).status, 200);
  assert.deepEqual(stored(b.owner, b.pool).old, [older]); assert.equal(stored(b.owner, b.pool).keeper, b.kw);

  // the new keeper wallet made: its report is taken as before, the old one stays in old
  const c = keeper("withdrawn");
  assert.equal((await api(signedReq(c.k, c.pool, "enroll", { sniper: true }))).status, 200);
  const nw = pk();
  assert.equal((await api(gUpdate({ owner: c.owner, pool: c.pool, status: "ready", keeper: nw, note: "Send SOL to your keeper wallet to start." }))).status, 200);
  assert.equal(stored(c.owner, c.pool).keeper, nw); assert.equal(stored(c.owner, c.pool).old[0].keeper, c.kw);
});

// the guardian's loop, one tick, with the site and the chain mocked (no Turnkey call is reached in these cases)
async function guardianTick(t, { signed, rec, chain = {}, listed = {}, program = null }) {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // the loop's 30 s wait never fires
  const dir = mkdtempSync(join(tmpdir(), "renew-g-")), site = "https://site.test";
  mkdirSync(join(dir, "hosted"));
  if (program) { mkdirSync(join(dir, "keeper")); renameSync(program, join(dir, "keeper", "morph-keeper.mjs")); }
  // a made-up Turnkey API key in the test's own folder (the format check only)
  writeFileSync(join(dir, "turnkey-key.json"), JSON.stringify({ publicKey: "02" + randomBytes(32).toString("hex"), privateKey: randomBytes(32).toString("hex") }));
  const file = join(dir, "hosted", `${rec.owner}_${rec.pool}.json`);
  writeFileSync(file, JSON.stringify(rec));
  const posts = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === `${site}/api/hosted?guardian=1`) return new Response(JSON.stringify({ keepers: [{ owner: rec.owner, pool: rec.pool, status: "creating", keeper: null, signed, ...listed }] }));
    if (u === `${site}/api/hosted` && init.method === "POST") { posts.push(JSON.parse(init.body).update); return new Response("{}"); }
    if (u.startsWith(`${site}/api/positions?`)) return new Response(JSON.stringify({ positions: chain.positions || [] }));
    throw new Error(`unexpected fetch ${u}`);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const conn = { getBalance: async () => { if (chain.balance === "down") throw new Error("rpc down"); return chain.balance ?? 0; }, getMultipleAccountsInfo: async (keys) => keys.map(() => null), getAccountInfo: async () => null };
  const g = startHosted({ dir, cfg: { site, turnkeyOrgId: "test-org" }, me: Keypair.generate(), conn, say: () => {} });
  for (let i = 0; i < 20000 && !posts.length; i++) await new Promise((r) => setImmediate(r));
  return { g, posts, dir, file, files: readdirSync(join(dir, "hosted")), recNow: JSON.parse(readFileSync(file, "utf8")) };
}
const gRec = (k, pool) => ({ owner: k.publicKey.toBase58(), pool, keeper: pk(), subOrgId: "00000000-0000-0000-0000-000000000000", coin: COIN, coinProgram: TOKEN,
  mintX: COIN, mintY: SOL, createdAt: 5, stopped: true, withdrawn: true, wFailAt: 0, handled: Date.now() - 60_000, settings: { mix: "sol" } });

test("guardian: an expired request for a new keeper wallet hands the old one back (no wallet made, nothing renamed)", async (t) => {
  const k = Keypair.generate(), pool = pk(), rec = gRec(k, pool);
  const signed = signedReq(k, pool, "enroll", { sniper: true, mix: "sol" }, Date.now() - SIGN_WINDOW_MS * 3 - 1000);
  const { posts, files, recNow } = await guardianTick(t, { signed, rec });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].status, "failed"); assert.equal(posts[0].keeper, rec.keeper); assert.match(posts[0].note, /expired/);
  assert.deepEqual(files, [`${rec.owner}_${pool}.json`]); assert.deepEqual(recNow, rec);
});

test("guardian: the new wallet's checks failing, or SOL / positions left in the old wallet: refused before anything is renamed", async (t) => {
  for (const [chain, said] of [[{}, /^No new keeper wallet was made: not a Meteora DLMM pool$/], [{ balance: 20_000_000 }, /still holds 0\.02 SOL\. Withdraw again first\./],
    [{ positions: [{ position: "x" }] }, /still holds 1 pool position\./]]) {
    await t.test(JSON.stringify(chain), async (t2) => {
      const k = Keypair.generate(), pool = pk(), rec = gRec(k, pool);
      const { posts, files, recNow } = await guardianTick(t2, { signed: signedReq(k, pool, "enroll", { sniper: true, mix: "sol" }), rec, chain });
      assert.equal(posts.length, 1);
      assert.equal(posts[0].status, "failed"); assert.equal(posts[0].keeper, rec.keeper); assert.match(posts[0].note, said);
      assert.deepEqual(files, [`${rec.owner}_${pool}.json`], "nothing renamed"); assert.deepEqual(recNow, rec);
    });
  }
});

test("guardian: a keeper wallet with nothing in it isn't started and is put back to ready; a funded one (or one that can't be read) is", async (t) => {
  const mk = () => { const k = Keypair.generate(), pool = pk(); return { ...gRec(k, pool), stopped: false, withdrawn: false }; };
  const go = (t2, chain, extra = {}) => { const rec = { ...mk(), ...extra }; return guardianTick(t2, { signed: null, rec, chain, listed: { status: "running", keeper: rec.keeper } }); };
  await t.test("empty", async (t2) => {
    const { posts } = await go(t2, {});
    assert.equal(posts.length, 1); assert.equal(posts[0].status, "ready"); assert.match(posts[0].note, /Send SOL to your keeper wallet to start/);
  });
  for (const extra of [{ limitOrders: true }, { dlmmPro: true, proPool: PRO }]) await t.test(`nothing readable, but made with ${Object.keys(extra)[0]}`, async (t2) => {
    const { posts } = await go(t2, {}, extra); assert.deepEqual(posts.filter((p) => p.status === "ready"), []);
  });
  // (started: it gets past the check to startKid, which has no keeper program to copy in this test, so nothing is reported)
  for (const chain of [{ balance: 600_000_000 }, { positions: [{ position: "x" }] }, { balance: "down" }]) await t.test(JSON.stringify(chain), async (t2) => {
    const { posts } = await go(t2, chain); assert.deepEqual(posts.filter((p) => p.status === "ready"), []);
  });
});

test("guardian: a running keeper the site still lists as ready or withdrawn (its report got lost) is reported running again; one listed right isn't", async (t) => {
  for (const [status, want] of [["ready", 1], ["withdrawn", 1], ["running", 0], ["withdrawing", 0]]) await t.test(status, async (t2) => {
    const k = Keypair.generate(), rec = { ...gRec(k, pk()), stopped: false, withdrawn: false }, listed = { status: "ready", keeper: rec.keeper };
    // a stand-in keeper program that only stays alive for a moment
    const program = join(tmpdir(), `renew-kid-${rec.keeper}.mjs`); writeFileSync(program, "setTimeout(() => {}, 4000);");
    const { g, posts } = await guardianTick(t2, { signed: null, rec, chain: { balance: 600_000_000 }, listed, program: program });
    t2.after(() => { g.stopAll(); });
    assert.deepEqual(posts.map((p) => p.status), ["running"], "started and reported");
    listed.status = status; posts.length = 0;
    // on to its next look, 30 s later
    for (let i = 0; i < 200 && !posts.length; i++) { if (i === 20) t2.mock.timers.tick(30_000); await new Promise((r) => setImmediate(r)); }
    assert.deepEqual(posts.map((p) => [p.status, p.keeper]), Array(want).fill(["running", rec.keeper]));
  });
});
