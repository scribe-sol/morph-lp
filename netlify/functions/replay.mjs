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
  // which of the transaction's accounts are pools (kept so re-morphs of different pools can be told apart)
  return { time: tx.blockTime, opens, fees, removes, keys: msg.accountKeys.slice(0, 40) };
}

export default handleCached(30, async (req) => {
  const q = new URL(req.url).searchParams;
  const owner = q.get("owner") || "";
  const pools = (q.get("pools") || "").split(",").filter(Boolean).slice(0, 4);
  if (!B58.test(owner) || !pools.length || !pools.every((p) => B58.test(p))) throw new HttpError(400, "bad owner or pools");
  const conn = await connection();
  // all=1: the whole history (paged back up to 4000 transactions), kept in one index per owner
  const all = q.get("all") === "1";
  let sigs = [];
  if (all) {
    let before;
    for (let page = 0; page < 4; page++) {
      const got = await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 1000, before });
      sigs.push(...got); if (got.length < 1000) break; before = got[got.length - 1].signature;
    }
  } else sigs = await conn.getSignaturesForAddress(pubkey(owner, "wallet"), { limit: 100 });
  sigs = sigs.filter((s) => !s.err);
  // transactions never change: each is decoded once and cached
  const store = getStore({ name: "replay-cache-v2" });
  const seen = new Map();
  const idxKey = `idx-${owner}`;
  if (all) { const idx = await store.get(idxKey, { type: "json" }).catch(() => null); for (const [k, v] of Object.entries(idx || {})) seen.set(k, v); }
  else await Promise.all(sigs.map(async (s) => { const v = await store.get(s.signature, { type: "json" }).catch(() => null); if (v) seen.set(s.signature, v); }));
  const need = sigs.filter((s) => !seen.has(s.signature));
  const rpcOne = async (sig) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(conn.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }] }) });
      if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 400 * (attempt + 1))); continue; }
      const tx = (await r.json().catch(() => ({}))).result;
      return tx?.meta ? tx : null;
    }
    return null;
  };
  const started = Date.now();
  const per = all ? 8 : 4;
  for (let i = 0; i < need.length && Date.now() - started < 7000; i += per) {
    const chunk = need.slice(i, i + per);
    const got = await Promise.all(chunk.map((s) => rpcOne(s.signature)));
    await Promise.all(chunk.map(async (s, k) => {
      if (!got[k]) return;
      const v = decode(got[k], owner);
      if (!v.opens.length && !v.removes) delete v.keys; // nothing to tell pools apart by
      seen.set(s.signature, v);
      if (!all) await store.setJSON(s.signature, v).catch(() => {});
    }));
  }
  if (all && need.length) await store.setJSON(idxKey, (() => { const want = new Set(sigs.map((x) => x.signature)); return Object.fromEntries([...seen].filter(([k]) => want.has(k))); })()).catch(() => {});
  // Split into re-morphs: a new one starts after a 45-second gap.
  // Each event shows the full picture: the pools it reshaped plus the
  // latest shape of the other pools (e.g. the Backstop's pool), so every frame is the whole liquidity.
  const asc = sigs.map((s) => ({ sig: s.signature, ...(seen.get(s.signature) || {}) })).filter((r) => r.time).sort((a, b) => a.time - b.time);
  const events = [], latest = {}; let g = [], lastActive = null;
  const flush = () => {
    const opened = {};
    for (const r of g) for (const o of r.opens || []) if (pools.includes(o.pool)) (opened[o.pool] ||= []).push({ pool: o.pool, min: o.min, max: o.max, x: o.x, y: o.y });
    const changed = Object.keys(opened);
    if (changed.length) {
      for (const p of changed) latest[p] = opened[p];
      const firstOpen = g.flatMap((r) => (r.opens || []).filter((o) => pools.includes(o.pool)).map((o) => ({ ...o, sig: r.sig })));
      const main = firstOpen.find((o) => o.pool === pools[0]);
      // a satellite pool's own price can lag; its shape follows the main pool's price
      const active = main ? main.active : lastActive ?? firstOpen[0].active;
      if (main) lastActive = main.active;
      events.push({
        time: g[0].time, sig: (main || firstOpen[0]).sig, active, remorph: g.some((r) => r.removes),
        reshaped: changed, creatorFees: g.reduce((t, r) => t + (r.fees || 0), 0),
        legs: pools.flatMap((p) => latest[p] || []),
      });
    }
    g = [];
  };
  const touches = (r) => pools.filter((p) => r.keys?.includes(p));
  for (const r of asc) {
    // one re-morph's transactions land within seconds of each other; re-morphs are minutes apart
    if (g.length && r.time - g[g.length - 1].time > 45) flush();
    g.push(r);
  }
  flush();
  return { events: all ? events : events.slice(-25), total: sigs.length, decoded: sigs.filter((x) => seen.has(x.signature)).length, complete: need.every((s) => seen.has(s.signature)) };
});

export const config = { path: "/api/replay" };
