// GET  /api/morph-coins            → { ready, upgrade, coins: [...] }: coins launched on Morph Liquidity, newest first
// GET  /api/morph-coins?mint=<coin> → { upgrade, coin }: one of them, with its own terms and the state of its lock pool, all read from Solana.
//   Once it graduated: price and market cap from its live pool (null when unread), and where: its liquidity (morphlocked.mjs)
// GET  /api/morph-coins?since=<ms> → { coins: [{ mint, pool, at }], next }: every coin launched here from that moment on, oldest first,
//   1000 at a time (next: ask again from there, or null), for the graduation bot. From our own records only: hidden coins too (they
//   still need their lock), test coins, and launches that never landed, which have nothing on chain
// t: the private test page's key (morphtest.mjs), here and in the other two
import { connection, handle, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { creatorHolds, listCoins, padMode, poolOf, readCoin, upgradeKey } from "../lib/morphpad.mjs";
import { afterGraduation, atMarket, livePools } from "../lib/morphlocked.mjs";
import { calm } from "../lib/calm.mjs";
import { HIDDEN, mustShow } from "../lib/hidden.mjs";
import { records } from "../lib/morphmints.mjs";
import { tokenInfo } from "../lib/morphmeta.mjs";

const PAGE = 1000;
const get = async (req) => {
  const ask = new URL(req.url).searchParams, q = ask.get("mint"), mode = padMode(ask.get("t"));
  if (!mode) throw new HttpError(404, "Not found.");
  calm(req, "coins", 60);
  if (ask.has("since")) {
    const since = Number(ask.get("since")); if (!(since >= 0)) throw new HttpError(400, "since: a time in milliseconds");
    const all = (await records()).filter((r) => r.at >= since).sort((a, b) => a.at - b.at), page = all.slice(0, PAGE);
    return { coins: page.map((r) => ({ mint: r.mint, pool: String(poolOf(r.mint, r.config)), at: r.at })), next: all.length > PAGE ? Math.max(page.at(-1).at, since + 1) : null };
  }
  const mint = q && pubkey(q, "coin").toBase58(); if (mint) mustShow(mint);
  const recs = (await records(mint || "")).filter((r) => !HIDDEN.has(r.mint)), conn = await connection();
  if (mint) {
    const c = await readCoin(conn, recs, mode);
    if (!c) throw new HttpError(404, "Not a Morph Liquidity coin.");
    const { v, cfg, cl, ...coin } = c; // (the raw accounts stay here)
    const [live, info, creatorPct, upgrade] = await Promise.all([coin.stage === "graduated" ? afterGraduation(conn, coin) : coin, tokenInfo(conn, [coin.mint]), creatorHolds(conn, coin), upgradeKey(conn)]);
    return { upgrade, coin: { ...live, creatorPct, ...info.get(coin.mint) } };
  }
  let coins = (await listCoins(conn, recs.slice(0, 200), mode)).slice(0, 100);
  const done = coins.filter((c) => c.stage === "graduated").map((c) => c.mint), pools = done.length ? await livePools(conn, done).catch(() => new Map()) : null;
  coins = coins.map((c) => (c.stage === "graduated" ? atMarket(c, pools.get(c.mint)) : c));
  const info = await tokenInfo(conn, coins.map((c) => c.mint));
  return { ready: true, upgrade: await upgradeKey(conn), coins: coins.map((c) => ({ ...c, ...info.get(c.mint) })) };
};
const seen = handleCached(5, get), direct = handle(get);
export default async (req) => {
  if (new URL(req.url).searchParams.has("since")) return direct(req);
  const r = await seen(req);
  if (r.headers.has("netlify-vary")) r.headers.set("netlify-vary", "query=mint|t|since"); // (since: or the bot would be handed the cached list)
  return r;
};
export const config = { path: "/api/morph-coins", rateLimit: { windowSize: 60, windowLimit: 90, aggregateBy: ["ip", "domain"] } };
