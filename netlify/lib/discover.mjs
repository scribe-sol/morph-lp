// Discover: trending Solana coins that have a coin/SOL Meteora DLMM pool, checked and ranked for LPs.
// Used by GET /api/discover (netlify/functions/discover.mjs). Read-only: no wallet, no transactions.
// Unit-tested with mocked API and RPC answers in test/discover.test.mjs.
//
// How coins are picked (v2, the trending-board method):
//   1. Jupiter Tokens API v2 (no key): toptrending, toptraded and toporganicscore for the last hour, 100 each, fetched
//      about a second apart, merged by mint.
//   2. Quality filter: no memecoin (stables, staked SOL, majors, stocks…), flagged suspicious, market cap under $20K,
//      over $5 a coin, liquidity under $10K, market cap over 300× liquidity, under 300 holders, organic score under 40,
//      or under $1K of real (organic) buying and selling in the last hour → not listed.
//   3. Score = organic 1h volume ÷ √(max(market cap, $20K)) × (1 + 1h price change, clamped −60%…+200%)
//              × (1 + net new buyers in the last hour, clamped 0…500, ÷ 100).
//   4. Only coins with a coin/SOL Meteora DLMM pool stay (you can't add liquidity otherwise); for each, the pool that
//      earned LPs the most fees. Then the on-chain checks, DexScreener's market cap (re-read every few minutes; anything
//      now under $20K drops off) and a fee estimate for 1 SOL. The board shows the top 15.
// If Jupiter can't be read, it falls back to v1: Meteora's busiest coin/SOL pools by 24h volume, and says so in a note.
//
// Where the numbers come from (all public, no keys except your own RPC):
//   1. Jupiter                GET https://lite-api.jup.ag/tokens/v2/{toptrending|toptraded|toporganicscore}/1h?limit=100
//   2. Meteora DLMM data API  GET https://dlmm.datapi.meteora.ag/pools?filter_by=token_x=[…] && token_y=<SOL> (and the
//                             mirror) → pools, 24h volume / fees, TVL (USD), token prices
//   3. DexScreener            GET https://api.dexscreener.com/tokens/v1/solana/<up to 30 mints>  → market cap, price change,
//                             the coin's first pair date, its icon
//   4. Solana RPC (JSON-RPC)  getMultipleAccounts (jsonParsed) on the mints → mint / freeze authority, Token-2022 extras
//                             getTokenLargestAccounts per mint + getMultipleAccounts on those accounts → top-10 holders
// Every outside answer is treated as data: strings are cleaned and cut short, numbers are checked, a DexScreener icon is
// kept only if it is an https link on DexScreener's own image hosts, a Jupiter icon only if it is a plain https link.
// The page escapes everything again when it draws it.
import { PublicKey } from "@solana/web3.js";
import { estimateProfit, KEEPER_REMORPH_SOL } from "./profit.mjs";
import { marketsLine } from "./venues.mjs";

export const SOL = "So11111111111111111111111111111111111111112";
export const METEORA_API = "https://dlmm.datapi.meteora.ag";
export const DEX_API = "https://api.dexscreener.com";
export const JUP_API = "https://lite-api.jup.ag/tokens/v2";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// coins that aren't memecoins (stables, staked SOL): a SOL pool against these isn't what Discover is for
const NOT_COINS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // JitoSOL
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", // jupSOL
  "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1", // bSOL
  "7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj", // stSOL
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
]);
// wallets whose holdings are out of circulation, not a person's
const NOT_HOLDERS = new Set(["1nc1nerator11111111111111111111111111111111", "11111111111111111111111111111111"]);
const ICON_HOSTS = /^https:\/\/(dd\.dexscreener\.com|cdn\.dexscreener\.com|dexscreener\.com)\//;

// The Jupiter quality filter (fixed: a coin that fails one isn't listed at all)
export const QUALITY = Object.freeze({
  minMc: 20_000,        // USD market cap
  maxUsdPrice: 5,       // USD per coin; catches wrapped BTC, ETH and the like
  minLiq: 10_000,       // USD liquidity across the coin's markets (Jupiter)
  maxMcPerLiq: 300,     // market cap more than this × liquidity looks fake
  minHolders: 300,
  minOrganicScore: 40,  // Jupiter's 0-100 score for real (not bot or wash) trading
  minOrganic1h: 1_000,  // USD of organic buying + selling in the last hour
});
// The checks shown on each card (the page's chips change minMc)
export const DEFAULTS = Object.freeze({
  minMc: 20_000,       // USD market cap (DexScreener, re-read every few minutes)
  minTvl: 5_000,       // USD in the Meteora pool
  minAgeH: 24,         // hours since the coin's first market
  maxTop10: 35,        // % of supply in the 10 biggest wallets (pools, lockers and burn addresses left out)
  maxDrop24h: -60,     // % price change in 24h; lower than this counts as crashing
});
export const LOOKUP = 60;      // best-scored Jupiter coins looked up on Meteora
export const CANDIDATES = 25;  // coins with a pool that get the on-chain checks (keeps the API and RPC fan-out modest)
export const BOARD = 15;       // coins on the board
const HOLDER_ACCOUNTS = 12;    // largest token accounts read per coin to find its top 10 people

// ---- small helpers -------------------------------------------------------------------------------------------------
const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
/** Outside text → a short plain string: no control or direction-override characters, no markup survives the page's escaping. */
export function clean(s, max = 40) {
  if (typeof s !== "string") return "";
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().slice(0, max);
}
export function safeIcon(u) {
  if (typeof u !== "string" || u.length > 400 || !ICON_HOSTS.test(u)) return null;
  try { const x = new URL(u); return x.protocol === "https:" ? x.href : null; } catch { return null; }
}
const safeLink = (u, prefix) => (typeof u === "string" && u.startsWith(prefix) && u.length < 300 && !/["'<>\s]/.test(u) ? u : null);
/** Plain money: $1.2M, $250K, $950. Never scientific notation. */
export function usd(v) {
  if (v == null || !Number.isFinite(v)) return "?";
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(a >= 1e5 ? 0 : 1).replace(/\.0$/, "")}K`; // $15K, not $15.0K
  return `$${Math.round(v)}`;
}
const timeoutSignal = (ms) => (typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
async function getJson(fetchFn, url, ms = 7000) {
  const r = await fetchFn(url, { headers: { accept: "application/json" }, signal: timeoutSignal(ms) });
  if (!r || r.ok === false) throw new Error(`HTTP ${r?.status ?? "?"}`);
  return r.json();
}

/** Read the thresholds from a URL's query (?minMc=&minTvl=&minAgeH=&maxTop10=), clamped to sane ranges. */
export function parseThresholds(params) {
  const g = (k) => (params && typeof params.get === "function" ? params.get(k) : params?.[k]);
  const pick = (k, lo, hi) => { const v = num(g(k)); return v == null ? DEFAULTS[k] : Math.min(hi, Math.max(lo, v)); };
  return {
    minMc: pick("minMc", QUALITY.minMc, 1e11), minTvl: pick("minTvl", 0, 1e10),
    minAgeH: pick("minAgeH", 0, 24 * 365), maxTop10: pick("maxTop10", 1, 100), maxDrop24h: pick("maxDrop24h", -100, 0),
  };
}

// ---- 0. Jupiter: trending coins -------------------------------------------------------------------------------------
export const JUP_LISTS = ["toptrending", "toptraded", "toporganicscore"];
export const jupUrls = () => JUP_LISTS.map((k) => `${JUP_API}/${k}/1h?limit=100`);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
/** The three Jupiter lists, fetched one after another a little apart, merged by mint. Lists that fail are skipped. */
export async function readJupiter(fetchFn = fetch, { gapMs = 1000, sleep = sleepMs } = {}) {
  const byId = new Map();
  let ok = 0;
  const urls = jupUrls();
  for (let i = 0; i < urls.length; i++) {
    if (i && gapMs > 0) await sleep(gapMs);
    try {
      const j = await getJson(fetchFn, urls[i], 6000);
      const arr = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : null;
      if (!arr) continue;
      ok++;
      for (const t of arr) if (t && typeof t === "object" && B58.test(String(t.id)) && !byId.has(t.id)) byId.set(t.id, t);
    } catch { /* this list is skipped */ }
  }
  return { tokens: [...byId.values()], lists: ok };
}
// Jupiter tags that mean "not a memecoin" (names checked loosely: Jupiter's tag list isn't fully documented)
// (tags seen live include rwa, stocks, prestocks, pre-ipo, equities, xstocks, commodities and defi)
const NOT_MEME_TAG = /^(stable|stables|stablecoins?|major|majors|lst|staked|staked-?sol|defi|stock|stocks|prestocks?|pre-?ipo|equity|equities|xstocks?|commodity|commodities|rwa|real-?world-?assets?)$/i;
const jnum = (x) => num(x);
const authLive = (disabled, field) => (typeof disabled === "boolean" ? !disabled
  : typeof field === "string" && field ? true : field === null ? false : null);
/** One Jupiter token → the plain numbers Discover uses (no Jupiter field is trusted beyond being a number or string). */
export function readJupToken(t) {
  const s1 = t?.stats1h || {};
  const created = Date.parse(t?.firstPool?.createdAt || t?.createdAt || "");
  return {
    mint: t.id, symbol: clean(t.symbol, 20), name: clean(t.name, 40),
    icon: typeof t.icon === "string" && /^https:\/\/[^\s"'<>]+$/.test(t.icon) && t.icon.length < 400 ? t.icon : null,
    mcap: jnum(t.mcap) ?? jnum(t.fdv), usdPrice: jnum(t.usdPrice), liquidity: jnum(t.liquidity), holders: jnum(t.holderCount),
    organicScore: jnum(t.organicScore), isSus: t?.audit?.isSus === true,
    topHoldersPct: jnum(t?.audit?.topHoldersPercentage),
    // audit.*AuthorityDisabled first when present; else a live authority is an address and revoked is null; else unknown
    mintAuthority: authLive(t?.audit?.mintAuthorityDisabled, t.mintAuthority),
    freezeAuthority: authLive(t?.audit?.freezeAuthorityDisabled, t.freezeAuthority),
    organic1h: Math.max(0, jnum(s1.buyOrganicVolume) ?? 0) + Math.max(0, jnum(s1.sellOrganicVolume) ?? 0),
    priceChange1h: jnum(s1.priceChange), netBuyers1h: jnum(s1.numNetBuyers), organicBuyers1h: jnum(s1.numOrganicBuyers),
    priceChange24h: jnum(t?.stats24h?.priceChange),
    tags: (Array.isArray(t.tags) ? t.tags : []).filter((x) => typeof x === "string").slice(0, 20),
    createdMs: Number.isFinite(created) ? created : null,
  };
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
/** The board's score (the trending-board formula). Bigger is better; 0 when there's no real buying. */
export function trendScore(j) {
  const vol = Math.max(0, j.organic1h ?? 0);
  const mc = Math.max(j.mcap ?? 0, QUALITY.minMc);
  return (vol / Math.sqrt(mc)) * (1 + clamp(j.priceChange1h ?? 0, -60, 200) / 100) * (1 + clamp(j.netBuyers1h ?? 0, 0, 500) / 100);
}
/** Why a Jupiter coin isn't listed, or null if it passes the quality filter. */
export function qualityFail(j) {
  if (!j || !B58.test(String(j.mint))) return "no data";
  if (j.mint === SOL || NOT_COINS.has(j.mint) || j.tags.some((x) => NOT_MEME_TAG.test(x))) return "not a memecoin";
  if (j.isSus) return "flagged suspicious";
  if (j.mcap == null || j.mcap < QUALITY.minMc) return "market cap under $20K";
  if (j.usdPrice == null || j.usdPrice > QUALITY.maxUsdPrice) return "over $5 a coin";
  if (j.liquidity == null || j.liquidity < QUALITY.minLiq) return "liquidity under $10K";
  if (j.mcap > QUALITY.maxMcPerLiq * j.liquidity) return "market cap over 300× liquidity";
  if (j.holders == null || j.holders < QUALITY.minHolders) return "under 300 holders";
  if (j.organicScore == null || j.organicScore < QUALITY.minOrganicScore) return "organic score under 40";
  if (j.organic1h < QUALITY.minOrganic1h) return "under $1K of real trading in the last hour";
  return null;
}
/** Jupiter tokens → the ones that pass, best score first, and a count of why the rest were left out. */
export function filterJupiter(tokens) {
  const kept = [], dropped = {};
  for (const t of tokens) {
    let j;
    try { j = readJupToken(t); } catch { j = null; }
    const why = qualityFail(j);
    if (why) { dropped[why] = (dropped[why] || 0) + 1; continue; }
    kept.push({ ...j, trendScore: trendScore(j) });
  }
  kept.sort((a, b) => b.trendScore - a.trendScore);
  return { kept, dropped };
}

// ---- 1. Meteora pools -----------------------------------------------------------------------------------------------
/** The busiest unblocked pools, sorted by 24h volume. Prefiltered loosely so a raised threshold still has coins to check. */
export function meteoraUrl() {
  const filter = "is_blacklisted=false && volume_24h>=50000 && tvl>=5000";
  return `${METEORA_API}/pools?page=1&page_size=300&sort_by=${encodeURIComponent("volume_24h:desc")}&filter_by=${encodeURIComponent(filter)}`;
}
/**
 * Meteora pools for these coins against SOL: two queries (coin as X, coin as Y), using filter_by's multi-value match.
 * The list is comma-separated: `token_x=[M1,M2]` (checked live; the `[a|b]` form in the docs silently returns nothing).
 */
export function poolLookupUrls(mints) {
  const list = `[${mints.join(",")}]`;
  return [`token_x=${list} && token_y=${SOL}`, `token_y=${list} && token_x=${SOL}`].map((f) =>
    `${METEORA_API}/pools?page=1&page_size=1000&filter_by=${encodeURIComponent(`is_blacklisted=false && ${f}`)}`);
}
const w24 = (o) => num(o?.["24h"]);
/**
 * Meteora's pool list → one candidate per coin: its coin/SOL pool that earned the most fees in 24h.
 * Returns { candidates (best first, at most `limit`), solUsd }.
 */
export function pickCandidates(list, limit = CANDIDATES) {
  const rows = Array.isArray(list?.data) ? list.data : Array.isArray(list) ? list : [];
  const best = new Map();
  let solUsd = null;
  for (const p of rows) {
    if (!p || typeof p !== "object" || p.is_blacklisted === true) continue;
    const x = p.token_x, y = p.token_y, pool = p.address;
    if (!B58.test(String(pool)) || !x || !y) continue;
    const solIsX = x.address === SOL, solIsY = y.address === SOL;
    if (solIsX === solIsY) continue; // not a coin/SOL pool
    const coin = solIsX ? y : x, sol = solIsX ? x : y;
    if (!B58.test(String(coin.address)) || NOT_COINS.has(coin.address)) continue;
    if (solUsd == null && num(sol.price) > 0) solUsd = num(sol.price);
    const tvl = num(p.tvl), vol = w24(p.volume);
    let fees = w24(p.fees);
    const proto = w24(p.protocol_fees);
    if (fees != null && proto != null && proto > 0 && proto < fees) fees -= proto; // what LPs keep
    if (!(tvl > 0) || vol == null || fees == null) continue;
    const created = num(p.created_at);
    const row = {
      mint: coin.address, pool, poolName: clean(p.name, 60),
      symbol: clean(coin.symbol, 20), name: clean(coin.name, 40), decimals: num(coin.decimals),
      tvlUsd: tvl, volume24hUsd: vol, fees24hUsd: fees,
      binStep: num(p.pool_config?.bin_step), baseFeePct: num(p.pool_config?.base_fee_pct),
      marketCapMeteora: num(coin.market_cap), freezeDisabledMeteora: typeof coin.freeze_authority_disabled === "boolean" ? coin.freeze_authority_disabled : null,
      // created_at: seconds or milliseconds depending on the API version; anything under 1e12 is seconds
      poolCreatedMs: created > 0 ? (created < 1e12 ? created * 1000 : created) : null,
      reserves: [p.reserve_x, p.reserve_y].filter((a) => typeof a === "string" && B58.test(a)),
    };
    const prev = best.get(row.mint);
    if (!prev || row.fees24hUsd > prev.fees24hUsd) best.set(row.mint, row);
  }
  const candidates = [...best.values()].sort((a, b) => b.fees24hUsd - a.fees24hUsd).slice(0, limit);
  return { candidates, solUsd };
}

// ---- 2. DexScreener -------------------------------------------------------------------------------------------------
/** DexScreener pairs → per coin: market cap, price change, volume, trades, first market date, icon. */
export function summarizeDex(pairs, mints, now = Date.now()) {
  const out = new Map(), pairsOf = new Map();
  const want = new Set(mints);
  let solUsd = null;
  for (const p of Array.isArray(pairs) ? pairs : []) {
    if (!p || p.chainId !== "solana") continue;
    const base = p.baseToken?.address, quote = p.quoteToken?.address;
    if (solUsd == null && quote === SOL && num(p.priceUsd) > 0 && num(p.priceNative) > 0) solUsd = num(p.priceUsd) / num(p.priceNative);
    if (!want.has(base)) continue; // only pairs where the coin is the base token carry its own price change
    const o = out.get(base) || { mc: null, liq: -1, ch1h: null, ch24h: null, vol1h: 0, vol24h: 0, buys1h: 0, sells1h: 0, firstMs: null, icon: null, url: null, pairs: 0 };
    o.pairs++;
    const mc = num(p.marketCap) ?? num(p.fdv);
    if (mc != null && mc > 0 && (o.mc == null || mc > o.mc)) o.mc = mc;
    o.vol1h += Math.max(0, num(p.volume?.h1) ?? 0);
    o.vol24h += Math.max(0, num(p.volume?.h24) ?? 0);
    const liq = num(p.liquidity?.usd) ?? 0;
    if (liq > o.liq) {
      o.liq = liq; o.ch1h = num(p.priceChange?.h1); o.ch24h = num(p.priceChange?.h24);
      o.buys1h = Math.max(0, num(p.txns?.h1?.buys) ?? 0); o.sells1h = Math.max(0, num(p.txns?.h1?.sells) ?? 0);
      o.url = safeLink(p.url, "https://dexscreener.com/") || o.url;
    }
    const created = num(p.pairCreatedAt);
    if (created > 0) { const ms = created < 1e12 ? created * 1000 : created; if (o.firstMs == null || ms < o.firstMs) o.firstMs = ms; }
    if (!o.icon) o.icon = safeIcon(p.info?.imageUrl);
    out.set(base, o);
    (pairsOf.get(base) || pairsOf.set(base, []).get(base)).push(p);
  }
  // where each coin trades (main market, other venues, graduation): from these same pairs, no extra request
  for (const [mint, o] of out) { try { o.markets = marketsLine(mint, pairsOf.get(mint), now); } catch { o.markets = null; } }
  return { byMint: out, solUsd };
}
export function dexUrls(mints) {
  const urls = [];
  for (let i = 0; i < mints.length; i += 30) urls.push(`${DEX_API}/tokens/v1/solana/${mints.slice(i, i + 30).join(",")}`);
  return urls;
}

// ---- 3. Solana RPC --------------------------------------------------------------------------------------------------
/**
 * A tiny JSON-RPC client: sends a batch (one POST for many calls), and if the RPC refuses batches, falls back to one
 * call at a time (a few in parallel). Tries each URL in order. Errors never quote the URL (it can hold an API key).
 * Returns one result per call, or null for a call that failed. With a `deadline` (ms timestamp), each request waits at
 * most until then (at least 1.5s), and once it has passed no further URL or one-at-a-time retry is tried, so a slow RPC
 * can't hold the function past its time limit.
 */
export function makeRpc(urls, fetchFn = fetch, { deadline = Infinity } = {}) {
  const list = urls.filter(Boolean);
  const late = () => Date.now() > deadline;
  const post = async (url, body) => {
    const ms = Math.max(1500, Math.min(8000, deadline - Date.now()));
    const r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: timeoutSignal(ms) });
    if (!r || r.ok === false) throw new Error(`RPC HTTP ${r?.status ?? "?"}`);
    return r.json();
  };
  return async function call(calls) {
    if (!calls.length) return [];
    const body = calls.map((c, i) => ({ jsonrpc: "2.0", id: i, method: c.method, params: c.params }));
    for (const url of list) {
      try {
        const j = await post(url, body);
        if (Array.isArray(j)) {
          // a batch answer: take it unless every entry is an error (then retry one at a time)
          const res = new Array(calls.length).fill(null);
          let answered = 0;
          for (const x of j) if (x && Number.isInteger(x.id) && x.id >= 0 && x.id < calls.length && !x.error) { res[x.id] = x.result ?? null; answered++; }
          if (answered) return res;
        }
      } catch { /* try singles, then the next URL */ }
      if (late()) break;
      try {
        const res = new Array(calls.length).fill(null);
        let ok = 0, i = 0;
        const worker = async () => {
          while (i < calls.length && !late()) {
            const k = i++;
            try { const j = await post(url, body[k]); if (j && !j.error) { res[k] = j.result ?? null; ok++; } } catch { /* leave null */ }
          }
        };
        await Promise.all([worker(), worker(), worker(), worker()]);
        if (ok) return res;
      } catch { /* next URL */ }
    }
    return new Array(calls.length).fill(null);
  };
}

const RISKY_EXT = {
  transferFeeConfig: "a transfer tax",
  transferHook: "a transfer hook (a program runs on every transfer)",
  permanentDelegate: "a permanent delegate (someone can move or burn anyone's coins)",
  pausableConfig: "a pause switch",
  nonTransferable: "non-transferable coins",
  defaultAccountState: "new holders' accounts start frozen",
};
/** A jsonParsed mint account → its authorities and any Token-2022 settings that can tax, pause or take coins. */
export function readMint(acc) {
  const info = acc?.data?.parsed?.info;
  if (!info || acc?.data?.parsed?.type !== "mint") return null;
  const risky = [];
  for (const e of Array.isArray(info.extensions) ? info.extensions : []) {
    const k = e?.extension, s = e?.state || {};
    if (!(k in RISKY_EXT)) continue;
    if (k === "transferFeeConfig") {
      const bps = Math.max(num(s.newerTransferFee?.transferFeeBasisPoints) ?? 0, num(s.olderTransferFee?.transferFeeBasisPoints) ?? 0);
      if (bps > 0 || s.transferFeeConfigAuthority) risky.push(bps > 0 ? `a ${bps / 100}% transfer tax` : "a transfer tax that can be switched on");
    } else if (k === "transferHook") { if (s.programId) risky.push(RISKY_EXT[k]); }
    else if (k === "permanentDelegate") { if (s.delegate) risky.push(RISKY_EXT[k]); }
    else if (k === "defaultAccountState") { if (s.accountState === "frozen") risky.push(RISKY_EXT[k]); }
    else risky.push(RISKY_EXT[k]);
  }
  return {
    mintAuthority: !!info.mintAuthority, freezeAuthority: !!info.freezeAuthority,
    supply: num(info.supply), decimals: num(info.decimals), risky,
  };
}
const offCurve = (addr) => { try { return !PublicKey.isOnCurve(new PublicKey(addr).toBytes()); } catch { return false; } };
/**
 * Top 10 holders' share of supply (%), leaving out the pool's own reserves, accounts owned by programs (pools, bonding
 * curves, lockers: their owner is a program address, not a wallet) and burn addresses. null if it can't be worked out.
 */
export function topHolders(largest, owners, supply, skipAccounts = []) {
  const rows = Array.isArray(largest?.value) ? largest.value : Array.isArray(largest) ? largest : null;
  if (!rows || !(supply > 0)) return null;
  const skip = new Set(skipAccounts);
  let total = 0, n = 0, left = 0;
  for (const a of rows) {
    const amt = num(a?.amount);
    if (amt == null || amt <= 0) continue;
    if (skip.has(a.address)) { left++; continue; }
    const owner = owners.get(a.address);
    if (owner && (NOT_HOLDERS.has(owner) || offCurve(owner))) { left++; continue; }
    if (n < 10) { total += amt; n++; }
  }
  return { pct: r1((total / supply) * 100), counted: n, leftOut: left };
}

/** Everything the RPC can tell us about the candidates, in 1 + ⌈n/10⌉ + ⌈n·12/100⌉ batched requests. */
export async function readChain(rpc, candidates, { deadline = Infinity } = {}) {
  const mints = candidates.map((c) => c.mint);
  const out = new Map();
  const notes = [];
  const [accs] = await rpc([{ method: "getMultipleAccounts", params: [mints, { encoding: "jsonParsed", commitment: "confirmed" }] }]);
  const values = Array.isArray(accs?.value) ? accs.value : [];
  if (!values.length) notes.push("Couldn't read the coins' mint settings from Solana just now, so those checks show as unknown.");
  mints.forEach((m, i) => out.set(m, { mint: readMint(values[i]), holders: null }));

  if (Date.now() > deadline) { notes.push("Ran out of time before reading top holders; that check shows as unknown."); return { byMint: out, notes }; }
  const largest = [];
  for (let i = 0; i < mints.length; i += 10) {
    largest.push(...await rpc(mints.slice(i, i + 10).map((m) => ({ method: "getTokenLargestAccounts", params: [m, { commitment: "confirmed" }] }))));
    if (Date.now() > deadline) break;
  }
  const accounts = [];
  mints.forEach((_, i) => { for (const a of (Array.isArray(largest[i]?.value) ? largest[i].value : []).slice(0, HOLDER_ACCOUNTS)) if (B58.test(String(a?.address))) accounts.push(a.address); });
  const owners = new Map();
  for (let i = 0; i < accounts.length && Date.now() <= deadline; i += 100) {
    const chunk = accounts.slice(i, i + 100);
    const [r] = await rpc([{ method: "getMultipleAccounts", params: [chunk, { encoding: "jsonParsed", commitment: "confirmed" }] }]);
    (r?.value || []).forEach((a, j) => { const o = a?.data?.parsed?.info?.owner; if (typeof o === "string" && B58.test(o)) owners.set(chunk[j], o); });
  }
  let missing = 0;
  candidates.forEach((c, i) => {
    const row = out.get(c.mint);
    const supply = row.mint?.supply;
    const l = Array.isArray(largest[i]?.value) ? { value: largest[i].value.slice(0, HOLDER_ACCOUNTS) } : null;
    row.holders = l ? topHolders(l, owners, supply, c.reserves) : null;
    if (!row.holders) missing++;
  });
  if (missing && missing === candidates.length) notes.push("Couldn't read top holders from Solana just now; that check shows as unknown.");
  else if (missing) notes.push(`Couldn't read top holders for ${missing} coin${missing === 1 ? "" : "s"}; that check shows as unknown there.`);
  return { byMint: out, notes };
}

// ---- 4. checks, profit and score (pure) -----------------------------------------------------------------------------
const pct = (v) => `${v > 0 ? "+" : ""}${r1(v)}%`;
const check = (id, label, status, reason) => ({ id, label, status, reason });
const count = (v) => Math.round(v).toLocaleString("en-US");
/**
 * The checks for one coin. Each is pass / fail / unknown (couldn't read it), with one plain reason. Coins picked from
 * Jupiter also get Jupiter's checks (they passed them to be listed; they're shown so you can see why).
 */
export function checksFor(c, t) {
  const out = [];
  const m = c.chain?.mint, j = c.jup;
  // mint / freeze: Solana first, Jupiter's copy if Solana couldn't be read
  const mintLive = m ? m.mintAuthority : j?.mintAuthority ?? null, mintSrc = m ? "" : " (per Jupiter)";
  if (mintLive == null) out.push(check("mint", "Nobody can print more", "unknown", "Couldn't read the coin's mint settings just now."));
  else out.push(mintLive
    ? check("mint", "Nobody can print more", "fail", `The mint authority is still live: more of this coin can be made at any time${mintSrc}.`)
    : check("mint", "Nobody can print more", "pass", `The mint authority is revoked: nobody can make more of this coin${mintSrc}.`));
  const freeze = m ? m.freezeAuthority : j?.freezeAuthority ?? (c.freezeDisabledMeteora == null ? null : !c.freezeDisabledMeteora);
  if (freeze == null) out.push(check("freeze", "Nobody can freeze it", "unknown", "Couldn't read the coin's freeze setting just now."));
  else out.push(freeze
    ? check("freeze", "Nobody can freeze it", "fail", "The freeze authority is still live: holders' coins can be frozen.")
    : check("freeze", "Nobody can freeze it", "pass", "The freeze authority is revoked: nobody can freeze your coins."));
  if (!m) out.push(check("extras", "No hidden token rules", "unknown", "Couldn't read the coin's token settings just now."));
  else out.push(m.risky.length
    ? check("extras", "No hidden token rules", "fail", `This coin has ${m.risky.join(", ")}.`)
    : check("extras", "No hidden token rules", "pass", "No transfer tax, transfer hook, pause switch or permanent delegate."));
  if (j) {
    out.push(check("sus", "Not flagged as suspicious", j.isSus ? "fail" : "pass", j.isSus ? "Jupiter flags this coin as suspicious." : "Jupiter doesn't flag this coin as suspicious."));
    out.push(j.organicScore == null ? check("organic", "Real buyers, not bots", "unknown", "Jupiter has no organic score for this coin.")
      : check("organic", "Real buyers, not bots", j.organicScore >= QUALITY.minOrganicScore ? "pass" : "fail",
        `Jupiter's organic score is ${Math.round(j.organicScore)} out of 100 (40 or more means most trading looks real, not bots or wash trading).`));
    out.push(check("buying", "Real buying in the last hour", j.organic1h >= QUALITY.minOrganic1h ? "pass" : "fail", `About ${usd(j.organic1h)} of real (organic) buying and selling in the last hour.`));
    out.push(j.holders == null ? check("holdercount", "300+ holders", "unknown", "Couldn't read the number of holders.")
      : check("holdercount", "300+ holders", j.holders >= QUALITY.minHolders ? "pass" : "fail", `${count(j.holders)} wallets hold this coin.`));
    out.push(j.liquidity == null ? check("liq", "$10K+ liquidity", "unknown", "Couldn't read the coin's liquidity.")
      : check("liq", "$10K+ liquidity", j.liquidity >= QUALITY.minLiq ? "pass" : "fail", `About ${usd(j.liquidity)} of liquidity across its markets.`));
    const mcl = c.marketCapUsd ?? j.mcap;
    out.push(mcl == null || !(j.liquidity > 0) ? check("mcliq", "Market cap looks real", "unknown", "Couldn't compare market cap with liquidity.")
      : check("mcliq", "Market cap looks real", mcl <= QUALITY.maxMcPerLiq * j.liquidity ? "pass" : "fail",
        `Market cap is ${count(mcl / j.liquidity)}× its liquidity (over 300× usually means the price is propped up).`));
  }
  const mc = c.marketCapUsd;
  out.push(mc == null ? check("mc", `Market cap ${usd(t.minMc)}+`, "unknown", "Couldn't read the market cap just now.")
    : check("mc", `Market cap ${usd(t.minMc)}+`, mc >= t.minMc ? "pass" : "fail", `Market cap is about ${usd(mc)}.`));
  out.push(check("liquidity", `Meteora pool holds ${usd(t.minTvl)}+`, c.tvlUsd >= t.minTvl ? "pass" : "fail", `This Meteora pool holds about ${usd(c.tvlUsd)}.`));
  const age = c.ageHours;
  out.push(age == null ? check("age", `Older than ${t.minAgeH} hours`, "unknown", "Couldn't tell when this coin started trading.")
    : check("age", `Older than ${t.minAgeH} hours`, age >= t.minAgeH ? "pass" : "fail",
      age >= 48 ? `First traded about ${Math.round(age / 24)} days ago.` : `First traded about ${Math.round(age)} hours ago.`));
  const h = c.chain?.holders;
  if (h && h.pct != null) out.push(check("holders", `Top 10 wallets under ${t.maxTop10}%`, h.pct <= t.maxTop10 ? "pass" : "fail",
    `The 10 biggest wallets hold about ${h.pct}% of the supply${h.leftOut ? " (pools, lockers and burn addresses left out)" : ""}.`));
  else if (j?.topHoldersPct != null) out.push(check("holders", `Top 10 wallets under ${t.maxTop10}%`, j.topHoldersPct <= t.maxTop10 ? "pass" : "fail",
    `The biggest wallets hold about ${r1(j.topHoldersPct)}% of the supply (per Jupiter; Solana couldn't be read just now).`));
  else out.push(check("holders", `Top 10 wallets under ${t.maxTop10}%`, "unknown", "Couldn't read the biggest holders just now."));
  const ch = c.priceChange24hPct;
  out.push(ch == null ? check("dump", "Not crashing today", "unknown", "Couldn't read today's price change.")
    : check("dump", "Not crashing today", ch > t.maxDrop24h ? "pass" : "fail", `Price ${pct(ch)} in the last 24 hours.`));
  return out;
}

/**
 * v1 ranking score (used when Jupiter can't be read), 0-100: how hard the pool's liquidity works (24h fees ÷ TVL, 35),
 * volume (20), trending (1h pace vs the 24h average, 15) and checks passed (30). A failed check halves it.
 */
export function scoreOf(c, checks) {
  const eff = c.tvlUsd > 0 ? c.fees24hUsd / c.tvlUsd : 0;
  const vol = c.coinVolume24hUsd ?? c.volume24hUsd;
  const sEff = Math.min(1, eff / 0.03) * 35;
  const sVol = vol > 0 ? Math.min(1, Math.max(0, Math.log10(vol / 1e5) / 2)) * 20 : 0;
  const sTrend = c.pace == null ? 7.5 : Math.min(1, c.pace / 1.5) * 15;
  const passed = checks.filter((k) => k.status === "pass").length;
  const sChecks = (passed / checks.length) * 30;
  let s = sEff + sVol + sTrend + sChecks;
  if (checks.some((k) => k.status === "fail")) s *= 0.5;
  return Math.round(s);
}

/**
 * Candidates + DexScreener + chain → the board, best first, at most `board` coins. Pure.
 * Trending mode: ranked by the trending-board score (shown as 0-100 against the best coin this round that has no failed check); coins whose
 * DexScreener market cap is now under $20K are dropped. Coins with a failed check go after the ones without.
 */
export function rank(raw, t = DEFAULTS, { depositSol = 1, now = Date.now(), board = BOARD } = {}) {
  const solUsd = raw.solUsd;
  const trending = raw.mode === "trending";
  const rows = [];
  for (const c0 of raw.candidates) {
    const d = raw.dex?.get(c0.mint);
    const chain = raw.chain?.get(c0.mint);
    const j = c0.jup || null;
    const firstMs = d?.firstMs ?? j?.createdMs ?? c0.poolCreatedMs;
    const c = {
      ...c0, chain, jup: j,
      marketCapUsd: d?.mc ?? j?.mcap ?? c0.marketCapMeteora ?? null,
      coinVolume24hUsd: d && d.vol24h > 0 ? d.vol24h : null,
      priceChange1hPct: d?.ch1h ?? j?.priceChange1h ?? null, priceChange24hPct: d?.ch24h ?? j?.priceChange24h ?? null,
      ageHours: firstMs ? Math.max(0, (now - firstMs) / 3_600_000) : null,
      pace: d && d.vol24h > 0 ? (d.vol1h * 24) / d.vol24h : null,
    };
    if (trending && d?.mc != null && d.mc < QUALITY.minMc) continue; // fell under $20K since Jupiter's read
    rows.push(c);
  }
  // 100 = the best coin with no failed check (the best coin people can see by default); falls back to all coins
  const checked = rows.map((c) => ({ c, checks: checksFor(c, t) }));
  const clean = checked.filter(({ checks }) => !checks.some((k) => k.status === "fail"));
  const best = Math.max(0, ...(clean.length ? clean : checked).map(({ c }) => c.jup?.trendScore ?? 0));
  const coins = checked.map(({ c, checks }) => {
    const j = c.jup;
    const passed = checks.filter((k) => k.status === "pass").length;
    const failed = checks.filter((k) => k.status === "fail").length;
    const profit = solUsd > 0
      ? estimateProfit({ fees24hSol: c.fees24hUsd / solUsd, volume24hSol: c.volume24hUsd / solUsd, tvlSol: c.tvlUsd / solUsd, depositSol, binStep: c.binStep, baseFeePct: c.baseFeePct, remorphCostSol: KEEPER_REMORPH_SOL })
      : estimateProfit({ depositSol, remorphCostSol: KEEPER_REMORPH_SOL }); // no SOL price → "unknown"
    const score = trending && j ? (best > 0 ? Math.min(100, Math.round((j.trendScore / best) * 100)) : 0) : scoreOf(c, checks);
    return {
      mint: c.mint, symbol: c.symbol || j?.symbol || "", name: c.name || j?.name || "", icon: raw.dex?.get(c.mint)?.icon ?? j?.icon ?? null,
      pool: c.pool, poolName: c.poolName, binStep: c.binStep, baseFeePct: c.baseFeePct,
      marketCapUsd: r2(c.marketCapUsd), volume24hUsd: r2(c.coinVolume24hUsd ?? c.volume24hUsd), poolVolume24hUsd: r2(c.volume24hUsd),
      fees24hUsd: r2(c.fees24hUsd), tvlUsd: r2(c.tvlUsd), feeAprPct: c.tvlUsd > 0 ? r2((c.fees24hUsd / c.tvlUsd) * 365 * 100) : null,
      priceChange1hPct: r2(c.priceChange1hPct), priceChange24hPct: r2(c.priceChange24hPct),
      realBuying1hUsd: j ? r2(j.organic1h) : null, netBuyers1h: j?.netBuyers1h ?? null, organicScore: j?.organicScore != null ? Math.round(j.organicScore) : null,
      holderCount: j?.holders ?? null, liquidityUsd: j ? r2(j.liquidity) : null,
      ageHours: r1(c.ageHours), trending: trending || (c.pace != null && c.pace >= 1.2),
      paceX: r2(c.pace), top10Pct: c.chain?.holders?.pct ?? j?.topHoldersPct ?? null,
      checks, passed, failed, total: checks.length, allPassed: passed === checks.length,
      profit, score, trendScore: j ? Math.round(j.trendScore * 100) / 100 : null,
      links: { meteora: `https://app.meteora.ag/dlmm/${c.pool}`, dexscreener: raw.dex?.get(c.mint)?.url ?? null },
      markets: raw.dex?.get(c.mint)?.markets ?? null,
    };
  });
  // raw trend score breaks ties, so coins capped at 100 keep their real order
  coins.sort((a, b) => (a.failed > 0) - (b.failed > 0) || b.score - a.score || (trending ? (b.trendScore ?? 0) - (a.trendScore ?? 0) : 0));
  return coins.slice(0, board);
}

// ---- 5. the whole read --------------------------------------------------------------------------------------------
/** Meteora's coin/SOL pools for these coins (best pool per coin). Falls back to the busiest-pools list if the lookup fails. */
export async function findSolPools(fetchFn, mints, notes = []) {
  const urls = [];
  for (let i = 0; i < mints.length; i += 30) urls.push(...poolLookupUrls(mints.slice(i, i + 30)));
  const res = await Promise.all(urls.map((u) => getJson(fetchFn, u).catch(() => null)));
  const ok = res.filter((r) => Array.isArray(r?.data));
  let rows = ok.flatMap((r) => r.data);
  if (!ok.length) {
    notes.push("Meteora's pool search didn't answer, so only coins among Meteora's busiest pools are shown.");
    const list = await getJson(fetchFn, meteoraUrl()).catch(() => null);
    if (!Array.isArray(list?.data)) throw new Error("Couldn't read Meteora's pools just now. Try again in a minute.");
    rows = list.data;
  }
  const want = new Set(mints);
  const { candidates, solUsd } = pickCandidates({ data: rows }, Infinity);
  return { byMint: new Map(candidates.filter((c) => want.has(c.mint)).map((c) => [c.mint, c])), solUsd };
}

/**
 * The heavy read for Discover (cache it ~10 minutes). Never throws for one source: whatever can't be read becomes a
 * note, and the checks that needed it show as unknown. Throws only if Meteora can't be read at all.
 */
export async function readRaw({ fetchFn = fetch, rpcUrls = [], limit = CANDIDATES, budgetMs = 8000, gapMs = 1000, sleep } = {}) {
  const start = Date.now();
  const notes = [];
  let mode = "trending", candidates, solUsd = null;
  const stats = { jupiterLists: 0, jupiterCoins: 0, passedQuality: 0, withPool: 0, dropped: {} };
  const jup = await readJupiter(fetchFn, { gapMs, sleep }).catch(() => ({ tokens: [], lists: 0 }));
  stats.jupiterLists = jup.lists; stats.jupiterCoins = jup.tokens.length;
  if (jup.tokens.length) {
    if (jup.lists < 3) notes.push(`Only ${jup.lists} of Jupiter's 3 trending lists answered; the board uses those.`);
    const { kept, dropped } = filterJupiter(jup.tokens);
    stats.passedQuality = kept.length; stats.dropped = dropped;
    const top = kept.slice(0, LOOKUP);
    const pools = await findSolPools(fetchFn, top.map((j) => j.mint), notes);
    solUsd = pools.solUsd;
    const withPool = top.filter((j) => pools.byMint.has(j.mint));
    stats.withPool = withPool.length;
    candidates = withPool.slice(0, limit).map((j) => ({ ...pools.byMint.get(j.mint), jup: j }));
    if (kept.length && !withPool.length) notes.push("None of the trending coins that passed the quality filter has a coin/SOL Meteora pool right now.");
  } else {
    mode = "volume";
    notes.push("Jupiter's trending lists didn't answer, so this shows Meteora's busiest coin/SOL pools instead (the older method), without Jupiter's checks.");
    let list;
    try { list = await getJson(fetchFn, meteoraUrl()); }
    catch { throw new Error("Couldn't read Meteora's pool list just now. Try again in a minute."); }
    const r = pickCandidates(list, limit);
    candidates = r.candidates; solUsd = r.solUsd;
  }
  const rpc = makeRpc(rpcUrls, fetchFn, { deadline: start + budgetMs });
  const chainRes = candidates.length && rpcUrls.length ? await readChain(rpc, candidates, { deadline: start + budgetMs }).catch(() => null) : null;
  if (candidates.length && !chainRes) notes.push("Couldn't reach Solana just now: the mint, freeze and holder checks use Jupiter's copy or show as unknown.");
  else if (chainRes) notes.push(...chainRes.notes);
  return { at: Date.now(), mode, candidates, solUsd, chain: chainRes?.byMint ?? new Map(), notes, stats };
}

/** DexScreener's market cap, price change, first trade and icon for the board's coins (re-read every few minutes). */
export async function readDex(fetchFn, mints) {
  const res = await Promise.all(dexUrls(mints).map((u) => getJson(fetchFn, u).catch(() => null)));
  const dex = summarizeDex(res.filter(Array.isArray).flat(), mints);
  const notes = mints.length && res.some((r) => !Array.isArray(r))
    ? ["DexScreener didn't answer for some coins: their market cap comes from Jupiter or Meteora and may be a few minutes old."] : [];
  return { at: Date.now(), byMint: dex.byMint, solUsd: dex.solUsd, notes };
}

export const SOURCES = [
  `${JUP_API}/{toptrending,toptraded,toporganicscore}/1h?limit=100 (trending coins, organic volume, holders, liquidity)`,
  `${METEORA_API}/pools (coin/SOL pools, 24h volume, fees, TVL)`,
  `${DEX_API}/tokens/v1/solana/<mints> (market cap re-check, price change, first trade, icon)`,
  "Solana RPC: getMultipleAccounts, getTokenLargestAccounts (mint and freeze authority, Token-2022 settings, top holders)",
];
