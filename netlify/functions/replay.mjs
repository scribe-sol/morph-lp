// GET /api/replay?owner=<wallet>&pools=<pool>[,<pool>]
// Every recent re-morph of the owner's Morph liquidity, rebuilt from Solana so it can be replayed:
// for each one, the shape it opened (bin ranges and amounts per position, per pool), the price bin
// it was centred on, and the creator fees that went in. Read straight from the transactions.
import { BorshInstructionCoder } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { getStore } from "@netlify/blobs";
import { connection, handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";
import dlmmPkg from "../lib/dlmm-sdk.cjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
let coder = null;
const getCoder = () => (coder ||= new BorshInstructionCoder(dlmmPkg.IDL));

// one transaction → what it opened (decoded add-liquidity instructions) and any creator fees claimed
function decode(tx, owner) {
  const msg = tx.transaction.message;
  const keys = [...msg.accountKeys, ...(tx.meta?.loadedAddresses?.writable || []), ...(tx.meta?.loadedAddresses?.readonly || [])];
  const opens = [];
  for (const ix of msg.instructions || []) {
    if (keys[ix.programIdIndex] !== PROGRAM) continue;
    let d = null;
    try { d = getCoder().decode(Buffer.from(bs58.decode(ix.data))); } catch { continue; }
    if (!d || !/^add_liquidity_by_strategy2?$/.test(d.name)) continue;
    const p = d.data.liquidity_parameter, s = p.strategy_parameters;
    opens.push({ pool: keys[ix.accounts[1]], min: s.min_bin_id, max: s.max_bin_id, active: p.active_id,
      x: Number(p.amount_x.toString(10)), y: Number(p.amount_y.toString(10)) });
  }
  const logs = tx.meta?.logMessages || [];
  const oi = msg.accountKeys.indexOf(owner);
  const fees = logs.some((l) => /Instruction: Collect(Coin)?CreatorFee/.test(l)) && oi >= 0
    ? Math.max(0, (tx.meta.postBalances[oi] - tx.meta.preBalances[oi]) / 1e9) : 0;
  const removes = logs.some((l) => /Instruction: (RemoveLiquidity|RemoveAllLiquidity|ClosePosition)/.test(l));
  return { time: tx.blockTime, opens, fees, removes };
}

export default handleCached(30, async (req) => {
  const q = new URL(req.url).searchParams;
  const owner = q.get("owner") || "";
  const pools = (q.get("pools") || "").split(",").filter(Boolean).slice(0, 4);
  if (!B58.test(owner) || !pools.length || !pools.every((p) => B58.test(p))) throw new HttpError(400, "bad owner or pools");
  const conn = await connection();
  const sigs = (await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 100 })).filter((s) => !s.err);
  // transactions never change: each is decoded once and cached
  const store = getStore({ name: "replay-cache-v1" });
  const seen = new Map();
  await Promise.all(sigs.map(async (s) => { const v = await store.get(s.signature, { type: "json" }).catch(() => null); if (v) seen.set(s.signature, v); }));
  const need = sigs.filter((s) => !seen.has(s.signature));
  const rpcOne = async (sig) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }) });
      if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 400 * (attempt + 1))); continue; }
      const tx = (await r.json().catch(() => ({}))).result;
      return tx?.meta ? tx : null;
    }
    return null;
  };
  const started = Date.now();
  for (let i = 0; i < need.length && Date.now() - started < 7000; i += 4) {
    const chunk = need.slice(i, i + 4);
    const got = await Promise.all(chunk.map((s) => rpcOne(s.signature)));
    await Promise.all(chunk.map(async (s, k) => {
      if (!got[k]) return;
      const v = decode(got[k], owner);
      seen.set(s.signature, v);
      await store.setJSON(s.signature, v).catch(() => {});
    }));
  }
  // group transactions sent within 2 minutes of each other into one re-morph
  const asc = sigs.map((s) => ({ sig: s.signature, ...(seen.get(s.signature) || {}) })).filter((r) => r.time).sort((a, b) => a.time - b.time);
  const events = []; let g = [];
  const flush = () => {
    const opens = g.flatMap((r) => (r.opens || []).filter((o) => pools.includes(o.pool)));
    if (opens.length) {
      const main = opens.find((o) => o.pool === pools[0]) || opens[0];
      events.push({
        time: g[0].time, sig: g.find((r) => r.opens?.length)?.sig,
        active: main.active, remorph: g.some((r) => r.removes),
        creatorFees: g.reduce((t, r) => t + (r.fees || 0), 0),
        legs: opens.map((o) => ({ pool: o.pool, min: o.min, max: o.max, x: o.x, y: o.y })),
      });
    }
    g = [];
  };
  for (const r of asc) { if (g.length && r.time - g[g.length - 1].time > 120) flush(); g.push(r); }
  flush();
  return { events: events.slice(-25), complete: need.every((s) => seen.has(s.signature)) };
});

export const config = { path: "/api/replay" };
