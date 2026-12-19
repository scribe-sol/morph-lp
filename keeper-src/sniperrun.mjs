// The Sniper in the keeper (roadmap Phase 8 "Atlas", beta): runs keeper-src/sniper.mjs once a round, behind settings
// "sniper": { "enabled": true }. Off (the default, or the setting missing): sniperKeeperOpts says so and nothing here
// runs, reads or sends anything.
//
// One round, in order (the wiring contract in keeper-src/sniper.mjs):
//   1. read the pool, this wallet's limit orders on it and the wallet itself, fresh, from the keeper's own RPC;
//   2. orders the ledger has but the reading doesn't: a direct fetch (commitment "confirmed", minContextSlot at least
//      their place slot) says whether each account is gone; with the current block height, absorbOrders books fills;
//   3. the owner's one-off reconcile (settings sniper.reconcile), if any;
//   4. planSniper, then each action in turn: built by netlify/lib/sniper-tx.mjs, checked again HERE against the exact
//      action with the pool as this keeper read it (keeper-src/sniperguard.mjs#sniperMessage), and the keeper signs the
//      message bytes that check returned (never the transaction object again). A place is booked "pending" before it is
//      sent (so a crash can't lose it) and marked open with its slot once confirmed; a cancel is booked from its own
//      confirmed transaction's receipt (cancelReceipt). The first failure stops the round.
// The keeper calls this only in a round where nothing else sent a transaction, and nothing else runs in a round where
// this sent one, so the wallet's coin is read while nothing else is moving it.
//
// Refused (off, with the reason in the log): on a hosted keeper whose Turnkey policy wasn't made with the limit-order
// rules (settings hosted.limitOrders, written by Morph Guardian 1.4.0+ only for such a wallet), without "rpc" in settings, and next to features that move or burn wallet coin (lastStand,
// marketMaker, backstopPool) or that already buy dips (policy.solBelow, refused by sniperOpts itself).
import { Message } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { sniperOpts, initSniper, absorbOrders, planSniper, commitPlace, commitCancel, cancelReceipt, readOrders, reconcileSniper, describeSniper, plain } from "./sniper.mjs";
import { sniperMessage, poolInfo, WSOL } from "./sniperguard.mjs";
import { gasFloor } from "./dust.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DAY = 24 * 3_600_000;

/** settings → the Sniper's options for this keeper: sniperOpts, plus what the keeper itself can't run it next to. */
export function sniperKeeperOpts(cfg) {
  const o = sniperOpts(cfg);
  if (!o.on) return o;
  const no = (why) => ({ on: false, refused: why });
  if (cfg.hosted && cfg.hosted.limitOrders !== true) return no("this hosted keeper wallet was made without the Sniper's limit-order rules: it needs a new keeper wallet made with the Sniper");
  if (typeof cfg.rpc !== "string" || !/^https?:\/\/\S+$/.test(cfg.rpc)) return no('needs "rpc" in settings (a Solana RPC URL): the Sniper reads its own orders and receipts from the chain');
  if (typeof cfg.pool !== "string" || !B58.test(cfg.pool)) return no("no pool in settings");
  if (cfg.lastStand?.enabled === true) return no("lastStand is on: it burns wallet coin, which could be coin the Sniper bought");
  if (cfg.marketMaker?.enabled === true) return no("marketMaker is on: its top-ups put wallet coin into the pool, which could be coin the Sniper bought");
  if (cfg.backstopPool?.enabled === true) return no("backstopPool is on: its moves pass coin through the wallet, which the Sniper's ledger can't tell apart");
  // never below the keeper's own gas floor: re-morphs need that SOL for fees and rent
  return { ...o, reserveSol: Math.max(o.reserveSol, gasFloor(cfg)) };
}

export function describeSniperKeeper(o) {
  if (o?.refused) return `Sniper (beta): off (${o.refused}).`;
  return `${describeSniper(o).replace(/^Sniper:/, "Sniper (beta):")} While it is on, idle wallet SOL is not swept into the pool (the Sniper's budget comes from the wallet).`;
}

/** The signed transaction: the checked message bytes with one signature per required signer, in order. */
export function wireFromMessage(bytes, sigs) {
  const msg = Message.from(Buffer.from(bytes));
  const n = msg.header.numRequiredSignatures;
  if (n < 1 || n > 127) throw new Error("unexpected signature count");
  const parts = [Buffer.from([n])];
  for (const k of msg.accountKeys.slice(0, n)) {
    const s = sigs.get(k.toBase58());
    if (!s || s.length !== 64 || !ed25519.verify(s, bytes, k.toBytes())) throw new Error(`no valid signature for ${k.toBase58().slice(0, 6)}…`);
    parts.push(Buffer.from(s));
  }
  parts.push(Buffer.from(bytes));
  const out = Buffer.concat(parts);
  if (out.length > 1232) throw new Error(`transaction is ${out.length} bytes`);
  return out.toString("base64");
}
/** Sign message bytes with a Keypair-like { publicKey, secretKey } (ed25519 over exactly those bytes). */
export const signBytes = (kp, bytes) => ed25519.sign(Uint8Array.from(bytes), kp.secretKey.slice(0, 32));

/**
 * getTransaction(sig) (web3.js, legacy or v0 message) → the shape cancelReceipt reads. null for anything it can't read
 * exactly (no meta, or addresses loaded from a lookup table: their balances would be misread).
 */
export function receiptShape(r) {
  try {
    const msg = r?.transaction?.message, meta = r?.meta;
    if (!msg || !meta) return null;
    const la = meta.loadedAddresses;
    if (la && ((la.writable || []).length || (la.readonly || []).length)) return null;
    const keys = (msg.staticAccountKeys ?? msg.accountKeys).map((k) => (typeof k === "string" ? k : k.toBase58()));
    const instructions = msg.compiledInstructions
      ? msg.compiledInstructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: [...ix.accountKeyIndexes], data: Buffer.from(ix.data) }))
      : msg.instructions.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: [...ix.accounts], data: ix.data }));
    const tok = (l) => (l || []).map((b) => ({ owner: b.owner, mint: b.mint, uiTokenAmount: { amount: String(b.uiTokenAmount?.amount ?? "0") } }));
    return { accountKeys: keys, instructions, meta: { err: meta.err ?? null, fee: meta.fee, preBalances: meta.preBalances, postBalances: meta.postBalances,
      preTokenBalances: tok(meta.preTokenBalances), postTokenBalances: tok(meta.postTokenBalances) } };
  } catch { return null; }
}

/** A place that confirmed: open, at the slot it landed in (pure; same result as commitPlace with confirmed: true). */
export function confirmPlaced(ledger, id, slot) {
  const L = initSniper(ledger);
  const x = L.orders[id];
  if (L.damaged || !x || !(Number.isInteger(slot) && slot > 0)) return L;
  L.orders[id] = { ...x, status: x.status === "pending" ? "open" : x.status, slot: Math.max(x.slot || 0, slot) };
  return L;
}

/** Recent price samples [[t, price]] → { high, low } over the window, before now (the planner's falling-knife guards). */
export function priceWindow(samples, now, windowMs = DAY) {
  const w = (Array.isArray(samples) ? samples : []).filter((s) => Array.isArray(s) && now - s[0] <= windowMs && s[0] < now && s[1] > 0);
  if (!w.length) return { high: 0, low: 0 };
  return { high: Math.max(...w.map((s) => s[1])), low: Math.min(...w.map((s) => s[1])) };
}
const addSample = (samples, now, price, windowMs = DAY) =>
  [...(Array.isArray(samples) ? samples : []).filter((s) => Array.isArray(s) && now - s[0] <= windowMs), [now, price]].slice(-2000);

/**
 * One Sniper round. Returns { sent } (transactions the network accepted this round).
 *   o         sniperKeeperOpts(cfg), on
 *   me, pool, coin   base58: this wallet, the keeper's pool, its coin (token X)
 *   chain     { loadPool(), readOrders(dlmm), wallet(dlmm) → { sol, coin }, tip() → { blockHeight, slot },
 *               gone(ids, minSlot) → { gone: Set, slot }, slotOf(sig), receipt(sig) → receiptShape(...),
 *               buildPlace(dlmm, action, opts), buildCancel(dlmm, action, opts), priceOf(dlmm, bin), wsolAccount }
 *   signer    { publicKey, secretKey } of this wallet (self-run keeper only)
 *   signMsg   optional (message bytes) → this wallet's 64-byte signature over exactly those bytes; a hosted keeper signs
 *             through Turnkey (keeper-src/hostedsign.mjs). Default: signBytes(signer, bytes).
 *   send      (base64 signed transaction) → signature, once confirmed; throws otherwise
 *   get / put   the keeper's state (put merges a patch and saves)
 */
export async function sniperRound({ o, me, pool, coin, chain, signer, signMsg = async (bytes) => signBytes(signer, bytes), send, get, put, say, now = Date.now(), maxPrioritySol }) {
  if (!o?.on) return { sent: 0 };
  let sent = 0;
  const st = () => get() || {};
  const setL = (L) => put({ sniper: { ...L } });
  // 1. fresh readings (any failure: nothing done this round)
  const dlmm = await chain.loadPool();
  const info = poolInfo(dlmm);
  if (info.pair !== pool) throw new Error("the pool read isn't the keeper's pool");
  if (info.mintX !== coin || info.mintY !== WSOL) throw new Error("the Sniper needs this pool to be the coin (token X) against SOL (token Y)");
  // tip: { blockHeight, slot } read together from one node (getEpochInfo), so "past its last valid block height" and
  // "the account is gone" below are judged on a view of the chain at least as new as each other
  const [parsed, wal, tip] = await Promise.all([chain.readOrders(dlmm), chain.wallet(dlmm), chain.tip()]);
  if (!(Number.isInteger(tip?.blockHeight) && Number.isInteger(tip?.slot))) throw new Error("couldn't read the chain's block height");
  if (!(Number.isFinite(wal?.sol) && Number.isFinite(wal?.coin))) throw new Error("couldn't read the wallet");
  const readings = readOrders(parsed);
  if (!readings) throw new Error("couldn't read the Sniper's orders");
  const activeBin = dlmm.lbPair.activeId, m = { pool, activeBin, price: chain.priceOf(dlmm, activeBin), binStep: dlmm.lbPair.binStep };
  if (!(m.price > 0)) throw new Error("no price");
  let L = initSniper(st().sniper, { walletCoin: wal.coin, pool });
  // 2. orders the reading didn't show: only a direct fetch can say they're gone
  const seen = new Set(readings.map((r) => r.id));
  const missing = Object.keys(L.orders).filter((id) => !seen.has(id));
  let gone = null, goneSlot = null;
  if (missing.length) {
    const minSlot = Math.max(tip.slot, ...missing.map((id) => L.orders[id].slot || 0));
    try {
      const g = await chain.gone(missing, minSlot);
      // an open order whose landing slot was never read is never dropped on a "gone" (a lagging node could say so):
      // it stays missing, and nothing new is placed until it is accounted for
      if (Number.isInteger(g.slot) && g.slot >= minSlot) { gone = new Set([...g.gone].filter((id) => L.orders[id] && (L.orders[id].slot > 0 || L.orders[id].status === "pending"))); goneSlot = g.slot; }
    } catch { /* not shown gone: kept, counted missing */ }
  }
  const ab = absorbOrders(L, readings, m, { gone, goneSlot, blockHeight: tip.blockHeight });
  L = ab.L; setL(L);
  const b = ab.booked;
  if (b.bought.coin > 0) say(`Sniper: dip orders bought ${Math.round(b.bought.coin).toLocaleString()} coin for ${b.bought.sol.toFixed(4)} SOL.`);
  if (b.sold.coin > 0) say(`Sniper: take-profits sold ${Math.round(b.sold.coin).toLocaleString()} coin for ${b.sold.sol.toFixed(4)} SOL.`);
  // 3. the owner's one-off reconcile
  if (o.reconcile && !L.reconciled.includes(o.reconcile.id)) {
    L = reconcileSniper(L, o.reconcile, { walletCoin: wal.coin }); setL(L);
    say(`Sniper: reconcile "${o.reconcile.id}" applied (once).`);
  }
  // 4. plan
  const px = priceWindow(st().sniperPx, now);
  put({ sniperPx: addSample(st().sniperPx, now, m.price) });
  const plan = planSniper(L, { ...m, now, high: px.high, low: px.low, regime: st().regime?.name || null, walletSol: wal.sol, walletCoin: wal.coin, read: true }, o);
  const why = plan.why.join("; ");
  if (why && why !== st().sniperSaid) { say(`Sniper: ${why}.`); put({ sniperSaid: why }); }
  const opts = { wallet: me, pool, ...(maxPrioritySol != null ? { maxPrioritySol } : {}) };
  for (const a of plan.actions) {
    if (a.type === "cancel") {
      if (a.reread) {
        // a take-profit is re-read right before it is cancelled
        const again = readOrders(await chain.readOrders(dlmm));
        L = absorbOrders(L, again, m, {}).L; setL(L);
        const x = L.orders[a.id];
        if (!again || !again.some((r) => r.id === a.id) || !x || x.status !== "open" || x.suspect) throw new Error("Sniper: an order changed while it was being cancelled; nothing sent.");
      }
      const { tx } = await chain.buildCancel(dlmm, a, opts);
      const chk = sniperMessage(tx, { kind: "cancel", order: a.id, bins: a.bins }, { me, pool: info, ...(maxPrioritySol != null ? { maxPrioritySol } : {}) });
      if (chk.why) throw new Error(`Sniper: refusing to sign a cancel (${chk.why})`);
      L = commitCancel(L, a.id, { confirmed: false, now }); setL(L);
      const sig = await send(wireFromMessage(chk.bytes, new Map([[me, await signMsg(chk.bytes)]])));
      sent++;
      let receipt = null;
      try { receipt = cancelReceipt(await chain.receipt(sig), { wallet: me, coinMint: coin, coinDecimals: dlmm.tokenX.mint.decimals, order: a.id, wsolAccount: chain.wsolAccount }); } catch {}
      L = commitCancel(L, a.id, { confirmed: true, receipt, market: m, now, price: m.price }); setL(L);
      say(`Sniper: cancelled a ${a.side === "bid" ? "dip order" : "take-profit"} (${a.why})${receipt ? "" : "; its receipt couldn't be read, so what came back stays unproven until you reconcile"}  https://solscan.io/tx/${sig}`);
    } else if (a.type === "place") {
      const r = await chain.buildPlace(dlmm, a, opts);
      const order = r.limitOrder.publicKey.toBase58();
      const chk = sniperMessage(r.tx, { kind: "place", side: a.side, order, bins: r.bins }, { me, pool: info, ...(maxPrioritySol != null ? { maxPrioritySol } : {}) });
      if (chk.why) throw new Error(`Sniper: refusing to sign an order (${chk.why})`);
      const lvbh = r.tx.lastValidBlockHeight;
      if (!Number.isInteger(lvbh) || lvbh <= 0) throw new Error("Sniper: the order has no last valid block height; not sent");
      // booked before it is sent: a crash after sending can't lose it (a pending order counts against every cap)
      L = commitPlace(L, a, { id: order, confirmed: false, now, sent: r.sent, lastValidBlockHeight: lvbh }); setL(L);
      const sig = await send(wireFromMessage(chk.bytes, new Map([[me, await signMsg(chk.bytes)], [order, signBytes(r.limitOrder, chk.bytes)]])));
      sent++;
      // the slot it landed in; if that can't be read, a slot read after confirmation (never earlier than it)
      const slot = await chain.slotOf(sig).catch(() => null);
      if (Number.isInteger(slot) && slot > 0) { L = confirmPlaced(L, order, slot); setL(L); }
      say(`Sniper: placed a ${a.side === "bid" ? "dip order" : "take-profit"} of ${plain(r.sent)} ${a.side === "bid" ? "SOL" : "coin"} in bins ${a.bins[0].id} to ${a.bins[a.bins.length - 1].id} (${a.why})  https://solscan.io/tx/${sig}`);
    }
  }
  return { sent };
}

/**
 * Backoff for an Atlas step that keeps failing (a refused build, a cancel or read that keeps failing): after each
 * failure it waits 1, 2, 4 … minutes, at most an hour, and says so once per wait. A step that runs through clears it.
 * key: where the hold is kept in state. Returns the step's result, or { sent: 0, held: true } while waiting.
 */
export async function withBackoff(key, { get, put, say, now = Date.now(), label }, step) {
  const h = get()?.[key];
  if (h && Number(h.until) > now) return { sent: 0, held: true };
  try {
    const r = await step();
    if (h) put({ [key]: null });
    return r;
  } catch (e) {
    const fails = Math.min(20, (Number(h?.fails) || 0) + 1), wait = Math.min(3_600_000, 60_000 * 2 ** (fails - 1));
    put({ [key]: { fails, until: now + wait } });
    say(`${label}: ${String(e?.message || e).replace(/^(Sniper|DLMM Pro): /, "")} Nothing more from it for ${Math.round(wait / 60_000)} min.`);
    return { sent: 0, error: true };
  }
}
