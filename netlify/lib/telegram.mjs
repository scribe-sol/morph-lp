// The Morph Telegram bot: a coin's group or channel follows its Morph pool, and the bot posts when the keeper reshapes it,
// puts creator fees or trading fees in, burns coin, or the dev locks liquidity. It runs off the signed reports keepers
// already send to /api/swarm: nothing to install or change in a keeper.
// Needs one env var, TELEGRAM_BOT_TOKEN (from @BotFather). Without it the bot is off and every call here does nothing.
import { createHmac, timingSafeEqual } from "node:crypto";

export const SITE = "https://morphliquidity.fun";
export const GAP_MS = 15 * 60_000;        // a chat hears from the bot at most this often; what's skipped goes in the next post
export const LOCK_EVERY_MS = 10 * 60_000; // how often a followed pool's locks are looked up
const MAX_SENDS = 25;                     // chats posted to per report; the rest go with the next one (a minute later)
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, SIG = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

export const token = () => (/^\d+:[\w-]{20,}$/.test(process.env.TELEGRAM_BOT_TOKEN || "") ? process.env.TELEGRAM_BOT_TOKEN : "");
/** What Telegram sends back with every update, so nobody else can post updates here. Made from the token: no second env var. */
export const hookSecret = (t = token()) => createHmac("sha256", t).update("morph-telegram-webhook").digest("hex");
export function secretOk(got, t = token()) {
  const a = Buffer.from(String(got || "")), b = Buffer.from(t ? hookSecret(t) : "");
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}
/** One Bot API call → { ok, result } or { ok: false, code, why, movedTo }. Never throws, and never repeats the token in an error. */
export async function call(method, body, fetcher = fetch, ms = 3000) {
  const t = token(); if (!t) return { ok: false, code: 0, why: "off" };
  try {
    const r = await fetcher(`https://api.telegram.org/bot${t}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
    const j = await r.json();
    return j?.ok ? { ok: true, result: j.result } : { ok: false, code: Number(j?.error_code) || r.status, why: String(j?.description || "").slice(0, 200), movedTo: j?.parameters?.migrate_to_chat_id };
  } catch { return { ok: false, code: 0, why: "no answer from Telegram" }; }
}

export const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const sol = (n) => (n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(4)).replace(/\.?0+$/, "");
const big = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2).replace(/\.?0+$/, "")}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : Math.round(n).toLocaleString("en-US"));
const day = (sec) => new Date(sec * 1000).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
export const ticker = (s) => { const t = String(s || "").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 16); return t ? `$${t}` : "this coin"; };

/** The running totals of a keeper's report that the bot follows. */
export function totals(r) {
  const t = r?.armor?.truth, burns = (Array.isArray(r?.lastStand?.burns) ? r.lastStand.burns : []).filter((b) => num(b?.at) > 0 && num(b?.coin) > 0);
  return { cf: num(t?.cfSol ?? t?.creatorFeesSol), lp: num(t?.compoundedSol), shape: num(r?.memory?.current?.at), burns };
}
export const baseOf = (r, locks = []) => { const t = totals(r); return { cf: t.cf, lp: t.lp, shape: t.shape, burn: Math.max(0, ...t.burns.map((b) => b.at)), locks: locks.map((l) => l.address) }; };

/**
 * What's new since a chat's last post: { creator, trading, reshaped, burned, burnSig, locks, base }, or null if nothing.
 * Totals that went down (a keeper set up again) just start the count over.
 */
export function news(base, report, locks = null) {
  const t = totals(report), b = base || baseOf(report, locks || []);
  const up = (now, was) => (now - num(was) >= 0.0005 ? now - num(was) : 0);
  const burns = t.burns.filter((x) => x.at > num(b.burn)), known = new Set(b.locks || []);
  const fresh = (locks || []).filter((l) => !known.has(l.address));
  const n = { creator: up(t.cf, b.cf), trading: up(t.lp, b.lp), reshaped: t.shape > num(b.shape), burned: burns.reduce((s, x) => s + x.coin, 0),
    burnSig: burns.length === 1 && SIG.test(burns[0].sig || "") ? burns[0].sig : null, locks: fresh };
  n.base = { ...baseOf(report), burn: Math.max(num(b.burn), ...t.burns.map((x) => x.at)), shape: Math.max(num(b.shape), t.shape), locks: [...known, ...fresh.map((l) => l.address)].slice(-50) };
  return n.creator || n.trading || n.reshaped || n.burned || fresh.length ? n : null;
}
export const liveLink = (c) => `${SITE}/live?coin=${c.mint}&pool=${c.pool}&owner=${c.owner}`;
/** A post, in Telegram's HTML. */
export function postText(c, n) {
  const coin = `<b>${esc(ticker(c.symbol))}</b>`, out = [];
  for (const l of n.locks) {
    out.push(`🔒 Liquidity locked for ${coin}`, `${[l.coin > 0 && `${big(l.coin)} ${esc(ticker(c.symbol))}`, l.sol > 0 && `${sol(l.sol)} SOL`].filter(Boolean).join(" + ")}, ${l.permanent ? "locked for good" : `until ${day(l.unlockAt)}`}. Nobody can pull it${l.permanent ? "" : " before then"}, the dev included.`, `<a href="https://solscan.io/account/${l.address}">Check the lock on chain</a>`, "");
  }
  const lines = [n.creator && `💰 ${sol(n.creator)} SOL of creator fees added to the pool`, n.trading && `♻️ ${sol(n.trading)} SOL of trading fees put back in`,
    n.burned && `🔥 ${big(n.burned)} ${esc(ticker(c.symbol))} burned${n.burnSig ? ` (<a href="https://solscan.io/tx/${n.burnSig}">see it</a>)` : ""}`].filter(Boolean);
  if (n.reshaped) out.push(`🧬 Morph reshaped ${coin}'s liquidity`, "Moved to fit where the price is now.", ...lines);
  else if (lines.length) out.push(`🧬 Morph update for ${coin}`, ...lines);
  return out.join("\n").trim();
}
export const button = (c) => ({ inline_keyboard: [[{ text: "Watch the pool live", url: liveLink(c) }]] });
export function statusText(c, r, now = Date.now()) {
  const t = totals(r), mins = Math.max(0, Math.round((now - num(r?.at)) / 60_000)), burned = num(r?.lastStand?.totalCoin);
  return [`🧬 <b>${esc(ticker(c.symbol))} on Morph</b>`, mins <= 30 ? "Keeper: running" : `Keeper: last heard from ${mins < 120 ? `${mins} minutes` : mins < 2880 ? `${Math.round(mins / 60)} hours` : `${Math.round(mins / 1440)} days`} ago`,
    t.shape && `Last reshape: ${Math.max(1, Math.round((now - t.shape) / 60_000)) < 120 ? `${Math.max(1, Math.round((now - t.shape) / 60_000))} min ago` : `${Math.round((now - t.shape) / 3_600_000)} hours ago`}`,
    t.cf && `Creator fees put in the pool: ${sol(t.cf)} SOL`, t.lp && `Trading fees put back in: ${sol(t.lp)} SOL`, burned && `Burned: ${big(burned)} ${esc(ticker(c.symbol))}`].filter(Boolean).join("\n");
}

const poolKey = (pool, owner, chat) => `pool/${pool}:${owner}/${chat}`, chatKey = (chat) => `chat/${chat}`;
export async function unfollow(store, chat) {
  const c = await store.get(chatKey(chat), { type: "json" }).catch(() => null);
  if (c) await store.delete(poolKey(c.pool, c.owner, chat));
  await store.delete(chatKey(chat));
  return c;
}
export async function follow(store, chat, coin, base) {
  await unfollow(store, chat);
  const c = { chat: String(chat), pool: coin.pool, owner: coin.owner, dev: coin.dev, mint: coin.mint, symbol: coin.symbol, base, postedAt: 0, since: Date.now() };
  await store.setJSON(chatKey(chat), c);
  await store.setJSON(poolKey(c.pool, c.owner, chat), { at: c.since });
  return c;
}

/**
 * A keeper's new report: tell the chats that follow it. locksOf(pool) → [{ address, dev, coin, sol, unlockAt, permanent }],
 * asked at most every LOCK_EVERY_MS. A chat's totals only move on once its post went through, so nothing gets lost.
 */
export async function notify({ store, report, locksOf, fetcher = fetch, now = Date.now() }) {
  if (!token() || !B58.test(report?.pool || "") || !B58.test(report?.owner || "")) return 0;
  const { blobs } = await store.list({ prefix: `pool/${report.pool}:${report.owner}/` });
  if (!blobs.length) return 0;
  const lk = `locks/${report.pool}`, seen = await store.get(lk, { type: "json" }).catch(() => null);
  let locks = seen?.list || null;
  if (locksOf && now - num(seen?.at) >= LOCK_EVERY_MS) { // locks can only be missed, never made up: an unread list is no list
    const list = await locksOf(report.pool).catch(() => null);
    if (list) { locks = list; await store.setJSON(lk, { at: now, list }); }
  }
  let sent = 0;
  const chats = (await Promise.all(blobs.map((b) => store.get(chatKey(b.key.split("/").pop()), { type: "json" }).catch(() => null))))
    .filter((c) => c && c.pool === report.pool && c.owner === report.owner).sort((a, b) => num(a.postedAt) - num(b.postedAt));
  const due = [];
  for (const c of chats) {
    const n = news(c.base, report, (locks || []).filter((l) => l.dev === c.dev));
    if (n && (n.locks.length || now - num(c.postedAt) >= GAP_MS)) due.push([c, n]);
  }
  await Promise.all(due.slice(0, MAX_SENDS).map(async ([c, n]) => {
    const r = await call("sendMessage", { chat_id: c.chat, text: postText(c, n), parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: button(c) }, fetcher);
    if (r.ok) { sent++; return store.setJSON(chatKey(c.chat), { ...c, base: n.base, postedAt: now }); }
    if (r.movedTo) return follow(store, r.movedTo, c, c.base).then(() => unfollow(store, c.chat)); // the group became a supergroup
    if (r.code === 403 || /chat not found|not enough rights|kicked/i.test(r.why)) return unfollow(store, c.chat); // removed or muted: stop trying
  }));
  return sent;
}
