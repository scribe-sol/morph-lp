// Phase 9: install Morph as an app + app alerts.
//  - site/alerts-core.mjs: which changes alert, once, with thresholds and cooldowns
//  - site/manifest.webmanifest + icons + every page's head
//  - site/sw.js: never touches /api/*, caches only what it should, notification clicks stay on the site
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import vm from "node:vm";
import {
  diffAlerts, normalizePrefs, poolsFromMine, eventsFromGuardian, hostedFromApi, truthFromReport, pctText, plain,
  OUT_COOLDOWN_MS, MAX_PER_TYPE, DEFAULT_PREFS, POLL_MS, POLL_HIDDEN_MS,
} from "../site/alerts-core.mjs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const W = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const W2 = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const P1 = "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG";
const P2 = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
const ON = { ...DEFAULT_PREFS, on: true, wallet: W };
const T0 = 1_800_000_000_000;

const pool = (p, inRange, extra = {}) => ({ key: `${W}:${p}`, pool: p, owner: W, pair: p === P1 ? "MORPH/SOL" : "BONK/SOL", inRange, binsOut: inRange ? 0 : 4, ...extra });
const snap = (over = {}) => ({ wallet: W, pools: null, guardianEvents: null, hosted: null, truth: null, ...over });
const run = (steps, prefs = ON) => {
  let st = null; const all = [];
  steps.forEach(([s, at], i) => { const r = diffAlerts(st, s, prefs, at ?? T0 + i * 120_000); st = r.state; all.push(r.alerts); });
  return { st, all };
};

// ---------- out of range ----------
test("out of range: the first look never alerts, even if already out", () => {
  const { all } = run([[snap({ pools: [pool(P1, false), pool(P2, true)] })]]);
  assert.deepEqual(all[0], []);
});
test("out of range: in → out alerts once; staying out doesn't repeat", () => {
  const { all } = run([[snap({ pools: [pool(P1, true)] })], [snap({ pools: [pool(P1, false)] })], [snap({ pools: [pool(P1, false)] })], [snap({ pools: [pool(P1, false)] })]]);
  assert.equal(all[1].length, 1);
  assert.equal(all[1][0].type, "range");
  assert.match(all[1][0].title, /MORPH\/SOL is out of range/);
  assert.match(all[1][0].body, /4 bins outside/);
  assert.equal(all[2].length + all[3].length, 0);
});
test("out of range: flapping at the edge alerts again only after the cooldown", () => {
  const t = (m) => T0 + m * 60_000;
  const { all } = run([
    [snap({ pools: [pool(P1, true)] }), t(0)], [snap({ pools: [pool(P1, false)] }), t(2)],
    [snap({ pools: [pool(P1, true)] }), t(4)], [snap({ pools: [pool(P1, false)] }), t(6)], // within 30 min: quiet
    [snap({ pools: [pool(P1, true)] }), t(40)], [snap({ pools: [pool(P1, false)] }), t(2 + OUT_COOLDOWN_MS / 60_000 + 1)],
  ]);
  assert.deepEqual(all.map((a) => a.length), [0, 1, 0, 0, 0, 1]);
});
test("out of range: a new position that shows up out of range is a starting point, not an alert", () => {
  const { all } = run([[snap({ pools: [pool(P1, true)] })], [snap({ pools: [pool(P1, true), pool(P2, false)] })]]);
  assert.deepEqual(all[1], []);
});
test("a part that couldn't be read (null) changes nothing", () => {
  const { all } = run([[snap({ pools: [pool(P1, true)] })], [snap({ pools: null })], [snap({ pools: [pool(P1, false)] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 0, 1]); // the in-range memory survived the failed read
});
test("a turned-off alert type forgets; turned back on, it starts from a fresh first look (nothing replays)", () => {
  const off = { ...ON, range: false, truth: false, guardian: false };
  let r = diffAlerts(null, snap({ pools: [pool(P1, true)], truth: [tc(1)], guardianEvents: [ev("a")] }), ON, T0);
  r = diffAlerts(r.state, snap({ pools: [pool(P1, false)], truth: null, guardianEvents: null }), off, T0 + 1);
  assert.deepEqual(r.alerts, []);
  assert.equal(r.state.pools, undefined); assert.equal(r.state.truth, undefined); assert.equal(r.state.seen, undefined);
  // back on: everything as it stands now is the new starting point
  r = diffAlerts(r.state, snap({ pools: [pool(P1, false)], truth: [tc(9)], guardianEvents: [ev("a"), ev("b")] }), ON, T0 + 2);
  assert.deepEqual(r.alerts, []);
  r = diffAlerts(r.state, snap({ pools: [pool(P1, false)], truth: [tc(9.5)], guardianEvents: [ev("a"), ev("b")] }), ON, T0 + 3);
  assert.deepEqual(r.alerts, []);
});
test("watching a different wallet starts over (no alerts from the old wallet's memory)", () => {
  let r = diffAlerts(null, snap({ pools: [pool(P1, true)] }), ON, T0);
  r = diffAlerts(r.state, { ...snap({ pools: [pool(P1, false)] }), wallet: W2 }, { ...ON, wallet: W2 }, T0 + 1);
  assert.deepEqual(r.alerts, []);
  assert.equal(r.state.wallet, W2);
});

// ---------- Guardian ----------
const ev = (id, ok = true) => ({ id, at: T0, kind: "pull", ok, pool: P1, pair: "MORPH/SOL", dropPct: 12.34, minutes: 15 });
test("Guardian: existing events are the starting point; a new id alerts once", () => {
  const { all } = run([[snap({ guardianEvents: [ev("a"), ev("b")] })], [snap({ guardianEvents: [ev("c"), ev("a"), ev("b")] })], [snap({ guardianEvents: [ev("c"), ev("a"), ev("b")] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 1, 0]);
  assert.match(all[1][0].title, /Guardian pulled MORPH\/SOL/);
  assert.match(all[1][0].body, /fell 12.3% in 15 min/);
});
test("Guardian: a pull that didn't go through says so", () => {
  const { all } = run([[snap({ guardianEvents: [] })], [snap({ guardianEvents: [ev("x", false)] })]]);
  assert.match(all[1][0].title, /tried to pull/);
  assert.match(all[1][0].body, /didn't go through/);
});
test("Guardian: an event that drops out of the API's last-20 window and comes back isn't new", () => {
  const { all } = run([[snap({ guardianEvents: [ev("a")] })], [snap({ guardianEvents: [] })], [snap({ guardianEvents: [ev("a")] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 0, 0]);
});
test("many new things of one type in one check become one summary", () => {
  const many = Array.from({ length: MAX_PER_TYPE + 2 }, (_, i) => ev(`n${i}`));
  const { all } = run([[snap({ guardianEvents: [] })], [snap({ guardianEvents: many })]]);
  assert.equal(all[1].length, 1);
  assert.match(all[1][0].title, new RegExp(`^${MAX_PER_TYPE + 2} Guardian`));
});
test("hosted keeper: running → withdrawing → withdrawn alerts once for each step; repeats don't", () => {
  const h = (status) => snap({ hosted: [{ key: P1, pool: P1, keeper: W2, status }], pairs: { [P1]: "MORPH/SOL" } });
  const { all } = run([[h("running")], [h("withdrawing")], [h("withdrawing")], [h("withdrawn")], [h("withdrawn")]]);
  assert.deepEqual(all.map((a) => a.length), [0, 1, 0, 1, 0]);
  assert.match(all[1][0].title, /withdrawing: MORPH\/SOL/);
  assert.match(all[3][0].title, /withdrawn: MORPH\/SOL/);
});
test("hosted keeper: already withdrawn when first seen is not an alert", () => {
  const { all } = run([[snap({ hosted: [{ key: P1, pool: P1, keeper: W2, status: "withdrawn" }] })]]);
  assert.deepEqual(all[0], []);
});

// ---------- Truth Card ----------
const tc = (pct, key = `${W}:${P1}`) => ({ key, pool: P1, owner: "", coin: "", pair: "MORPH/SOL", pct, vsSol: null });
test("Truth Card: small moves don't alert; drift that adds up past the threshold alerts once and re-bases", () => {
  const { all, st } = run([[snap({ truth: [tc(1)] })], [snap({ truth: [tc(1.9)] })], [snap({ truth: [tc(2.5)] })], [snap({ truth: [tc(3.1)] })], [snap({ truth: [tc(3.4)] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 0, 0, 1, 0]); // 1 → 3.1 is 2.1 points (default 2)
  assert.equal(all[3][0].body, "Now +3.10% vs holding (was +1.00%).");
  assert.match(all[3][0].title, /Truth Card up/);
  assert.equal(st.truth[`${W}:${P1}`].pct, 3.1);
});
test("Truth Card: the chosen threshold is used", () => {
  const five = { ...ON, truthPts: 5 };
  const { all } = run([[snap({ truth: [tc(0.6)] })], [snap({ truth: [tc(4.5)] })], [snap({ truth: [tc(5.7)] })]], five);
  assert.deepEqual(all.map((a) => a.length), [0, 0, 1]);
});
test("Truth Card: crossing from ahead to behind alerts even under the threshold, but not for a hair", () => {
  const { all } = run([[snap({ truth: [tc(0.4)] })], [snap({ truth: [tc(-0.3)] })], [snap({ truth: [tc(-0.1)] })], [snap({ truth: [tc(0.1)] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 1, 0, 0]);
  assert.match(all[1][0].body, /now behind holding/);
  assert.match(all[1][0].title, /Truth Card down/);
});
test("Truth Card: a pool that couldn't be read keeps its starting point", () => {
  const { all } = run([[snap({ truth: [tc(1)] })], [snap({ truth: [tc(NaN)] })], [snap({ truth: [tc(3.5)] })]]);
  assert.deepEqual(all.map((a) => a.length), [0, 0, 1]);
  assert.match(all[2][0].body, /was \+1.00%/);
});
test("Truth Card numbers are plain decimals, never scientific notation", () => {
  assert.equal(pctText(0.0000001), "0.00%");
  assert.equal(pctText(-12.346), "-12.35%");
  assert.equal(pctText(3), "+3.00%");
  assert.ok(!/e[-+]?\d/.test(pctText(1e-9) + pctText(-1e-7)));
});

// ---------- reading the APIs ----------
test("normalizePrefs: unknown and bad values fall back to safe defaults", () => {
  const p = normalizePrefs({ on: "yes", wallet: "not a wallet", range: false, truthPts: 3, evil: 1 });
  assert.deepEqual(p, { ...DEFAULT_PREFS, range: false });
  assert.deepEqual(normalizePrefs(null), { ...DEFAULT_PREFS });
  assert.equal(normalizePrefs({ wallet: W, truthPts: "5" }).truthPts, 5);
});
test("poolsFromMine / eventsFromGuardian / hostedFromApi read the existing API shapes", () => {
  const m = poolsFromMine({ pools: [{ pool: P1, symX: "$MORPH", symY: "SOL", inRange: false, binsOut: 7, keeper: { at: 1 } }, { pool: P2, inRange: true, keeper: { backstopOf: P1 } }, { pool: "bad", inRange: true }] }, W);
  assert.equal(m.length, 2);
  assert.deepEqual(m[0], { key: `${W}:${P1}`, pool: P1, owner: W, inRange: false, binsOut: 7, pair: "MORPH/SOL", keeper: true });
  assert.equal(m[1].keeper, false); // a Backstop pool's Truth Card is the main pool's
  assert.equal(poolsFromMine({ error: "x" }, W), null);
  assert.deepEqual(eventsFromGuardian({ configured: false }), []);
  assert.equal(eventsFromGuardian(null), null);
  assert.equal(eventsFromGuardian({ events: [ev("a"), { nope: 1 }] }).length, 1);
  assert.deepEqual(hostedFromApi({ keepers: [{ pool: P1, keeper: W2, status: "running" }, { pool: P2 }] }), [{ key: P1, pool: P1, keeper: W2, status: "running" }]);
});
test("truthFromReport: the same headline /live shows (the chosen mix first, else vs simply holding)", () => {
  assert.equal(truthFromReport({ none: true }), null);
  assert.equal(truthFromReport({ armor: {} }), null);
  assert.deepEqual(truthFromReport({ armor: { truth: { vsBasisSol: 0.5, holdBasisSol: 10, vsBasisPct: 5, vsHoldSol: 1, vsHoldPct: 9 } } }), { pct: 5, vsSol: 0.5 });
  assert.deepEqual(truthFromReport({ armor: { truth: { vsHoldSol: -0.2, holdSol: 4, vsHoldPct: null } } }), { pct: -5, vsSol: -0.2 });
  assert.equal(truthFromReport({ armor: { truth: { vsHoldSol: 1, holdSol: 0 } } }), null);
});

// ---------- manifest, icons, pages ----------
const pngSize = (p) => { const b = readFileSync(new URL(`../site${p}`, import.meta.url)); assert.equal(b.toString("ascii", 1, 4), "PNG", p); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };
test("manifest: valid, dark, standalone, with real 192/512 and maskable icons", () => {
  const m = JSON.parse(src("site/manifest.webmanifest"));
  assert.equal(m.name, "Morph");
  assert.equal(m.short_name, "Morph");
  assert.equal(m.display, "standalone");
  assert.equal(m.theme_color, "#0b0a0f");
  assert.equal(m.background_color, "#0b0a0f");
  assert.equal(m.scope, "/");
  assert.ok(m.start_url.startsWith("/"));
  for (const i of m.icons) {
    assert.ok(i.src.startsWith("/") && existsSync(new URL(`../site${i.src}`, import.meta.url)), i.src);
    const [w, h] = pngSize(i.src);
    assert.equal(`${w}x${h}`, i.sizes, i.src);
    assert.equal(i.type, "image/png");
  }
  for (const purpose of ["any", "maskable"]) for (const size of ["192x192", "512x512"])
    assert.ok(m.icons.some((i) => i.purpose === purpose && i.sizes === size), `${purpose} ${size}`);
  assert.deepEqual(pngSize("/apple-touch-icon.png"), [180, 180]);
});
test("every page links the manifest, the touch icon and the theme colour", () => {
  const pages = readdirSync(new URL("../site/", import.meta.url)).filter((f) => f.endsWith(".html"));
  assert.ok(pages.length >= 15);
  for (const f of pages) {
    const head = src(`site/${f}`).split("</head>")[0];
    assert.match(head, /<link rel="manifest" href="\/manifest.webmanifest">/, f);
    assert.match(head, /<link rel="apple-touch-icon" href="\/apple-touch-icon.png">/, f);
    assert.equal((head.match(/name="theme-color" content="#0b0a0f"/g) || []).length, 1, f);
    assert.match(src(`site/${f}`), /<script src="\/menu.js"/, `${f} loads menu.js (service worker + alerts)`);
  }
});
test("build.ts ships the manifest and the service worker", () => {
  const b = src("site/build.ts");
  assert.match(b, /webmanifest/);
  assert.match(b, /\$\{out\}\/sw\.js/);
  assert.match(b, /__MORPH_BUILD__/);
  assert.match(src("netlify.toml"), /for = "\/sw.js"[\s\S]*?Cache-Control = "no-cache"/);
});
test("the alerts never ask for keys or signatures and say they only work while open", () => {
  const code = src("site/alerts.ts") + src("site/alerts-core.mjs") + src("site/alerts-panel.ts");
  assert.ok(!/signMessage|signTransaction|secretKey|privateKey|method:\s*"POST"/.test(code));
  assert.match(src("site/alerts-panel.ts"), /only work while Morph is open/);
  assert.match(src("site/alerts-panel.ts"), /no server push/);
  for (const api of ["/api/mine?owner=", "/api/guardian?owner=", "/api/hosted?owner=", "/api/swarm?pool="]) assert.ok(src("site/alerts.ts").includes(api), api);
});

// ---------- service worker ----------
function loadSw() {
  const listeners = {}, puts = [], opened = [], focused = [];
  const store = new Map();
  const cache = { match: async (k) => store.get(typeof k === "string" ? k : k.url) || undefined, put: async (k, r) => { puts.push(typeof k === "string" ? k : k.url); store.set(typeof k === "string" ? k : k.url, r); } };
  let net = 0;
  const ctx = {
    URL, Response: class { constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.ok = this.status >= 200 && this.status < 300; this.type = "basic"; } clone() { return this; } },
    console,
    caches: { open: async () => cache, keys: async () => ["morph-old", "other-app"], delete: async () => true },
    fetch: async (req) => { net++; return { ok: true, status: 200, type: "basic", url: req.url, clone() { return this; } }; },
    self: null,
  };
  ctx.self = {
    location: { origin: "https://morphliquidity.fun" },
    addEventListener: (t, f) => { listeners[t] = f; }, skipWaiting: () => {},
    clients: { claim: async () => {}, matchAll: async () => [{ url: "https://morphliquidity.fun/live", focus: async function () { focused.push(this.url); } }], openWindow: async (u) => { opened.push(u); } },
  };
  vm.createContext(ctx);
  vm.runInContext(src("site/sw.js"), ctx);
  const fire = async (url, { method = "GET", mode = "cors" } = {}) => {
    let p = null;
    listeners.fetch({ request: { url, method, mode }, respondWith: (x) => { p = x; } });
    if (p) await p;
    return !!p;
  };
  return { ctx, listeners, puts, opened, focused, fire, net: () => net };
}
test("service worker: /api/*, POSTs, other sites and downloads are never handled or cached", async () => {
  const sw = loadSw();
  for (const u of ["https://morphliquidity.fun/api/mine?owner=" + W, "https://morphliquidity.fun/api/gt/networks/solana/pools/x", "https://morphliquidity.fun/api/guardian",
    "https://morphliquidity.fun/.netlify/functions/x", "https://morphliquidity.fun/keeper/morph-keeper.mjs", "https://morphliquidity.fun/guardian/install.sh",
    "https://morphliquidity.fun/sdk/morph.mjs", "https://morphliquidity.fun/metrics/summary.json", "https://unpkg.com/@solana/web3.js@1.99.0/lib/index.iife.min.js", "https://morphliquidity.fun/sw.js"])
    assert.equal(await sw.fire(u), false, u);
  assert.equal(await sw.fire("https://morphliquidity.fun/app", { method: "POST", mode: "navigate" }), false);
  // and even after lots of normal traffic, nothing under /api/ ever lands in the cache
  for (const u of ["/", "/me?wallet=" + W, "/menu.js?v=abc", "/logo.png", "/worker.js", "/styles.css?v=1"]) await sw.fire(`https://morphliquidity.fun${u}`, { mode: u.includes(".") ? "cors" : "navigate" });
  assert.ok(sw.puts.length > 0);
  assert.ok(sw.puts.every((k) => !new URL(k).pathname.startsWith("/api/")), sw.puts.join(" "));
});
test("service worker: pages network-first, images and versioned bundles cache-first", async () => {
  const sw = loadSw();
  const r = (u, mode = "cors") => sw.ctx.routeFor(new URL(u), { method: "GET", mode });
  assert.equal(r("https://morphliquidity.fun/me", "navigate"), "network-first");
  assert.equal(r("https://morphliquidity.fun/docs.html"), "network-first");
  assert.equal(r("https://morphliquidity.fun/menu.js?v=1a2b"), "cache-first");
  assert.equal(r("https://morphliquidity.fun/worker.js"), "network-first"); // unversioned: never stale after a deploy
  assert.equal(r("https://morphliquidity.fun/icon-192.png"), "cache-first");
  assert.equal(r("https://morphliquidity.fun/api/positions"), "pass");
  // cache-first really serves the second request from the cache
  await sw.fire("https://morphliquidity.fun/menu.js?v=1"); await sw.fire("https://morphliquidity.fun/menu.js?v=1");
  assert.equal(sw.net(), 1);
  // pages are stored without the query string
  await sw.fire("https://morphliquidity.fun/app?ca=abc", { mode: "navigate" });
  assert.ok(sw.puts.includes("https://morphliquidity.fun/app"));
});
test("service worker: a notification click only ever opens a page on this site", async () => {
  const sw = loadSw();
  const click = async (url) => { let p; sw.listeners.notificationclick({ notification: { data: { url }, close() {} }, waitUntil: (x) => { p = x; } }); await p; };
  await click("https://evil.example/phish");
  await click("javascript:alert(1)");
  await click("/me?wallet=" + W);
  await click("/live?coin=x");
  assert.deepEqual(sw.opened, ["/me", "/me", `/me?wallet=${W}`]);
  assert.deepEqual(sw.focused, ["https://morphliquidity.fun/live"]); // already open: focused, not navigated
});
test("service worker: the build id placeholder is in the source (build.ts fills it in)", () => {
  assert.match(src("site/sw.js"), /const BUILD = "__MORPH_BUILD__"/);
});

// ---------- review fixes ----------
test("coin symbols are cleaned before they go into a notification", () => {
  assert.equal(plain("$BON\u202eK\u0007"), "BONK");
  assert.equal(plain("A".repeat(40)).length, 24);
  assert.equal(plain(null), "");
  assert.match(src("site/alerts.ts"), /plain\(p\?\.symX\)/);
});
test("polling slows to every 5 minutes in the background; the panel says phones only check on screen", () => {
  assert.equal(POLL_MS, 2 * 60_000);
  assert.equal(POLL_HIDDEN_MS, 5 * 60_000);
  assert.match(src("site/alerts.ts"), /document\.hidden \? POLL_HIDDEN_MS : POLL_MS/);
  assert.match(src("site/alerts-panel.ts"), /On phones, it only checks while Morph is on screen\./);
});
test("calls are skipped for alert types that are off", () => {
  const a = src("site/alerts.ts");
  assert.match(a, /const targets = !prefs\.truth \? \[\]/);
  assert.match(a, /prefs\.range \? await Promise\.all\(keepers\.map/);
  assert.match(a, /prefs\.guardian \? getJson\(`\/api\/guardian/);
});
test("a plain (non-service-worker) notification click never navigates the current tab", () => {
  const a = src("site/alerts.ts");
  assert.ok(!/location\.href\s*=/.test(a) && !/location\.assign|location\.replace/.test(a));
  assert.match(a, /window\.open\(u\.href, "_blank", "noopener"\)/);
});
test("kill switch: the OFF service worker has no fetch handler, clears Morph's caches and unregisters", async () => {
  const listeners = {}, deleted = []; let unregistered = false, skipped = false;
  const ctx = {
    caches: { keys: async () => ["morph-abc", "morph-def", "someone-else"], delete: async (k) => { deleted.push(k); return true; } },
    self: { addEventListener: (t, f) => { listeners[t] = f; }, skipWaiting: () => { skipped = true; }, registration: { unregister: async () => { unregistered = true; return true; } } },
  };
  vm.createContext(ctx);
  vm.runInContext(src("site/sw-off.js"), ctx);
  assert.equal(listeners.fetch, undefined);
  assert.equal(listeners.notificationclick, undefined);
  listeners.install({}); assert.ok(skipped);
  let p; listeners.activate({ waitUntil: (x) => { p = x; } }); await p;
  assert.deepEqual(deleted, ["morph-abc", "morph-def"]);
  assert.ok(unregistered);
  assert.ok(!/addEventListener\(\s*["']fetch/.test(src("site/sw-off.js")));
});
test("kill switch: build.ts ships sw-off.js and tells pages to unregister when MORPH_SW_OFF=1", () => {
  const b = src("site/build.ts"), pw = src("site/pwa.ts");
  assert.match(b, /process\.env\.MORPH_SW_OFF === "1"/);
  assert.match(b, /SW_OFF \? readFileSync\("site\/sw-off\.js"/);
  assert.match(b, /define: \{ __SW_OFF__: JSON\.stringify\(SW_OFF\)[,\s}]/);
  assert.match(pw, /__SW_OFF__\) \{[\s\S]*?getRegistrations\(\)\.then\(\(rs\) => rs\.forEach\(\(r\) => r\.unregister\(\)\)\)[\s\S]*?return;/);
  assert.match(src("site/sw.js").split("\n")[0], /^\/\/ Kill switch: .*MORPH_SW_OFF=1/);
});
