// Shared server-side helpers for Morph's Netlify functions.
// The Meteora SDK runs here (Node), so the browser only needs a wallet.
import "./shim.mjs";
import { Connection, PublicKey } from "@solana/web3.js";
import dlmmPkg from "./dlmm-sdk.cjs"; // CJS build: the SDK's ESM build has a broken import
import { cleanErrorText } from "./errtext.mjs";
export const DLMM = dlmmPkg.default ?? dlmmPkg;
export const StrategyType = dlmmPkg.StrategyType;
export const createProgram = dlmmPkg.createProgram;
export const ActivationType = dlmmPkg.ActivationType;
export const deriveCustomizablePermissionlessLbPair = dlmmPkg.deriveCustomizablePermissionlessLbPair;
export const LBCLMM_PROGRAM_IDS = dlmmPkg.LBCLMM_PROGRAM_IDS;
export const deriveLbPairWithPresetParamWithIndexKey = dlmmPkg.deriveLbPairWithPresetParamWithIndexKey;

// Your RPC first (SOLANA_RPC_URL), then the public endpoint as a fallback,
// so a misconfigured or rate-limited key never takes the site down.
const RPCS = [process.env.SOLANA_RPC_URL, "https://api.mainnet-beta.solana.com"].filter(Boolean);
let good = null, goodAt = 0;
export async function connection() {
  if (good && Date.now() - goodAt < 5 * 60_000) return good;
  for (const url of RPCS) {
    const c = new Connection(url, "confirmed");
    try { await c.getLatestBlockhash(); good = c; goodAt = Date.now(); return c; } catch { /* try the next one */ }
  }
  throw new HttpError(502, "no Solana RPC reachable right now");
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function pubkey(v, name) {
  if (typeof v !== "string" || !B58.test(v)) throw new HttpError(400, `invalid ${name}`);
  // the right characters and length but not a 32-byte key: still the caller's mistake, not a server error
  try { return new PublicKey(v); } catch { throw new HttpError(400, `invalid ${name}`); }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Same as handle(), but a good answer is cached on Netlify's CDN for `seconds`, per full URL,
// so many people watching the dashboard share one Solana read instead of each making their own.
export function handleCached(seconds, fn) {
  const h = handle(fn);
  return async (req) => {
    const r = await h(req);
    if (r.status !== 200) return r;
    r.headers.set("cache-control", "public, max-age=0, must-revalidate");
    r.headers.set("netlify-cdn-cache-control", `public, durable, s-maxage=${seconds}, stale-while-revalidate=${seconds * 3}`);
    r.headers.set("netlify-vary", "query");
    return r;
  };
}

export function handle(fn) {
  return async (req) => {
    try { return json(await fn(req)); }
    catch (e) {
      const status = e instanceof HttpError ? e.status : 502;
      // an RPC error can quote its URL (some carry their key in the path); never let a URL or an API key out
      const msg = cleanErrorText(e?.message ?? e, 2000);
      return json({ error: msg }, status);
    }
  };
}

export async function loadPool(address) {
  const key = pubkey(address, "pool address");
  const conn = await connection();
  try {
    const dlmm = await DLMM.create(conn, key);
    return { conn, dlmm };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(404, "not a Meteora DLMM pool, or the RPC could not load it");
  }
}

// Priority fee so transactions still land when the network is busy (e.g. during a pump).
// Adds a compute-unit price if the transaction doesn't set one. Must run before any signing.
import { ComputeBudgetProgram as __CB } from "@solana/web3.js";
/**
 * A live priority fee (micro-lamports per compute unit) for transactions that write `accounts`:
 * the median of recent non-zero fees paid on them, clamped to [5,000, 1,000,000]. Quiet hours cost
 * almost nothing; busy ones pay what the network needs, never more than the cap.
 */
export async function livePriority(conn, accounts = [], fallback = 200_000) {
  try {
    const r = await conn.getRecentPrioritizationFees({ lockedWritableAccounts: accounts.map((a) => new PublicKey(a)) });
    const v = r.map((x) => x.prioritizationFee).filter((x) => x > 0).sort((a, b) => a - b);
    if (!v.length) return 5_000;
    return Math.min(1_000_000, Math.max(5_000, v[Math.floor(v.length / 2)]));
  } catch { return fallback; }
}
/** Lower a transaction's compute-unit limit to `max` if it asks for more (priority fees are charged on the limit). */
export function capCompute(tx, max) {
  const cb = __CB.programId.toBase58();
  const ix = tx.instructions.find((i) => i.programId.toBase58() === cb && i.data[0] === 2);
  if (ix && ix.data.readUInt32LE(1) > max) ix.data.writeUInt32LE(max, 1);
  if (!ix) tx.instructions.unshift(__CB.setComputeUnitLimit({ units: max }));
  return tx;
}
// The only compute-budget values Morph transactions use. Hosted keepers' Turnkey policy allows exactly these, so a
// transaction with any other limit or priority fee is refused there. snapCompute() brings a transaction onto them.
export const CU_LIMITS = [200_000, 300_000, 400_000, 450_000, 600_000, 800_000, 1_000_000, 1_400_000];
export const CU_PRICES = [5_000, 10_000, 25_000, 50_000, 100_000, 200_000, 500_000, 1_000_000];
export const snapLimitUp = (u) => CU_LIMITS.find((v) => v >= u) ?? CU_LIMITS[CU_LIMITS.length - 1];
export const snapPriceDown = (p) => [...CU_PRICES].reverse().find((v) => v <= p) ?? CU_PRICES[0];
/** Round a transaction's compute-unit limit up, and its priority fee down, to the listed values. Run before signing. */
export function snapCompute(tx) {
  const cb = __CB.programId.toBase58();
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== cb) continue;
    if (ix.data[0] === 2 && ix.data.length >= 5) ix.data.writeUInt32LE(snapLimitUp(ix.data.readUInt32LE(1)), 1);
    else if (ix.data[0] === 3 && ix.data.length >= 9) ix.data.writeBigUInt64LE(BigInt(snapPriceDown(Number(ix.data.readBigUInt64LE(1)))), 1);
  }
  return tx;
}
/**
 * Keep one compute-unit limit and one priority fee (the first of each) and drop any repeats. Solana refuses a
 * transaction with two of either (DuplicateInstruction), and SDK instructions sometimes bring their own limit on top
 * of ours. Works on a Transaction or a plain list of instructions. Run before signing.
 */
export function oneComputeBudget(txOrIxs) {
  const cb = __CB.programId.toBase58(), seen = new Set();
  const ixs = Array.isArray(txOrIxs) ? txOrIxs : txOrIxs.instructions;
  const keep = ixs.filter((ix) => {
    if (ix.programId.toBase58() !== cb || (ix.data[0] !== 2 && ix.data[0] !== 3)) return true;
    if (seen.has(ix.data[0])) return false;
    seen.add(ix.data[0]); return true;
  });
  if (Array.isArray(txOrIxs)) return keep;
  txOrIxs.instructions = keep;
  return txOrIxs;
}
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/** The token accounts these transactions really create: the SDK asks for them every time, also when they exist. null: couldn't tell. */
export async function newAccounts(conn, txs) {
  const keys = [...new Set(txs.flatMap((t) => t.instructions).filter((ix) => ix.programId.toBase58() === ATA_PROGRAM).map((ix) => ix.keys[1].pubkey.toBase58()))].slice(0, 100);
  try { const have = keys.length ? await conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k))) : []; return keys.filter((_, i) => !have[i]); } catch { return null; }
}
export function withPriority(tx, microLamports = 1_000_000) {
  const cb = __CB.programId.toBase58();
  const hasPrice = tx.instructions.some((ix) => ix.programId.toBase58() === cb && ix.data[0] === 3);
  if (!hasPrice) tx.instructions.unshift(__CB.setComputeUnitPrice({ microLamports }));
  return tx;
}
