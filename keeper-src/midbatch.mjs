// A re-morph is several transactions: withdraws, then opens. If the keeper is closed or crashes in between, the pool's
// money sits in the wallet. So a note (state.mid) is saved before the first transaction goes and after each one that lands;
// it is cleared in the same write that books the finished batch. A note found at the start of a round is a batch that was
// cut off: what came out of the pool and didn't go back in is worked out from the wallet and goes back in.
// The same sums settle a batch that stopped at a failed transaction. Pure: no I/O.
import { RENT_BACK } from "./afford.mjs";

/** A transaction sent just before the keeper stopped can still land for about a minute (its blockhash's life). */
export const IN_FLIGHT_MS = 90_000;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0), pos = (v) => Math.max(0, num(v));
const r9 = (v) => Math.round(v * 1e9) / 1e9;

/** A balance that was really read (the site says when the coin couldn't be). */
export const readable = (b) => !!b && b.sol != null && Number.isFinite(Number(b.sol)) && b.token != null && Number.isFinite(Number(b.token)) && !b.tokenUnread;

/**
 * pool: "main" | "backstop"; addr: its address; before: the wallet right before (both sides read); was: the positions it closes; kinds: what
 * each transaction does; opened: the opens in order; out: what the positions hold, fees included { sol, coin }; sent: what
 * goes in from the wallet { sol, coin }; back: the part of sent that was already waiting to go back (a restore).
 * feesIn / kept: creator fees claimed for the pool / for the owner; llIn / llKept: the same, claimed before the batch.
 * feeKeep: the share of the LP fees that isn't the pool's (fee split). centre: the 2% pool's centre, set by its first opens.
 */
export function startBatch({ pool, before, was, kinds, opened, out, sent, back, ...more }, now = Date.now()) {
  const two = (a) => ({ sol: pos(a?.sol), coin: pos(a?.coin) });
  return { at: now, pool, landed: 0, before: { sol: num(before.sol), token: num(before.token) },
    was: (was || []).map((p) => ({ address: p.address, sol: pos(p.amountY), coin: pos(p.amountX), feeSol: pos(p.feeY), feeCoin: pos(p.feeX) })), kinds: [...(kinds || [])],
    opened: (opened || []).map((o) => ({ position: o.position, amountX: pos(o.amountX), amountY: pos(o.amountY) })), out: two(out), sent: two(sent), back: two(back), ...more };
}

/** One more landed (n = 1), or one is about to be sent (n = 0). */
export const step = (m, n = 0, now = Date.now()) => ({ ...m, landed: m.landed + n, at: now });

/** Nothing of it can still land: every transaction was seen landing, or the last one sent has expired. */
export const settles = (m, now = Date.now()) => m.landed >= m.kinds.length || Math.abs(now - m.at) >= IN_FLIGHT_MS;

const count = (m, kind, n = m.landed) => m.kinds.slice(0, n).filter((k) => k === kind).length;
/** The opens that landed, and the one that may have. */
export const opensLanded = (m) => m.opened.slice(0, count(m, "open"));
export const openMaybe = (m) => (m.kinds[m.landed] === "open" ? m.opened[count(m, "open")] || null : null);
export const triedOpen = (m) => m.kinds.slice(0, m.landed + 1).includes("open");

/** After a crash: did the transaction it was cut off at land too? pool: the addresses of the positions there now. */
export function seenLanded(m, pool) {
  const k = m.kinds[m.landed], gone = m.was.filter((p) => !pool.includes(p.address)).length, o = openMaybe(m);
  const yes = k === "withdraw" ? gone > count(m, "withdraw") : k === "open" ? !!o?.position && pool.includes(o.position)
    : k === "claim" ? gone > 0 || m.claimed === true : false;
  return yes ? { ...m, landed: m.landed + 1 } : m;
}

/**
 * What really came out: only the positions that are gone (or partly emptied) count, never what is still in the pool, so
 * money that reached the wallet meanwhile can't pass for it. there: the positions in the pool now. A withdraw that was seen
 * landing counts even if this reading doesn't show it yet. keep: the LP fees in it, and the part that isn't the pool's.
 */
export function withdrawn(m, there = []) {
  const n = count(m, "withdraw"), px = pos(m.price), took = [], full = [];
  if (!m.was.length) return m;
  for (const w of m.was) {
    const now = there.find((p) => p.address === w.address), h = now && { sol: pos(now.amountY) + pos(now.feeY), coin: pos(now.amountX) + pos(now.feeX) }, all = { sol: w.sol + w.feeSol, coin: w.coin + w.feeCoin };
    // (trades move a position from one side to the other but never make it worth less at the old price: only a withdraw does)
    if (!h) took.push({ ...w, ...all }); else if (h.sol + h.coin * px < (all.sol + all.coin * px) * 0.99) took.push({ ...w, part: true, sol: Math.max(0, all.sol - h.sol), coin: Math.max(0, all.coin - h.coin) }); else full.push({ ...w, ...all });
  }
  const of = m.kinds.filter((k) => k === "withdraw").length, seen = n >= of ? m.was.length : of === m.was.length ? n : 0; // (a wide position takes several withdraws)
  while (took.length < seen && full.length) took.push(full.shift());
  const sum = (f) => took.reduce((t, p) => t + p[f], 0), k = pos(m.feeKeep), whole = took.length === m.was.length && m.landed >= m.kinds.lastIndexOf("withdraw") + 1;
  return { ...m, gone: took.filter((p) => !p.part).length, out: whole ? m.out : { sol: Math.min(m.out.sol, sum("sol")), coin: Math.min(m.out.coin, sum("coin")) },
    ...(k > 0 ? { keep: { sol: sum("feeSol") * k, coin: sum("feeCoin") * k, feeSol: sum("feeSol"), feeCoin: sum("feeCoin") } } : {}) };
}

const SLACK = 1.005; // LP fees earned between the reading and the withdraw
/**
 * The pool's money now in the wallet { sol, coin }, and the creator fees in it (feesIn). From what the wallet gained, but
 * never more than the batch can have left there: whatever else arrived meanwhile is the owner's. A trade between the
 * reading and the withdraw turns one side into the other: a side can be over its limit by what the other is short.
 */
export function cameOut(m, after) {
  const claim = m.kinds[0] === "claim", rent = (m.gone ?? count(m, "withdraw")) * RENT_BACK;
  const gained = num(after.sol) - m.before.sol - pos(m.llKept) - (claim ? pos(m.kept) : 0) - pos(m.keep?.sol), gainedC = num(after.token) - m.before.token - pos(m.keep?.coin);
  const outS = pos(m.out.sol - pos(m.keep?.sol)), outC = pos(m.out.coin - pos(m.keep?.coin));
  // (dust sent along was taken off the count before an open was tried: what didn't go in is counted again here)
  const tried = triedOpen(m), back = { sol: m.back.sol + (tried ? pos(m.dustIn?.sol) : 0), coin: m.back.coin + (tried ? pos(m.dustIn?.coin) : 0) };
  const landed = opensLanded(m), inY = landed.reduce((t, o) => t + o.amountY + RENT_BACK, 0), inX = landed.reduce((t, o) => t + o.amountX, 0);
  const inFees = pos(m.llIn) + pos(m.feesIn) + rent;
  // the most there can be: nothing of what was sent along used yet, or all that is left after the opens that landed
  const limit = (out, extra, back, sent, put) => Math.min(out + extra + back, out + extra + Math.max(sent, back) - put);
  const mostS = limit(outS * SLACK + 0.001, inFees, back.sol, m.sent.sol, inY), mostC = limit(outC * SLACK + 1, 0, back.coin, m.sent.coin, inX);
  const gotS = gained + back.sol, gotC = gainedC + back.coin, px = pos(m.price);
  const swapS = px ? Math.min(outC, Math.max(0, mostC - gotC)) * px * 1.02 : 0, swapC = px ? (Math.min(outS, Math.max(0, mostS - gotS)) / px) * 1.02 : 0;
  // (only a side that is really short makes room on the other: a shortfall under 1% is the opens' margin)
  const room = (v, of) => (v > of * 0.01 ? v : 0);
  return { sol: r9(Math.max(0, Math.min(gotS, mostS + room(swapS, outC * px)))), coin: r9(Math.max(0, Math.min(gotC, mostC + room(swapC, px ? outS / px : 0)))),
    feesIn: (!claim ? 0 : m.landed > 0 ? pos(m.feesIn) : Math.min(pos(m.feesIn), Math.max(0, gained - pos(m.llIn)))) };
}
