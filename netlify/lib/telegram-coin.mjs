// What the Telegram bot looks up: which Morph keeper is a coin's own, its ticker, and the Evolving Locks on its pool.
import { PublicKey } from "@solana/web3.js";
import { getStore } from "@netlify/blobs";
import bs58 from "bs58";
import { connection } from "./dlmm.mjs";
import { creatorOf } from "./creator.mjs";
import { listCoins } from "./registry.mjs";
import { LOCK_PROGRAMS, LOCK_ACCOUNT_DISC, LOCK_ACCOUNT_SIZE, decodeLock } from "./lock.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const MORPH = { pool: "9VYA56Vz5e957yu9nXbVmoraa6DFNzt8U47nqcMSiZmG", owner: "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX", mint: "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe" };

/** The coin's own keeper, as /coins picks it (run by its dev wallet, or hosted for it), the one with the newest report. Null if it has none. */
export async function findCoin(mint) {
  const conn = await connection(), swarm = getStore({ name: "swarm" }), hosted = getStore({ name: "hosted" });
  const all = [MORPH, ...(await listCoins())].filter((c) => c.mint === mint);
  if (!all.length) return null;
  const dev = (await creatorOf(conn, new PublicKey(mint)).catch(() => null))?.creator || null;
  const found = [];
  for (const c of new Map(all.map((c) => [`${c.pool}:${c.owner}`, c])).values()) {
    const h = dev ? await hosted.get(`${dev}:${c.pool}`, { type: "json" }).catch(() => null) : null;
    for (const owner of new Set([!dev || c.owner === dev ? c.owner : null, h?.keeper].filter(Boolean))) {
      const report = await swarm.get(`${c.pool}:${owner}`, { type: "json" }).catch(() => null);
      if (report) found.push({ pool: c.pool, owner, mint, dev: dev || c.owner, report });
    }
  }
  const best = found.sort((a, b) => Number(b.report.at) - Number(a.report.at))[0];
  if (!best) return null;
  return { ...best, symbol: (await symbolOf(conn, mint)) };
}
// the ticker: from the coin's Metaplex metadata, else (Token-2022 coins keep it in the token) the RPC's asset API
const MPL = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export function decodeSymbol(d) { const n = d.readUInt32LE(65), o = 69 + n, m = d.readUInt32LE(o); return n > 400 || m > 400 ? "" : d.subarray(o + 4, o + 4 + m).toString("utf8").replace(/\0/g, "").trim(); }
async function symbolOf(conn, mint) {
  try {
    const a = await conn.getAccountInfo(PublicKey.findProgramAddressSync([Buffer.from("metadata"), MPL.toBuffer(), new PublicKey(mint).toBuffer()], MPL)[0]);
    const s = a && decodeSymbol(a.data); if (s) return s;
  } catch { /* try the other way */ }
  try {
    const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAsset", params: { id: mint } }), signal: AbortSignal.timeout(3000) });
    return (await r.json())?.result?.content?.metadata?.symbol || "";
  } catch { return ""; }
}
/** The sealed Evolving Locks on a pool that still hold (not past their date). */
export async function locksOf(pool) {
  const conn = await connection();
  const rows = await conn.getProgramAccounts(new PublicKey(LOCK_PROGRAMS["mainnet-beta"]), { filters: [{ dataSize: LOCK_ACCOUNT_SIZE }, { memcmp: { offset: 0, bytes: bs58.encode(LOCK_ACCOUNT_DISC) } }, { memcmp: { offset: 72, bytes: pool } }] });
  const out = [];
  for (const { pubkey, account } of rows) {
    const l = decodeLock(account.data); if (!l?.sealed || (!l.permanent && l.unlockAt * 1000 < Date.now())) continue;
    const xSol = l.mintX.toBase58() === SOL, ySol = l.mintY.toBase58() === SOL; if (xSol === ySol) continue;
    const dec = await decimals(conn, xSol ? l.mintY : l.mintX);
    out.push({ address: pubkey.toBase58(), dev: l.dev.toBase58(), coin: Number(xSol ? l.depositedY : l.depositedX) / 10 ** dec, sol: Number(xSol ? l.depositedX : l.depositedY) / 1e9, unlockAt: l.unlockAt, permanent: l.permanent });
  }
  return out;
}
const decimals = async (conn, mint) => (await conn.getAccountInfo(mint)).data[44];
