// GET  /api/morph-coins            → { ready, upgrade, coins: [...] }: coins launched on Morph Liquidity, newest first
// GET  /api/morph-coins?mint=<coin> → { upgrade, coin }: one of them, with its own terms and the state of its lock pool, all read from Solana
// t: the private test page's key (morphtest.mjs), here and in the other two
import { connection, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { creatorHolds, listCoins, padMode, readCoin, upgradeKey } from "../lib/morphpad.mjs";
import { records } from "../lib/morphmints.mjs";
import { tokenInfo } from "../lib/morphmeta.mjs";

export default handleCached(5, async (req) => {
  const ask = new URL(req.url).searchParams, q = ask.get("mint"), mode = padMode(ask.get("t"));
  if (!mode) throw new HttpError(404, "Not found.");
  const mint = q && pubkey(q, "coin").toBase58();
  const recs = await records(mint || ""), conn = await connection();
  if (mint) {
    const c = await readCoin(conn, recs, mode);
    if (!c) throw new HttpError(404, "Not a Morph Liquidity coin.");
    const { v, cfg, cl, ...coin } = c; // (the raw accounts stay here)
    const [info, creatorPct, upgrade] = await Promise.all([tokenInfo(conn, [coin.mint]), creatorHolds(conn, coin), upgradeKey(conn)]);
    return { upgrade, coin: { ...coin, creatorPct, ...info.get(coin.mint) } };
  }
  const coins = (await listCoins(conn, recs.slice(0, 200), mode)).slice(0, 100), info = await tokenInfo(conn, coins.map((c) => c.mint));
  return { ready: true, upgrade: await upgradeKey(conn), coins: coins.map((c) => ({ ...c, ...info.get(c.mint) })) };
});
export const config = { path: "/api/morph-coins" };
