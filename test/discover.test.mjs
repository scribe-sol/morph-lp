// /api/discover (netlify/lib/discover.mjs) and the /discover page, with mocked Meteora, DexScreener and Solana RPC
// answers. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  SOL, METEORA_API, DEX_API, DEFAULTS, CANDIDATES, pickCandidates, summarizeDex, readMint, topHolders, checksFor, scoreOf,
  rank, readRaw, makeRpc, parseThresholds, clean, safeIcon, usd, meteoraUrl, dexUrls,
} from "../netlify/lib/discover.mjs";

const key = () => Keypair.generate().publicKey.toBase58();
const pda = (seed) => PublicKey.findProgramAddressSync([Buffer.from(seed)], new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"))[0].toBase58();
const NOW = Date.UTC(2026, 11, 16, 12);
const SOL_USD = 200;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SECRET_RPC = "https://rpc.test/?api-key=SECRET123";

const tok = (address, symbol, extra = {}) => ({ address, name: `${symbol} coin`, symbol, decimals: 6, is_verified: false, holders: 1000, freeze_authority_disabled: true, total_supply: 1e9, price: 0.001, market_cap: 1_000_000, ...extra });
const solTok = () => tok(SOL, "SOL", { decimals: 9, price: SOL_USD, market_cap: 1e11 });
function pool({ address = key(), coin, coinIsX = true, tvl = 100_000, vol = 2_000_000, fees = 20_000, proto = 1_000, created = Math.floor((NOW - 10 * 86400e3) / 1000), blacklisted = false, binStep = 100, baseFee = 1 }) {
  const w = (v) => ({ "30m": v / 48, "1h": v / 24, "2h": v / 12, "4h": v / 6, "12h": v / 2, "24h": v });
  return {
    address, name: `${coin.symbol}-SOL`, token_x: coinIsX ? coin : solTok(), token_y: coinIsX ? solTok() : coin,
    reserve_x: key(), reserve_y: key(), token_x_amount: 1, token_y_amount: 1, created_at: created,
    pool_config: { bin_step: binStep, base_fee_pct: baseFee, max_fee_pct: 10, protocol_fee_pct: 5, collect_fee_mode: 0 },
    dynamic_fee_pct: baseFee, tvl, current_price: 0.000005, apr: 0, apy: 0, has_farm: false, farm_apr: 0, farm_apy: 0,
    volume: w(vol), fees: w(fees), protocol_fees: w(proto), fee_tvl_ratio: w(fees / tvl), cumulative_metrics: { volume: vol, fees },
    is_blacklisted: blacklisted, tags: [],
  };
}

// ---- the coins in the mocked world ----
const A = tok(key(), "GOOD"), B = tok(key(), "PRINT"), C = tok(key(), "WHALE"), D = tok(key(), "TAX");
const poolA = pool({ coin: A, fees: 30_000, proto: 1_500 });
const poolA2 = pool({ coin: A, fees: 500, tvl: 20_000 }); // a second, quieter pool for A: not picked
const poolB = pool({ coin: B, coinIsX: false, fees: 25_000 });
const poolC = pool({ coin: C, fees: 10_000 });
const poolD = pool({ coin: D, fees: 8_000 });
const poolUsdc = pool({ coin: tok(USDC, "USDC"), fees: 90_000 });
const poolBlack = pool({ coin: tok(key(), "BAD"), fees: 99_000, blacklisted: true });
const poolNoSol = { ...pool({ coin: tok(key(), "X") }), token_y: tok(USDC, "USDC") };
const METEORA = { current_page: 1, page_size: 300, pages: 1, total: 8, data: [poolA, poolA2, poolB, poolC, poolD, poolUsdc, poolBlack, poolNoSol] };

const pair = (coin, o = {}) => ({
  chainId: "solana", dexId: "meteora", url: `https://dexscreener.com/solana/${o.pairAddress || "x"}`, pairAddress: o.pairAddress || key(),
  baseToken: { address: coin.address, name: coin.name, symbol: coin.symbol }, quoteToken: { address: SOL, name: "Wrapped SOL", symbol: "SOL" },
  priceNative: "0.000005", priceUsd: String(0.000005 * SOL_USD),
  txns: { h1: { buys: 120, sells: 80 }, h24: { buys: 2000, sells: 1800 } },
  volume: { h24: o.vol24 ?? 3_000_000, h6: 1, h1: o.vol1 ?? 250_000, m5: 1 },
  priceChange: { m5: 0, h1: o.ch1 ?? 2.5, h6: 1, h24: o.ch24 ?? 12 },
  liquidity: { usd: o.liq ?? 200_000, base: 1, quote: 1 }, fdv: 2_000_000, marketCap: o.mc ?? 2_000_000,
  pairCreatedAt: o.created ?? NOW - 30 * 86400e3,
  info: { imageUrl: o.icon ?? `https://dd.dexscreener.com/ds-data/tokens/solana/${coin.address}.png` },
});
const DEX_PAIRS = {
  [A.address]: [pair(A), pair(A, { liq: 10, ch24: -99, mc: 1 })], // the small pair's numbers must not win
  [B.address]: [pair(B)],
  [C.address]: [pair(C, { icon: "javascript:alert(1)" })],
  [D.address]: [pair(D, { ch24: -75, created: NOW - 5 * 3600e3 })],
};

// mint accounts (jsonParsed) and holders
const mintAcc = (o = {}) => ({ owner: o.t22 ? "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" : "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { program: o.t22 ? "spl-token-2022" : "spl-token", parsed: { type: "mint", info: {
  mintAuthority: o.mintAuthority ?? null, freezeAuthority: o.freezeAuthority ?? null, supply: "1000000000000000", decimals: 6, isInitialized: true,
  ...(o.extensions ? { extensions: o.extensions } : {}),
} } } });
const MINTS = {
  [A.address]: mintAcc(),
  [B.address]: mintAcc({ mintAuthority: key() }),
  [C.address]: mintAcc(),
  [D.address]: mintAcc({ t22: true, extensions: [{ extension: "permanentDelegate", state: { delegate: key() } }, { extension: "transferFeeConfig", state: { newerTransferFee: { transferFeeBasisPoints: 500 }, olderTransferFee: { transferFeeBasisPoints: 0 } } }] }),
};
const SUPPLY = 1e15;
const holderRows = {};   // mint → [{address, amount}]
const owners = {};       // token account → owner
function holders(mint, list) { holderRows[mint] = list.map(([address, frac, owner]) => { owners[address] = owner; return { address, amount: String(Math.round(frac * SUPPLY)), decimals: 6, uiAmount: 0, uiAmountString: "0" }; }); }
// A: pool reserve + a bonding-curve PDA are big, but real wallets hold 2% each → 20%
holders(A.address, [[poolA.reserve_x, 0.3, pda("a")], [key(), 0.2, pda("curve")], ...Array.from({ length: 10 }, () => [key(), 0.02, key()])]);
holders(B.address, Array.from({ length: 10 }, () => [key(), 0.01, key()]));
// C: one wallet has 40%
holders(C.address, [[key(), 0.4, key()], ...Array.from({ length: 9 }, () => [key(), 0.01, key()])]);
// D: an incinerator holding is left out
holders(D.address, [[key(), 0.5, "1nc1nerator11111111111111111111111111111111"], ...Array.from({ length: 10 }, () => [key(), 0.01, key()])]);

function rpcAnswer(c) {
  if (c.method === "getMultipleAccounts") return { context: { slot: 1 }, value: c.params[0].map((a) => MINTS[a] ?? (owners[a] ? { data: { parsed: { type: "account", info: { owner: owners[a] } } } } : null)) };
  if (c.method === "getTokenLargestAccounts") return holderRows[c.params[0]] ? { context: { slot: 1 }, value: holderRows[c.params[0]] } : null;
  return null;
}
const jsonRes = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
function world({ meteora = true, dex = true, rpc = "batch" } = {}) {
  const log = { meteora: 0, dex: 0, rpcPosts: 0, rpcCalls: 0, urls: [] };
  const fetchFn = async (url, init = {}) => {
    log.urls.push(url);
    if (url.startsWith(`${METEORA_API}/pools`)) { log.meteora++; return meteora ? jsonRes(METEORA) : jsonRes({ error: "down" }, 503); }
    if (url.startsWith(`${DEX_API}/tokens/v1/solana/`)) {
      log.dex++;
      if (!dex) return jsonRes({}, 429);
      const mints = url.split("/").pop().split(",");
      return jsonRes(mints.flatMap((m) => DEX_PAIRS[m] || []));
    }
    if (url.startsWith("https://rpc.test")) {
      log.rpcPosts++;
      if (rpc === "down") return jsonRes({}, 503);
      const body = JSON.parse(init.body);
      if (Array.isArray(body)) {
        if (rpc === "singles") return jsonRes({ jsonrpc: "2.0", error: { code: -32600, message: "batch not allowed" }, id: null });
        log.rpcCalls += body.length;
        return jsonRes(body.map((c) => ({ jsonrpc: "2.0", id: c.id, result: rpcAnswer(c) })));
      }
      log.rpcCalls++;
      return jsonRes({ jsonrpc: "2.0", id: body.id, result: rpcAnswer(body) });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchFn, log };
}

// ---- tests ---------------------------------------------------------------------------------------------------------

test("Meteora list → one coin/SOL pool per coin (the one with the most LP fees); stables, blacklisted and non-SOL pools left out", () => {
  const { candidates, solUsd } = pickCandidates(METEORA);
  assert.equal(solUsd, SOL_USD);
  assert.deepEqual(candidates.map((c) => c.symbol), ["GOOD", "PRINT", "WHALE", "TAX"]);
  const a = candidates[0];
  assert.equal(a.pool, poolA.address);
  assert.equal(a.fees24hUsd, 30_000 - 1_500); // protocol cut taken off
  assert.equal(a.poolCreatedMs, poolA.created_at * 1000); // seconds → ms
  assert.equal(candidates[1].mint, B.address);              // coin on the Y side works too
  assert.ok(a.reserves.includes(poolA.reserve_x));
  assert.equal(pickCandidates({ data: [{ ...poolA, created_at: NOW }] }).candidates[0].poolCreatedMs, NOW); // already ms
  assert.deepEqual(pickCandidates(null).candidates, []);
  assert.deepEqual(pickCandidates({ data: [null, 5, "x", {}] }).candidates, []);
});

test("the Meteora query asks for busy, unblocked pools sorted by 24h volume", () => {
  const u = new URL(meteoraUrl());
  assert.equal(u.origin + u.pathname, "https://dlmm.datapi.meteora.ag/pools");
  assert.equal(u.searchParams.get("sort_by"), "volume_24h:desc");
  assert.match(u.searchParams.get("filter_by"), /is_blacklisted=false/);
  assert.ok(Number(u.searchParams.get("page_size")) <= 1000);
  const mints = Array.from({ length: 40 }, key);
  const urls = dexUrls(mints);
  assert.equal(urls.length, 2);
  assert.equal(urls[0].split("/").pop().split(",").length, 30);
});

test("full read: checks pass and fail for the right reasons, coins that pass everything come first", async () => {
  const { fetchFn, log } = world();
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  const coins = rank(raw, DEFAULTS, { now: NOW });
  const by = Object.fromEntries(coins.map((c) => [c.symbol, c]));
  const st = (c, id) => c.checks.find((k) => k.id === id).status;

  assert.equal(coins[0].symbol, "GOOD");
  assert.equal(by.GOOD.allPassed, true, JSON.stringify(by.GOOD.checks));
  assert.equal(by.GOOD.total, 9);
  assert.equal(by.GOOD.top10Pct, 20); // pool reserve and the program-owned curve left out
  assert.equal(by.GOOD.marketCapUsd, 2_000_000);
  assert.equal(by.GOOD.priceChange24hPct, 12); // from the most liquid pair, not the tiny one
  assert.equal(by.GOOD.icon, `https://dd.dexscreener.com/ds-data/tokens/solana/${A.address}.png`);
  assert.equal(by.GOOD.trending, true); // 250k in the last hour vs 3M/24h → 2× pace
  assert.equal(by.GOOD.feeAprPct, Math.round((28_500 / 100_000) * 365 * 100 * 100) / 100);

  assert.equal(st(by.PRINT, "mint"), "fail");
  assert.match(by.PRINT.checks.find((k) => k.id === "mint").reason, /more of this coin can be made/);
  assert.equal(st(by.WHALE, "holders"), "fail");
  assert.equal(by.WHALE.icon, null); // javascript: icon refused
  assert.equal(st(by.TAX, "extras"), "fail");
  assert.match(by.TAX.checks.find((k) => k.id === "extras").reason, /permanent delegate/);
  assert.match(by.TAX.checks.find((k) => k.id === "extras").reason, /5% transfer tax/);
  assert.equal(st(by.TAX, "age"), "fail");  // 5 hours old
  assert.equal(st(by.TAX, "dump"), "fail"); // −75% today
  assert.equal(st(by.TAX, "holders"), "pass"); // incinerator left out → 10%

  for (const c of coins.slice(1)) assert.ok(c.failed > 0 && c.score < coins[0].score);
  // every coin carries a 1 SOL estimate from profit.mjs, with the impermanent loss line
  for (const c of coins) {
    assert.ok(["good", "thin", "poor", "unknown"].includes(c.profit.verdict));
    assert.ok(c.profit.reasons.some((r) => /impermanent loss/.test(r)));
  }
  // GOOD: 1 SOL into a 500 SOL pool that paid 142.5 SOL of fees → ~0.284 SOL/day
  assert.ok(Math.abs(by.GOOD.profit.feesPerDaySol - (28_500 / SOL_USD) * (1 / 501)) < 1e-6);
  assert.equal(by.GOOD.profit.verdict, "good");

  // modest fan-out: 1 Meteora, 1 DexScreener, a handful of RPC posts
  assert.equal(log.meteora, 1);
  assert.equal(log.dex, 1);
  assert.ok(log.rpcPosts <= 3, `rpc posts ${log.rpcPosts}`);
  // the RPC URL (with its key) never reaches the answer
  assert.ok(!JSON.stringify({ coins, notes: raw.notes }).includes("SECRET123"));
  assert.deepEqual(raw.notes, []);
});

test("thresholds come from the query, clamped; raising the market cap bar fails the check", async () => {
  const t = parseThresholds(new URLSearchParams("minMc=5000000&minVol=abc&maxTop10=500&minAgeH=-3"));
  assert.equal(t.minMc, 5_000_000);
  assert.equal(t.minVol, DEFAULTS.minVol);
  assert.equal(t.maxTop10, 100);
  assert.equal(t.minAgeH, 0);
  const { fetchFn } = world();
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  const good = rank(raw, t, { now: NOW }).find((c) => c.symbol === "GOOD");
  assert.equal(good.checks.find((k) => k.id === "mc").status, "fail");
  assert.equal(good.checks.find((k) => k.id === "mc").label, "Market cap $5.00M+");
});

test("DexScreener down: market cap from Meteora, price change unknown, a note says so", async () => {
  const { fetchFn } = world({ dex: false });
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  const good = rank(raw, DEFAULTS, { now: NOW }).find((c) => c.symbol === "GOOD");
  assert.equal(good.marketCapUsd, 1_000_000);
  assert.equal(good.checks.find((k) => k.id === "dump").status, "unknown");
  assert.equal(good.checks.find((k) => k.id === "age").status, "pass"); // falls back to the pool's age
  assert.equal(good.icon, null);
  assert.ok(raw.notes.some((n) => /DexScreener/.test(n)));
});

test("an RPC that refuses batches still works one call at a time; a dead RPC makes the chain checks unknown", async () => {
  const s = world({ rpc: "singles" });
  const raw = await readRaw({ fetchFn: s.fetchFn, rpcUrls: [SECRET_RPC] });
  const good = rank(raw, DEFAULTS, { now: NOW }).find((c) => c.symbol === "GOOD");
  assert.equal(good.allPassed, true);
  assert.ok(s.log.rpcCalls > 0);

  const d = world({ rpc: "down" });
  const raw2 = await readRaw({ fetchFn: d.fetchFn, rpcUrls: [SECRET_RPC] });
  const coins = rank(raw2, DEFAULTS, { now: NOW });
  const g = coins.find((c) => c.symbol === "GOOD");
  assert.equal(g.checks.find((k) => k.id === "mint").status, "unknown");
  assert.equal(g.checks.find((k) => k.id === "holders").status, "unknown");
  assert.equal(g.checks.find((k) => k.id === "freeze").status, "pass"); // Meteora's freeze_authority_disabled
  assert.equal(g.allPassed, false);
  assert.ok(raw2.notes.length > 0);
  assert.ok(!JSON.stringify(raw2.notes).includes("SECRET123"));
});

test("Meteora down: a plain error, no partial nonsense", async () => {
  const { fetchFn } = world({ meteora: false });
  await assert.rejects(readRaw({ fetchFn, rpcUrls: [SECRET_RPC] }), /Couldn't read Meteora/);
});

test("fan-out stays modest with a full page of candidates", async () => {
  const many = Array.from({ length: 80 }, (_, i) => pool({ coin: tok(key(), `C${i}`), fees: 1000 + i }));
  const { fetchFn: base } = world();
  let rpcPosts = 0, dex = 0;
  const fetchFn = async (url, init) => {
    if (url.startsWith(`${METEORA_API}/pools`)) return jsonRes({ data: many });
    if (url.startsWith(DEX_API)) { dex++; return jsonRes([]); }
    if (url.startsWith("https://rpc.test")) rpcPosts++;
    return base(url, init);
  };
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  assert.equal(raw.candidates.length, CANDIDATES);
  assert.equal(dex, 2);
  assert.ok(rpcPosts <= 1 + 4 + 5, `rpc posts ${rpcPosts}`);
});

test("mint reading: authorities and risky Token-2022 settings", () => {
  assert.deepEqual(readMint(mintAcc()).risky, []);
  assert.equal(readMint(mintAcc({ freezeAuthority: key() })).freezeAuthority, true);
  assert.deepEqual(readMint(mintAcc({ t22: true, extensions: [{ extension: "transferHook", state: { programId: null } }, { extension: "metadataPointer", state: {} }] })).risky, []);
  assert.equal(readMint(mintAcc({ t22: true, extensions: [{ extension: "pausableConfig", state: {} }] })).risky.length, 1);
  assert.equal(readMint(null), null);
  assert.equal(readMint({ data: { parsed: { type: "account", info: {} } } }), null);
});

test("top holders: null when supply or the list is missing", () => {
  assert.equal(topHolders(null, new Map(), 100), null);
  assert.equal(topHolders({ value: [] }, new Map(), 0), null);
  assert.deepEqual(topHolders({ value: [{ address: "a", amount: "30" }] }, new Map(), 100), { pct: 30, counted: 1, leftOut: 0 });
});

test("score: a failed check halves it", () => {
  const c = { tvlUsd: 100_000, fees24hUsd: 3_000, volume24hUsd: 10_000_000, pace: 1.5 };
  const pass = Array.from({ length: 9 }, () => ({ status: "pass" }));
  assert.equal(scoreOf(c, pass), 100);
  assert.equal(scoreOf(c, [...pass.slice(1), { status: "fail" }]), Math.round((100 - 30 / 9) * 0.5));
  const t = checksFor({ tvlUsd: 1, fees24hUsd: 0, volume24hUsd: 0, marketCapUsd: null, ageHours: null, priceChange24hPct: null }, DEFAULTS);
  assert.equal(t.length, 9);
});

test("outside text is cleaned; icons only from DexScreener over https; plain money", () => {
  assert.equal(clean("ab\u202ecd\u0000e<script>", 40), "abcde<script>"); // markup is escaped by the page
  assert.equal(clean("x".repeat(100), 20).length, 20);
  assert.equal(clean(5), "");
  assert.equal(safeIcon("https://dd.dexscreener.com/ds-data/tokens/solana/x.png"), "https://dd.dexscreener.com/ds-data/tokens/solana/x.png");
  assert.equal(safeIcon("http://dd.dexscreener.com/x.png"), null);
  assert.equal(safeIcon("https://evil.example/x.png"), null);
  assert.equal(safeIcon("javascript:alert(1)"), null);
  assert.equal(usd(1_234_567), "$1.23M");
  assert.equal(usd(250_000), "$250K");
  assert.equal(usd(12_500), "$12.5K");
  assert.equal(usd(null), "?");
});

test("makeRpc: errors never quote the URL; falls through to the next URL", async () => {
  const seen = [];
  const rpc = makeRpc(["https://a.test/?api-key=K1", "https://b.test"], async (url, init) => {
    seen.push(url);
    if (url.startsWith("https://a.test")) throw new Error(`connect failed ${url}`);
    const body = JSON.parse(init.body);
    return jsonRes(Array.isArray(body) ? body.map((c) => ({ id: c.id, result: 7 })) : { id: body.id, result: 7 });
  });
  assert.deepEqual(await rpc([{ method: "x", params: [] }, { method: "y", params: [] }]), [7, 7]);
  assert.ok(seen.some((u) => u.startsWith("https://b.test")));
});

// ---- the page ------------------------------------------------------------------------------------------------------
const html = readFileSync(new URL("../site/discover.html", import.meta.url), "utf8");
const ts = readFileSync(new URL("../site/discover.ts", import.meta.url), "utf8");

test("page: registered in the build and routed, has the disclaimer, picks, filters, and uses the shared styles", () => {
  assert.match(readFileSync(new URL("../site/build.ts", import.meta.url), "utf8"), /"discover"/);
  assert.match(readFileSync(new URL("../netlify.toml", import.meta.url), "utf8"), /from = "\/discover"\s+to = "\/discover.html"/);
  assert.match(html, /Passing these checks doesn't make a coin safe\.<\/b> Memecoins can go to zero and LP can lose money\./);
  assert.match(html, /Best picks today/);
  assert.match(html, /href="\/styles.css"/);
  assert.match(html, /<script src="\/discover.js"><\/script>/);
  for (const id of ["f-mc", "f-vol", "f-hide", "refresh", "upd", "grid", "picks"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!/\bsafe\b(?! a coin)/i.test(html.replace("doesn't make a coin safe", "")), "no 'safe' claims");
  assert.ok(!/audited/i.test(html + ts));
});

test("page: Add liquidity goes to /app with the pool (which /app already reads) and the coin; no /run link while it's parked", () => {
  assert.match(ts, /\/app\?pool=\$\{pool\}&ca=\$\{mint\}/);
  assert.ok(!ts.includes("/run?"), "the 24/7 flow is parked");
  // /app reads ?pool= into its pool box
  assert.match(readFileSync(new URL("../site/app.ts", import.meta.url), "utf8"), /get\("pool"\)/);
});

test("page: every API string goes through esc(); links are built from checked addresses", () => {
  // all ${c.xxx} interpolations of text fields are wrapped in esc(...)
  for (const f of ["name", "reason", "label"]) assert.ok(!new RegExp(`\\$\\{(c|k)\\.${f}[^}]*\\}`).test(ts), `${f} unescaped`);
  assert.match(ts, /const addr = \(v: unknown\) => \(typeof v === "string" && B58\.test\(v\)/);
});

test("page logic: best picks are the top 3 that pass every check, never padded; plain-number formatting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "discover-"));
  try {
    const out = join(dir, "discover.mjs");
    buildSync({ entryPoints: [new URL("../site/discover.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" });
    const m = await import(pathToFileURL(out).href);
    const coin = (score, passed, failed = 0, total = 9) => ({ score, passed, failed, total });
    const coins = [coin(50, 9), coin(90, 8, 1), coin(70, 9), coin(60, 8, 0), coin(40, 9), coin(80, 9)];
    assert.deepEqual(m.bestPicks(coins).map((c) => c.score), [80, 70, 50]);
    assert.deepEqual(m.bestPicks([coin(90, 8, 1), coin(30, 9)]).map((c) => c.score), [30]); // only one passes: one pick
    assert.deepEqual(m.bestPicks([coin(90, 8, 1)]), []);
    assert.equal(m.whyPicked({ feeAprPct: 730, trending: true, volume24hUsd: 5e6, total: 9 }), "High fees for its pool size · trading picking up · all 9 checks passed");
    assert.equal(m.whyPicked({ feeAprPct: 10, trending: false, volume24hUsd: 2e5, total: 9 }), "Steady fees · all 9 checks passed");
    assert.equal(m.sol(0.000000123), "0.000000123");
    assert.equal(m.sol(0.01234), "0.0123");
    assert.equal(m.usd(2_500_000), "$2.50M");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
