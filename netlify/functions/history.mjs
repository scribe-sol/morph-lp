// GET /api/history?pool=<lbPair>&owner=<wallet>
// Every transaction the owner (dev wallet) made on this pool, newest first, labeled:
//   pool    – created the Meteora pool
//   deploy  – opened Morph positions (first add)
//   remorph – pulled liquidity and redeployed it around the new price
//   remove  – pulled liquidity without redeploying
//   swap    – swapped through the pool (e.g. a re-morph's balancing swap)
// Plus the owner's SOL change per transaction, so deposits can be traced.
import { connection, handle, HttpError, pubkey } from "../lib/dlmm.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function label(logs) {
  const has = (s) => logs.some((l) => l.includes("Instruction: " + s));
  const add = has("AddLiquidity");
  const rem = has("RemoveLiquidity") || has("RemoveAllLiquidity") || has("ClosePosition");
  if (has("InitializeLbPair")) return "pool";
  if (has("RebalanceLiquidity") || (add && rem)) return "remorph";
  if (add) return "deploy";
  if (rem) return "remove";
  if (has("Swap")) return "swap";
  return "other";
}

export default handle(async (req) => {
  const q = new URL(req.url).searchParams;
  const pool = q.get("pool") || "", owner = q.get("owner") || "";
  if (!B58.test(pool) || !B58.test(owner)) throw new HttpError(400, "bad pool or owner");
  const conn = await connection();
  const sigs = await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 60 });
  const ok = sigs.filter((s) => !s.err);
  // Raw JSON-RPC batch: newer transaction versions break the web3.js parser, so read them generically.
  const res = await fetch(conn.rpcEndpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(ok.map((s, i) => ({ jsonrpc: "2.0", id: i, method: "getTransaction",
      params: [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }))),
  }).then((r) => r.json());
  const byId = new Map((Array.isArray(res) ? res : []).map((r) => [r.id, r.result]));
  const rows = [];
  ok.forEach((s, i) => {
    const tx = byId.get(i);
    if (!tx?.meta) return;
    const keys = (tx.transaction?.message?.accountKeys || []).map((k) => (typeof k === "string" ? k : k.pubkey));
    const logs = tx.meta.logMessages || [];
    if (!keys.includes(pool)) return;
    const oi = keys.indexOf(owner);
    const solDelta = oi >= 0 ? (tx.meta.postBalances[oi] - tx.meta.preBalances[oi]) / 1e9 : 0;
    rows.push({ sig: s.signature, time: tx.blockTime ?? s.blockTime, kind: label(logs), solDelta });
  });
  // Group transactions sent within 2 minutes of each other into one action.
  // A group that pulls liquidity and puts it back (after the first deploy) is one re-morph.
  const asc = [...rows].reverse();
  let remorphs = 0, deployed = false, group = [];
  const flush = () => {
    if (!group.length) return;
    const kinds = new Set(group.map((r) => r.kind));
    const adds = kinds.has("deploy") || kinds.has("remorph");
    if (deployed && adds && (kinds.has("remove") || kinds.has("remorph"))) {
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
  return { remorphs, rows };
});

export const config = { path: "/api/history" };
