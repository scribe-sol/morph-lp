// Shared server-side helpers for Morph's Netlify functions.
// The Meteora SDK runs here (Node), so the browser only needs a wallet.
import "./shim.mjs";
import { Connection, PublicKey } from "@solana/web3.js";
import dlmmPkg from "./dlmm-sdk.cjs"; // CJS build: the SDK's ESM build has a broken import
export const DLMM = dlmmPkg.default ?? dlmmPkg;
export const StrategyType = dlmmPkg.StrategyType;

export const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
export const connection = () => new Connection(RPC, "confirmed");

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function pubkey(v, name) {
  if (typeof v !== "string" || !B58.test(v)) throw new HttpError(400, `invalid ${name}`);
  return new PublicKey(v);
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function handle(fn) {
  return async (req) => {
    try { return json(await fn(req)); }
    catch (e) {
      const status = e instanceof HttpError ? e.status : 502;
      return json({ error: e?.message ?? String(e) }, status);
    }
  };
}

export async function loadPool(address) {
  const conn = connection();
  try {
    const dlmm = await DLMM.create(conn, pubkey(address, "pool address"));
    return { conn, dlmm };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(404, "not a Meteora DLMM pool, or the RPC could not load it");
  }
}
