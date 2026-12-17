// /api/discover (netlify/lib/discover.mjs) and the /discover page, with mocked Jupiter, Meteora, DexScreener and Solana
// RPC answers. No network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  SOL, METEORA_API, DEX_API, JUP_API, DEFAULTS, QUALITY, CANDIDATES, BOARD, pickCandidates, readMint, topHolders, checksFor, scoreOf,
  rank, readRaw as readRawLib, readDex, makeRpc, parseThresholds, clean, safeIcon, usd, meteoraUrl, dexUrls,
  readJupiter, readJupToken, qualityFail, filterJupiter, trendScore, poolLookupUrls, jupUrls,
} from "../netlify/lib/discover.mjs";

// no real waiting between Jupiter calls in tests
const readRaw = (o) => readRawLib({ gapMs: 0, ...o });
/** What the function does: the heavy read, then DexScreener, then the board. */
async function board(fetchFn, t = DEFAULTS) {
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  const d = await readDex(fetchFn, raw.candidates.map((c) => c.mint));
  return { raw, dex: d, coins: rank({ ...raw, dex: d.byMint, solUsd: raw.solUsd ?? d.solUsd }, t, { now: NOW }) };
}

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

// ---- Jupiter tokens, in the shape the live API returns ----
function jt(coin, o = {}) {
  return {
    id: coin.address, name: coin.name, symbol: coin.symbol, icon: o.icon ?? `https://ipfs.example/${coin.symbol}.png`, decimals: 6,
    dev: key(), circSupply: 1e9, totalSupply: 1e9, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    mintAuthority: o.mintAuthority ?? null, freezeAuthority: o.freezeAuthority ?? null,
    holderCount: o.holders ?? 5000, fdv: o.mcap ?? 2_000_000, mcap: o.mcap ?? 2_000_000, usdPrice: o.usdPrice ?? 0.002, priceBlockId: 1,
    liquidity: o.liq ?? 200_000,
    stats5m: {}, stats6h: {}, stats24h: { priceChange: o.ch24 ?? 10 },
    stats1h: { priceChange: o.ch1 ?? 5, holderChange: 1, liquidityChange: 0, volumeChange: 10, buyVolume: 90_000, sellVolume: 80_000,
      buyOrganicVolume: o.buyOrg ?? 30_000, sellOrganicVolume: o.sellOrg ?? 20_000, numBuys: 900, numSells: 800, numTraders: 700,
      numOrganicBuyers: 300, numNetBuyers: o.nnb ?? 120 },
    firstPool: { id: key(), createdAt: new Date(o.created ?? NOW - 30 * 86400e3).toISOString() },
    audit: { topHoldersPercentage: o.top ?? 18, devMints: 1, mintAuthorityDisabled: true, freezeAuthorityDisabled: true, devBalancePercentage: 0, devMigrations: 0, ...(o.sus ? { isSus: true } : {}) },
    organicScore: o.org ?? 80, organicScoreLabel: "high", isVerified: false, tags: o.tags ?? ["community"],
    createdAt: new Date(NOW - 40 * 86400e3).toISOString(), updatedAt: new Date(NOW).toISOString(),
  };
}
const E = tok(key(), "NOPOOL"), Z = tok(key(), "SANK");
const poolZ = pool({ coin: Z, fees: 5_000 });
const dropped = {
  SUS: jt(tok(key(), "SUS"), { sus: true }),
  STABLE: jt(tok(key(), "STBL"), { tags: ["verified", "stable"] }),
  BOT: jt(tok(key(), "BOT"), { org: 20 }),
  FAKE: jt(tok(key(), "FAKE"), { mcap: 10_000_000, liq: 20_000 }),
  PRICEY: jt(tok(key(), "WBTC"), { usdPrice: 60_000 }),
  TINY: jt(tok(key(), "TINY"), { mcap: 10_000, liq: 10_000 }),
  FEW: jt(tok(key(), "FEW"), { holders: 100 }),
  QUIET: jt(tok(key(), "QUIET"), { buyOrg: 300, sellOrg: 200 }),
  THIN: jt(tok(key(), "THIN"), { liq: 5_000, mcap: 100_000 }),
};
// GOOD has the most real buying for its size; the others trail it
const JUP_LISTS_FIX = {
  toptrending: [jt(A, { buyOrg: 60_000, sellOrg: 40_000, nnb: 200, ch1: 20 }), jt(B), jt(C), dropped.SUS, dropped.STABLE, dropped.BOT],
  toptraded: [jt(A), jt(D, { created: NOW - 5 * 3600e3 }), jt(E), dropped.FAKE, dropped.PRICEY, dropped.TINY],
  toporganicscore: [jt(Z, { mcap: 50_000, liq: 30_000 }), dropped.FEW, dropped.QUIET, dropped.THIN, { id: "not-a-mint" }, null],
};
METEORA.data.push(poolZ);
DEX_PAIRS[Z.address] = [pair(Z, { mc: 15_000 })]; // fell under $20K since Jupiter's read
MINTS[Z.address] = mintAcc();
holders(Z.address, Array.from({ length: 10 }, () => [key(), 0.01, key()]));

function rpcAnswer(c) {
  if (c.method === "getMultipleAccounts") return { context: { slot: 1 }, value: c.params[0].map((a) => MINTS[a] ?? (owners[a] ? { data: { parsed: { type: "account", info: { owner: owners[a] } } } } : null)) };
  if (c.method === "getTokenLargestAccounts") return holderRows[c.params[0]] ? { context: { slot: 1 }, value: holderRows[c.params[0]] } : null;
  return null;
}
const jsonRes = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
function world({ meteora = true, search = true, dex = true, rpc = "batch", jup = "ok" } = {}) {
  const log = { meteora: 0, search: 0, jup: 0, dex: 0, rpcPosts: 0, rpcCalls: 0, urls: [] };
  const fetchFn = async (url, init = {}) => {
    log.urls.push(url);
    if (url.startsWith(JUP_API)) {
      log.jup++;
      const k = url.slice(JUP_API.length + 1).split("/")[0];
      if (jup === "down" || (jup === "partial" && k !== "toptrending")) return jsonRes({ error: "rate limited" }, 429);
      return jsonRes(JUP_LISTS_FIX[k] ?? []);
    }
    if (url.startsWith(`${METEORA_API}/pools`)) {
      const f = new URL(url).searchParams.get("filter_by") || "";
      const m = f.match(/token_(x|y)=\[([^\]]*)\]/);
      if (m && m[2].includes("|")) { log.search++; return jsonRes({ data: [], total: 0 }); } // what Meteora really does with [a|b]
      if (m) { // the per-coin search: token_x=[a|b] && token_y=SOL, or the mirror
        log.search++;
        if (!search || !meteora) return jsonRes({ error: "bad filter" }, 400);
        const side = m[1], want = new Set(m[2].split(","));
        return jsonRes({ data: METEORA.data.filter((p) => want.has(p[`token_${side}`]?.address) && p[`token_${side === "x" ? "y" : "x"}`]?.address === SOL) });
      }
      log.meteora++; return meteora ? jsonRes(METEORA) : jsonRes({ error: "down" }, 503);
    }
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
  assert.deepEqual(candidates.map((c) => c.symbol), ["GOOD", "PRINT", "WHALE", "TAX", "SANK"]);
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

test("Jupiter: three lists a little apart, merged by mint; lists that fail are skipped", async () => {
  const { fetchFn, log } = world();
  const gaps = [];
  const j = await readJupiter(fetchFn, { gapMs: 1200, sleep: async (ms) => { gaps.push(ms); } });
  assert.equal(log.jup, 3);
  assert.deepEqual(gaps, [1200, 1200]);
  assert.equal(j.lists, 3);
  const ids = j.tokens.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length); // GOOD is in two lists, kept once
  assert.ok(!ids.includes("not-a-mint"));
  assert.deepEqual(jupUrls(), [
    "https://lite-api.jup.ag/tokens/v2/toptrending/1h?limit=100",
    "https://lite-api.jup.ag/tokens/v2/toptraded/1h?limit=100",
    "https://lite-api.jup.ag/tokens/v2/toporganicscore/1h?limit=100",
  ]);
  const p = await readJupiter(world({ jup: "partial" }).fetchFn, { gapMs: 0 });
  assert.equal(p.lists, 1);
});

test("quality filter: each rule drops the coin it should, and nothing else", () => {
  const why = (t) => qualityFail(readJupToken(t));
  assert.equal(why(jt(A)), null);
  assert.equal(why(dropped.SUS), "flagged suspicious");
  assert.equal(why(dropped.STABLE), "not a memecoin");
  assert.equal(why(jt(tok(key(), "LSTX"), { tags: ["LST"] })), "not a memecoin");
  for (const tag of ["rwa", "stocks", "prestocks", "pre-ipo", "equities", "xstocks", "commodities", "defi", "stable", "lst"])
    assert.equal(why(jt(tok(key(), "T"), { tags: ["verified", tag] })), "not a memecoin", tag);
  for (const tag of ["community", "moonshot-verified", "verified", "token-2022", "community-assist", "birdeye-trending", "strict", "launchpad", "meme", "backpack", "unknown", "tessera"])
    assert.equal(why(jt(tok(key(), "T"), { tags: [tag] })), null, tag);
  assert.equal(why(jt(tok(USDC, "USDC"))), "not a memecoin");
  assert.equal(why(dropped.BOT), "organic score under 40");
  assert.equal(why(dropped.FAKE), "market cap over 300× liquidity");
  assert.equal(why(dropped.PRICEY), "over $5 a coin");
  assert.equal(why(dropped.TINY), "market cap under $20K");
  assert.equal(why(dropped.FEW), "under 300 holders");
  assert.equal(why(dropped.QUIET), "under $1K of real trading in the last hour");
  assert.equal(why(dropped.THIN), "liquidity under $10K");
  // missing Jupiter data isn't listed
  assert.equal(why({ id: A.address }), "market cap under $20K");
  assert.equal(qualityFail(null), "no data");
  // audit.*AuthorityDisabled wins over the top-level fields; with neither, the field decides (address = live, null = revoked)
  const au = (audit, top) => readJupToken({ ...jt(A), ...top, audit: { topHoldersPercentage: 5, ...audit } });
  assert.equal(au({ mintAuthorityDisabled: true }, { mintAuthority: key() }).mintAuthority, false);
  assert.equal(au({ mintAuthorityDisabled: false }, { mintAuthority: null }).mintAuthority, true);
  assert.equal(au({ freezeAuthorityDisabled: false }, {}).freezeAuthority, true);
  assert.equal(au({}, { mintAuthority: key() }).mintAuthority, true);
  assert.equal(au({}, { mintAuthority: null }).mintAuthority, false);
  const none = jt(A); delete none.mintAuthority;
  assert.equal(readJupToken({ ...none, audit: {} }).mintAuthority, null);
  // isSus missing counts as not flagged; audit missing entirely is fine too
  const noAudit = jt(A); delete noAudit.audit;
  assert.equal(why(noAudit), null);
  const { kept, dropped: d } = filterJupiter([jt(A), ...Object.values(dropped), null, 7]);
  assert.deepEqual(kept.map((k) => k.symbol), ["GOOD"]);
  assert.equal(Object.values(d).reduce((x, y) => x + y, 0), Object.keys(dropped).length + 2);
});

test("score: organic 1h volume ÷ √(max(mcap, $20K)) × price-change boost × new-buyer boost, with the clamps", () => {
  const s = (o) => trendScore({ organic1h: 10_000, mcap: 1_000_000, priceChange1h: 0, netBuyers1h: 0, ...o });
  assert.equal(s({}), 10_000 / 1000);
  assert.equal(s({ mcap: 5_000 }), 10_000 / Math.sqrt(20_000));       // market cap counts as at least $20K
  assert.equal(s({ priceChange1h: 50 }), 10 * 1.5);
  assert.equal(s({ priceChange1h: 900 }), 10 * 3);                     // capped at +200%
  assert.equal(s({ priceChange1h: -90 }), 10 * 0.4);                   // floored at −60%
  assert.equal(s({ netBuyers1h: 100 }), 10 * 2);
  assert.equal(s({ netBuyers1h: 2000 }), 10 * 6);                      // capped at 500
  assert.equal(s({ netBuyers1h: -50 }), 10);                           // floored at 0
  assert.equal(trendScore({ organic1h: 0, mcap: 1e6 }), 0);
  const t = readJupToken(jt(A, { buyOrg: 7_000, sellOrg: 3_000, ch1: 10, nnb: 50, mcap: 400_000 }));
  assert.equal(t.organic1h, 10_000);
  assert.ok(Math.abs(trendScore(t) - (10_000 / Math.sqrt(400_000)) * 1.1 * 1.5) < 1e-9);
});

test("Meteora lookup: two filter_by queries (coin as X, coin as Y, against SOL), at most 30 coins each", () => {
  const mints = Array.from({ length: 2 }, key);
  const [ux, uy] = poolLookupUrls(mints).map((u) => new URL(u));
  assert.equal(ux.origin + ux.pathname, "https://dlmm.datapi.meteora.ag/pools");
  // comma-separated list (the [a|b] form silently returns no pools on the live API)
  assert.equal(ux.searchParams.get("filter_by"), `is_blacklisted=false && token_x=[${mints[0]},${mints[1]}] && token_y=${SOL}`);
  assert.equal(uy.searchParams.get("filter_by"), `is_blacklisted=false && token_y=[${mints[0]},${mints[1]}] && token_x=${SOL}`);
  assert.ok(!ux.searchParams.get("filter_by").includes("|"));
  assert.equal(Number(ux.searchParams.get("page_size")), 1000);
});

test("full board: trending coins with a pool, the right checks, GOOD first, the sunk and pool-less coins gone", async () => {
  const { fetchFn, log } = world();
  const { raw, coins } = await board(fetchFn);
  const by = Object.fromEntries(coins.map((c) => [c.symbol, c]));
  const st = (c, id) => c.checks.find((k) => k.id === id)?.status;
  assert.equal(raw.mode, "trending");
  assert.equal(raw.stats.jupiterLists, 3);
  assert.equal(raw.stats.passedQuality, 6);      // GOOD PRINT WHALE TAX NOPOOL SANK
  assert.equal(raw.stats.withPool, 5);           // NOPOOL has no Meteora pool
  assert.ok(!by.NOPOOL, "no pool, no listing");
  assert.ok(!by.SANK, "DexScreener says it's under $20K now");
  for (const k of Object.keys(dropped)) assert.ok(!coins.some((c) => c.symbol === dropped[k].symbol), k);

  assert.equal(coins[0].symbol, "GOOD");
  assert.equal(by.GOOD.allPassed, true, JSON.stringify(by.GOOD.checks.filter((k) => k.status !== "pass")));
  assert.equal(by.GOOD.total, 14);
  assert.equal(by.GOOD.score, 100);              // the best coin this round
  assert.equal(Math.max(...coins.filter((c) => c.failed === 0).map((c) => c.score)), 100); // 100 = best coin with no failed check
  assert.ok(coins.every((c) => c.score <= 100));
  assert.equal(by.GOOD.realBuying1hUsd, 100_000);
  assert.equal(by.GOOD.netBuyers1h, 200);
  assert.equal(by.GOOD.organicScore, 80);
  assert.equal(by.GOOD.holderCount, 5000);
  assert.equal(by.GOOD.top10Pct, 20);            // on-chain, pool reserve and program-owned curve left out
  assert.equal(by.GOOD.marketCapUsd, 2_000_000); // DexScreener's re-check
  assert.equal(by.GOOD.icon, `https://dd.dexscreener.com/ds-data/tokens/solana/${A.address}.png`);
  assert.equal(by.GOOD.pool, poolA.address);     // the pool with the most LP fees, not the quiet one
  for (const id of ["sus", "organic", "buying", "holdercount", "liq", "mcliq"]) assert.equal(st(by.GOOD, id), "pass", id);
  assert.match(by.GOOD.checks.find((k) => k.id === "organic").reason, /80 out of 100/);
  assert.equal(by.GOOD.checks.find((k) => k.id === "organic").label, "Real buyers, not bots");

  assert.equal(st(by.PRINT, "mint"), "fail");
  assert.equal(st(by.WHALE, "holders"), "fail");
  assert.equal(by.WHALE.icon, `https://ipfs.example/WHALE.png`); // DexScreener's was refused; Jupiter's https icon used
  assert.equal(st(by.TAX, "extras"), "fail");
  assert.equal(st(by.TAX, "age"), "fail");
  for (const c of coins.slice(1)) assert.ok(c.failed > 0);
  for (const c of coins) assert.ok(c.profit.reasons.some((r) => /impermanent loss/.test(r)));
  assert.ok(Math.abs(by.GOOD.profit.feesPerDaySol - (28_500 / SOL_USD) * (1 / 501)) < 1e-6);

  // modest fan-out: 3 Jupiter, 2 Meteora searches, 1 DexScreener, a few RPC posts; the busiest-pools list isn't needed
  assert.equal(log.jup, 3);
  assert.equal(log.search, 2);
  assert.equal(log.meteora, 0);
  assert.equal(log.dex, 1);
  assert.ok(log.rpcPosts <= 3, `rpc posts ${log.rpcPosts}`);
  assert.ok(!JSON.stringify({ coins, notes: raw.notes }).includes("SECRET123"));
  assert.deepEqual(raw.notes, []);
});

test("thresholds come from the query, clamped; raising the market cap bar fails the check", async () => {
  const t = parseThresholds(new URLSearchParams("minMc=5000000&maxTop10=500&minAgeH=-3&minTvl=abc"));
  assert.equal(t.minMc, 5_000_000);
  assert.equal(t.minTvl, DEFAULTS.minTvl);
  assert.equal(t.maxTop10, 100);
  assert.equal(t.minAgeH, 0);
  assert.equal(parseThresholds(new URLSearchParams("minMc=5")).minMc, QUALITY.minMc); // never under the $20K floor
  assert.equal(parseThresholds(new URLSearchParams("")).minMc, 20_000);
  const { coins } = await board(world().fetchFn, t);
  const good = coins.find((c) => c.symbol === "GOOD");
  assert.equal(good.checks.find((k) => k.id === "mc").status, "fail");
  assert.equal(good.checks.find((k) => k.id === "mc").label, "Market cap $5.00M+");
});

test("Jupiter down: falls back to Meteora's busiest pools (v1) and says so", async () => {
  const { fetchFn, log } = world({ jup: "down" });
  const { raw, coins } = await board(fetchFn);
  assert.equal(raw.mode, "volume");
  assert.ok(raw.notes.some((n) => /Jupiter/.test(n) && /busiest/.test(n)));
  assert.equal(log.meteora, 1);
  const good = coins.find((c) => c.symbol === "GOOD");
  assert.equal(good.allPassed, true, JSON.stringify(good.checks.filter((k) => k.status !== "pass")));
  assert.equal(good.total, 8);                    // no Jupiter checks without Jupiter data
  assert.equal(good.realBuying1hUsd, null);
  assert.ok(coins.length <= BOARD);
});

test("one Jupiter list failing still builds the board, with a note", async () => {
  const { raw, coins } = await board(world({ jup: "partial" }).fetchFn);
  assert.equal(raw.mode, "trending");
  assert.ok(raw.notes.some((n) => /1 of Jupiter's 3/.test(n)));
  assert.ok(coins.some((c) => c.symbol === "GOOD"));
  assert.ok(!coins.some((c) => c.symbol === "TAX")); // it was only on a list that failed
});

test("Meteora's per-coin search failing falls back to the busiest-pools list; Meteora fully down is a plain error", async () => {
  const w = world({ search: false });
  const { raw, coins } = await board(w.fetchFn);
  assert.equal(w.log.meteora, 1);
  assert.ok(raw.notes.some((n) => /pool search/.test(n)));
  assert.equal(coins[0].symbol, "GOOD");
  await assert.rejects(readRaw({ fetchFn: world({ meteora: false }).fetchFn, rpcUrls: [SECRET_RPC] }), /Couldn't read Meteora/);
  await assert.rejects(readRaw({ fetchFn: world({ meteora: false, jup: "down" }).fetchFn, rpcUrls: [SECRET_RPC] }), /Couldn't read Meteora/);
});

test("DexScreener down: market cap from Jupiter, a note says so, nothing dropped for it", async () => {
  const { coins, dex } = await board(world({ dex: false }).fetchFn);
  const good = coins.find((c) => c.symbol === "GOOD");
  assert.equal(good.marketCapUsd, 2_000_000);
  assert.equal(good.checks.find((k) => k.id === "dump").status, "pass"); // Jupiter's 24h change
  assert.equal(good.checks.find((k) => k.id === "age").status, "pass");  // Jupiter's first pool date
  assert.equal(good.icon, `https://ipfs.example/GOOD.png`);
  assert.ok(dex.notes.some((n) => /DexScreener/.test(n)));
  assert.ok(coins.some((c) => c.symbol === "SANK")); // no fresh market cap to drop it on
});

test("an RPC that refuses batches still works one call at a time; a dead RPC falls back to Jupiter's copy", async () => {
  const s = world({ rpc: "singles" });
  const { coins } = await board(s.fetchFn);
  assert.equal(coins.find((c) => c.symbol === "GOOD").allPassed, true);
  assert.ok(s.log.rpcCalls > 0);

  const { raw, coins: c2 } = await board(world({ rpc: "down" }).fetchFn);
  const g = c2.find((c) => c.symbol === "GOOD");
  assert.equal(g.checks.find((k) => k.id === "mint").status, "pass");    // Jupiter: no mint authority
  assert.match(g.checks.find((k) => k.id === "mint").reason, /per Jupiter/);
  assert.equal(g.checks.find((k) => k.id === "extras").status, "unknown");
  assert.equal(g.checks.find((k) => k.id === "holders").status, "pass"); // Jupiter's topHoldersPercentage 18%
  assert.match(g.checks.find((k) => k.id === "holders").reason, /per Jupiter/);
  assert.equal(g.allPassed, false);
  assert.ok(raw.notes.length > 0);
  assert.ok(!JSON.stringify(raw.notes).includes("SECRET123"));
});

test("fan-out stays modest with full Jupiter lists", async () => {
  const coinsJ = Array.from({ length: 100 }, (_, i) => tok(key(), `C${i}`));
  const lists = { toptrending: coinsJ.map((c) => jt(c)), toptraded: coinsJ.map((c) => jt(c)), toporganicscore: coinsJ.map((c) => jt(c)) };
  const pools = coinsJ.map((c, i) => pool({ coin: c, fees: 1000 + i }));
  const { fetchFn: base } = world();
  let rpcPosts = 0, dex = 0, met = 0;
  const fetchFn = async (url, init) => {
    if (url.startsWith(JUP_API)) return jsonRes(lists[url.slice(JUP_API.length + 1).split("/")[0]]);
    if (url.startsWith(`${METEORA_API}/pools`)) { met++; return jsonRes({ data: pools }); }
    if (url.startsWith(DEX_API)) { dex++; return jsonRes([]); }
    if (url.startsWith("https://rpc.test")) rpcPosts++;
    return base(url, init);
  };
  const raw = await readRaw({ fetchFn, rpcUrls: [SECRET_RPC] });
  assert.equal(raw.stats.jupiterCoins, 100);
  assert.equal(raw.candidates.length, CANDIDATES);
  assert.equal(met, 4);                 // 60 coins looked up, 30 a query, both sides
  await readDex(fetchFn, raw.candidates.map((c) => c.mint));
  assert.equal(dex, 1);
  assert.ok(rpcPosts <= 1 + 3 + 3, `rpc posts ${rpcPosts}`);
  const coins = rank({ ...raw, dex: new Map() }, DEFAULTS, { now: NOW });
  assert.equal(coins.length, BOARD);
});

test("v1 Meteora list helpers still work (used for the fallback)", () => {
  const u = new URL(meteoraUrl());
  assert.equal(u.searchParams.get("sort_by"), "volume_24h:desc");
  assert.match(u.searchParams.get("filter_by"), /is_blacklisted=false/);
  const urls = dexUrls(Array.from({ length: 40 }, key));
  assert.equal(urls.length, 2);
  assert.equal(urls[0].split("/").pop().split(",").length, 30);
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
  assert.equal(t.length, 8);
  const tj = checksFor({ tvlUsd: 1, marketCapUsd: null, ageHours: null, priceChange24hPct: null, jup: readJupToken(jt(A)) }, DEFAULTS);
  assert.equal(tj.length, 14);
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

test("makeRpc: past its deadline, a failed batch isn't retried one at a time or on the next URL", async () => {
  let posts = 0;
  const rpc = makeRpc(["https://a.test", "https://b.test"], async () => { posts++; throw new Error("slow"); }, { deadline: Date.now() - 1 });
  assert.deepEqual(await rpc([{ method: "x", params: [] }, { method: "y", params: [] }]), [null, null]);
  assert.equal(posts, 1);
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
  for (const id of ["f-mc", "f-hide", "refresh", "upd", "grid", "picks"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!html.includes('id="f-vol"'), "volume chips replaced by the trending method");
  assert.deepEqual([...html.matchAll(/data-mc="(\d+)"/g)].map((m) => Number(m[1])), [20_000, 100_000, 1_000_000]);
  assert.match(html, /data-mc="20000" aria-pressed="true"/);
  assert.match(html, /Jupiter/);
  assert.match(html, /organic score under 40/);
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
    assert.equal(m.whyPicked({ realBuying1hUsd: 100_000, marketCapUsd: 1_000_000, netBuyers1h: 120, feeAprPct: 730, total: 14 }), "Lots of real buying for its size · 120 net new buyers this hour · all 14 checks passed");
    assert.equal(m.whyPicked({ realBuying1hUsd: 2_000, marketCapUsd: 1_000_000, netBuyers1h: 3, feeAprPct: 730, total: 14 }), "Real buyers stepping in · high fees for its pool size · all 14 checks passed");
    assert.equal(m.whyPicked({ feeAprPct: 10, trending: false, volume24hUsd: 2e5, total: 8 }), "Steady fees · all 8 checks passed");
    assert.equal(m.sol(0.000000123), "0.000000123");
    assert.equal(m.sol(0.01234), "0.0123");
    assert.equal(m.usd(2_500_000), "$2.50M");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("score: a coin hidden for a failed check never sets the 100 mark", async () => {
  const { rank } = await import("../netlify/lib/discover.mjs");
  const mk = (mint, trendScore) => ({ mint, symbol: mint, pool: "P" + mint, fees24hUsd: 100, volume24hUsd: 1000, tvlUsd: 10000, binStep: 100, baseFeePct: 1,
    jup: { trendScore, organic1h: 5000, netBuyers1h: 10, organicScore: 80, holders: 1000, liquidity: 50000, mcap: 500000, createdMs: Date.now() - 5 * 86400e3 } });
  const raw = { mode: "trending", solUsd: 100, candidates: [mk("BAD", 50), mk("OK", 10)], dex: new Map(),
    chain: new Map([["BAD", { mint: { mintAuthority: true, freezeAuthority: false, risky: [] } }], ["OK", { mint: { mintAuthority: false, freezeAuthority: false, risky: [] } }]]) };
  const coins = rank(raw);
  const ok = coins.find((c) => c.symbol === "OK"), bad = coins.find((c) => c.symbol === "BAD");
  assert.ok(bad.failed > 0 && ok.failed === 0);
  assert.equal(ok.score, 100);
  assert.equal(bad.score, 100); // a hidden coin with a higher raw score is capped at 100
  // capped coins keep their real order (raw trend score), so the board cut keeps the stronger one
  const ch = (bad) => ({ mint: { mintAuthority: bad, freezeAuthority: false, risky: [] } });
  const raw2 = { ...raw, candidates: [mk("OK", 10), mk("B20", 20), mk("B30", 30), mk("B50", 50)],
    chain: new Map([["OK", ch(false)], ["B20", ch(true)], ["B30", ch(true)], ["B50", ch(true)]]) };
  assert.deepEqual(rank(raw2).map((c) => c.symbol), ["OK", "B50", "B30", "B20"]);
  assert.deepEqual(rank(raw2, undefined, { board: 2 }).map((c) => c.symbol), ["OK", "B50"]);
});
