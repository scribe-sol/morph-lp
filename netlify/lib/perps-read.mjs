// Morph Perps, paper version: reads a pool for the page (netlify/lib/perps.mjs says what a reading is), and keeps the few
// anonymous totals. Everything comes from what the site reads already: Meteora's data service and the pool on Solana.
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import dlmmPkg from "./dlmm-sdk.cjs";
import { HttpError, loadPool } from "./dlmm.mjs";
import { clean, readMint } from "./discover.mjs";
import { meteoraSearchUrl, METEORA_API } from "./livefind.mjs";
import { LOCK_ACCOUNT_DISC, LOCK_PROGRAMS } from "./lock.mjs";
import { parseCandles, pickPoolRow, poolFacts } from "./seeit.mjs";
import { HOUR, SLOT } from "./perps.mjs";

const { wrapPosition, createProgram, LBCLMM_PROGRAM_IDS } = dlmmPkg, LB = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
const POS_DISC = "LgkNAEYaVX3", BOND = { program: "J1wYTPe4CkK2QDzFS9wRWaviXW2bpyTotMx8NpuAkyz8", disc: bs58.encode(Buffer.from([224, 128, 48, 251, 182, 246, 111, 196])), at: 40 }; // (as Rug Radar, netlify/functions/radar.mjs)
const LOCK = { program: LOCK_PROGRAMS["mainnet-beta"], disc: bs58.encode(LOCK_ACCOUNT_DISC), at: 72 };
const WINDOW = 8 * HOUR, REACH = 1400; // Meteora serves 8 hours of 5-minute candles per request; bins read on each side, at most
const num = (v) => Number(v?.toString?.() ?? v ?? 0), pos = (x) => (Number(x) > 0 && Number.isFinite(Number(x)) ? Number(x) : 0);
/** Meteora, at most 8 requests at a time from one instance: ten positions coming back after days are 90 of them. */
let running = 0; const queue = [];
const getJson = async (url) => { if (running >= 8) await new Promise((ok) => queue.push(ok)); else running++; try { return await fetchJson(url); } finally { if (queue.length) queue.shift()(); else running--; } };
const fetchJson = async (url) => { const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
const ohlcv = (pool, tf, a, b) => getJson(`${METEORA_API}/pools/${pool}/ohlcv?timeframe=${tf}&start_time=${Math.floor(a / 1000)}&end_time=${Math.floor(b / 1000)}`);

const short = new Map(); // key → { until, p }
/** One answer per key for `ms`, whoever asks and however: two at once share it, and a failure isn't kept. */
export function remember(key, ms, fn) {
  const now = Date.now(), old = short.get(key); if (old && old.until > now) return old.p;
  if (short.size > 500) for (const [k, x] of short) if (x.until <= now || short.size > 1000) short.delete(k);
  const p = fn(); short.set(key, { until: now + ms, p }); p.catch(() => { if (short.get(key)?.p === p) short.delete(key); });
  return p;
}
export const forget = () => short.clear(); // (tests)
/** Bins from the SDK → SOL value per bin at the bin's own price, by ids that count up with the coin's price. */
export function depthOf(bins, { coinIsX, decX, decY, step, lo, n }) {
  const out = new Array(n).fill(0);
  for (const b of bins) {
    const p = (1 + step) ** b.binId * 10 ** (decX - decY), x = num(b.xAmount) / 10 ** decX, y = num(b.yAmount) / 10 ** decY, i = (coinIsX ? b.binId : -b.binId) - lo;
    if (i >= 0 && i < n) out[i] = coinIsX ? x * p + y : x + y / p;
  }
  return out;
}
/** Why this coin can't be traded here, from its mint account (jsonParsed). */
export function coinBlocks(mint) {
  const m = readMint(mint);
  if (!m) return ["This coin's rules couldn't be read, so it can't be opened here."];
  return [...(m.freezeAuthority ? ["Someone can freeze this coin in people's wallets, so it can't be traded here."] : []), ...m.risky.map((x) => `This coin has ${x}, so it can't be traded here.`)];
}
/** SOL value per bin held by Evolving Locks and Bonds of this pool: never rentable. */
export async function lockedBins(conn, dlmm, pool, bins, depth, { coinIsX, lo }) {
  const all = (program, disc, at, more = []) => conn.getProgramAccounts(new PublicKey(program), { filters: [{ memcmp: { offset: 0, bytes: disc } }, { memcmp: { offset: at, bytes: pool } }, ...more] });
  const owners = (await Promise.all([LOCK, BOND].map((l) => all(l.program, l.disc, l.at)))).flat().map((a) => a.pubkey.toBase58()), out = depth.map(() => 0);
  const held = (await Promise.all(owners.map((o) => all(LB, POS_DISC, 8, [{ memcmp: { offset: 40, bytes: o } }])))).flat(), program = createProgram(conn), supply = new Map(bins.map((b) => [b.binId, num(b.supply)]));
  for (const { pubkey, account } of held) {
    const w = wrapPosition(program, pubkey, account), first = num(w.lowerBinId());
    w.liquidityShares().forEach((s, j) => { const id = first + j, i = (coinIsX ? id : -id) - lo, all = supply.get(id); if (all > 0 && i >= 0 && i < out.length) out[i] += depth[i] * Math.min(1, num(s) / all); });
  }
  return out.some((x) => x > 0) ? out : [];
}

/** Whether this is a real Meteora pool (only those are counted by name). */
export const isPool = (pool) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool ?? "") ? getJson(`${METEORA_API}/pools/${pool}`).then((r) => r?.address === pool).catch(() => false) : Promise.resolve(false);
/** The deepest coin/SOL Meteora pool of a coin. */
export async function poolFor(coin) {
  const row = pickPoolRow(coin, (await getJson(meteoraSearchUrl(coin)).catch(() => { throw new HttpError(502, "Couldn't reach Meteora's data service. Try again in a minute."); }))?.data);
  if (!row) throw new HttpError(404, "This coin has no Meteora pool with SOL.");
  return row.address;
}
/** One pool, live, read at most every 15 seconds. */
export const readPool = (pool) => remember(`pool:${pool}`, 15e3, () => fromPool(pool, Date.now()));
async function fromPool(pool, now) {
  const row = await getJson(`${METEORA_API}/pools/${pool}`).catch(() => null), coin = row?.token_x?.address === "So11111111111111111111111111111111111111112" ? row?.token_y?.address : row?.token_x?.address;
  if (!row) throw new HttpError(502, "Couldn't reach Meteora's data service. Try again in a minute.");
  const facts = poolFacts(row, coin);
  if (facts.error) throw new HttpError(502, facts.error);
  const { conn, dlmm } = await loadPool(pool), { coinIsX, solUsd, lpFrac } = facts, id = dlmm.lbPair.activeId, step = dlmm.lbPair.binStep / 1e4, decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  const down = Math.min(REACH, Math.ceil(Math.log(1 / 0.45) / Math.log(1 + step))), up = Math.min(REACH, Math.ceil(Math.log(1.6) / Math.log(1 + step))); // past the widest range allowed
  const active = coinIsX ? id : -id, lo = active - down, n = down + up + 1;
  const [{ bins }, mint, ...hist] = await Promise.all([
    dlmm.getBinsBetweenLowerAndUpperBound(coinIsX ? lo : -(lo + n - 1), coinIsX ? lo + n - 1 : -lo),
    conn.getParsedAccountInfo(new PublicKey(coin)).then((r) => r.value).catch(() => null),
    ...[0, 1, 2].map((i) => ohlcv(pool, "30m", now - (i + 1) * 24 * HOUR, now - i * 24 * HOUR).catch(() => null)),
  ]);
  const depth = depthOf(bins, { coinIsX, decX, decY, step, lo, n }), locked = await lockedBins(conn, dlmm, pool, bins, depth, { coinIsX, lo }).catch(() => null);
  const f24 = pos(row.fees?.["24h"]), v24 = pos(row.volume?.["24h"]), unit = 10 ** ((coinIsX ? decX : decY) - 9), made = pos(row.created_at);
  const blocked = [...coinBlocks(mint), ...(locked ? [] : ["This pool's locked liquidity couldn't be read just now. Try again in a minute."]), ...(row.fees?.["24h"] == null ? ["Meteora didn't say what this pool earned today. Try again in a minute."] : [])];
  return { pool, coin, symbol: clean((coinIsX ? row.token_x : row.token_y).symbol, 20), name: clean((coinIsX ? row.token_x : row.token_y).name, 40), at: now, step, active, unit, price: unit * (1 + step) ** active,
    fee: Math.max(facts.baseFeePct, num(dlmm.getDynamicFee?.())) / 100, protocolFee: num(dlmm.lbPair.parameters.protocolShare) / 1e4, lpFeesDay: (f24 * lpFrac) / solUsd, lpPerVol: v24 > 0 && f24 > 0 ? (f24 * lpFrac) / v24 : (facts.baseFeePct / 100) * lpFrac,
    ageDays: made ? (now - (made < 1e12 ? made * 1000 : made)) / 86400e3 : 0, lo, depth: depth.map((x) => Number(x.toPrecision(6))), locked: (locked ?? []).map((x) => Number(x.toPrecision(6))), blocked, coinIsX, solUsd,
    closes: parseCandles({ data: hist.flatMap((h) => h?.data ?? []) }, { coinIsX, solUsd }).map((c) => c.c) };
}

const kept = new Map(); // whole 8-hour windows that are over never change
/** The pool's 5-minute candles over [since, until], in SOL. Throws if any part can't be fetched: a position is never brought up to date on half the story. */
export async function readCandles(pool, { coinIsX, solUsd }, since, until, now = Date.now()) {
  const jobs = [];
  for (let a = Math.floor(since / WINDOW) * WINDOW; a < Math.min(until, now); a += WINDOW) {
    const key = `${pool}:${a}`, over = now > a + WINDOW + 30 * 60e3; // (half an hour for late candles)
    jobs.push(kept.get(key) ?? remember(`bars:${key}`, 30e3, () => ohlcv(pool, "5m", a, Math.min(a + WINDOW, now)).then((j) => {
      if (!Array.isArray(j?.data)) throw new Error("no candles");
      if (over && j.data.length >= (WINDOW / SLOT) * 0.95) { kept.set(key, j.data); if (kept.size > 400) kept.delete(kept.keys().next().value); }
      return j.data;
    })));
  }
  const data = (await Promise.all(jobs).catch(() => { throw new HttpError(502, "Couldn't read this pool's price history just now. Nothing was changed. Try again in a minute."); })).flat();
  return parseCandles({ data }, { coinIsX, solUsd }).filter((c) => c.t * 1000 >= since - SLOT && c.t * 1000 < until);
}

// ---- totals: one small record a day, a fixed set of counters. No address, no wallet, no person.
const RESULTS = [[-0.99, "lost it all"], [-0.5, "lost over half"], [0, "lost under half"], [1, "up to double"], [4, "up to 5x"], [Infinity, "5x or more"]], BUDGETS = [[0.1, "under 0.1"], [0.5, "0.1 to 0.5"], [2, "0.5 to 2"], [Infinity, "2 or more"]], COINS = 40;
const bucket = (list, v) => list.find(([top]) => v <= top)[1];
/** One trade opened or closed → the day's record with it counted, or null when the event makes no sense. */
export function tally(day, e, known) {
  const { event, side, pool, budget, result } = e ?? {};
  if (!["open", "close"].includes(event) || !["short", "long"].includes(side) || !(budget >= 0.02 && budget <= 1e4) || (event === "close" && !(result >= -1.0001 && result <= 1e6))) return null;
  const d = structuredClone(day ?? { opened: 0, closed: 0, budgets: {}, results: {}, coins: {} }), add = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const coin = known && (d.coins[pool] || Object.keys(d.coins).length < COINS) ? pool : "other", c = (d.coins[coin] ??= {});
  add(d, event === "open" ? "opened" : "closed"); add(d, `${event} ${side}`); add(c, `${event} ${side}`);
  if (event === "open") add(d.budgets, bucket(BUDGETS, budget)); else { add(d.results, `${side}: ${bucket(RESULTS, result)}`); if (result > 0) add(c, "won"); }
  return d;
}
/** Count it in today's record. Two at once: the second reads again and retries. */
export async function count(store, e, known, now = Date.now()) {
  const key = new Date(now).toISOString().slice(0, 10);
  for (let i = 0; i < 4; i++) {
    const old = await store.getWithMetadata(key, { type: "json" }), next = tally(old?.data, e, known);
    if (!next) throw new HttpError(400, "That isn't a trade.");
    if ((await store.setJSON(key, next, old?.etag ? { onlyIfMatch: old.etag } : { onlyIfNew: true }))?.modified !== false) return;
  }
}
