// Pressing "Run it on Morph's servers": runs the pages' own code (runHosted and showChoice from site/keeper.ts, runIt247
// from site/app.ts, cut out of the files and compiled) with a fake page, a fake wallet and a fake site. Also /api/hosted's
// cap and exact amounts, with Netlify blobs and the chain faked. Offline.
import { outDir, load as loadBuilt } from "./built.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { build, transformSync } from "esbuild";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as flow from "../site/hosted-flow.mjs";
import * as choice from "../site/run-choice.mjs";
import * as core from "../site/wallet-core.mjs";
import { hostedMessage, cleanHostedOptions, hostedCaps, capRefusal, HOSTED_FULL } from "../netlify/lib/hosted.mjs";
import { RENT } from "../netlify/lib/mcp.mjs";
import { pickPool } from "../netlify/functions/keeper-setup.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const cut = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); assert.ok(i >= 0 && j > i, `${a} … ${b}`); return s.slice(i, j); };
/** The page's own functions, with everything they use from the rest of the page passed in. */
const load = (code, deps, out) => new Function(...Object.keys(deps), `${transformSync(code, { loader: "ts", target: "es2022" }).code}\nreturn ${out};`)(...Object.values(deps));

const me = Keypair.generate(), OWNER = me.publicKey.toBase58(), KEEPER = Keypair.generate().publicKey.toBase58();
const POOL = Keypair.generate().publicKey.toBase58(), MINT = Keypair.generate().publicKey.toBase58(), SOL = "So11111111111111111111111111111111111111112";
const res = (status, body) => ({ ok: status < 300, status, json: async () => { if (body === undefined) throw new SyntaxError("Unexpected token <"); return body; } });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
let world, log;

/** The fake site. w.recs: this wallet's keepers; w.keeperSol / positions: what the keeper wallet holds. */
beforeEach(() => {
  store.clear(); log = [];
  const w = world = { recs: [], keeperSol: 0, positions: 0, enroll: null, deposits: 0, landed: false, fundsDown: false, solWall: true, listDown: null };
  flow.keeperFor([], ""); // (keeps the import used when a test is filtered)
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (init?.method === "POST" && u === "/api/hosted") {
      const b = JSON.parse(init.body); log.push(["post", b.action, b.solBelow]);
      if (w.enroll) return res(...w.enroll);
      w.recs = [{ pool: POOL, mintX: MINT, mintY: SOL, status: "ready", keeper: KEEPER, settings: { mix: "sol" } }];
      return res(200, { ok: true });
    }
    if (u.startsWith("/api/hosted?owner=")) return w.listDown ? res(...w.listDown) : res(200, { keepers: w.recs });
    if (u.startsWith("/api/hosted?places=")) return w.placesDown ? res(504) : res(200, { full: w.full || null });
    if (u.startsWith("/api/hosted?find=")) return res(200, { pool: POOL, symbol: "HAMMY", price: 0.000002, tvl: 1000, solUsd: 100, fees24Usd: 50, volume24Usd: 5000, solWall: w.solWall, hosted: { ok: true } });
    if (u.startsWith("/api/hosted?deposit=1")) {
      const sol = Number(new URL(`https://x${u}`).searchParams.get("sol"));
      const tx = new Transaction({ feePayer: me.publicKey, recentBlockhash: KEEPER }).add(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: new PublicKey(KEEPER), lamports: BigInt(Math.round(sol * 1e9)) }));
      return res(200, { tx: tx.serialize({ requireAllSignatures: false }).toString("base64"), keeper: KEEPER });
    }
    if (u.startsWith(`/api/balance?owner=${KEEPER}`)) return w.fundsDown ? res(504) : res(200, { sol: w.keeperSol, token: 0 });
    if (u.startsWith("/api/balance?")) return res(200, { sol: 5, token: 0 });
    if (u.startsWith("/api/positions?")) return w.fundsDown ? res(504) : res(200, { positions: Array(w.positions).fill({}) });
    if (u.startsWith("/api/status?")) return res(200, { state: "confirmed" });
    if (u === "/api/send") return res(200, { ok: true });
    throw new Error(`unexpected ${u}`);
  };
});
const SIG = "5".repeat(88);
/** A Phantom-like wallet. send: what signAndSendTransaction does. */
const fakeWallet = (send = async () => ({ signature: SIG })) => ({ publicKey: me.publicKey,
  signMessage: async () => { log.push(["wallet", "message"]); return { signature: new Uint8Array(64).fill(1) }; },
  signAndSendTransaction: async (tx) => { log.push(["wallet", "deposit"]); world.deposits++; return send(tx); } });
const asked = (what) => log.filter((x) => x[0] === "wallet" && x[1] === what).length;

// ---------------- /keeper ----------------
function keeperPage(provider, { sol = "0.6", kset = true, wallBox = false, confirmAns = true, want = "" } = {}) {
  const els = {}; const el = (id) => (els[id] ||= { id, value: "", hidden: false, innerHTML: "", textContent: "", className: "", disabled: false, addEventListener() {}, appendChild() {}, insertBefore() {}, insertAdjacentHTML(_p, h) { this.innerHTML += h; }, focus() {} });
  el("hsol").value = sol; el("kset").hidden = !kset; el("hstat");
  const code = cut(src("site/keeper.ts"), "let hosted: {", "async function download()").replace(/^let wallet: .*$/m, "");
  const page = load(code, { ...flow, ...choice, ...core, $: el, esc, short: (a) => `${a.slice(0, 4)}…${a.slice(-4)}`, log: () => {}, setup: null, noDownloadWhy: "", lookupSeq: 1, linkPool: () => want,
    QS: new URLSearchParams(), kc: (id, d) => (id === "ks-solwall" ? wallBox : d), solanaWeb3: { Transaction }, document: { getElementById: (id) => els[id] || null },
    flow: (f) => f, toast: (h) => log.push(["toast", h]), walletBtn: { connect: async () => ({ provider, address: OWNER }) }, wallet: null, confirm: (t) => { log.push(["confirm", t]); return confirmAns; } }, "{ runHosted, showChoice, hostedStatus }");
  return { ...page, els, $: el, stat: () => els.hstat.innerHTML };
}

test("/keeper: signs one message, then one deposit; what's held back is on the card before anything is pressed", async () => {
  const p = keeperPage(fakeWallet());
  await p.showChoice(MINT);
  const card = p.els.hrun.innerHTML;
  assert.equal(asked("message") + asked("deposit"), 0, "nothing asked yet");
  for (const t of ["This is a new deposit. Liquidity already in your wallet stays there.", "About 0.48 SOL is held back at the start: 0.29 comes back, up to 0.14 may be spent once on price storage, the rest covers fees. 0.6 SOL puts about 0.12 in the pool.", "Stop &amp; withdraw any time", `/run?coin=${MINT}`]) assert.ok(card.includes(t), t);
  await p.runHosted();
  assert.deepEqual([asked("message"), asked("deposit")], [1, 1]);
  assert.match(p.stat(), /Deposit sent/);
});

test("/keeper: the wallet is closed after signing: nothing sent, and the keeper reads Waiting for your deposit (not Running), then one approval finishes it", async () => {
  let no = true;
  const p = keeperPage(fakeWallet(async () => { if (no) throw Object.assign(new Error("User rejected the request."), { code: 4001 }); return { signature: SIG }; }));
  await p.showChoice(MINT); await p.runHosted();
  assert.match(p.stat(), /Cancelled in your wallet\. Nothing was sent\..*ready and waiting/);
  world.recs[0].status = "running"; // Morph Guardian starts it anyway today
  await p.hostedStatus(OWNER, POOL, MINT);
  assert.match(p.stat(), /Waiting for your deposit/); assert.ok(!/Running/.test(p.stat()));
  no = false; await p.runHosted();
  assert.deepEqual([asked("message"), asked("deposit")], [1, 2], "no second message");
  assert.equal(log.filter((x) => x[0] === "confirm").length, 0, "empty and surely not sent: no warning");
  assert.match(p.stat(), /Deposit sent/);
});

test("/keeper: the wallet's answer gets lost: never 'nothing was sent'; the retry checks the keeper wallet and warns first", async () => {
  for (const msg of ["Attempting to use a disconnected port: message channel closed", "WebSocket closed", "Failed to fetch"]) {
    store.clear(); log = []; Object.assign(world, { recs: [], keeperSol: 0, positions: 0 });
    const p = keeperPage(fakeWallet(async () => { throw new Error(msg); }), { confirmAns: false });
    await p.showChoice(MINT); await p.runHosted();
    assert.ok(p.stat().includes(esc(flow.DEPOSIT_UNSURE)), msg); assert.ok(!/Nothing was sent/.test(p.stat()));
    await p.runHosted(); // nothing there yet
    assert.match(log.findLast((x) => x[0] === "confirm")[1], /may still be on its way/);
    world.keeperSol = 0.6; await p.runHosted(); // it did land
    assert.match(log.findLast((x) => x[0] === "confirm")[1], /already holds 0\.6 SOL, so your last deposit may have arrived/);
    world.fundsDown = true; await p.runHosted(); world.fundsDown = false;
    assert.match(log.findLast((x) => x[0] === "confirm")[1], /may still be on its way/);
    assert.equal(asked("deposit"), 1, "the wallet wasn't asked again without a yes");
  }
});

test("/keeper: servers full: the 429 is shown and no deposit is asked for", async () => {
  world.enroll = [429, { error: HOSTED_FULL }];
  const p = keeperPage(fakeWallet()); await p.showChoice(MINT); await p.runHosted();
  assert.ok(p.stat().includes(esc(HOSTED_FULL))); assert.equal(asked("deposit"), 0);
  world.enroll = [504]; await p.runHosted();
  assert.match(p.stat(), /didn&#39;t answer in time/, "a time-out page isn't a parse error"); assert.equal(asked("deposit"), 0);
});

test("/keeper: the SOL-only wall box counts only while it's on screen, and is said either way", async () => {
  const solBelow = async (o, recs = []) => { log = []; world.recs = recs; const p = keeperPage(fakeWallet(), o); await p.showChoice(MINT); await p.runHosted(); return [log.find((x) => x[0] === "post")?.[2], p.stat()]; };
  assert.equal((await solBelow({ wallBox: true }))[0], true);
  assert.equal((await solBelow({ wallBox: false }))[0], false);
  assert.equal((await solBelow({ wallBox: true, kset: false }))[0], false, "a hidden box is an older lookup's");
  const old = (solBelow, status) => [{ pool: POOL, mintX: MINT, mintY: SOL, status, keeper: KEEPER, settings: { mix: "sol", solBelow } }];
  assert.equal((await solBelow({ kset: false }, old(true, "withdrawn")))[0], true, "started again: its own setting is kept");
  const [posted, said] = await solBelow({ wallBox: true }, old(false, "ready"));
  assert.equal(posted, undefined); assert.match(said, /href="\/run\?coin=/); assert.equal(asked("deposit"), 0);
  world.solWall = false;
  assert.equal((await solBelow({ wallBox: false }))[0], undefined, "never sent to a guardian that doesn't know it");
});

// ---------------- /app ----------------
function appPage(provider, { sol = "0.6", mix = "sol", tok = "", yes = true, connected = true } = {}) {
  const els = {}; const el = (id) => (els[id] ||= { id, value: "", hidden: false, innerHTML: "", textContent: "", children: [], disabled: false, focus() { log.push(["focus", id]); }, scrollIntoView() {}, addEventListener() {} });
  el("coin").value = MINT; el("solin").value = sol; el("tokin").value = tok;
  const steps = [], app = src("site/app.ts");
  const code = `let hostedBusy = false; const hostedNames = new Map();\n${cut(app, "const solscan = ", "function oneButtonSetup()").replace(/^const fmtSol.*$/m, "")}\n${cut(app, "async function runIt247(", "async function hostedWithdraw(")}`;
  const page = load(code, { ...flow, ...choice, ...core, $: el, esc, fmt: String, toast: (t) => log.push(["toast", t]), connect: async () => { log.push(["connect"]); }, wallet: connected ? provider : null, me: connected ? OWNER : "", pool: null, depMix: () => mix, refreshBalance() {},
    hostedTarget: async (a, p) => { log.push(["target", a, p]); return { coin: MINT, find: await (await fetch("/api/hosted?find=x")).json() }; }, genomeChoice: null, genomeSetting: () => undefined, genomeParam: () => "", renderHosted() {}, refreshHosted() {},
    stepper: () => ({ step: (t) => steps.push(t), live() {}, done: (t) => steps.push(t), fail: (t) => steps.push(`FAIL ${t}`) }), solanaWeb3: { Transaction },
    confirmBox: async (html) => { log.push(["card", html]); return yes; } }, "{ runIt247 }");
  return { ...page, els, steps, card: () => log.findLast((x) => x[0] === "card")?.[1] };
}

test("/app: the card says what's held back and estimates fees on the rest, before the wallet opens", async () => {
  const p = appPage(fakeWallet(), { yes: false }); await p.runIt247();
  assert.equal(asked("message") + asked("deposit"), 0, "Not now: the wallet never opened");
  for (const t of ["This is a new deposit", "About 0.48 SOL is held back", "0.6 SOL puts about 0.12 in the pool", "/run?coin="]) assert.ok(p.card().includes(t), t);
  const find = await (await fetch("/api/hosted?find=x")).json();
  assert.ok(p.card().includes(esc(flow.profitCheck({ ...find, tvlUsd: find.tvl }, 0.6 - flow.HELD_SOL).line)), "the estimate is for what's left after the SOL held back");
  assert.ok(!p.card().includes(esc(flow.profitCheck({ ...find, tvlUsd: find.tvl }, 0.6).line)));
  const q = appPage(fakeWallet()); await q.runIt247();
  assert.deepEqual([asked("message"), asked("deposit")], [1, 1]);
  assert.ok(log.findIndex((x) => x[0] === "card") < log.findIndex((x) => x[0] === "wallet"));
});

test("/app: closed after signing, a lost answer then a retry, a full server, and the 0.5 default", async () => {
  let how = Object.assign(new Error("User rejected the request."), { code: 4001 });
  const p = appPage(fakeWallet(async () => { throw how; })); await p.runIt247();
  assert.match(p.steps.at(-1), /^FAIL Cancelled in your wallet\. Nothing was sent/);
  how = new Error("message channel closed"); await p.runIt247(MINT, POOL);
  assert.deepEqual(log.findLast((x) => x[0] === "target"), ["target", MINT, POOL], "Send deposit uses that keeper's own pool");
  assert.ok(p.steps.at(-1).includes(esc(flow.DEPOSIT_UNSURE)));
  world.keeperSol = 0.6; await p.runIt247();
  assert.match(p.card(), /already holds 0\.6 SOL, so your last deposit may have arrived/);
  log = []; world.recs = []; world.keeperSol = 0; world.enroll = [429, { error: HOSTED_FULL }];
  const f = appPage(fakeWallet()); await f.runIt247();
  assert.ok(f.steps.at(-1).includes(esc(HOSTED_FULL))); assert.equal(asked("deposit"), 0);
  log = []; await appPage(fakeWallet(), { sol: "0.5" }).runIt247();
  assert.match(log[0][1], /at least 0\.6 SOL/); assert.deepEqual(log[1], ["focus", "solin"]);
});

test("/app and /keeper: when the keeper list can't be read, the press stops with a plain message instead of skipping the double-deposit warning", async () => {
  world.recs = [{ pool: POOL, mintX: MINT, mintY: SOL, status: "running", keeper: KEEPER, settings: { mix: "sol" } }]; world.keeperSol = 0.6;
  for (const down of [[504], [200, undefined], [200, {}], [500, { error: "blobs" }]]) {
    log = []; world.listDown = down;
    await appPage(fakeWallet()).runIt247();
    assert.match(log.findLast((x) => x[0] === "toast")[1], /^Couldn&#39;t check your keepers on Morph&#39;s servers just now\. Nothing was sent/);
    const p = keeperPage(fakeWallet()); await p.showChoice(MINT); await p.runHosted();
    assert.match(p.stat(), /^<div class="err">Couldn&#39;t check your keepers/);
    assert.deepEqual([asked("message"), asked("deposit"), log.filter((x) => x[0] === "card").length], [0, 0, 0]);
  }
});

test("/app: under 0.6 SOL the hosted press says the minimum before the wallet is even connected", async () => {
  const p = appPage(fakeWallet(), { sol: "0.5", connected: false }); await p.runIt247();
  assert.match(log[0][1], /at least 0\.6 SOL/); assert.deepEqual(log.filter((x) => ["connect", "wallet", "card"].includes(x[0])), []);
});

test("/app: Deploy comes first and stays the primary button; the hosted one sits next to it with its ?", () => {
  const els = {}, mk = (id, cls = []) => { const c = new Set(cls); return { id, c, kids: [], html: "", classList: { add: (x) => c.add(x), remove: (x) => c.delete(x) }, addEventListener() {}, append(x) { this.kids.push(x); }, insertAdjacentHTML(_p, h) { this.html += h; }, after(x) { this.next = x; } }; };
  const $ = (id) => (els[id] ||= mk(id)); els.morphit = mk("morphit", ["btn", "primary"]); els.run247 = mk("run247", ["btn", "primary"]);
  const page = load(cut(src("site/app.ts"), "function oneButtonSetup()", "/** The pool a hosted keeper would run"), { ...flow, ...choice, wireHelp() {}, flow: (f) => f, $, wallet: null, document: { createElement: () => mk("pair") }, onHostedClick() {}, runIt247() {}, downloadKeeper() {}, refreshBalance() {}, refreshHosted() {} }, "{ oneButtonSetup }");
  page.oneButtonSetup();
  assert.ok(els.morphit.c.has("primary")); assert.ok(!els.run247.c.has("primary"));
  assert.deepEqual(els.morphit.next.kids, [els.run247]); assert.match(els.morphit.next.html, /qhelp/); assert.equal(els.run247.hidden, false);
  assert.ok(els.gohint.innerHTML.startsWith("<b>Deploy</b>")); assert.match(els.gohint.innerHTML, /at least 0\.6 SOL/);
  assert.match(src("site/app.html"), /id="lead">Paste a coin's address[^<]*then press Deploy\./); assert.match(els.lead.html, /^ Or press <b>Run it on Morph's servers/);
});

test("/run: looks again every 30 s while a keeper's funds aren't settled, and stops once it runs with liquidity", async () => {
  const code = cut(src("site/run.ts"), "const FUNDS_POLL_MS", "// The keeper cards, one per pool.");
  const next = async (o, status = "running") => {
    Object.assign(world, { keeperSol: 0, positions: 0, fundsDown: false, recs: [{ pool: POOL, mintX: MINT, mintY: SOL, status, keeper: status === "creating" ? null : KEEPER, settings: {} }] }, o);
    let ms = null; await load(code, { ...flow, timer: 0, wallet: { address: OWNER }, setup: null, keepers: [], setSolWallReady() {}, setAtlasReady() {}, syncRouterBox() {}, showOptions() {}, renderMine() {}, setupTick: () => false, window: { setTimeout: (_f, t) => { ms = t; return 1; } } }, "{ refresh }").refresh(); return ms;
  };
  assert.equal(await next({}), 30_000, "waiting for a deposit"); assert.equal(await next({ keeperSol: 1 }), 30_000, "on its way in"); assert.equal(await next({ fundsDown: true }), 30_000, "unread");
  assert.equal(await next({ positions: 3 }, "ready"), 30_000, "in, not reported running yet");
  assert.equal(await next({ positions: 3 }), null, "settled"); assert.equal(await next({}, "withdrawn"), null); assert.equal(await next({}, "creating"), flow.SETUP_POLL_MS);
});

test("/run: a read that fails keeps the card as it was (a typed amount stays), and it's read again; a changed keeper wallet starts fresh", async () => {
  Object.assign(world, { positions: 3, recs: [{ pool: POOL, mintX: MINT, mintY: SOL, status: "running", keeper: KEEPER, settings: {} }] });
  const shown = []; let ms = null;
  const p = load(cut(src("site/run.ts"), "const FUNDS_POLL_MS", "// The keeper cards, one per pool."), { ...flow, timer: 0, wallet: { address: OWNER }, setup: null, keepers: [], setSolWallReady() {}, setAtlasReady() {}, syncRouterBox() {}, showOptions() {}, setupTick: () => false,
    renderMine: (l) => shown.push(flow.statusView(l[0], null, null, Date.now(), l[0].funds).label), window: { setTimeout: (_f, t) => { ms = t; return 1; } } }, "{ refresh }");
  await p.refresh(); assert.equal(ms, null);
  world.fundsDown = true; await p.refresh(); await p.refresh();
  assert.deepEqual(shown, ["Running ✓", "Running ✓", "Running ✓"], "nothing to redraw"); assert.equal(ms, 30_000, "read again");
  world.recs[0] = { ...world.recs[0], keeper: OWNER }; const f = globalThis.fetch; globalThis.fetch = async (u, i) => (String(u).startsWith("/api/balance") ? res(504) : f(u, i));
  await p.refresh(); assert.match(shown.at(-1), /unknown/, "another wallet's answer is never reused");
});

test("/keeper: a link to a pool that isn't coin/SOL says so, not 'try again'; one that couldn't be read says try again", async () => {
  const f = globalThis.fetch, say = async (extra) => { globalThis.fetch = async (u, i) => (String(u).startsWith("/api/hosted?find=") ? res(200, { ...(await (await f("/api/hosted?find=x")).json()), ...extra }) : f(u, i));
    const p = keeperPage(fakeWallet(), { want: KEEPER }); await p.showChoice(MINT); await p.runHosted(); assert.equal(asked("message"), 0); return p.els.hrun.innerHTML; };
  const no = await say({ poolNotSol: true }); assert.match(no, /coin\/SOL pools only/); assert.ok(!/again/i.test(no.split("runpick")[0]));
  assert.match(await say({}), /Press Find my pool again/);
});

test("the wallet moved to another account between the message and the deposit: the deposit is never asked for, on /keeper and /app", async () => {
  const moved = () => { const w = fakeWallet(), sign = w.signMessage; w.signMessage = async () => { const r = await sign(); w.publicKey = new PublicKey(KEEPER); return r; }; return w; };
  const p = keeperPage(moved()); await p.showChoice(MINT); await p.runHosted();
  assert.deepEqual([asked("message"), asked("deposit")], [1, 0]); assert.match(p.stat(), /another account.*Nothing was sent/);
  assert.match(log.findLast((x) => x[0] === "toast")[1], /another account/, "the card clears on the switch: it's also said where it stays");
  log = []; world.recs = [];
  await appPage(moved()).runIt247();
  assert.deepEqual([asked("message"), asked("deposit")], [1, 0]); assert.match(log.findLast((x) => x[0] === "toast")[1], /another account/);
});

// ---------------- the shared pieces ----------------
test("the SOL held back is what the keeper really holds back", () => {
  assert.ok(src("keeper-src/entry.mjs").includes(`const reserve = lg.length * ${flow.HELD.positionSol} + ${flow.HELD.binArrays} * ${flow.HELD.binArraySol} + ${flow.HELD.feesSol};`));
  assert.ok(src("keeper-src/entry.mjs").includes(`if (!(bal.sol > ${flow.KEEPER_WAKES_SOL}) && !(Number(bal.token) > 0))`));
  assert.deepEqual([RENT.positionSol, RENT.binArraySol], [flow.HELD.positionSol, flow.HELD.binArraySol]);
  assert.equal(flow.hostedLiquiditySol({ mix: "sol", sol: 0.3 }), 0, "never below zero");
  assert.ok(Math.abs(flow.hostedLiquiditySol({ mix: "both", sol: 1, coin: 100, price: 0.01 }) - (1 - flow.HELD_SOL + 1)) < 1e-9);
  assert.equal(flow.hostedLiquiditySol({ mix: "token", sol: 0.5, coin: 100, price: 0.01 }), 1);
  assert.ok(!/0\.5 SOL as refundable/.test(src("site/hosted-flow.mjs") + src("site/docs.html")));
});

test("a keeper's status: Running only with liquidity in the pool; a failed read is unknown, never empty", async () => {
  const rec = { pool: POOL, keeper: KEEPER, mintX: MINT, mintY: SOL, status: "running", settings: {} };
  const see = async (o, r = rec) => { Object.assign(world, { keeperSol: 0, positions: 0, fundsDown: false }, o); const f = await flow.keeperFunds(r); return [f.state, flow.statusView(r, null, null, Date.now(), f)]; };
  let [s, v] = await see({}); assert.equal(s, "empty"); assert.equal(v.label, "Waiting for your deposit"); assert.ok(v.waiting && v.canSend && v.canWithdraw && !v.ok);
  [s, v] = await see({ fundsDown: true }); assert.equal(s, "unknown"); assert.match(v.label, /unknown/); assert.ok(!v.waiting && !v.ok);
  [s, v] = await see({ positions: 3 }); assert.equal(v.label, "Running ✓"); assert.ok(v.ok);
  [s, v] = await see({ keeperSol: 0.3 }); assert.equal(v.label, "Needs more SOL to start"); assert.ok(v.waiting);
  [s, v] = await see({ keeperSol: 1 }); assert.match(v.label, /Deposit received/); assert.ok(!v.waiting);
  [s] = await see({}, { ...rec, settings: { sniperWallet: true } }); assert.equal(s, "unknown", "its orders aren't read here");
  const bal = (b) => flow.keeperFunds(rec, async (u) => res(200, u.startsWith("/api/balance") ? b : { positions: [] }));
  assert.equal((await bal({ sol: 0, token: 0, tokenUnread: true })).state, "unknown", "an unread coin balance isn't zero");
  assert.match(src("site/run.ts"), /esc\(v \? v\.label : STATUS\[k\.status\]/);
  assert.match(src("site/app.ts"), /statusView\(k, report, pnl, Date\.now\(\), funds\)/);
});

test("a keeper's positions are read past the cache, so one that just went in isn't asked for another deposit", async () => {
  const cache = new Map(); let positions = [];
  const f = async (u) => { if (u.startsWith("/api/balance")) return res(200, { sol: 0.05, token: 0 }); if (!cache.has(u)) cache.set(u, positions); return res(200, { positions: cache.get(u) }); };
  const rec = { pool: POOL, keeper: KEEPER, mintX: MINT, mintY: SOL, settings: {} };
  assert.equal((await flow.keeperFunds(rec, f)).state, "empty");
  positions = [{}, {}]; await new Promise((r) => setTimeout(r, 5));
  assert.equal((await flow.keeperFunds(rec, f)).state, "pool");
});

test("an unconfirmed deposit is remembered for 10 minutes, then forgotten", () => {
  const k = `morph_unsure_deposit:${POOL}`, now = Date.now();
  store.set(k, String(now - 9 * 60_000)); assert.equal(flow.wasUnsure(POOL, now), true); assert.ok(store.has(k));
  store.set(k, String(now - 11 * 60_000)); assert.equal(flow.wasUnsure(POOL, now), false); assert.ok(!store.has(k), "cleared");
  assert.equal(flow.retryWarning(POOL, { state: "empty", sol: 0, token: 0, positions: 0 }), null);
});

test("deposit errors: only the user's own no is 'cancelled'; a clear refusal is 'failed'; anything else is 'unsure'", async () => {
  const p = { publicKey: me.publicKey, signTransaction: async (tx) => ({ serialize: () => tx.serialize({ requireAllSignatures: false }) }) };
  const go = (send, provider = p) => { const f = globalThis.fetch; return flow.sendDeposit({ provider, owner: OWNER, pool: POOL, sol: 0.6, Transaction, canWalletSend: () => false, walletSendOne: null, fetchFn: async (u, i) => (u === "/api/send" ? send() : f(u, i)) }).then(() => "sent", (e) => e.deposit); };
  assert.equal(await go(() => res(200, { results: [{ sig: SIG, ok: true }] })), "sent");
  assert.equal(await go(() => res(200, { results: [{ sig: SIG, ok: true, pending: true }] })), "sent", "pending: waits for the chain");
  assert.equal(await go(() => res(200, { results: [{ sig: null, ok: false, err: "not enough SOL in the wallet for fees and rent" }] })), "failed");
  assert.equal(await go(() => res(200, { results: [{ sig: SIG, ok: false, err: { InstructionError: [0, "x"] } }] })), "failed");
  assert.equal(await go(() => res(200, { results: [{ sig: null, ok: false, err: "fetch failed" }] })), "unsure");
  assert.equal(await go(() => res(504)), "unsure"); assert.equal(await go(() => { throw new TypeError("Failed to fetch"); }), "unsure");
  assert.equal(await go(null, { ...p, signTransaction: async () => { throw { code: 4001 }; } }), "cancelled");
  for (const m of ["message channel closed", "WebSocket closed", "connection rejected"]) assert.equal(flow.isRejection(new Error(m)), false, m);
  assert.equal(flow.isRejection(new Error("User rejected the request.")), true);
});

test("the ? notes close on a tap elsewhere or Esc", () => {
  const on = {}, d = { open: true, contains: (t) => t === "in", querySelector: () => ({ focus: () => { d.focused = true; } }) };
  choice.wireHelp({ addEventListener: (k, f) => { on[k] = f; }, querySelectorAll: () => (d.open ? [d] : []) });
  on.click({ target: "in" }); assert.ok(d.open); on.click({ target: "out" }); assert.ok(!d.open);
  d.open = true; on.keydown({ key: "a" }); assert.ok(d.open); on.keydown({ key: "Escape" }); assert.ok(!d.open && d.focused);
  for (const f of ["site/keeper.ts", "site/app.ts", "site/me.ts"]) assert.match(src(f), /^ *wireHelp\(\);$/m, f);
});

test("/me: the links carry the pool, and one line leads to /run", () => {
  const m = src("site/me.ts");
  assert.equal((m.match(/&pool=\$\{esc\(p\.pool\)\}&how=/g) || []).length, 2);
  assert.equal((m.match(/on Morph's servers: watch or Stop &amp; withdraw<\/a>/g) || []).length, 1);
  assert.match(src("site/keeper.ts"), /if \(find && want && find\.pool !== want\) why = /, "never another pool than the link's");
});

// ---------------- /api/hosted ----------------
const OUT = outDir("hosted-press-test"); mkdirSync(OUT, { recursive: true });
const mock = { name: "mocks", setup(b) {
  b.onResolve({ filter: /^@netlify\/blobs$/ }, () => ({ path: "blobs", namespace: "mock" }));
  b.onResolve({ filter: /\/lib\/dlmm\.mjs$/ }, () => ({ path: "dlmm", namespace: "mock" }));
  b.onLoad({ filter: /^blobs$/, namespace: "mock" }, () => ({ contents: `const m = globalThis.__hpBlobs ||= new Map(); export const getStore = ({ name }) => ({
    get: async (k) => m.has(name + "/" + k) ? JSON.parse(m.get(name + "/" + k)) : null, delete: async (k) => { m.delete(name + "/" + k); },
    setJSON: async (k, v) => { m.set(name + "/" + k, JSON.stringify(v)); },
    list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(name + "/" + prefix)).map((k) => ({ key: k.slice(name.length + 1) })) }) });`, loader: "js" }));
  b.onLoad({ filter: /^dlmm$/, namespace: "mock" }, () => ({ contents: `import { PublicKey } from "@solana/web3.js"; export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
    export const handle = (fn) => async (req) => { try { return new Response(JSON.stringify(await fn(req))); } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: e instanceof HttpError ? e.status : 502 }); } };
    const b58 = (s) => ({ toBase58: () => s }), T = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    export const connection = async () => ({ getBalance: async () => { const b = globalThis.__hpBal ?? 1e9; if (b === "down") throw new Error("rpc"); return b; }, getParsedTokenAccountsByOwner: async () => ({ value: globalThis.__hpCoin ? [{ account: { data: { parsed: { info: { tokenAmount: { amount: String(globalThis.__hpCoin) } } } } } }] : [] }), getLatestBlockhash: async () => ({ blockhash: "${KEEPER}" }), getMultipleAccountsInfo: async (ks) => { if (globalThis.__hpAcc === "down") throw new Error("rpc"); return ks.map((k) => globalThis.__hpAcc?.[k.toBase58()] || null); }, getParsedAccountInfo: async () => ({ value: { owner: new PublicKey(T), data: { parsed: { info: { decimals: 9 } } } } }) });
    export const loadPool = async () => ({ dlmm: { tokenX: { publicKey: b58("${MINT}"), owner: b58(T), mint: {} }, tokenY: { publicKey: b58("${SOL}"), owner: b58(T), mint: {} } } });
    export const withPriority = (tx) => tx;`, loader: "js", resolveDir: process.cwd() }));
} };
let fn = null;
async function call(q, body) {
  if (!fn) {
    await build({ entryPoints: ["netlify/functions/hosted.mjs"], bundle: true, platform: "node", format: "esm", outfile: `${OUT}/hosted.mjs`, logLevel: "error", banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" }, plugins: [mock] });
    fn = (await loadBuilt(`${OUT}/hosted.mjs`)).default;
  }
  const r = await fn(new Request(`https://x/api/hosted${q}`, body ? { method: "POST", body: JSON.stringify(body) } : {}));
  return { status: r.status, j: await r.json() };
}
const pk = () => Keypair.generate().publicKey.toBase58(), blobs = () => (globalThis.__hpBlobs ||= new Map());
const ask = (k, pool, action = "enroll", extra = { mix: "sol" }) => {
  const at = Date.now(), owner = k.publicKey.toBase58(), { options } = cleanHostedOptions(extra);
  return call("", { action, owner, pool, at, sig: bs58.encode(ed25519.sign(new TextEncoder().encode(hostedMessage(action, { owner, pool, at, ...options })), k.secretKey.slice(0, 32))), ...extra });
};
const put = (n, over = {}) => { for (let i = 0; i < n; i++) { const r = { owner: pk(), pool: pk(), mintX: MINT, mintY: SOL, status: "running", keeper: pk(), createdAt: 1, updatedAt: 1, settings: { mix: "sol" }, ...over }; if (over.pool === undefined) r.pool = pk(); blobs().set(`hosted/${r.owner}:${r.pool}`, JSON.stringify(r)); } };

process.env.MORPH_HOSTED_MAX = "4"; // the tests below fill 4 places; the default has its own check
const full = (n = 4) => { blobs().clear(); put(n); };
test("cap: 3 in all and 2 per owner by default (429); a keeper that has its place resumes, is funded and withdraws as ever", async () => {
  assert.deepEqual(hostedCaps({}), { total: 3, perOwner: 2 }); assert.deepEqual(hostedCaps({ MORPH_HOSTED_MAX: "40", MORPH_HOSTED_MAX_PER_OWNER: "x" }), { total: 40, perOwner: 2 });
  const k = Keypair.generate(), owner = k.publicKey.toBase58();
  full(3); put(3, { status: "withdrawn" }); put(2, { status: "creating", keeper: null }); // (stale requests and withdrawn ones take no place)
  assert.equal((await ask(k, pk())).status, 200, "the 4th");
  const no = await ask(Keypair.generate(), pk()); assert.equal(no.status, 429); assert.equal(no.j.error, HOSTED_FULL);
  for (const status of ["running", "ready", "failed", "withdrawing"]) {
    full(4); const pool = pk(); put(1, { owner, pool, status, updatedAt: Date.now() }); globalThis.__hpBal = 0;
    assert.equal((await ask(k, pool, "resume")).status, 200, status); assert.equal((await call(`?deposit=1&owner=${owner}&pool=${pool}&sol=0.6`)).status, 200); assert.equal((await ask(k, pool, "withdraw", {})).status, 200);
  }
  globalThis.__hpBal = 1e9; blobs().clear(); put(2, { owner });
  const mine = await ask(k, pk()); assert.equal(mine.status, 429); assert.match(mine.j.error, /already have 2 keepers.*Nothing was sent/);
  assert.equal(capRefusal([], owner, hostedCaps({ MORPH_HOSTED_MAX: "0" })), HOSTED_FULL, "0 closes new ones");
});

test("cap: starting a withdrawn, empty keeper again needs a place; one that holds anything (or can't be read) is never refused", async () => {
  const go = async (n, { sol = 0, coin = 0 } = {}) => { full(n); const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk(), id = `hosted/${owner}:${pool}`; put(1, { owner, pool, status: "withdrawn" }); const before = blobs().get(id);
    globalThis.__hpBal = sol; globalThis.__hpCoin = coin; const asked = (await call(`?places=${pool}&owner=${owner}`)).j.full, r = await ask(k, pool, "resume"); globalThis.__hpBal = 1e9; globalThis.__hpCoin = 0; return [r.status, blobs().get(id) === before, asked]; };
  assert.deepEqual(await go(4), [429, true, HOSTED_FULL], "refused, left as it was, and said before signing");
  assert.deepEqual(await go(3), [200, false, null], "a free place");
  assert.deepEqual(await go(4, { sol: 6e8 }), [200, false, null]); assert.deepEqual(await go(4, { coin: 5 }), [200, false, null]);
  assert.deepEqual(await go(4, { sol: "down" }), [200, false, null], "unreadable");
  assert.equal((await go(4, { sol: 5000 }))[0], 429, "dust isn't funds");
  // asked for but not started yet: it holds the place already
  full(3); const k = Keypair.generate(), pool = pk(); put(1, { owner: k.publicKey.toBase58(), pool, status: "withdrawn" }); globalThis.__hpBal = 0;
  assert.equal((await ask(k, pool, "resume")).status, 200); globalThis.__hpBal = 1e9; assert.equal((await ask(Keypair.generate(), pk())).status, 429);
});

test("cap: new keepers and restarts at the same moment can't overfill the last place, and a refused one leaves nothing behind", async () => {
  full(3); globalThis.__hpBal = 0; const again = Array.from({ length: 3 }, () => { const k = Keypair.generate(), pool = pk(); put(1, { owner: k.publicKey.toBase58(), pool, status: "withdrawn" }); return () => ask(k, pool, "resume"); });
  const restarts = await Promise.all(again.map((f) => f())); globalThis.__hpBal = 1e9;
  assert.equal(restarts.filter((r) => r.status === 200).length, 1); assert.equal([...blobs().values()].filter((v) => JSON.parse(v).request).length, 1, "the others are as before");
  full(3); const out = await Promise.all(Array.from({ length: 6 }, () => ask(Keypair.generate(), pk())));
  assert.equal(out.filter((r) => r.status === 200).length, 1); assert.ok(out.every((r) => r.status === 200 || r.status === 429)); assert.equal(blobs().size, 4);
});

test("/keeper: the card can be drawn again (a wallet connects while it says full): Download my keeper survives it", async () => {
  world.full = HOSTED_FULL;
  const p = keeperPage(fakeWallet()), { hrun, dl, kset, hdlslot } = { hrun: p.$("hrun"), dl: p.$("dl"), kset: p.$("kset"), hdlslot: p.$("hdlslot") };
  // as in a browser: what's inside the card goes when the card's HTML is replaced
  let html = hrun.innerHTML, at = "kset"; kset.insertBefore = (el) => { if (el === dl) at = "kset"; }; hdlslot.appendChild = (el) => { if (el === dl) at = "card"; };
  Object.defineProperty(hrun, "innerHTML", { get: () => html, set: (v) => { if (at === "card") at = "gone"; html = v; } });
  await p.showChoice(MINT); assert.equal(at, "card");
  const append = hdlslot.appendChild; hdlslot.appendChild = (el) => { assert.notEqual(at, "gone", "the button was deleted with the old card"); append(el); };
  await p.showChoice(MINT); assert.equal(at, "card");
});

test("full right now: said before anything is signed, on /keeper's button, in /app and in every signed start", async () => {
  world.full = HOSTED_FULL;
  const p = keeperPage(fakeWallet()); await p.showChoice(MINT);
  assert.match(p.els.hrun.innerHTML, /id="hgo" disabled>Full right now<\/button>/); assert.ok(p.els.hrun.innerHTML.includes(esc(HOSTED_FULL)));
  await p.runHosted(); assert.ok(p.stat().includes(esc(HOSTED_FULL)));
  const a = appPage(fakeWallet()); await a.runIt247(); assert.ok(log.findLast((x) => x[0] === "toast")[1].includes(esc(HOSTED_FULL)));
  assert.equal(asked("message") + asked("deposit") + log.filter((x) => x[0] === "card").length, 0);
  // a keeper that's there already only gets its deposit: never held up
  world.recs = [{ pool: POOL, mintX: MINT, mintY: SOL, status: "ready", keeper: KEEPER, settings: { mix: "sol" } }]; await appPage(fakeWallet()).runIt247(); assert.equal(asked("deposit"), 1);
  await flow.signHosted({ provider: fakeWallet(), owner: OWNER, action: "withdraw", pool: POOL }); assert.equal(asked("message"), 1, "a withdraw never asks");
  world.full = null; world.placesDown = true; world.recs = []; await appPage(fakeWallet()).runIt247(); assert.equal(asked("message"), 2, "an unread answer doesn't stop it: the server still checks");
});

test("cap: a keeper wallet nobody funded gives its place back after 2 hours, untouched, and can still be funded", async () => {
  blobs().clear(); const k = Keypair.generate(), owner = pk(), pool = pk(), H = 3_600_000;
  put(3); put(1, { owner, pool, status: "ready", updatedAt: Date.now() - H }); const id = `hosted/${owner}:${pool}`;
  assert.equal((await ask(k, pk())).status, 429, "an hour: still holds it");
  put(1, { owner, pool, status: "ready", updatedAt: Date.now() - 3 * H }); const before = blobs().get(id);
  assert.equal((await ask(k, pk())).status, 200); assert.equal(blobs().get(id), before, "left exactly as it was");
  assert.equal((await call(`?deposit=1&owner=${owner}&pool=${pool}&sol=0.6`)).status, 200);
  blobs().clear(); put(4, { updatedAt: 1 }); assert.equal((await ask(k, pk())).status, 429, "running ones always count");
});

test("cap: a renewal that loses the race is never taken back (its old wallet may already be put aside)", async () => {
  const run = async (renewal) => {
    blobs().clear(); put(3); blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version: "1.4.2", features: ["sniper", "dlmmPro"] }));
    const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk(), id = `hosted/${owner}:${pool}`;
    if (renewal) put(1, { owner, pool, status: "withdrawn", settings: { mix: "sol" }, subOrgId: "x" });
    const set = blobs().set; blobs().set = function (a, b) { set.call(this, a, b); if (a === id && JSON.parse(b).status === "creating") { this.set = set; put(1); } return this; }; // the last place goes the moment it's written
    const r = await ask(k, pool, "enroll", renewal ? { mix: "sol", sniper: true } : { mix: "sol" }); blobs().set = set;
    return [r.status, blobs().has(id) ? JSON.parse(blobs().get(id)).status : null, r.j.error];
  };
  assert.deepEqual((await run(true)).slice(0, 2), [200, "creating"]);
  assert.deepEqual((await run(false)).slice(0, 2), [429, null], "a first one is");
});

test("keeper setup: a link to a Backstop pool gets the main pool; another pool asked for is kept, an unknown one isn't swapped", () => {
  const m = { pool: "m", role: "main" }, o = { pool: "o", role: "other" }, b = { pool: "b", role: "backstop" };
  assert.equal(pickPool([m, o, b], "b"), m); assert.equal(pickPool([m, o, b], "o"), o); assert.equal(pickPool([m, o, b], null), m);
  assert.equal(pickPool([m, b], "zzz"), undefined); assert.equal(pickPool([b], "b"), undefined);
});

test("deposit amounts: a 9-decimal coin goes out to the last unit, and more decimals than it has are refused", async () => {
  blobs().clear(); const owner = pk(), pool = pk(); put(1, { owner, pool });
  const dep = (q) => call(`?deposit=1&owner=${owner}&pool=${pool}&${q}`);
  const r = await dep("sol=0.6&coin=16777217.123456789"); assert.equal(r.status, 200, r.j.error);
  const a = flow.depositAmounts(Transaction.from(Buffer.from(r.j.tx, "base64")));
  assert.equal(a.lamports, 600000000n); assert.equal(a.units, 16777217123456789n);
  assert.notEqual(BigInt(Math.round(16777217.123456789 * 1e9)), a.units, "what rounding would have sent");
  for (const [q, m] of [["sol=0.0000000001", /9 decimal/], ["coin=1.0000000001", /9 decimal/], ["sol=1e-7", /plain number/], ["sol=-1", /plain number/], ["coin=99999999999999999999", /too big/], ["sol=0&coin=0.0", /Set an amount/]]) { const x = await dep(q); assert.equal(x.status, 400, q); assert.match(x.j.error, m); }
});

test("start at graduation: enroll only, once Morph Guardian knows it, on a coin with a launch curve; it waits without a place even when the servers are full", async () => {
  const { pumpCurvePda, PROGRAM_OF } = await import("../netlify/lib/venues.mjs");
  const curve = Buffer.alloc(151); Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]).copy(curve); curve.writeBigUInt64LE(1n, 8);
  const k = Keypair.generate(), owner = k.publicKey.toBase58(), pool = pk(), opts = { mix: "sol", gradStart: true }, beat = (version) => blobs().set("guardian/beat", JSON.stringify({ at: Date.now(), version, features: [] }));
  full(4); globalThis.__hpBal = 1e9; globalThis.__hpAcc = { [pumpCurvePda(MINT)]: { owner: new PublicKey(PROGRAM_OF.pumpfun), data: curve } };
  beat("1.5.0"); let r = await ask(k, pool, "enroll", opts); assert.equal(r.status, 409); assert.match(r.j.error, /isn't available yet/); assert.equal((await call(`?owner=${owner}`)).j.grad, false);
  beat("1.6.0"); assert.equal((await call(`?places=${pool}&owner=${owner}`)).j.full, HOSTED_FULL); assert.equal((await call(`?places=${pool}&owner=${owner}&grad=1`)).j.full, null);
  const acc = globalThis.__hpAcc; globalThis.__hpAcc = {}; r = await ask(k, pool, "enroll", opts); assert.equal(r.status, 400); assert.match(r.j.error, /launch curve/);
  globalThis.__hpAcc = "down"; assert.equal((await ask(k, pool, "enroll", opts)).status, 503); assert.ok(!blobs().has(`hosted/${owner}:${pool}`), "nothing stored");
  globalThis.__hpAcc = acc; r = await ask(k, pool, "enroll", opts); assert.equal(r.status, 200); assert.equal(r.j.keeper.settings.gradStart, true); assert.equal(r.j.keeper.status, "creating");
  assert.ok((await call("?guardian=1")).j.caps.total === 4);
  // the signed line is what the guardian checks: the same request without it doesn't carry its signature
  const rec = JSON.parse(blobs().get(`hosted/${owner}:${pool}`)); assert.equal(rec.signed.gradStart, true);
  // pressing Start: only on a waiting keeper, only once the coin has graduated; a withdraw takes it back
  const at = (o) => blobs().set(`hosted/${owner}:${pool}`, JSON.stringify({ ...rec, signed: null, keeper: pk(), status: "ready", ...o })), now = () => JSON.parse(blobs().get(`hosted/${owner}:${pool}`)).settings;
  at(); r = await ask(k, pool, "resume", { gradGo: true }); assert.equal(r.status, 409); assert.match(r.j.error, /hasn't graduated/); assert.equal(now().gradGo, undefined);
  at({ settings: { mix: "sol" } }); assert.equal((await ask(k, pool, "resume", { gradGo: true })).status, 400);
  at({ status: "withdrawn" }); assert.equal((await ask(k, pool, "resume", { gradGo: true })).status, 409);
  at({ settings: { ...rec.settings, gradGo: true } }); r = await ask(k, pool, "resume", { volShape: true }); assert.equal(r.status, 200); assert.equal(now().gradGo, true, "a switch right after Start doesn't take it back");
  r = await ask(k, pool, "withdraw", {}); assert.equal(r.status, 200); assert.equal(now().gradGo, undefined); assert.equal(now().gradStart, true);
  // a keeper that exists can't be switched to it; a normal one still needs a place
  blobs().set(`hosted/${owner}:${pool}`, JSON.stringify({ ...rec, status: "ready", keeper: KEEPER })); await new Promise((x) => setTimeout(x, 2));
  assert.equal((await ask(k, pool, "resume", opts)).status, 400); assert.equal((await ask(Keypair.generate(), pk())).status, 429);
  globalThis.__hpAcc = null;
});
