// Morph on Raydium CLMM and Orca Whirlpools in the self-run keeper (roadmap Phase 10 "Everywhere"), behind settings
// "venues": [{ "pool": "<Raydium CLMM or Orca Whirlpool pool>", "enabled": true }]. Without "venues" (the default)
// nothing here runs, reads, sends or logs.
//
// On, every round, for each pool listed: read the owner's Morph positions in it (their Token-2022 position NFTs) that
// this keeper manages there: the ones it opened itself (their NFT mints are kept in state.venues[pool].mints), and, only
// with "adopt": true on the pool entry, every other one the wallet holds there (adopted once, then kept like its own,
// so "adopt" can be taken off again). Other positions in the pool are left alone. It re-morphs them (close every one,
// then open the keeper's current shape again from what came out) only when:
//   price has left the positions' range, or drifted past the keeper's trigger (as the Meteora pool's `trigger`);
//   the keeper's re-morph limits allow it (settings "remorph": minMinutes, maxPerDay, failed-attempt backoff), kept per pool;
//   the fees it should earn back pay for it: the fee rate these positions earned since the keeper started watching them
//   (or since its last re-morph there), over remorphGain.horizonHours (6), times the share of the shape price has left,
//   at least payback (remorph.payback, or the pool entry's own "payback") × its cost. The cost is every transaction's
//   network fee plus rent for new tick arrays, which the pool keeps (never refunded: on Raydium about 0.072 SOL each).
//   Unlike the Meteora pool, price outside the range never skips this: an idle position re-morphs only when it pays.
// Before anything is closed, the whole move is built once (the closes, and the new shape at the amounts expected back)
// to price it and to be sure the new shape can be opened. Then each close is sent, what really came back is measured
// from the wallet (never more than the close was expected to return), and the shape is opened from that, never with
// the wallet's last reserveSol (the keeper's gas floor). A move that stops halfway is finished next round (closes left,
// then the open; only the failed-attempt backoff holds it); the funds wait in the wallet meanwhile, counted in
// state.venues[pool].pending, never lost track of.
// Every transaction is checked by the venue's own guard (netlify/lib/venue-raydium-guard.mjs checkCloseTx /
// checkDeployTx, netlify/lib/venue-orca.mjs checkOrcaCloseTx / checkOrcaTx) with this keeper's wallet and pool, and by
// the keeper's own budget, before it is signed. Funds only ever move between the wallet and its own positions.
//
// Refused (off, with the reason in the log): on a hosted keeper (its Turnkey policy doesn't allow these programs yet),
// without "rpc" in settings, or with no valid pool listed. Pure apart from what the round is handed (lib, conn, send).

import { SystemProgram, Transaction } from "@solana/web3.js";
import { remorphGate, recordRemorph, recordFailed, recordBlocked, initRemorph, tickOut } from "./remorph.mjs";
import { gasFloor } from "./dust.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HOUR = 3_600_000;
const num = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const big = (v) => { try { const b = BigInt(v); return b > 0n ? b : 0n; } catch { return 0n; } };
const minB = (a, b) => (a < b ? a : b);
const fmt = (x) => { const v = Number(x) || 0; return v >= 0.01 ? v.toFixed(3) : v.toFixed(5); };

/** settings → the venue options. Off ({ on: false }) unless settings has "venues" with at least one pool enabled. */
export function venuesOpts(cfg) {
  if (cfg?.venues == null) return { on: false };
  const no = (why) => ({ on: false, refused: why });
  if (!Array.isArray(cfg.venues)) return no('"venues" must be a list: [{ "pool": "<pool address>", "enabled": true }]');
  const pools = cfg.venues.filter((v) => v && typeof v === "object" && v.enabled === true);
  if (!pools.length) return { on: false };
  if (cfg.hosted) return no("not on hosted keepers yet: their wallet policy doesn't allow Raydium or Orca moves");
  if (typeof cfg.rpc !== "string" || !/^https?:\/\/\S+$/.test(cfg.rpc)) return no('needs "rpc" in settings (a Solana RPC URL): it reads its positions from the chain');
  const bad = pools.find((v) => typeof v.pool !== "string" || !B58.test(v.pool) || v.pool === cfg.pool);
  if (bad) return no(`"${String(bad.pool).slice(0, 50)}" isn't a Raydium CLMM or Orca pool address (and not the keeper's Meteora pool)`);
  if (new Set(pools.map((v) => v.pool)).size !== pools.length) return no("a pool is listed twice");
  return {
    on: true,
    pools: pools.slice(0, 4).map((v) => ({
      pool: v.pool,
      ...(v.payback != null ? { payback: num(v.payback, 1.5, 0, 10) } : {}),
      ...(v.adopt === true ? { adopt: true } : {}),
    })),
    slippagePct: num(cfg.venuesSlippagePct, 2.5, 0.5, 10),
    reserveSol: gasFloor(cfg), // never put in: the keeper's gas floor (fees and rent)
  };
}

export function describeVenues(o) {
  if (o?.refused) return `Raydium / Orca (beta): off (${o.refused}).`;
  return `Raydium / Orca (beta): on for ${o.pools.map((p) => p.pool).join(", ")}. It re-morphs your Morph positions there when price leaves them or drifts past the trigger, within the re-morph limits, and only when the fees they earn pay for the move (network fees and new tick-array rent). It manages only positions it opened itself${o.pools.some((p) => p.adopt) ? `, plus every position this wallet holds in ${o.pools.filter((p) => p.adopt).map((p) => p.pool).join(", ")} ("adopt": true)` : ' (add "adopt": true to a pool to let it take over the ones already there)'}.`;
}

/**
 * Where price is against a pool's positions. positions: [{ tickLower, tickUpper }] (those with liquidity); anchor: the
 * tick the keeper's last re-morph there was centred on, with the span it opened ({ tick, lo, hi }), used only while the
 * positions still span exactly that. → { lo, hi, centre, half, drift, out, due }: out = price outside [lo, hi), due =
 * out or drift past trigger × half.
 */
export function venueGeometry({ positions, tickCurrent, tickSpacing, anchor = null, trigger = 0.6 }) {
  const lo = Math.min(...positions.map((p) => p.tickLower)), hi = Math.max(...positions.map((p) => p.tickUpper));
  const centre = anchor && anchor.lo === lo && anchor.hi === hi && Number.isInteger(anchor.tick) ? anchor.tick : (lo + hi) / 2;
  const half = Math.max(Number(tickSpacing) || 1, hi - centre, centre - lo);
  const drift = tickCurrent - centre, out = tickCurrent < lo || tickCurrent >= hi;
  return { lo, hi, centre, half, drift, out, due: out || Math.abs(drift) > trigger * half };
}

/**
 * The re-morph decision for one CLMM / Whirlpool pool. Pure.
 *   positions  [{ tickLower, tickUpper }] with liquidity;  tickCurrent, tickSpacing;  feesSol: the fees they hold now (SOL)
 *   st         the pool's keeper state ({ remorph, anchor, base });  trigger, rm (remorphOpts, payback per pool), horizonH
 *   estCostSol the move's cost (network fees + new tick-array rent); null = not priced yet (checks all but the cost)
 * → { due, ok, kind, why, expectedSol, geo, st }: due = price calls for it; ok = go ahead; st = the state to keep (how
 *   long price has been out, and the fee baseline it measures the rate from).
 */
export function decideVenue({ positions, tickCurrent, tickSpacing, feesSol, st = {}, now = Date.now(), trigger = 0.6, rm, horizonH = 6, estCostSol = null }) {
  const geo = venueGeometry({ positions, tickCurrent, tickSpacing, anchor: st.anchor, trigger });
  const fees = Math.max(0, Number(feesSol) || 0);
  // the fee rate is measured from when the keeper first saw these positions, or from its last re-morph here
  const base = st.base && Number(st.base.at) > 0 ? st.base : { at: now, feesSol: fees };
  const ot = tickOut(st.remorph, geo.out, now);
  const next = { ...st, base, remorph: ot.st };
  if (!geo.due) return { due: false, ok: false, kind: null, why: null, expectedSol: 0, geo, st: next };
  const hours = Math.max(0.5, (now - base.at) / HOUR);
  const share = geo.out ? 1 : Math.min(1, Math.abs(geo.drift) / geo.half);
  const expectedSol = (Math.max(0, fees - (Number(base.feesSol) || 0)) / hours) * horizonH * share;
  const cost = estCostSol == null ? 0 : Math.max(0, Number(estCostSol) || 0);
  // the keeper's own limits (minMinutes, maxPerDay, backoff after a failure) and payback, always: never "out of range
  // anyway" here, so an idle position re-morphs only when the fees it should earn back pay for the move
  const gate = remorphGate(next.remorph, { reason: geo.out ? "out-of-range" : "drift", outOfRange: false, feesSinceLastSol: expectedSol, estCostSol: cost, now }, rm);
  const why = gate.ok ? null : gate.kind === "payback"
    ? `the fees it should earn back over ${horizonH}h (about ${fmt(expectedSol)} SOL at the rate since ${st.base ? "it started watching or last re-morphed" : "now"}) don't cover ${rm.payback}× its cost (about ${fmt(cost)} SOL with new tick-array rent).`
    : gate.why;
  return { due: true, ok: gate.ok, kind: gate.kind, why, expectedSol, geo, st: next };
}

/** The keeper's shape legs ({ fromOffset, toOffset, xValueShare, yValueShare }) with amounts in base units: SOL across
 *  the legs by their SOL share, coin by their coin share (floored, so never more than given). */
export function splitBudget(legs, solLamports, coinRaw) {
  const xs = legs.reduce((a, l) => a + Math.max(0, Number(l.xValueShare) || 0), 0), ys = legs.reduce((a, l) => a + Math.max(0, Number(l.yValueShare) || 0), 0);
  const part = (total, share, sum) => (sum > 0 && share > 0 ? (total * BigInt(Math.floor((share / sum) * 1e9))) / 1_000_000_000n : 0n);
  return legs.map((l) => ({ fromOffset: l.fromOffset, toOffset: l.toOffset,
    solLamports: String(part(solLamports, Math.max(0, Number(l.yValueShare) || 0), ys)), coinRaw: String(part(coinRaw, Math.max(0, Number(l.xValueShare) || 0), xs)) }));
}

/**
 * One round over the pools in settings. Returns { sent }. A pool that fails is logged and left for the next round.
 *   lib     venuechain.mjs's: { venueOf(conn, pool), wallet(conn, me, mint, program), raydium: {...}, orca: {...} }
 *   conn    the keeper's own Connection;  signer: this keeper's Keypair;  send(b64) → signature (confirmed)
 *   legs    the keeper's current shape legs;  binStep: async () → the Meteora pool's bin step (the legs' bins)
 *   txCost(b64) → SOL;  trigger, rm (remorphOpts), horizonH;  pause(ms) (tests pass a no-op)
 */
export async function venueRound(io) {
  const { o, say } = io;
  if (!o?.on) return { sent: 0 };
  let sent = 0;
  for (const v of o.pools) {
    try { sent += await poolRound(io, v); } catch (e) {
      // the same problem again is said at most every 30 minutes
      const line = `Raydium / Orca ${v.pool.slice(0, 6)}…: ${e?.message || e} (looking again next round)`, now = io.now ?? Date.now(), was = lastSaid.get(v.pool);
      if (!was || was.line !== line || now - was.at > 30 * 60_000) { lastSaid.set(v.pool, { line, at: now }); say(line); }
    }
  }
  return { sent };
}
const lastSaid = new Map();

async function poolRound(io, v) {
  const { o, me, lib, conn, signer, send, get, put, say, txCost, now = Date.now(), pause = (ms) => new Promise((r) => setTimeout(r, ms)) } = io;
  const all = get().venues && typeof get().venues === "object" ? get().venues : {};
  let st = all[v.pool] && typeof all[v.pool] === "object" ? all[v.pool] : {};
  const save = (patch) => { st = { ...st, ...patch }; put({ venues: { ...(get().venues || {}), [v.pool]: st } }); };
  const tag = `Raydium / Orca ${v.pool.slice(0, 6)}…`;
  const venue = st.venue || await lib.venueOf(conn, v.pool);
  if (venue !== "raydium" && venue !== "orca") throw new Error("this pool is neither a Raydium CLMM pool nor an Orca Whirlpool");
  if (st.venue !== venue) save({ venue });
  const L = lib[venue], label = venue === "raydium" ? "Raydium" : "Orca";
  let read = await L.read({ conn, pool: v.pool, owner: me });
  // only positions this keeper opened, or adopted ("adopt": true; remembered, so it can be taken off again)
  const mine = new Set(Array.isArray(st.mints) ? st.mints : []);
  if (v.adopt && read.positions.some((x) => !mine.has(x.nftMint))) { read.positions.forEach((x) => mine.add(x.nftMint)); save({ mints: [...mine] }); }
  const others = read.positions.filter((x) => !mine.has(x.nftMint)).length;
  read = { ...read, positions: read.positions.filter((x) => mine.has(x.nftMint)) };
  const rm = v.payback != null ? { ...io.rm, payback: v.payback } : io.rm;
  const coinProgram = read.solIsA ? read.programB : read.programA;
  const sideOf = (a, b) => ({ sol: big(read.solIsA ? a : b), coin: big(read.solIsA ? b : a) });
  const solValue = (s) => Number(s.sol) / 1e9 + (Number(s.coin) / 10 ** read.coinDecimals) * (Number(read.coinPriceSol) || 0);
  const wal = async () => lib.wallet(conn, me, read.coin, coinProgram);
  const coinUi = (raw) => Math.round(Number(raw) / 10 ** read.coinDecimals).toLocaleString("en-US");
  const reserve = BigInt(Math.round(o.reserveSol * 1e9));
  let sent = 0;

  // sign exactly the checked transaction: the guard runs on what is signed, with this keeper's wallet and pool
  const signSend = async (b64, check) => {
    const tx = Transaction.from(Buffer.from(b64, "base64"));
    const bad = check(tx);
    if (bad) throw Object.assign(new Error(`refusing to sign a ${label} transaction (${bad})`), { beforeSend: true });
    tx.partialSign(signer);
    const sig = await send(tx.serialize().toString("base64"));
    sent++;
    return sig;
  };
  const closeCheck = (c) => (tx) => {
    const ctx = { ...c.ctx, owner: me, pool: v.pool };
    if (venue === "raydium") { const p = L.checkClose(tx, ctx); return p.length ? p.join("; ") : null; }
    return L.checkClose(tx, ctx);
  };
  // the open's own check, plus the keeper's budget: no position may take more than the move has to put in
  const deployCheck = (r, k, budget) => (tx) => {
    const p = r.positions[k], sol = big(p.solLamports), coin = big(p.coinRaw);
    if (sol > budget.sol || coin > budget.coin) return "it would put in more than came out of the positions";
    // the SOL it wraps, whatever the venue's own check counts
    const wrapped = tx.instructions.reduce((a, ix) => a + (ix.programId.equals(SystemProgram.programId) && ix.data.length === 12 && ix.data.readUInt32LE(0) === 2 ? ix.data.readBigUInt64LE(4) : 0n), 0n);
    if (wrapped > sol) return "it would move more SOL than this position may take";
    const ctx = { owner: me, pool: v.pool, mintA: r.mintA, mintB: r.mintB, vaultA: read.p?.vaultA ?? read.w.vaultA, vaultB: read.p?.vaultB ?? read.w.vaultB,
      programA: read.programA, programB: read.programB, tickSpacing: r.tickSpacing, tickLower: p.tickLower, tickUpper: p.tickUpper, solMax: sol,
      maxA: r.solIsA ? sol : coin, maxB: r.solIsA ? coin : sol, liquidity: big(p.liquidity) };
    if (venue === "raydium") { const q = L.checkDeploy(tx, ctx); return q.length ? q.join("; ") : null; }
    return L.checkDeploy(tx, ctx);
  };
  const legs = io.legs;
  const buildDeploy = async (sol, coin) => {
    if (!Array.isArray(legs) || !legs.length) throw new Error("no shape yet");
    return L.deploy({ conn, pool: v.pool, owner: me, legs: splitBudget(legs, sol, coin), binStep: await io.binStep(), coin: read.coin, slippagePct: o.slippagePct });
  };

  // ---- open what came out (a move's second half, also when it stopped halfway in an earlier round) ----
  const openPending = async () => {
    const pend = st.pending;
    const w = await wal();
    const budget = { sol: minB(big(pend.sol), w.lamports > reserve ? w.lamports - reserve : 0n), coin: minB(big(pend.coin), w.coin) };
    let r;
    try { r = await buildDeploy(budget.sol, budget.coin); } catch (e) {
      if (e?.refusal && /nothing to deposit/.test(e.message)) {
        save({ pending: null });
        say(`${tag}: what is left to put back (${fmt(Number(budget.sol) / 1e9)} SOL + ${coinUi(budget.coin)} coin) is too small for a position; it stays in the wallet.`);
        return;
      }
      throw e;
    }
    // rent for new tick arrays comes out of the wallet too: never below the reserve
    const rent = big(r.tickArrayRentLamports);
    if (budget.sol + rent > (w.lamports > reserve ? w.lamports - reserve : 0n) && rent > 0n) {
      r = await buildDeploy(budget.sol > rent ? budget.sol - rent : 0n, budget.coin);
    }
    const total = r.positions.reduce((a, p) => ({ sol: a.sol + big(p.solLamports), coin: a.coin + big(p.coinRaw) }), { sol: 0n, coin: 0n });
    if (total.sol > budget.sol || total.coin > budget.coin) throw new Error("refusing to open: the shape would put in more than came out of the positions");
    say(`${tag}: opening the shape again on ${label}: ${r.positions.length} position${r.positions.length === 1 ? "" : "s"}${rent > 0n ? `, ${fmt(Number(rent) / 1e9)} SOL of it new tick-array rent (kept by the pool)` : ""}...`);
    const sub = (x, y) => String(big(x) > y ? big(x) - y : 0n);
    try {
      for (const [k, b64] of r.txs.entries()) {
        const p = r.positions[k], cap = { sol: big(p.solLamports), coin: big(p.coinRaw) };
        // counted as put in before it is sent, and its NFT mint kept as this keeper's: a send that lands after it was
        // reported failed, or a stop mid-send, never puts the same funds in twice (at worst they wait in the wallet)
        // shortcut: mints of opens that never landed stay in the list (harmless: no position has them); prune if it grows
        save({ pending: { ...st.pending, sol: sub(st.pending.sol, cap.sol), coin: sub(st.pending.coin, cap.coin) }, ...(p.nftMint ? { mints: [...new Set([...(st.mints || []), p.nftMint])] } : {}) });
        let sig;
        try { sig = await signSend(b64, deployCheck(r, k, budget)); } catch (e) {
          // refused before it was sent: still to put in
          if (e?.beforeSend) save({ pending: { ...st.pending, sol: String(big(st.pending.sol) + cap.sol), coin: String(big(st.pending.coin) + cap.coin) } });
          throw e;
        }
        const pct = (x) => `${x > 0 ? "+" : ""}${x}%`;
        say(`  opened a position from ${pct(p.lowPct)} to ${pct(p.highPct)} of today's price  https://solscan.io/tx/${sig}`);
      }
    } catch (e) {
      // what landed is open; the rest waits in the wallet and is put in next round
      save({ remorph: recordFailed(st.remorph, now) });
      throw new Error(`the open stopped (${e?.message || e}); what wasn't put in is in the wallet and goes back in next round`);
    }
    const lo = Math.min(...r.positions.map((p) => p.tickLower)), hi = Math.max(...r.positions.map((p) => p.tickUpper));
    save({ pending: null, anchor: { tick: r.tickCurrent, lo, hi }, base: { at: now, feesSol: 0 },
      remorph: recordRemorph(st.remorph, { now, costSol: Number(pend.costSol) || 0, feesSol: Number(pend.feesSol) || 0, reason: pend.reason || "drift" }, rm) });
    say(`${tag}: re-morphed on ${label}.`);
  };

  // ---- close every position, measuring what came back ----
  const closeAll = async (built) => {
    for (const [k, b64] of built.txs.entries()) {
      const c = built.positions[k], exp = { sol: big(c.expected.solLamports), coin: big(c.expected.coinRaw) };
      const before = await wal();
      let sig;
      try { sig = await signSend(b64, closeCheck(c)); } catch (e) {
        // refused before anything of this move was sent: there is nothing to finish
        if (e?.beforeSend && !big(st.pending.sol) && !big(st.pending.coin) && !st.pending.closed) save({ pending: null });
        save({ remorph: recordFailed(st.remorph, now) });
        throw new Error(`a close stopped (${e?.message || e}); anything withdrawn is in the wallet, and the move is finished next round`);
      }
      // a close always moves the wallet's SOL (rent comes back): an unchanged balance is a reading from before it landed
      let after = await wal();
      for (let i = 0; i < 4 && after.lamports === before.lamports; i++) { await pause(1500); after = await wal(); }
      // what really came back (rent of the closed accounts included), never more than this close was expected to return:
      // farm rewards aren't in that: reward tokens other than the coin and SOL aren't read at all, and one paid in the
      // coin or SOL itself is never counted past what the position was expected to return; the rest stays in the wallet
      const got = { sol: minB(exp.sol, after.lamports > before.lamports ? after.lamports - before.lamports : 0n), coin: minB(exp.coin, after.coin > before.coin ? after.coin - before.coin : 0n) };
      // a close in two steps (pools with rewards): the position is still this keeper's until its second step lands
      save({ pending: { ...st.pending, closed: (Number(st.pending.closed) || 0) + 1, sol: String(big(st.pending.sol) + got.sol), coin: String(big(st.pending.coin) + got.coin) },
        ...(c.step === "withdraw" ? {} : { mints: (st.mints || []).filter((m) => m !== c.nftMint) }) });
      // its second step only brings back the position's rent, which isn't counted
      say(c.step === "close" ? `  closed the emptied position  https://solscan.io/tx/${sig}` : `  ${c.step === "withdraw" ? "withdrew" : "closed"} a position: ${fmt(Number(got.sol) / 1e9)} SOL + ${coinUi(got.coin)} coin back  https://solscan.io/tx/${sig}`);
    }
    save({ pending: { ...st.pending, phase: "open" } });
  };

  // a move that stopped halfway: finish it first, whatever price does now (only the failed-attempt backoff, 5 to 30
  // min, holds it, so a send that keeps failing doesn't pay fees every round)
  if (st.pending) {
    if ((Number(st.remorph?.failHoldUntil) || 0) > now) return sent;
    if (st.pending.phase !== "open" && read.positions.length) {
      say(`${tag}: finishing the re-morph that stopped: closing the ${read.positions.length} position${read.positions.length === 1 ? "" : "s"} left...`);
      await closeAll(await L.close({ conn, pool: v.pool, owner: me, read, slippagePct: o.slippagePct }));
    }
    await openPending();
    return sent;
  }

  const live = read.positions.filter((x) => big(x.liquidity) > 0n);
  if (!live.length) {
    if (st.empty !== true) { save({ empty: true }); say(`${tag}: this wallet has no Morph positions with liquidity in this ${label} pool${others ? ` that this keeper opened (${others} other${others === 1 ? "" : "s"} here left alone: add "adopt": true to this pool in settings to let it manage them)` : ""}. Nothing to re-morph (it never opens one by itself).`); }
    return sent;
  }
  if (st.empty) save({ empty: false });
  const tickCurrent = read.p?.tickCurrent ?? read.w.tickCurrent, tickSpacing = read.p?.tickSpacing ?? read.w.tickSpacing;
  const feesSol = live.reduce((a, x) => a + solValue(sideOf(x.fees.a, x.fees.b)), 0);
  const args = { positions: live, tickCurrent, tickSpacing, feesSol, now, trigger: io.trigger, rm, horizonH: io.horizonH };
  const held = (d) => {
    save({ base: d.st.base, remorph: recordBlocked(d.st.remorph, d.why, now) });
    if (now - (Number(st.saidAt) || 0) > 30 * 60_000) { save({ saidAt: now }); say(`${tag}: price ${d.geo.out ? "has left the positions" : "is past the re-morph point"}; waiting: ${d.why}`); }
  };
  // first without building anything, at the least the move can cost (a signature per close and per open), so a move
  // that can't pay isn't built every round
  const pre = decideVenue({ ...args, st, estCostSol: live.length * 2 * 0.000005 });
  if (!pre.due) { save({ base: pre.st.base, remorph: pre.st.remorph }); return sent; }
  if (!pre.ok) { held(pre); return sent; }
  // price it, and be sure the new shape can be opened, before anything is closed
  const closes = await L.close({ conn, pool: v.pool, owner: me, read, slippagePct: o.slippagePct });
  const exp = closes.positions.reduce((a, c) => ({ sol: a.sol + big(c.expected.solLamports), coin: a.coin + big(c.expected.coinRaw) }), { sol: 0n, coin: 0n });
  let dry;
  try { dry = await buildDeploy(exp.sol, exp.coin); } catch (e) {
    if (now - (Number(st.saidAt) || 0) > 30 * 60_000) { save({ saidAt: now }); say(`${tag}: a re-morph is due, but the new shape can't be opened here (${e?.message || e}); nothing is closed.`); }
    return sent;
  }
  // the keeper's own checks on the whole move, before anything is sent: if it would refuse to sign any part, nothing is closed
  const refusedBy = [...closes.txs.map((b64, k) => closeCheck(closes.positions[k])(Transaction.from(Buffer.from(b64, "base64")))),
    ...dry.txs.map((b64, k) => deployCheck(dry, k, exp)(Transaction.from(Buffer.from(b64, "base64"))))].find(Boolean);
  if (refusedBy) {
    if (now - (Number(st.saidAt) || 0) > 30 * 60_000) { save({ saidAt: now }); say(`${tag}: a re-morph is due, but the keeper would refuse to sign it (${refusedBy}); nothing is closed.`); }
    return sent;
  }
  const costSol = [...closes.txs, ...dry.txs].reduce((a, b) => a + (Number(txCost(b)) || 0), 0) + Number(big(dry.tickArrayRentLamports)) / 1e9;
  const d = decideVenue({ ...args, st, estCostSol: costSol });
  if (!d.ok) { held(d); return sent; }
  const reason = d.geo.out ? "out-of-range" : "drift";
  save({ base: d.st.base, remorph: d.st.remorph, pending: { phase: "close", sol: "0", coin: "0", mint: read.coin, dec: read.coinDecimals, at: now, reason, costSol: Math.round(costSol * 1e6) / 1e6, feesSol: Math.round(feesSol * 1e6) / 1e6 } });
  say(`${tag}: re-morphing on ${label}: price ${d.geo.out ? "has left the positions" : `drifted ${Math.round(Math.abs(d.geo.drift))} ticks from centre`}. Fees earned ${fmt(feesSol)} SOL; the move costs about ${fmt(costSol)} SOL. Closing ${read.positions.length} position${read.positions.length === 1 ? "" : "s"}...`);
  await closeAll(closes);
  await openPending();
  return sent;
}

/** A re-morph on a listed Raydium / Orca pool stopped halfway: its funds wait in the wallet (the idle-SOL sweep leaves them there). */
export const venuesPending = (state, o) => (o?.pools || []).some((v) => state?.venues?.[v.pool]?.pending);
/** What those stopped re-morphs wait to put back: SOL, and coin of `mint` (whole units). The Sniper, DLMM Pro and
 *  market-maker top-ups leave it alone. */
export function venuesHeld(state, o, mint) {
  let sol = 0, coin = 0;
  for (const v of o?.pools || []) {
    const p = state?.venues?.[v.pool]?.pending;
    if (!p) continue;
    sol += Number(big(p.sol)) / 1e9;
    if (p.mint === mint) coin += Number(big(p.coin)) / 10 ** (Number(p.dec) || 0);
  }
  return { sol, coin };
}
