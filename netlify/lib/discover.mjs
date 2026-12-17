// Discover: Solana coins with a busy coin/SOL Meteora DLMM pool, checked and ranked for LPs.
// Used by GET /api/discover (netlify/functions/discover.mjs). Read-only: no wallet, no transactions.
// Unit-tested with mocked API and RPC answers in test/discover.test.mjs.
//
// Where the numbers come from (all public, no keys except your own RPC):
//   1. Meteora DLMM data API  GET https://dlmm.datapi.meteora.ag/pools  → pools, 24h volume / fees, TVL (USD), token prices
//   2. DexScreener            GET https://api.dexscreener.com/tokens/v1/solana/<up to 30 mints>  → market cap, price change,
//                             1h/24h volume, trades, the coin's first pair date, its icon
//   3. Solana RPC (JSON-RPC)  getMultipleAccounts (jsonParsed) on the mints → mint / freeze authority, Token-2022 extras
//                             getTokenLargestAccounts per mint + getMultipleAccounts on those accounts → top-10 holders
// Every outside answer is treated as data: strings are cleaned and cut short, numbers are checked, an icon is kept
// only if it is an https link on DexScreener's own image hosts. The page escapes everything again when it draws it.
import { PublicKey } from "@solana/web3.js";
import { estimateProfit, KEEPER_REMORPH_SOL } from "./profit.mjs";

export const SOL = "So11111111111111111111111111111111111111112";
export const METEORA_API = "https://dlmm.datapi.meteora.ag";
export const DEX_API = "https://api.dexscreener.com";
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

export const DEFAULTS = Object.freeze({
  minMc: 250_000,      // USD market cap
  minVol: 100_000,     // USD traded in 24h, all of the coin's markets (Meteora pool volume if DexScreener is down)
  minTvl: 15_000,      // USD in the Meteora pool
  minAgeH: 24,         // hours since the coin's first market
  maxTop10: 35,        // % of supply in the 10 biggest wallets (pools, lockers and burn addresses left out)
  maxDrop24h: -60,     // % price change in 24h; lower than this counts as crashing
});
export const CANDIDATES = 40;  // coins checked per refresh (keeps the API and RPC fan-out modest)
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

/** Read the thresholds from a URL's query (?minMc=&minVol=&minTvl=&minAgeH=&maxTop10=), clamped to sane ranges. */
export function parseThresholds(params) {
  const g = (k) => (params && typeof params.get === "function" ? params.get(k) : params?.[k]);
  const pick = (k, lo, hi) => { const v = num(g(k)); return v == null ? DEFAULTS[k] : Math.min(hi, Math.max(lo, v)); };
  return {
    minMc: pick("minMc", 0, 1e11), minVol: pick("minVol", 0, 1e11), minTvl: pick("minTvl", 0, 1e10),
    minAgeH: pick("minAgeH", 0, 24 * 365), maxTop10: pick("maxTop10", 1, 100), maxDrop24h: pick("maxDrop24h", -100, 0),
  };
}

// ---- 1. Meteora pools -----------------------------------------------------------------------------------------------
/** The busiest unblocked pools, sorted by 24h volume. Prefiltered loosely so a raised threshold still has coins to check. */
export function meteoraUrl() {
  const filter = "is_blacklisted=false && volume_24h>=50000 && tvl>=5000";
  return `${METEORA_API}/pools?page=1&page_size=300&sort_by=${encodeURIComponent("volume_24h:desc")}&filter_by=${encodeURIComponent(filter)}`;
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
export function summarizeDex(pairs, mints) {
  const out = new Map();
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
  }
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
 * Returns one result per call, or null for a call that failed.
 */
export function makeRpc(urls, fetchFn = fetch) {
  const list = urls.filter(Boolean);
  const post = async (url, body) => {
    const r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: timeoutSignal(8000) });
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
      try {
        const res = new Array(calls.length).fill(null);
        let ok = 0, i = 0;
        const worker = async () => {
          while (i < calls.length) {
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
/** The checks for one coin. Each is pass / fail / unknown (couldn't read it), with one plain reason. */
export function checksFor(c, t) {
  const out = [];
  const m = c.chain?.mint;
  if (!m) out.push(check("mint", "Nobody can print more", "unknown", "Couldn't read the coin's mint settings just now."));
  else out.push(m.mintAuthority
    ? check("mint", "Nobody can print more", "fail", "The mint authority is still live: more of this coin can be made at any time.")
    : check("mint", "Nobody can print more", "pass", "The mint authority is revoked: nobody can make more of this coin."));
  const freeze = m ? m.freezeAuthority : c.freezeDisabledMeteora == null ? null : !c.freezeDisabledMeteora;
  if (freeze == null) out.push(check("freeze", "Nobody can freeze it", "unknown", "Couldn't read the coin's freeze setting just now."));
  else out.push(freeze
    ? check("freeze", "Nobody can freeze it", "fail", "The freeze authority is still live: holders' coins can be frozen.")
    : check("freeze", "Nobody can freeze it", "pass", "The freeze authority is revoked: nobody can freeze your coins."));
  if (!m) out.push(check("extras", "No hidden token rules", "unknown", "Couldn't read the coin's token settings just now."));
  else out.push(m.risky.length
    ? check("extras", "No hidden token rules", "fail", `This coin has ${m.risky.join(", ")}.`)
    : check("extras", "No hidden token rules", "pass", "No transfer tax, transfer hook, pause switch or permanent delegate."));
  const mc = c.marketCapUsd;
  out.push(mc == null ? check("mc", `Market cap ${usd(t.minMc)}+`, "unknown", "Couldn't read the market cap just now.")
    : check("mc", `Market cap ${usd(t.minMc)}+`, mc >= t.minMc ? "pass" : "fail", `Market cap is about ${usd(mc)}.`));
  const vol = c.coinVolume24hUsd ?? c.volume24hUsd;
  out.push(check("volume", `${usd(t.minVol)}+ traded today`, vol >= t.minVol ? "pass" : "fail", `About ${usd(vol)} traded in the last 24 hours.`));
  out.push(check("liquidity", `Pool holds ${usd(t.minTvl)}+`, c.tvlUsd >= t.minTvl ? "pass" : "fail", `This Meteora pool holds about ${usd(c.tvlUsd)}.`));
  const age = c.ageHours;
  out.push(age == null ? check("age", `Older than ${t.minAgeH} hours`, "unknown", "Couldn't tell when this coin started trading.")
    : check("age", `Older than ${t.minAgeH} hours`, age >= t.minAgeH ? "pass" : "fail",
      age >= 48 ? `First traded about ${Math.round(age / 24)} days ago.` : `First traded about ${Math.round(age)} hours ago.`));
  const h = c.chain?.holders;
  out.push(!h || h.pct == null ? check("holders", `Top 10 wallets under ${t.maxTop10}%`, "unknown", "Couldn't read the biggest holders just now.")
    : check("holders", `Top 10 wallets under ${t.maxTop10}%`, h.pct <= t.maxTop10 ? "pass" : "fail",
      `The 10 biggest wallets hold about ${h.pct}% of the supply${h.leftOut ? " (pools, lockers and burn addresses left out)" : ""}.`));
  const ch = c.priceChange24hPct;
  out.push(ch == null ? check("dump", "Not crashing today", "unknown", "Couldn't read today's price change.")
    : check("dump", "Not crashing today", ch > t.maxDrop24h ? "pass" : "fail", `Price ${pct(ch)} in the last 24 hours.`));
  return out;
}

/**
 * Ranking score, 0-100: how hard the pool's liquidity works (24h fees ÷ TVL, 35), volume (20), trending (1h pace vs
 * the 24h average, 15) and checks passed (30). A failed check halves it, so coins that pass everything come first.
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

/** Candidates + DexScreener + chain → the coins as the page shows them, best first. Pure. */
export function rank(raw, t = DEFAULTS, { depositSol = 1, now = Date.now() } = {}) {
  const solUsd = raw.solUsd;
  const coins = raw.candidates.map((c0) => {
    const d = raw.dex?.get(c0.mint);
    const chain = raw.chain?.get(c0.mint);
    const firstMs = d?.firstMs ?? c0.poolCreatedMs;
    const c = {
      ...c0, chain,
      marketCapUsd: d?.mc ?? c0.marketCapMeteora ?? null,
      coinVolume24hUsd: d && d.vol24h > 0 ? d.vol24h : null,
      priceChange1hPct: d?.ch1h ?? null, priceChange24hPct: d?.ch24h ?? null,
      ageHours: firstMs ? Math.max(0, (now - firstMs) / 3_600_000) : null,
      pace: d && d.vol24h > 0 ? (d.vol1h * 24) / d.vol24h : null,
    };
    const checks = checksFor(c, t);
    const passed = checks.filter((k) => k.status === "pass").length;
    const failed = checks.filter((k) => k.status === "fail").length;
    const profit = solUsd > 0
      ? estimateProfit({ fees24hSol: c.fees24hUsd / solUsd, volume24hSol: c.volume24hUsd / solUsd, tvlSol: c.tvlUsd / solUsd, depositSol, binStep: c.binStep, baseFeePct: c.baseFeePct, remorphCostSol: KEEPER_REMORPH_SOL })
      : estimateProfit({ depositSol, remorphCostSol: KEEPER_REMORPH_SOL }); // no SOL price → "unknown"
    return {
      mint: c.mint, symbol: c.symbol, name: c.name, icon: d?.icon ?? null,
      pool: c.pool, poolName: c.poolName, binStep: c.binStep, baseFeePct: c.baseFeePct,
      marketCapUsd: r2(c.marketCapUsd), volume24hUsd: r2(c.coinVolume24hUsd ?? c.volume24hUsd), poolVolume24hUsd: r2(c.volume24hUsd),
      fees24hUsd: r2(c.fees24hUsd), tvlUsd: r2(c.tvlUsd), feeAprPct: c.tvlUsd > 0 ? r2((c.fees24hUsd / c.tvlUsd) * 365 * 100) : null,
      priceChange1hPct: r2(c.priceChange1hPct), priceChange24hPct: r2(c.priceChange24hPct),
      ageHours: r1(c.ageHours), trending: c.pace != null && c.pace >= 1.2,
      paceX: r2(c.pace), buys1h: d?.buys1h ?? null, sells1h: d?.sells1h ?? null,
      top10Pct: chain?.holders?.pct ?? null,
      checks, passed, failed, total: checks.length, allPassed: passed === checks.length,
      profit, score: scoreOf(c, checks),
      links: { meteora: `https://app.meteora.ag/dlmm/${c.pool}`, dexscreener: d?.url ?? null },
    };
  });
  coins.sort((a, b) => a.failed - b.failed || b.score - a.score);
  return coins;
}

// ---- 5. the whole read --------------------------------------------------------------------------------------------
/**
 * Fetch the raw data for Discover. Never throws for one source: whatever can't be read becomes a note, and the checks
 * that needed it show as unknown. Throws only if Meteora (the pool list itself) can't be read.
 */
export async function readRaw({ fetchFn = fetch, rpcUrls = [], limit = CANDIDATES, budgetMs = 8000 } = {}) {
  const start = Date.now();
  const notes = [];
  let list;
  try { list = await getJson(fetchFn, meteoraUrl()); }
  catch { throw new Error("Couldn't read Meteora's pool list just now. Try again in a minute."); }
  const { candidates, solUsd: solUsdMet } = pickCandidates(list, limit);
  const mints = candidates.map((c) => c.mint);
  const rpc = makeRpc(rpcUrls, fetchFn);
  const [dexRes, chainRes] = await Promise.all([
    Promise.all(dexUrls(mints).map((u) => getJson(fetchFn, u).catch(() => null))),
    candidates.length && rpcUrls.length ? readChain(rpc, candidates, { deadline: start + budgetMs }).catch(() => null) : Promise.resolve(null),
  ]);
  const pairs = dexRes.filter(Array.isArray).flat();
  if (mints.length && dexRes.some((r) => !Array.isArray(r))) notes.push("DexScreener didn't answer for some coins: their market cap comes from Meteora and today's price change may be unknown.");
  const dex = summarizeDex(pairs, mints);
  if (!chainRes) notes.push("Couldn't reach Solana just now: the mint, freeze and holder checks show as unknown.");
  else notes.push(...chainRes.notes);
  return {
    at: Date.now(), candidates, solUsd: solUsdMet ?? dex.solUsd ?? null,
    dex: dex.byMint, chain: chainRes?.byMint ?? new Map(), notes,
  };
}

export const SOURCES = [
  `${METEORA_API}/pools (pools, 24h volume, fees, TVL)`,
  `${DEX_API}/tokens/v1/solana/<mints> (market cap, price change, first trade, icon)`,
  "Solana RPC: getMultipleAccounts, getTokenLargestAccounts (mint and freeze authority, Token-2022 settings, top holders)",
];
