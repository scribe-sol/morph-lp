// GET /api/history?pool=<lbPair>&owner=<wallet>
// Every transaction the owner (dev wallet) made on this pool, newest first, labeled:
//   pool    – created the Meteora pool
//   deploy  – opened Morph positions (first add)
//   remorph – pulled liquidity and redeployed it around the new price
//   remove  – pulled liquidity without redeploying
//   swap    – swapped through the pool (e.g. a re-morph's balancing swap)
//   fees    – claimed pump.fun creator fees (Morph puts them into the shape on the same re-morph)
// Plus the owner's SOL change per transaction, so deposits can be traced.
import { connection, handle, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import { getStore } from "@netlify/blobs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function label(logs) {
  const has = (s) => logs.some((l) => l.includes("Instruction: " + s));
  const add = has("AddLiquidity");
  const rem = has("RemoveLiquidity") || has("RemoveAllLiquidity") || has("ClosePosition");
  if (has("CollectCreatorFee") || has("CollectCoinCreatorFee") || has("CollectCreatorFeeV2")) return "fees";
  if (has("InitializeLbPair")) return "pool";
  if (has("RebalanceLiquidity") || (add && rem)) return "remorph";
  if (add) return "deploy";
  if (rem) return "remove";
  if (has("Swap")) return "swap";
  return "other";
}

export default handleCached(30, async (req) => {
  const q = new URL(req.url).searchParams;
  const pool = q.get("pool") || "", owner = q.get("owner") || "";
  if (!B58.test(pool) || !B58.test(owner)) throw new HttpError(400, "bad pool or owner");
  const conn = await connection();
  const sigs = await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 100 });
  const ok = sigs.filter((s) => !s.err);
  // Transactions never change, so each one is read from the RPC once and cached (keeps us under rate limits).
  const store = getStore({ name: "tx-cache" });
  const seen = new Map();
  // v2: the cache keeps every account the transaction touched, so the same transaction can be checked against any pool.
  // (v1 stored "touches the pool" for whichever pool asked first, so two coins from one wallet shared a history.)
  await Promise.all(ok.map(async (s) => { const v = await store.get("v2:" + s.signature, { type: "json" }).catch(() => null); if (v) seen.set(s.signature, v); }));
  const need = ok.filter((s) => !seen.has(s.signature));
  const rpcOne = async (sig) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction",
          params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }) });
      if (r.status === 429) { await new Promise((ok2) => setTimeout(ok2, 400 * (attempt + 1))); continue; }
      const tx = (await r.json().catch(() => ({}))).result;
      if (!tx?.meta) return null;
      const keys = (tx.transaction?.message?.accountKeys || []).map((k) => (typeof k === "string" ? k : k.pubkey));
      return { keys, logs: tx.meta.logMessages || [], pre: tx.meta.preBalances, post: tx.meta.postBalances, time: tx.blockTime };
    }
    return null;
  };
  const started = Date.now();
  for (let i = 0; i < need.length && Date.now() - started < 6500; i += 4) {
    const chunk = need.slice(i, i + 4);
    const got = await Promise.all(chunk.map((s) => rpcOne(s.signature)));
    await Promise.all(chunk.map(async (s, k) => {
      if (!got[k]) return;
      // keep only what we use, and only the accounts that matter here
      const v = { keys: got[k].keys, oi: got[k].keys.indexOf(owner), logs: got[k].logs.filter((l) => l.includes("Instruction: ")), pre: got[k].pre, post: got[k].post, time: got[k].time };
      v.solDelta = v.oi >= 0 ? (v.post[v.oi] - v.pre[v.oi]) / 1e9 : 0; delete v.pre; delete v.post;
      seen.set(s.signature, v);
      await store.setJSON("v2:" + s.signature, v).catch(() => {});
    }));
  }
  const rows = [], feeRows = [];
  for (const s of ok) {
    const v = seen.get(s.signature);
    if (!v) continue;
    const row = { sig: s.signature, time: v.time ?? s.blockTime, kind: label(v.logs), solDelta: v.solDelta };
    if (v.keys?.includes(pool)) rows.push(row);
    else if (v.logs?.some((l) => /Instruction: Collect(Coin)?CreatorFee/.test(l))) feeRows.push(row);
  }
  // pump.fun creator fees are claimed per dev wallet, not per coin: only show a claim on this pool's log when it was
  // part of a move on this pool (the keeper claims right before it re-morphs)
  for (const f of feeRows) if (rows.some((r) => Math.abs(r.time - f.time) <= 180)) rows.push(f);
  rows.sort((a, b) => b.time - a.time);
  // Group transactions sent within 2 minutes of each other into one action.
  // A group that pulls liquidity and puts it back (after the first deploy) is one re-morph.
  const asc = [...rows].reverse();
  let remorphs = 0, deployed = false, group = [];
  const flush = () => {
    if (!group.length) return;
    const kinds = new Set(group.map((r) => r.kind));
    const adds = kinds.has("deploy") || kinds.has("remorph");
    // pulled and put back in one go = a re-morph (even if the first deploy is older than this window)
    if (adds && (kinds.has("remove") || kinds.has("remorph")) && (deployed || kinds.has("remove"))) {
      remorphs++;
      for (const r of group) if (r.kind === "deploy") r.kind = "remorph";
    }
    if (adds) deployed = true;
    group = [];
  };
  for (const r of asc) {
    if (group.length && r.time - group[group.length - 1].time > 120) flush();
    group.push(r);
  }
  flush();
  return { remorphs, rows, complete: need.every((s) => seen.has(s.signature)) };
});

export const config = { path: "/api/history" };
