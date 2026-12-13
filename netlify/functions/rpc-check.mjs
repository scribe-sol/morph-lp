// GET /api/rpc-check: which Solana connection the site is using (host only, never the key).
import { Connection } from "@solana/web3.js";
import { handle } from "../lib/dlmm.mjs";

export default handle(async () => {
  const url = process.env.SOLANA_RPC_URL || "";
  let host = null, ok = false, err = null, ms = null;
  if (url) {
    try { host = new URL(url).host; } catch { host = "not a valid URL"; }
    const t = Date.now();
    try { await new Connection(url, "confirmed").getLatestBlockhash(); ok = true; ms = Date.now() - t; }
    catch (e) { err = String(e?.message ?? e).replace(/api-key=[^&\s"]+/g, "api-key=…").slice(0, 300); }
  }
  return { hasEnv: !!url, host, length: url.length, startsWithSpace: /^\s/.test(url), endsWithSpace: /\s$/.test(url), ok, ms, err };
});

export const config = { path: "/api/rpc-check" };
