// Morph on Meteora DLMM Pro in the keeper (roadmap Phase 8 "Atlas"; out of beta in Phase 10), behind settings
// "dlmmPro": { "enabled": true, "pool": "<DLMM Pro pool>" }. Off (the default, or the setting missing): nothing here
// runs, reads or sends anything.
//
// On, it does only what the owner asks, once per request id, and nothing on its own:
//   dlmmPro.open:  { id, sol, coin }  open ONE position (1 to 45 ranges, dlmmPro.maxRanges, default 20) in the DLMM Pro
//                  pool with the keeper's current Morph shape (compiled to DLMM Pro ranges by
//                  netlify/lib/dlmmpro-shape.mjs), putting in at most `sol` SOL (never the last reserveSol of the wallet)
//                  and at most `coin` coin from the wallet;
//   dlmmPro.close: { id }  claim its fees, withdraw everything and close it, back to the wallet.
// Every round it reads the position (read only) and says when price leaves or re-enters its range. It never re-morphs
// a DLMM Pro position by itself, never touches the DLMM positions the rest of the keeper runs, and never runs in a
// round where anything else sent a transaction.
// Every transaction is checked by keeper-src/dlmmproguard.mjs (this keeper's pool, position NFT, wallet and token
// accounts only) and the keeper signs exactly the bytes that check returned.
//
// Self-run keeper: an open that needs several transactions (more ranges than fit in one, netlify/lib/dlmmpro.mjs) is
// marked half-done (state.dlmmPro.partial: { landed, of, ranges }) before its first is sent and unmarked once its last
// has landed. The mark is only for the log: if the open stops in between (a failed send, a restart), the keeper says so
// once, plainly. It never closes or finishes that position by itself (liquidity moves only when the owner asks): the
// position holds what landed, the rest stays in the wallet, and an asked-for close closes it whole.
//
// Refused (off, with the reason in the log): on a hosted keeper whose Turnkey policy wasn't made with DLMM Pro rules for
// this pool (settings hosted.dlmmPro / hosted.proPool, written by Morph Guardian 1.4.0+ only for such a wallet), without
// "rpc" in settings, without a pool, or with the Sniper on (both would spend the same wallet SOL and coin).
// On a hosted keeper every open is built as ONE transaction (open + fund: its policy lets liquidity only into a position
// opened in the same transaction, and has no expand_position); a shape that doesn't fit is refused with the reason,
// never split. So a hosted open is never half-done.
import { Keypair, PublicKey, Message } from "@solana/web3.js";
import { proGuard, checkProBatch } from "./dlmmproguard.mjs";
import { wireFromMessage, signBytes } from "./sniperrun.mjs";
import { gasFloor } from "./dust.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WSOL = "So11111111111111111111111111111111111111112";
const num = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const req = (r) => (r && typeof r === "object" && typeof r.id === "string" && r.id.trim() ? r : null);
// a half-done open's mark ({ landed, of, ranges }: transactions landed, of how many, ranges asked) and its one log line
const halfMark = (v) => (v && [v.landed, v.of, v.ranges].every(Number.isInteger) && v.of > 1 ? { landed: v.landed, of: v.of, ranges: v.ranges } : null);
export const halfDoneLine = ({ landed, of }) => `DLMM Pro: the open stopped after ${landed} of ${of} transactions; the position holds what landed and the rest stayed in the wallet. `
  + "Nothing is moved by itself: to bring it back, ask for a close (dlmmPro.close with a new id); then you can open again with a new id.";

/** settings → the DLMM Pro options. Off unless dlmmPro.enabled === true. */
export function dlmmProKeeperOpts(cfg) {
  const d = cfg?.dlmmPro && typeof cfg.dlmmPro === "object" && !Array.isArray(cfg.dlmmPro) ? cfg.dlmmPro : null;
  if (!d || d.enabled !== true) return { on: false };
  const no = (why) => ({ on: false, refused: why });
  if (cfg.hosted && cfg.hosted.dlmmPro !== true) return no("this hosted keeper wallet was made without DLMM Pro rules: it needs a new keeper wallet made with DLMM Pro");
  if (typeof cfg.rpc !== "string" || !/^https?:\/\/\S+$/.test(cfg.rpc)) return no('needs "rpc" in settings (a Solana RPC URL)');
  if (typeof d.pool !== "string" || !B58.test(d.pool)) return no("needs dlmmPro.pool: the DLMM Pro pool's address");
  if (cfg.hosted && d.pool !== cfg.hosted.proPool) return no("dlmmPro.pool isn't the DLMM Pro pool this hosted keeper wallet was made for");
  if (cfg.sniper?.enabled === true) return no("the Sniper is on: both would spend the same wallet SOL and coin");
  const open = req(d.open), close = req(d.close);
  return {
    on: true, pool: d.pool,
    open: open ? { id: open.id.trim().slice(0, 80), sol: num(open.sol, 0, 0, 1e6), coin: num(open.coin, 0, 0, 1e15) } : null,
    close: close ? { id: close.id.trim().slice(0, 80) } : null,
    reserveSol: Math.max(num(d.reserveSol, 0.05, 0.02, 100), gasFloor(cfg)), // never put in: the keeper's gas floor (fees and rent) at least
    slippageBps: Math.round(num(d.slippageBps, 100, 10, 500)),
    maxRanges: Math.round(num(d.maxRanges, 20, 1, 45)),
    binStepBps: Math.round(num(d.binStepBps, 100, 1, 500)), // the bin width the Morph shape is drawn in
    ...(cfg.hosted ? { oneTx: true } : {}), // hosted: open + fund in one transaction, or refuse
  };
}

export function describeDlmmPro(o) {
  if (o?.refused) return `DLMM Pro: off (${o.refused}).`;
  return `DLMM Pro: on for pool ${o.pool}. It opens or closes a position only when you ask (dlmmPro.open / dlmmPro.close, once per id), and never re-morphs it by itself.`;
}

/** The keeper's shape legs ({ fromOffset, toOffset, xValueShare, yValueShare }) → value per bin, from the lowest offset. */
export function weightsFromLegs(legs) {
  const ok = Array.isArray(legs) && legs.length && legs.every((l) => Number.isInteger(l?.fromOffset) && Number.isInteger(l?.toOffset) && l.toOffset >= l.fromOffset);
  if (!ok) return null;
  const lo = Math.min(...legs.map((l) => l.fromOffset)), hi = Math.max(...legs.map((l) => l.toOffset));
  if (hi - lo + 1 > 2000) return null;
  const w = new Array(hi - lo + 1).fill(0);
  for (const l of legs) {
    const v = Math.max(0, Number(l.xValueShare) || 0) + Math.max(0, Number(l.yValueShare) || 0), n = l.toOffset - l.fromOffset + 1;
    for (let b = l.fromOffset; b <= l.toOffset; b++) w[b - lo] += v / n;
  }
  return w.some((x) => x > 0) ? { weights: w, firstOffset: lo } : null;
}

/** UI amount → base units, floored (never more than asked). */
export function floorBase(amount, decimals) {
  if (!(amount >= 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 12) throw new Error("bad amount or decimals");
  const v = Math.floor(amount * 10 ** decimals);
  if (!Number.isSafeInteger(v)) throw new Error("amount too large");
  return BigInt(v * 10 ** -decimals > amount ? v - 1 : v);
}

/**
 * One DLMM Pro round. Returns { sent }.
 *   lib     { sdk, proClient(conn), loadProPool, readPosition, buildOpenPosition, buildClosePosition, compileShape }
 *   conn    the keeper's own Connection; wallet(mintX, programX) → { sol, coin, decimals } (reads only)
 *   signMsg optional (message bytes) → this wallet's signature (a hosted keeper signs through Turnkey); default signer
 *   legs    the keeper's current shape legs (for an open)
 */
export async function dlmmProRound({ o, me, coin, lib, conn, wallet, signer, signMsg = async (bytes) => signBytes(signer, bytes), send, get, put, say, legs, now = Date.now(), maxPrioritySol, newKeypair = () => Keypair.generate() }) {
  if (!o?.on) return { sent: 0 };
  const st0 = get().dlmmPro && typeof get().dlmmPro === "object" ? get().dlmmPro : {};
  let st = { done: Array.isArray(st0.done) ? st0.done.filter((x) => typeof x === "string").slice(-50) : [], nftMint: B58.test(st0.nftMint || "") ? st0.nftMint : null,
    tries: st0.tries && typeof st0.tries === "object" ? st0.tries : {}, last: st0.last || null, pool: o.pool, openedAt: Number(st0.openedAt) || 0,
    ...(halfMark(st0.partial) ? { partial: halfMark(st0.partial) } : {}) };
  const save = (patch = {}) => { st = { ...st, ...patch }; if (!halfMark(st.partial)) delete st.partial; put({ dlmmPro: st }); };
  const finish = (id, line) => { if (line) say(line); save({ done: [...st.done, id].slice(-50) }); };
  const client = lib.proClient(conn);
  const p = await lib.loadProPool(client, new PublicKey(o.pool));
  if (p.tokenXMint.toBase58() !== coin || p.tokenYMint.toBase58() !== WSOL) throw new Error("DLMM Pro: the pool must be this coin (token X) against SOL (token Y)");
  const pool = { address: o.pool, tokenXMint: coin, tokenYMint: WSOL, tokenXProgram: lib.sdk.getTokenProgram(p.tokenXFlag).toBase58(), tokenYProgram: lib.sdk.getTokenProgram(p.tokenYFlag).toBase58() };
  const check = proGuard(lib.sdk);
  // the position, if any: read only
  let gone = false;
  if (st.nftMint) {
    const posKey = lib.sdk.derivePosition(new PublicKey(st.nftMint));
    gone = !(await conn.getAccountInfo(posKey, "confirmed"));
    if (gone && now - st.openedAt > 10 * 60_000 && !(o.close && !st.done.includes(o.close.id))) {
      say("DLMM Pro: the position on record isn't on chain (closed elsewhere, or its open never landed); it is let go.");
      save({ nftMint: null, last: null, partial: null });
    }
    if (!gone) {
      const r = await lib.readPosition({ client, nftMint: new PublicKey(st.nftMint) });
      if (r.pool.toBase58() !== o.pool) throw new Error("DLMM Pro: the position isn't in the pool in settings");
      const live = r.slots.filter((s) => s.liquidity !== "0");
      const lo = Math.min(...live.map((s) => s.tickLowerId)), hi = Math.max(...live.map((s) => s.tickUpperId));
      const inRange = live.length > 0 && r.currentTick >= lo && r.currentTick < hi;
      const last = { at: now, currentTick: r.currentTick, slots: r.slots.length, live: live.length, inRange };
      if (st.last?.inRange !== undefined && st.last.inRange !== inRange) say(inRange ? "DLMM Pro: price is back inside the position's range." : "DLMM Pro: price has left the position's range. It is not moved by itself: to re-centre it, ask for a close and then an open (new ids).");
      save({ last });
      // a half-done open left marked (the keeper restarted while sending it): said once, then unmarked. At least its
      // first transaction landed (the position is there); all of it, if every range is there and funded.
      if (st.partial) {
        const whole = r.slots.length === st.partial.ranges && live.length === st.partial.ranges;
        say(whole ? "DLMM Pro: position open." : halfDoneLine({ landed: Math.max(1, st.partial.landed), of: st.partial.of }));
        save({ partial: null });
      }
    }
  }
  const signSend = async (bytes, extra) => {
    const sigs = new Map([[me, await signMsg(bytes)]]);
    const msg = Message.from(Buffer.from(bytes));
    const needs = msg.accountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58());
    for (const kp of extra) if (needs.includes(kp.publicKey.toBase58())) sigs.set(kp.publicKey.toBase58(), signBytes(kp, bytes));
    return send(wireFromMessage(bytes, sigs));
  };
  let sent = 0;
  // ---- close (asked for) ----
  if (o.close && !st.done.includes(o.close.id)) {
    const id = o.close.id;
    if (!st.nftMint) { finish(id, `DLMM Pro: close "${id}": this keeper has no DLMM Pro position.`); return { sent }; }
    if (gone) { save({ nftMint: null, partial: null }); finish(id, `DLMM Pro: close "${id}": the position is already closed.`); return { sent }; }
    const tries = (Number(st.tries[id]) || 0) + 1;
    save({ tries: { ...st.tries, [id]: tries } });
    const r = await lib.buildClosePosition({ client, nftMint: new PublicKey(st.nftMint), owner: new PublicKey(me) });
    const batch = checkProBatch(check, r.txs.map((t) => t.tx), { kind: "close", nftMint: st.nftMint }, { me, pool, maxPrioritySol });
    if (batch.why) { if (tries >= 3) finish(id, `DLMM Pro: close "${id}" given up after 3 tries.`); throw new Error(`DLMM Pro: refusing to sign a close (${batch.why})`); }
    const checked = batch.list;
    say(`DLMM Pro: closing the position back to the wallet (${r.txs.length} transaction${r.txs.length > 1 ? "s" : ""})...`);
    try {
      for (const [i, c] of checked.entries()) { const sig = await signSend(c.bytes, []); sent++; say(`  ${r.txs[i].labels.join(", ")}  https://solscan.io/tx/${sig}`); }
    } catch (e) {
      if (tries >= 3) finish(id, `DLMM Pro: close "${id}" stopped 3 times; given up. What was withdrawn is in the wallet; the rest is still in the position.`);
      throw new Error(`DLMM Pro: the close stopped (${String(e?.message || e)}); what was withdrawn is in the wallet. It is tried again next round.`);
    }
    save({ nftMint: null, last: null, partial: null });
    finish(id, "DLMM Pro: position closed; everything is back in the wallet.");
    return { sent };
  }
  // ---- open (asked for) ----
  if (o.open && !st.done.includes(o.open.id)) {
    const id = o.open.id;
    if (st.nftMint && !gone) {
      if (!(o.close && !st.done.includes(o.close.id))) finish(id, `DLMM Pro: open "${id}": this keeper already has a DLMM Pro position; ask for a close first.`);
      return { sent };
    }
    if (st.nftMint) { say(`DLMM Pro: open "${id}" waits: the last open isn't on chain yet (it is let go 10 minutes after it was sent).`); return { sent }; }
    const w = await wallet(p.tokenXMint, new PublicKey(pool.tokenXProgram));
    if (!(Number.isFinite(w?.sol) && Number.isFinite(w?.coin) && Number.isInteger(w?.decimals))) throw new Error("DLMM Pro: couldn't read the wallet");
    const sol = Math.max(0, Math.min(o.open.sol, w.sol - o.reserveSol)), coinIn = Math.max(0, Math.min(o.open.coin, w.coin));
    const shape = weightsFromLegs(legs);
    if (!shape) { say("DLMM Pro: no shape yet; the open waits for the next round."); return { sent }; }
    let { weights } = shape;
    const off = (i) => shape.firstOffset + i;
    // one side only when only one token goes in
    let oneSided = "auto";
    if (!(coinIn > 0)) { weights = weights.map((v, i) => (off(i) < 0 ? v : 0)); oneSided = "y"; }
    if (!(sol > 0)) { weights = weights.map((v, i) => (off(i) > 0 ? v : 0)); oneSided = "x"; }
    if (!(sol > 0 || coinIn > 0) || !weights.some((v) => v > 0)) { finish(id, `DLMM Pro: open "${id}": nothing to put in (wallet ${w.sol.toFixed(4)} SOL, keeping ${o.reserveSol} SOL back).`); return { sent }; }
    finish(id); // an open is never tried twice on its own: a second try could make a second position
    const amountY = floorBase(sol, 9), amountX = floorBase(coinIn, w.decimals);
    const nft = newKeypair();
    let compiled, r;
    try {
      compiled = lib.compileShape({ weights, binStepBps: o.binStepBps, tickSpacing: p.tickSpacing, currentTick: p.tickCurrentId, firstOffset: shape.firstOffset, maxRanges: o.maxRanges, oneSided });
      r = await lib.buildOpenPosition({ client, pool: new PublicKey(o.pool), owner: new PublicKey(me), nftMint: nft.publicKey, compiled, amountX: amountX.toString(), amountY: amountY.toString(), slippageBps: o.slippageBps, ...(o.oneTx ? { oneTx: true } : {}) });
    } catch (e) { throw new Error(`DLMM Pro: open "${id}" couldn't be built (${String(e?.message || e)}); nothing sent. Ask again with a new id.`); }
    // a hosted keeper's open is one transaction or nothing (its policy refuses liquidity into a position opened earlier)
    if (o.oneTx && r.txs.length !== 1) throw new Error(`DLMM Pro: open "${id}" refused: a hosted keeper can only open a position that fits in one transaction; nothing sent.`);
    const batch = checkProBatch(check, r.txs.map((t) => t.tx), { kind: "open", nftMint: nft.publicKey, maxWrapLamports: amountY, maxCoin: amountX, ...(o.oneTx ? { oneTx: true } : {}) }, { me, pool, maxPrioritySol });
    if (batch.why) throw new Error(`DLMM Pro: refusing to sign an open (${batch.why}); nothing sent. Ask again with a new id.`);
    const checked = batch.list;
    // several transactions: marked half-done until the last has landed (for the log only; see the top)
    const many = checked.length > 1, mark = (landed) => ({ partial: many ? { landed, of: checked.length, ranges: compiled.ranges.length } : null });
    save({ nftMint: nft.publicKey.toBase58(), last: null, openedAt: now, ...mark(0) });
    say(`DLMM Pro: opening a position with ${sol.toFixed(4)} SOL + ${Math.round(coinIn).toLocaleString()} coin in ${compiled.ranges.length} ranges (${r.txs.length} transaction${r.txs.length > 1 ? "s" : ""})...`);
    let landed = 0;
    try {
      for (const [i, c] of checked.entries()) {
        const sig = await signSend(c.bytes, [nft]); sent++; landed++; if (many) save(mark(landed));
        say(`  ${r.txs[i].labels.join(", ")}  https://solscan.io/tx/${sig}`);
      }
    } catch (e) {
      // the position stays on record either way (a send that timed out may still have landed); a position that
      // never appears is let go after 10 minutes (above). Half-done: said here, once, and unmarked; if the first one
      // didn't confirm, the mark stays so it is said once if that position shows up after all.
      if (landed) { save({ partial: null }); throw new Error(`${halfDoneLine({ landed, of: checked.length })} (${String(e?.message || e)})`); }
      throw new Error(`DLMM Pro: the open's first transaction didn't confirm (${String(e?.message || e)}). If it didn't land, nothing moved; the keeper checks and lets it go after 10 minutes, then you can ask again with a new id.`);
    }
    if (many) save({ partial: null });
    say("DLMM Pro: position open.");
  }
  return { sent };
}

/** report.dlmmPro */
export function dlmmProReport(st, o) {
  if (!o?.on) return null;
  return { pool: o.pool, nftMint: st?.nftMint || null, inRange: st?.last?.inRange ?? null, ranges: st?.last?.slots ?? null, at: st?.last?.at ?? null };
}
