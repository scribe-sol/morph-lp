// GET /api/jit?pool=<lbPair>&owner=<keeper wallet>
// JIT Watch: reads the pool's most recent transactions and finds just-in-time liquidity (a wallet adding
// liquidity, letting swaps trade through it, and pulling it out within seconds). Read-only.
import { connection, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { kindOf, findJit, jitSummary } from "../lib/jit.mjs";
import { getStore } from "@netlify/blobs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default handleCached(60, async (req) => {
  const q = new URL(req.url).searchParams;
  const pool = q.get("pool") || "", owner = q.get("owner") || "";
  if (!B58.test(pool) || (owner && !B58.test(owner))) throw new HttpError(400, "bad pool or owner");
  const conn = await connection();
  const sigs = (await conn.getSignaturesForAddress(pubkey(pool, "pool"), { limit: 150 })).filter((s) => !s.err);
  // reads /api/history's per-transaction cache when it has the transaction; writes its own entries ("j1:"),
  // since /api/history's entries also carry the owner's SOL change, which this one doesn't work out
  const store = getStore({ name: "tx-cache" });
  const seen = new Map();
  await Promise.all(sigs.map(async (s) => {
    const v = (await store.get("v2:" + s.signature, { type: "json" }).catch(() => null)) || (await store.get("j1:" + s.signature, { type: "json" }).catch(() => null));
    if (v) seen.set(s.signature, v);
  }));
  const need = sigs.filter((s) => !seen.has(s.signature));
  const one = async (sig) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }) });
      if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 400 * (attempt + 1))); continue; }
      const tx = (await r.json().catch(() => ({}))).result;
      if (!tx?.meta) return null;
      const keys = (tx.transaction?.message?.accountKeys || []).map((k) => (typeof k === "string" ? k : k.pubkey));
      return { keys: keys.slice(0, 1), logs: (tx.meta.logMessages || []).filter((l) => l.includes("Instruction: ")), time: tx.blockTime };
    }
    return null;
  };
  const started = Date.now();
  for (let i = 0; i < need.length && Date.now() - started < 7000; i += 5) {
    const chunk = need.slice(i, i + 5);
    const got = await Promise.all(chunk.map((s) => one(s.signature).catch(() => null)));
    await Promise.all(chunk.map(async (s, k) => { if (!got[k]) return; seen.set(s.signature, got[k]); await store.setJSON("j1:" + s.signature, got[k]).catch(() => {}); }));
  }
  const txs = sigs.filter((s) => seen.has(s.signature)).map((s) => {
    const v = seen.get(s.signature);
    return { sig: s.signature, slot: s.slot, time: v.time ?? s.blockTime, signer: v.keys?.[0] || null, kind: kindOf(v.logs) };
  });
  const events = findJit(txs, { owner: owner || null });
  return { pool, ...jitSummary(events, txs), complete: need.every((s) => seen.has(s.signature)) };
});

export const config = { path: "/api/jit" };
