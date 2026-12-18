// Share links (Phase 9): every page's preview tags, the static cards, the per-pool card (/api/og) and the /live
// edge function. Run: node --test test/share-links.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { inflateSync } from "node:zlib";
import {
  SITE, MORPH_MINT, SEED, isAddr, parseShare, shareQuery, liveShareUrl, ogImageUrl, plainNum, signedNum, pctText,
  cardModel, loadShare, rewriteMeta, isPreviewBot, within,
} from "../netlify/lib/share.mjs";
import { renderCard, canDraw } from "../netlify/lib/og-render.mjs";

const POOL = SEED[0].pool, OWNER = SEED[0].owner;
const OTHER = "So11111111111111111111111111111111111111112";
const pages = readdirSync("site").filter((f) => f.endsWith(".html"));
const metaOf = (html, attr, key) => [...html.matchAll(new RegExp(`<meta ${attr}="${key}" content="([^"]*)">`, "g"))].map((m) => m[1]);
const pngSize = (buf) => ({ sig: buf.subarray(0, 8).toString("hex"), w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) });

test("every page has one set of share tags", () => {
  assert.ok(pages.length >= 15);
  for (const f of pages) {
    const h = readFileSync(`site/${f}`, "utf8"), name = f.replace(/\.html$/, "");
    for (const k of ["og:site_name", "og:type", "og:title", "og:description", "og:url", "og:image", "og:image:width", "og:image:height"]) {
      assert.equal(metaOf(h, "property", k).length, 1, `${f}: exactly one ${k}`);
    }
    assert.deepEqual(metaOf(h, "name", "twitter:card"), ["summary_large_image"], `${f}: twitter:card`);
    assert.equal(metaOf(h, "property", "og:site_name")[0], "Morph");
    assert.equal(metaOf(h, "property", "og:url")[0], name === "index" ? `${SITE}/` : `${SITE}/${name}`, `${f}: og:url`);
    const d = metaOf(h, "property", "og:description")[0];
    assert.ok(d.length > 20 && d.length <= 160 && !/\n/.test(d), `${f}: one plain line`);
    for (const t of [d, metaOf(h, "property", "og:title")[0], h.match(/<title>([^<]*)<\/title>/)[1]]) assert.ok(!/\$MORPH|audited/i.test(t), `${f}: wording`);
    // the tags sit in <head>, before any page script
    assert.ok(h.indexOf('property="og:image"') < h.indexOf("</head>"));
  }
  // descriptions are page-specific
  const ds = pages.map((f) => metaOf(readFileSync(`site/${f}`, "utf8"), "property", "og:description")[0]);
  assert.equal(new Set(ds).size, ds.length);
});

test("og:image URLs are absolute and the files exist, 1200x630 PNG under 150 KB", () => {
  for (const f of pages) {
    const img = metaOf(readFileSync(`site/${f}`, "utf8"), "property", "og:image")[0];
    assert.match(img, /^https:\/\/morphliquidity\.fun\/og\/[a-z]+\.png$/, `${f}: absolute https`);
    const file = `site${new URL(img).pathname}`;
    assert.ok(existsSync(file), `${file} exists`);
  }
  for (const n of ["default", "app", "run", "discover", "stats", "docs", "me", "live"]) {
    const file = `site/og/${n}.png`, b = readFileSync(file), s = pngSize(b);
    assert.equal(s.sig, "89504e470d0a1a0a");
    assert.equal(s.w, 1200); assert.equal(s.h, 630);
    assert.ok(statSync(file).size < 150_000, `${file} under 150 KB`);
  }
  // site/build.ts copies them into the published site
  assert.match(readFileSync("site/build.ts", "utf8"), /readdirSync\("site\/og"\)[\s\S]*copyFileSync\(`site\/og\/\$\{f\}`, `\$\{out\}\/og\/\$\{f\}`\)/);
});

test("addresses in a share link are checked strictly", () => {
  const P = (s) => parseShare(new URLSearchParams(s));
  assert.ok(isAddr(POOL) && isAddr(OWNER) && isAddr(MORPH_MINT));
  for (const bad of ["", "abc", "0".repeat(40), "O".repeat(40), "I".repeat(40), "l".repeat(40), "1".repeat(31), "1".repeat(45),
    `${POOL} `, `${POOL}"><script>`, `${POOL}%00`, "../../etc/passwd"]) {
    assert.equal(isAddr(bad), false, JSON.stringify(bad));
    const p = P(`pool=${encodeURIComponent(bad)}`);
    assert.equal(p.ok, false, `pool=${bad}`);
    assert.equal(p.pool, "");
  }
  assert.equal(isAddr("1".repeat(32)), true);
  assert.equal(isAddr("z".repeat(44)), true);
  assert.deepEqual(P(""), { any: false, ok: true, coin: MORPH_MINT, pool: "", owner: "" });
  assert.deepEqual(P(`pool=${POOL}`), { any: true, ok: true, coin: MORPH_MINT, pool: POOL, owner: "" });
  assert.deepEqual(P(`coin=${OTHER}&pool=${POOL}&owner=${OWNER}&utm_source=x`), { any: true, ok: true, coin: OTHER, pool: POOL, owner: OWNER });
  // one bad address: nothing from the link is used
  assert.equal(P(`coin=${OTHER}&owner=nope`).ok, false);
  assert.equal(P(`coin=${OTHER}&owner=nope`).coin, MORPH_MINT);
  // Morph Hook (EVM) links are left alone
  assert.equal(P("chain=base&hook=0x1111111111111111111111111111111111111111&coin=0x2222222222222222222222222222222222222222").ok, false);
});

test("the shared URL is clean: coin, pool, owner only", () => {
  assert.equal(shareQuery({ coin: OTHER, pool: POOL, owner: "" }), `coin=${OTHER}&pool=${POOL}`);
  assert.equal(shareQuery({ coin: "x<y", pool: POOL }), `pool=${POOL}`);
  assert.equal(liveShareUrl({ coin: OTHER, pool: POOL, owner: OWNER }), `${SITE}/live?coin=${OTHER}&pool=${POOL}&owner=${OWNER}`);
  assert.equal(liveShareUrl({ coin: OTHER }, "http://localhost:8888", "armor"), `http://localhost:8888/live?coin=${OTHER}#armor`);
  assert.equal(liveShareUrl({}), `${SITE}/live`);
  assert.equal(ogImageUrl({ coin: OTHER, pool: POOL }), `${SITE}/api/og?coin=${OTHER}&pool=${POOL}`);
});

test("numbers are plain decimals, never scientific notation", () => {
  assert.equal(plainNum(0.00000018), "0");
  assert.equal(plainNum(0.04213), "0.0421");
  assert.equal(plainNum(1.23456), "1.235");
  assert.equal(plainNum(12.3456), "12.35");
  assert.equal(plainNum(1234.5), "1,235");
  assert.equal(plainNum(NaN), "0");
  assert.equal(signedNum(0.5), "+0.5000");
  assert.equal(signedNum(-0.5), "−0.5000");
  assert.equal(signedNum(-0.00001), "0");
  assert.equal(pctText(3.14), "+3.1%");
  assert.equal(pctText(-12), "−12%");
  assert.equal(pctText(100), "+100%");
  assert.equal(pctText(null), null);
  for (const v of [1e-9, 1e-7, 5e21, -3e-12]) assert.ok(!/e/i.test(plainNum(v)) && !/e/i.test(signedNum(v)), String(v));
});

test("the card says what the keeper reported, losses included, and nothing when there's no report", () => {
  const now = Date.UTC(2026, 11, 18, 12);
  const g = cardModel({ coin: OTHER, now });
  assert.equal(g.big, undefined); assert.ok(g.lines.length);
  assert.equal(g.title, "So11…1112");
  assert.equal(cardModel({}).title, "Morph liquidity");
  const rep = { pool: POOL, owner: OWNER, at: now - 60_000, armor: { range: { pct24h: 96.4 }, truth: { vsHoldSol: -0.0871, vsHoldPct: -2.54, feesSol: 0.02, valueSol: 2.9, days: 3 } } };
  const m = cardModel({ report: rep, symbol: "BONK", coin: OTHER, now });
  assert.equal(m.big.text, "−0.0871 SOL"); assert.equal(m.big.tone, "neg");
  assert.match(m.big.label, /vs simply holding \(−2\.5%\)/);
  assert.deepEqual(m.cells, [["LP fees earned", "0.0200 SOL"], ["In range (24h)", "96%"], ["Value now", "2.900 SOL"]]);
  assert.equal(m.asOf, `Reported by ${OWNER.slice(0, 4)}…${OWNER.slice(-4)} · as of Dec 18, 2026`);
  assert.equal(m.metaTitle, "BONK live · Morph liquidity");
  assert.match(m.metaDescription, /^BONK on Morph: −0\.0871 SOL vs simply holding/);
  // vs the mix the owner chose, when reported
  const b = cardModel({ report: { ...rep, armor: { truth: { vsBasisSol: 0.4, holdBasisSol: 3, holdBasis: "token", feesSol: 1, valueSol: 3 } } }, symbol: "BONK", coin: OTHER, now });
  assert.equal(b.big.text, "+0.4000 SOL"); assert.match(b.big.label, /vs holding BONK/);
  // an old report says so
  const old = cardModel({ report: { ...rep, at: now - 3 * 3600_000 }, symbol: "BONK", coin: OTHER, now });
  assert.match(old.asOf, new RegExp(`^Reported by ${OWNER.slice(0, 4)}…${OWNER.slice(-4)} · last report Dec 18, 2026$`));
  assert.equal(old.cells[2][0], "Value");
  // a symbol with "$&" in it is shown as it is (no replace() patterns)
  const odd = cardModel({ report: { ...rep, armor: { truth: { vsBasisSol: 0.4, holdBasisSol: 3, holdBasis: "token", feesSol: 1, valueSol: 3 } } }, symbol: "A$&B", coin: OTHER, now });
  assert.match(odd.big.label, /^vs holding A\$&B/); assert.match(odd.metaDescription, /vs holding A\$&B/);
  // no Truth Card yet: the fees
  const f = cardModel({ report: { pool: POOL, owner: OWNER, at: now, instinct: { feesTotal: 7.19 } }, symbol: "BONK", coin: OTHER, now });
  assert.equal(f.big.text, "7.190 SOL"); assert.deepEqual(f.cells, []);
  for (const x of [m, b, f, g]) assert.ok(!/\$|audited|e-\d/i.test(JSON.stringify(x)));
});

const fakeDeps = (o = {}) => ({
  registry: async () => o.registry ?? [], meteoraPools: async () => o.meteora ?? [], symbol: async () => o.symbol ?? null,
  report: async (k) => (o.reports ?? {})[k] ?? null,
});

test("a link's pool is only used when it is that coin's pool", async () => {
  const rA = { pool: POOL, owner: OWNER, instinct: { feesTotal: 1 } };
  const reports = { [`${POOL}:${OWNER}`]: rA };
  // Morph's own pool (seed): found
  let r = await loadShare(parseShare(new URLSearchParams(`pool=${POOL}`)), fakeDeps({ reports }));
  assert.equal(r.report, rA); assert.equal(r.symbol, "MORPH");
  // the same pool under another coin: not confirmed, so no numbers
  r = await loadShare(parseShare(new URLSearchParams(`coin=${OTHER}&pool=${POOL}&owner=${OWNER}`)), fakeDeps({ reports }));
  assert.equal(r.report, null);
  // confirmed by Meteora's list for that coin, with the wallet named in the link: found; symbol from Meteora
  r = await loadShare(parseShare(new URLSearchParams(`coin=${OTHER}&pool=${POOL}&owner=${OWNER}`)), fakeDeps({ reports, meteora: [{ pool: POOL, symbol: "WSOLX" }] }));
  assert.equal(r.report, rA); assert.equal(r.symbol, "WSOLX");
  // a pool on Meteora but not on Morph's list, no owner in the link: plain card, even if someone reported on it
  r = await loadShare(parseShare(new URLSearchParams(`coin=${OTHER}&pool=${POOL}`)), fakeDeps({ reports, meteora: [{ pool: POOL, symbol: "WSOLX" }] }));
  assert.equal(r.report, null); assert.equal(r.symbol, "WSOLX");
  // a stranger's (self-signed) report on a listed pool isn't used when the link names no owner
  const STRANGER = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
  const fake = { pool: POOL, owner: STRANGER, instinct: { feesTotal: 999 }, armor: { truth: { vsHoldSol: 50, feesSol: 999, valueSol: 999 } } };
  r = await loadShare(parseShare(new URLSearchParams(`pool=${POOL}`)), fakeDeps({ reports: { ...reports, [`${POOL}:${STRANGER}`]: fake } }));
  assert.equal(r.report, rA);
  // the deps have no "list every report on this pool" at all
  assert.ok(!/listKeys/.test(readFileSync("netlify/lib/share.mjs", "utf8") + readFileSync("netlify/functions/og.mjs", "utf8")));
  // a Guardian-hosted keeper reports as its keeper wallet: the share link names that wallet, and its report is used
  const KEEPER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", rK = { pool: POOL, owner: KEEPER, instinct: { feesTotal: 2 } };
  r = await loadShare(parseShare(new URLSearchParams(`pool=${POOL}&owner=${KEEPER}`)), fakeDeps({ reports: { [`${POOL}:${KEEPER}`]: rK } }));
  assert.equal(r.report, rK);
  // coin only: the coins list's keepers, best fees first
  const rB = { pool: POOL, owner: OTHER, instinct: { feesTotal: 5 } };
  r = await loadShare(parseShare(new URLSearchParams(`coin=${MORPH_MINT}`)), fakeDeps({ registry: [{ pool: POOL, owner: OTHER, mint: MORPH_MINT }], reports: { ...reports, [`${POOL}:${OTHER}`]: rB } }));
  assert.equal(r.report, rB);
  // a stored report that names a different pool/owner than its key is ignored
  r = await loadShare(parseShare(new URLSearchParams(`pool=${POOL}&owner=${OWNER}`)), fakeDeps({ reports: { [`${POOL}:${OWNER}`]: { ...rA, owner: OTHER } } }));
  assert.equal(r.report, null);
});

test("slow or failing sources fall back quickly", async () => {
  const never = () => new Promise(() => {});
  const boom = async () => { throw new Error("down"); };
  const t0 = Date.now();
  const r = await loadShare(parseShare(new URLSearchParams(`coin=${OTHER}&pool=${POOL}`)),
    { registry: never, meteoraPools: never, symbol: boom, report: never }, 50);
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(r, { report: null, symbol: null });
  assert.equal(await within(20, never), null);
  assert.equal(await within(20, boom), null);
  assert.equal(await within(20, async () => 5), 5);
});

test("the per-pool card is a 1200x630 PNG with only drawable text", () => {
  const rep = { pool: POOL, owner: OWNER, at: Date.now(), armor: { range: { pct24h: 99 }, truth: { vsHoldSol: 0.1234, vsHoldPct: 1.2, feesSol: 0.5, valueSol: 10, days: 7 } } };
  for (const m of [cardModel({ report: rep, symbol: "MORPH", coin: MORPH_MINT }), cardModel({ coin: OTHER }), cardModel({ report: rep, symbol: "日本", coin: OTHER })]) {
    const png = renderCard(m), s = pngSize(png);
    assert.equal(s.sig, "89504e470d0a1a0a"); assert.equal(s.w, 1200); assert.equal(s.h, 630);
    assert.ok(png.length < 200_000);
    // the image data inflates to exactly one filtered row per line
    const idat = png.indexOf("IDAT"), len = png.readUInt32BE(idat - 4);
    assert.equal(inflateSync(png.subarray(idat + 4, idat + 4 + len)).length, (1200 * 3 + 1) * 630);
  }
  assert.ok(canDraw("+0.4213 SOL", "b96") && canDraw("−1,234 SOL", "b96"));
  assert.ok(canDraw("vs holding BONK (−2.5%) · 3 days", "r26"));
});

test("/api/og answers with a card even for bad links, and caches it", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline in tests"); };
  try {
    const { default: og, config } = await import("../netlify/functions/og.mjs");
    assert.equal(config.path, "/api/og");
    for (const q of [`pool=${encodeURIComponent('x"><img')}`, `coin=${OTHER}&pool=${POOL}`, ""]) {
      const r = await og(new Request(`${SITE}/api/og?${q}`));
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "image/png");
      assert.match(r.headers.get("cache-control"), /^public, max-age=\d+$/);
      assert.match(r.headers.get("netlify-cdn-cache-control"), /s-maxage=\d+/);
      assert.equal(pngSize(Buffer.from(await r.arrayBuffer())).w, 1200);
    }
    const j = await og(new Request(`${SITE}/api/og?coin=${OTHER}&format=json`));
    assert.equal(j.headers.get("content-type"), "application/json");
    assert.deepEqual(Object.keys(await j.json()).sort(), ["description", "title"]);
  } finally { globalThis.fetch = realFetch; }
});

test("/live edge function: tags for a coin's link, the page untouched otherwise", async () => {
  const { default: edge, config } = await import("../netlify/edge-functions/live-share.js");
  assert.equal(config.path, "/live"); assert.equal(config.onError, "bypass");
  const page = readFileSync("site/live.html", "utf8");
  const ctx = { next: async () => new Response(page, { headers: { "content-type": "text/html; charset=UTF-8", "content-length": "1" } }) };
  const call = (q, ua = "Mozilla/5.0") => edge(new Request(`${SITE}/live${q}`, { headers: { "user-agent": ua } }), ctx);
  assert.equal(await call(""), undefined);
  assert.equal(await call("?coin=bad"), undefined);
  assert.equal(await call("?chain=base&hook=0x1111111111111111111111111111111111111111&coin=0x2222222222222222222222222222222222222222"), undefined);
  const realFetch = globalThis.fetch;
  let asked = 0;
  try {
    globalThis.fetch = async () => { asked++; throw new Error("slow"); };
    // a person: the page untouched, no extra request
    assert.equal(await call(`?coin=${OTHER}&pool=${POOL}&ref=spam`), undefined);
    assert.equal(asked, 0);
    // a crawler whose lookup fails: clean URL and the pool's card in the tags, the page's own title stays
    let h = await (await call(`?coin=${OTHER}&pool=${POOL}&ref=spam`, "Twitterbot/1.0")).text();
    assert.equal(asked, 1);
    assert.deepEqual(metaOf(h, "property", "og:url"), [`${SITE}/live?coin=${OTHER}&amp;pool=${POOL}`]);
    assert.deepEqual(metaOf(h, "property", "og:image"), [`${SITE}/api/og?coin=${OTHER}&amp;pool=${POOL}`]);
    assert.deepEqual(metaOf(h, "property", "og:title"), ["Live · Morph liquidity"]);
    // a crawler: the pool's title and description, escaped
    globalThis.fetch = async (u) => { assert.match(String(u), /\/api\/og\?coin=.*&format=json$/); return new Response(JSON.stringify({ title: 'BONK "live"', description: "a <b> & c" })); };
    const r = await call(`?coin=${OTHER}`, "Mozilla/5.0 (compatible; Discordbot/2.0)");
    assert.equal(r.headers.get("content-length"), null);
    h = await r.text();
    assert.deepEqual(metaOf(h, "property", "og:title"), ["BONK &quot;live&quot;"]);
    assert.deepEqual(metaOf(h, "property", "og:description"), ["a &lt;b&gt; &amp; c"]);
    assert.match(h, /<title>BONK "live"<\/title>/);
    assert.equal(metaOf(h, "property", "og:image:width")[0], "1200");
  } finally { globalThis.fetch = realFetch; }
});

test("rewriteMeta replaces tags in place and adds missing ones", () => {
  const out = rewriteMeta(`<head><title>a</title><meta property="og:title" content="x"></head>`, { title: "T&", url: "https://e/x?a=1&b=2" });
  assert.equal(out, `<head><title>T&amp;</title><meta property="og:title" content="T&amp;"><meta property="og:url" content="https://e/x?a=1&amp;b=2">\n</head>`);
  assert.equal(rewriteMeta("<head></head>", {}), "<head></head>");
});

test("preview crawlers are told apart from people", () => {
  for (const ua of ["Twitterbot/1.0", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)", "TelegramBot (like TwitterBot)", "facebookexternalhit/1.1", "Slackbot-LinkExpanding 1.0"]) assert.ok(isPreviewBot(ua), ua);
  for (const ua of ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1", "", null]) assert.equal(isPreviewBot(ua), false, String(ua));
});

test("/live has a Copy share link button, on the page and on the Truth Card", () => {
  const html = readFileSync("site/live.html", "utf8"), ts = readFileSync("site/live.ts", "utf8");
  assert.match(html, /<button class="btn sharebtn" id="sharelink" type="button">Copy share link<\/button>/);
  assert.match(ts, /id="tshare" type="button">Copy share link<\/button>/);
  assert.match(ts, /copyShare\("armor"\)/);
  // the link names the wallet the page shows (dev, Guardian-hosted keeper wallet, or the link's owner)
  assert.match(ts, /const owner = isB58\(dev\) \? dev : isB58\(ownerQ\) \? ownerQ : "";/);
  assert.match(ts, /liveShareUrl\(\{ coin: COIN, pool: isB58\(poolAddr\) \? poolAddr : "", owner \}, location\.origin, hash\)/);
  assert.match(ts, /shareToast\("Share link copied\."\)/);
});
