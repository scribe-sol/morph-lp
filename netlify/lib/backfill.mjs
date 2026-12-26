// Deposit backfill: what users really put into their Morph positions, and what came back out, read from the chain.
// Keeper reports only started carrying the deposit at its own price (armor.truth.baseSol / depositedSol) recently, and
// a Truth Card that started after the first deposit never saw it. This module rebuilds each verified keeper's deposit
// history from Solana transactions, once, and then keeps it current with only the new transactions.
//
// Who is scanned: the verified keepers of /api/project-stats (same rule: a registered coin <pool>:<owner> or a hosted
// keeper, and for users' keepers the on-chain position check; the project's own wallets always, reported apart).
// One ledger per "<pool>:<keeper wallet>" (the stats' row key), covering the report's pool and its 2% pool together,
// because Fee Ladder moves between the two are the keeper's own moves, not deposits.
//
// What is read: getSignaturesForAddress(keeper wallet), newest first, paged across runs, then getTransaction for each
// signature that didn't fail (batched JSON-RPC). From each transaction only what matters is kept (a compact record):
//   - Meteora DLMM events (emitted by self-CPI, or "Program data:" logs on older pools): AddLiquidity, RemoveLiquidity,
//     ClaimFee / ClaimFee2, Rebalancing, for the keeper wallet (from / owner) in any pool; amounts and the active bin
//   - the keeper wallet's SOL change (lamports + wrapped SOL) and its change in the pool's coin
//   - for hosted keepers, the owner wallet's SOL and coin change, and who signed
//   - whether a pump.fun / PumpSwap / LaunchLab creator-fee claim ran in it
// Records are stored per key in the "deposits" store (with the scan cursor), so the ledger can be recomputed from them
// at any time; one "summary:v1" blob holds every key's ledger for /api/project-stats (one read).
// Each summary entry also carries what came out of the positions, read from the same events: feesClaimedSol (LP fees
// claimed, valued at each claim's price; SOL part exact; per UTC day in feesClaimedDays), removedSol (liquidity
// removed, at each removal's price) and outflowSol (what left for outside wallets: the "returned" side below; for a
// self-run keeper its coin at the price it came out at when that is more than the latest price, as outSol counts it). The
// Arena and the stats check a self-run keeper's self-reported feesSol / outSol against them (netlify/lib/projectstats.mjs
// flowReview).
//
// The ledger (what counts as a user deposit), honestly:
//   HOSTED keeper (the keeper wallet is a dedicated Turnkey wallet; the owner is the user's wallet):
//     deposit  = SOL / coin arriving in the keeper wallet in a transaction the OWNER signed with no DLMM event in it
//                (the site's deposit transaction, or any plain SOL transfer the owner sends). Exact amounts. A coin-only
//                transfer straight to the keeper's existing token account doesn't name the keeper wallet, so it isn't in
//                its history and isn't counted (a floor); the site's deposit names it (it creates the account if needed).
//     other    = SOL / coin arriving from anyone else (an exchange, another wallet): kept apart as otherInflow, not
//                counted as the user's deposit (it could be anyone's). This is a floor for the user's deposit.
//     returned = SOL / coin arriving in the OWNER wallet in a transaction the keeper wallet signed: the Guardian's
//                withdraw (everything back) and the fee split's owner share. Exact amounts.
//     Everything inside the keeper wallet (re-morphs, compounding, creator fees, Fee Ladder moves, dust) never counts.
//   SELF-RUN keeper (the keeper wallet is the user's own wallet, holding other money too):
//     The wallet's positions in the pool pair plus a "buffer" of pool money in the wallet. Removing liquidity, claiming
//     LP fees and claiming creator fees put money in the buffer; adding liquidity takes it from the buffer first (same
//     token, then the other token at the add's own price, which covers the swap older keepers made to rebalance; current
//     keepers never swap, so this can also let leftover SOL stand in for a market-maker coin top-up: net is unchanged), and only
//     what the buffer can't cover came from outside: that is the deposit, valued at the add's active-bin price.
//     returned = the buffer at the end: taken out of the positions (principal and LP fees) and not put back, its coin
//                valued at the latest pool price the scan saw. Creator fees left over aren't counted (they never came out
//                of a position). Coin that later left the wallet another way (a Last Stand burn, a sale) still counts here.
//     Limits: money taken out and later put back in counts once, as a buffer draw (gross deposits and returns are then
//     both floors; deposited − returned stays right). Liquidity moved to or from a pool outside the pair (another pool
//     of the same coin) looks like a return / deposit. A Guardian pull into a self-run wallet doesn't name the wallet,
//     so it isn't in its history: putting that money back in counts as a new deposit. Coin bought outside a re-morph
//     and added is a deposit (it came from outside), as it should be. History older than 2 days before the coin's first
//     Morph build (registry "first") isn't scanned.
//   Both: coin is valued in SOL at the price of the pool's active bin in the same transaction (deposit / return), or
//   for hosted transfers at the nearest DLMM event of that keeper; with no price at all it's left out of valueSol and
//   counted in priceMissing. Amounts under minSol (0.001 SOL) are dust and ignored.
//
// Budgets: every run is bounded by deadlineMs from the function's start (Netlify kills a scheduled function at 30s),
// maxTx transactions per run, and per-request timeouts. A key whose scan is unfinished keeps its cursor (the last
// signature it got through) and the next run carries on from there; a finished key only reads signatures newer than
// the newest it has seen. A transaction the RPC can't return is retried on the next runs, skipped after 3 misses.
import bs58 from "bs58";
import { rowsFrom, PROJECT } from "./projectstats.mjs";

export const DEPOSITS_STORE = "deposits";
export const SUMMARY_KEY = "summary:v1";
export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", LAUNCHLAB = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MIN = 60_000, DAY = 1440 * MIN;
const FEE_DAYS = 400; // claimed fees per UTC day: at most this many days kept per keeper in the summary
// deadlineMs + one requestTimeoutMs + the saves stay well inside a scheduled function's 30 seconds. refreshMs: a finished
// key is looked at for new transactions at most this often (one getSignaturesForAddress when nothing happened).
export const BACKFILL_DEFAULTS = { deadlineMs: 18_000, maxTx: 800, sigPage: 200, batch: 25, requestTimeoutMs: 6_000, floorMarginMs: 2 * DAY, minSol: 0.001, lockMs: 2 * MIN, maxMisses: 3, refreshMs: 30 * MIN };

// anchor's emit_cpi tag (the first 8 bytes of a self-CPI event instruction), then the event's own discriminator
const EVENT_TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const EV = {
  add: Buffer.from([31, 94, 125, 90, 227, 52, 61, 186]),
  remove: Buffer.from([116, 244, 97, 232, 103, 31, 152, 58]),
  claim: Buffer.from([75, 122, 154, 48, 140, 74, 123, 163]),
  claim2: Buffer.from([232, 171, 242, 97, 58, 77, 35, 45]),
  rebalance: Buffer.from([0, 109, 117, 179, 61, 91, 199, 200]),
};
// creator-fee claims: pump.fun collect_creator_fee (+v2), distribute_creator_fees (+v2), PumpSwap collect_coin_creator_fee,
// LaunchLab claim_creator_fee
const CF = new Map([
  [PUMP, [[20, 22, 86, 123, 198, 28, 219, 132], [207, 17, 138, 242, 4, 34, 19, 56], [165, 114, 103, 0, 121, 206, 247, 81], [255, 203, 19, 79, 244, 68, 8, 159]]],
  [PUMP_AMM, [[160, 57, 89, 42, 181, 139, 43, 66]]],
  [LAUNCHLAB, [[26, 97, 138, 203, 132, 171, 141, 252]]],
].map(([p, ds]) => [p, ds.map((d) => Buffer.from(d))]));

const pk = (b, o) => bs58.encode(b.subarray(o, o + 32));
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const r9 = (x) => Math.round(x * 1e9) / 1e9;
const num = (x) => (x == null || x === "" ? null : Number.isFinite(Number(x)) ? Number(x) : null);

/** One DLMM event body (after its discriminator) → [type, lbPair, who, x, y, bin, position] rows (a rebalance gives up to three). */
export function parseDlmmEvent(disc, body) {
  try {
    if (disc.equals(EV.add) || disc.equals(EV.remove)) {
      if (body.length < 116) return [];
      return [[disc.equals(EV.add) ? "a" : "r", pk(body, 0), pk(body, 32), u64(body, 96), u64(body, 104), body.readInt32LE(112), pk(body, 64)]];
    }
    if (disc.equals(EV.claim) || disc.equals(EV.claim2)) {
      if (body.length < 112) return [];
      return [["c", pk(body, 0), pk(body, 64), u64(body, 96), u64(body, 104), disc.equals(EV.claim2) && body.length >= 116 ? body.readInt32LE(112) : null, pk(body, 32)]];
    }
    if (disc.equals(EV.rebalance)) {
      if (body.length < 148) return [];
      const lp = pk(body, 0), who = pk(body, 64), pos = pk(body, 32), bin = body.readInt32LE(96);
      const xw = u64(body, 100), xa = u64(body, 108), yw = u64(body, 116), ya = u64(body, 124), xf = u64(body, 132), yf = u64(body, 140);
      return [["r", lp, who, xw, yw, bin, pos], ["c", lp, who, xf, yf, bin, pos], ["a", lp, who, xa, ya, bin, pos]].filter((e) => e[3] > 0 || e[4] > 0);
    }
  } catch { /* malformed: nothing */ }
  return [];
}

/** All account keys of a JSON-encoded transaction (static keys, then loaded writable, then loaded readonly). */
function keysOf(tx) {
  const m = tx?.transaction?.message || {};
  const st = (m.accountKeys || []).map((k) => (typeof k === "string" ? k : k?.pubkey));
  const la = tx?.meta?.loadedAddresses || {};
  return [...st, ...(la.writable || []), ...(la.readonly || [])];
}

/** The DLMM events in a transaction: self-CPI event instructions first; "Program data:" logs only when there are none. */
export function dlmmEvents(tx) {
  const keys = keysOf(tx), out = [];
  for (const g of tx?.meta?.innerInstructions || []) for (const ix of g.instructions || []) {
    if (keys[ix.programIdIndex] !== DLMM_PROGRAM || typeof ix.data !== "string") continue;
    let d; try { d = Buffer.from(bs58.decode(ix.data)); } catch { continue; }
    if (d.length < 16 || !d.subarray(0, 8).equals(EVENT_TAG)) continue;
    out.push(...parseDlmmEvent(d.subarray(8, 16), d.subarray(16)));
  }
  if (out.length) return out;
  const stack = [];
  for (const l of tx?.meta?.logMessages || []) {
    let m;
    if ((m = /^Program (\S+) invoke \[\d+\]$/.exec(l))) stack.push(m[1]);
    else if (/^Program (\S+) (success|failed)/.test(l)) stack.pop();
    else if ((m = /^Program data: (\S+)$/.exec(l)) && stack[stack.length - 1] === DLMM_PROGRAM) {
      const d = Buffer.from(m[1], "base64");
      if (d.length >= 8) out.push(...parseDlmmEvent(d.subarray(0, 8), d.subarray(8)));
    }
  }
  return out;
}

function hasCreatorFeeClaim(tx) {
  const keys = keysOf(tx), m = tx?.transaction?.message || {};
  const ixs = [...(m.instructions || []), ...(tx?.meta?.innerInstructions || []).flatMap((g) => g.instructions || [])];
  for (const ix of ixs) {
    const ds = CF.get(keys[ix.programIdIndex]); if (!ds || typeof ix.data !== "string") continue;
    let d; try { d = Buffer.from(bs58.decode(ix.data)); } catch { continue; }
    if (d.length >= 8 && ds.some((x) => d.subarray(0, 8).equals(x))) return true;
  }
  return false;
}

/** SOL (lamports + wrapped SOL) and token changes of `who` in a transaction, in whole units. tokens: only `mints`. */
function deltas(tx, who, mints) {
  const keys = keysOf(tx), meta = tx.meta || {};
  let sol = 0;
  const i = keys.indexOf(who);
  if (i >= 0) sol += ((meta.postBalances?.[i] ?? 0) - (meta.preBalances?.[i] ?? 0)) / 1e9;
  const tok = {};
  const add = (b, sign) => {
    if (!b || b.owner !== who) return;
    const a = Number(b.uiTokenAmount?.amount ?? 0) / 10 ** Number(b.uiTokenAmount?.decimals ?? 0);
    if (!Number.isFinite(a)) return;
    if (b.mint === SOL_MINT) sol += sign * a;
    else if (mints.has(b.mint)) tok[b.mint] = (tok[b.mint] || 0) + sign * a;
  };
  for (const b of meta.postTokenBalances || []) add(b, 1);
  for (const b of meta.preTokenBalances || []) add(b, -1);
  for (const k of Object.keys(tok)) { tok[k] = r9(tok[k]); if (!tok[k]) delete tok[k]; }
  return { sol: r9(sol), tok };
}

/**
 * The compact record kept for one transaction, or null if it doesn't matter to this keeper.
 * ctx: { wallet (keeper wallet), owner (the user's wallet; = wallet when self-run), mints: Set of the pair's mints, minSol }
 */
export function txRecord(tx, sig, ctx) {
  if (!tx || tx.meta?.err) return null;
  const { wallet, owner } = ctx, mints = ctx.mints instanceof Set ? ctx.mints : new Set(ctx.mints || []);
  const keys = keysOf(tx), nSig = Number(tx.transaction?.message?.header?.numRequiredSignatures) || 1;
  const signers = new Set(keys.slice(0, nSig));
  const ev = dlmmEvents(tx).filter((e) => e[2] === wallet).map(([t, lp, , x, y, bin]) => [t, lp, x, y, bin]);
  const cf = hasCreatorFeeClaim(tx);
  const w = deltas(tx, wallet, mints);
  const rec = { g: sig, s: Number(tx.slot) || 0, t: Number(tx.blockTime) || 0, ws: signers.has(wallet) ? 1 : 0, fp: keys[0] === wallet ? 1 : 0, fee: (Number(tx.meta?.fee) || 0) / 1e9, dS: w.sol, dT: w.tok, ev, cf: cf ? 1 : 0 };
  let relevant = ev.length > 0 || cf;
  if (owner && owner !== wallet) {
    const o = deltas(tx, owner, mints);
    Object.assign(rec, { os: signers.has(owner) ? 1 : 0, oS: o.sol, oT: o.tok });
    const gain = (d) => d.sol >= ctx.minSol || Object.values(d.tok).some((v) => v > 0);
    // into the keeper wallet from outside (not by the keeper itself), or back to the owner by the keeper
    if (!ev.length && !rec.ws && gain(w)) relevant = true;
    if (rec.ws && !rec.os && gain(o)) relevant = true;
  }
  return relevant ? rec : null;
}

// ---------- the ledger (pure) ----------

/** SOL per coin at a DLMM bin. meta: { x, y, decX, decY, binStep } (x / y mints). */
export function binPriceSol(meta, bin) {
  if (!meta || bin == null || !(meta.binStep > 0)) return null;
  const pYperX = Math.pow(1 + meta.binStep / 10_000, bin) * 10 ** (meta.decX - meta.decY);
  if (!(pYperX > 0) || !Number.isFinite(pYperX)) return null;
  return meta.y === SOL_MINT ? pYperX : meta.x === SOL_MINT ? 1 / pYperX : null;
}

/**
 * The ledger of one key from its records.
 *   pools  the pool addresses this keeper's pair covers (report pool + 2% pool)
 *   meta   { [pool]: { x, y, decX, decY, binStep } }
 *   hosted true: transfers owner ↔ keeper wallet; false: the buffer rule (see the header)
 * Returns { method, deposited, returned, otherInflow, net, buffer, counts, priceMissing, firstAt, lastAt, feesClaimed,
 * feesClaimedDays, feesClaimedUndatedSol, removed, flowPriceMissing, outflowSol } or { error }.
 */
export function ledger(records, { pools = [], meta = {}, hosted = false, minSol = BACKFILL_DEFAULTS.minSol } = {}) {
  const P = new Set(pools.filter((p) => meta[p]));
  if (!P.size) return { error: "noPoolMeta" };
  const m0 = meta[[...P][0]];
  if (m0.x !== SOL_MINT && m0.y !== SOL_MINT) return { error: "notSolPair" };
  const coinMint = m0.x === SOL_MINT ? m0.y : m0.x;
  for (const p of P) { const m = meta[p]; if ([m.x, m.y].sort().join() !== [m0.x, m0.y].sort().join()) P.delete(p); } // same pair only
  const recs = (records || []).filter(Boolean).slice().sort((a, b) => a.s - b.s || (a.k || 0) - (b.k || 0) || (b.i || 0) - (a.i || 0));
  // each event in SOL / coin with its price
  const legs = (e) => {
    const m = meta[e[1]]; const solIsX = m.x === SOL_MINT;
    const x = e[2] / 10 ** m.decX, y = e[3] / 10 ** m.decY;
    return { sol: solIsX ? x : y, coin: solIsX ? y : x, price: binPriceSol(m, e[4]) };
  };
  const evOf = (r) => (r.ev || []).filter((e) => P.has(e[1]));
  const prices = []; // [slot, price] from every event, for valuing hosted transfers
  for (const r of recs) for (const e of evOf(r)) { const p = legs(e).price; if (p > 0) prices.push([r.s, p]); }
  const priceNear = (slot) => {
    let best = null, bd = Infinity;
    for (const [s, p] of prices) { const d = s >= slot ? s - slot : (slot - s) * 1.01; if (d < bd) { bd = d; best = p; } } // ties: the next one wins
    return best;
  };
  const dep = { sol: 0, coin: 0, valueSol: 0 }, ret = { sol: 0, coin: 0, valueSol: 0 }, other = { sol: 0, coin: 0, valueSol: 0 };
  // what came out of the positions, gross (both methods): LP fees claimed (ClaimFee / ClaimFee2, and a rebalance's fee
  // part) and liquidity removed, each valued at its own transaction's price (the event's bin; a ClaimFee without a bin:
  // the nearest event of this keeper). The SOL part is exact. Claims are also kept per UTC day (block time), so the
  // Arena can count only the claims since a Truth Card started; a claim without a block time counts for every day.
  const fees = { sol: 0, coin: 0, valueSol: 0 }, rem = { sol: 0, coin: 0, valueSol: 0 }, feeDays = {};
  let feesUndated = 0, flowPriceMissing = 0, outAtTime = 0;
  for (const r of recs) for (const e of evOf(r)) {
    if (e[0] !== "c" && e[0] !== "r") continue;
    const g = legs(e), p = g.price > 0 ? g.price : g.coin > 0 ? priceNear(r.s) : null;
    if (g.coin > 0 && !(p > 0)) flowPriceMissing++;
    const v = g.sol + (p > 0 ? g.coin * p : 0);
    const into = e[0] === "c" ? fees : rem;
    into.sol += g.sol; into.coin += g.coin; into.valueSol += v;
    if (e[0] === "c" && v > 0) { if (r.t > 0) { const d = new Date(r.t * 1000).toISOString().slice(0, 10); feeDays[d] = (feeDays[d] || 0) + v; } else feesUndated += v; }
  }
  // bounded: the newest FEE_DAYS days are kept; older ones are folded into "undated" (counted for every card: the lenient side)
  const dayKeys = Object.keys(feeDays).sort();
  for (const d of dayKeys.slice(0, Math.max(0, dayKeys.length - FEE_DAYS))) { feesUndated += feeDays[d]; delete feeDays[d]; }
  for (const d of Object.keys(feeDays)) feeDays[d] = r9(feeDays[d]);
  const counts = { txs: recs.length, adds: 0, removes: 0, claims: 0, deposits: 0, withdrawals: 0, creatorFeeTxs: 0, internalAdds: 0 };
  let priceMissing = 0, firstAt = null, lastAt = null, lastPrice = null;
  const val = (sol, coin, price) => { if (coin > 0 && !(price > 0)) { priceMissing++; return sol; } return sol + coin * (price || 0); };
  const book = (into, sol, coin, price, t) => { into.sol += sol; into.coin += coin; into.valueSol += val(sol, coin, price); if (into === dep) { firstAt ??= t; lastAt = t; } };

  if (hosted) {
    for (const r of recs) {
      const ev = evOf(r);
      for (const e of ev) { counts[e[0] === "a" ? "adds" : e[0] === "r" ? "removes" : "claims"]++; }
      const inSol = Math.max(0, r.dS || 0), inCoin = Math.max(0, r.dT?.[coinMint] || 0);
      if (!ev.length && !r.ws && (inSol >= minSol || inCoin > 0)) {
        const sol = inSol >= minSol ? inSol : 0, price = inCoin > 0 ? priceNear(r.s) : null;
        // a creator-fee claim the owner cranked isn't the owner's money going in
        if (r.os && !r.cf) { book(dep, sol, inCoin, price, r.t); counts.deposits++; } else book(other, sol, inCoin, price, r.t);
      }
      const oSol = Math.max(0, r.oS || 0), oCoin = Math.max(0, r.oT?.[coinMint] || 0);
      if (r.ws && !r.os && (oSol >= minSol || oCoin > 0)) { book(ret, oSol >= minSol ? oSol : 0, oCoin, oCoin > 0 ? priceNear(r.s) : null, r.t); counts.withdrawals++; }
    }
  } else {
    // buf: pool money taken out of the positions (principal and LP fees) and not put back yet. cfBuf: creator fees the
    // wallet claimed: they may pay for an add (that's not the user's deposit), but they never came out of a position,
    // so whatever is left of them isn't "returned" either.
    const buf = { sol: 0, coin: 0 };
    // bufCoinV: the buffer's coin valued at the price of the transaction each part came out in (taking coin out of the
    // buffer takes its share of this). The outflow is checked against the keeper's outSol, which it values when the money
    // comes out: a coin that fell since must not make an honest keeper's outSol look made up.
    let bufCoinV = 0;
    const takeCoin = (k) => { if (buf.coin > 0) bufCoinV *= Math.max(0, buf.coin - k) / buf.coin; buf.coin -= k; };
    let cfBuf = 0;
    for (const r of recs) {
      const ev = evOf(r).map((e) => ({ t: e[0], ...legs(e) }));
      if (!ev.length && !r.cf) continue;
      if (r.cf) {
        // what the wallet gained in this transaction beyond what its pool events explain, plus the network fee it paid
        counts.creatorFeeTxs++;
        const out = ev.filter((e) => e.t !== "a").reduce((t, e) => t + e.sol, 0), into = ev.filter((e) => e.t === "a").reduce((t, e) => t + e.sol, 0);
        cfBuf += Math.max(0, (r.dS || 0) - out + into + (r.fp ? r.fee || 0 : 0));
      }
      for (const e of ev) {
        if (e.price > 0) lastPrice = e.price;
        if (e.t !== "a") {
          counts[e.t === "r" ? "removes" : "claims"]++; buf.sol += e.sol; buf.coin += e.coin;
          const p = e.price > 0 ? e.price : e.coin > 0 ? priceNear(r.s) : null; if (p > 0) bufCoinV += e.coin * p;
          continue;
        }
        counts.adds++;
        let s = e.sol, c = e.coin;
        const us = Math.min(buf.sol, s); buf.sol -= us; s -= us;
        const uc = Math.min(buf.coin, c); takeCoin(uc); c -= uc;
        if (e.price > 0) {
          // the re-morph's rebalancing swap: one side's leftover pays for the other side's shortfall, at this add's price
          if (s > 0 && buf.coin > 0) { const k = Math.min(buf.coin, s / e.price); takeCoin(k); s -= k * e.price; }
          if (c > 0 && buf.sol > 0) { const k = Math.min(buf.sol, c * e.price); buf.sol -= k; c -= k / e.price; }
        }
        // creator fees pay for the rest (SOL, or coin bought with them)
        if (s > 0 && cfBuf > 0) { const k = Math.min(cfBuf, s); cfBuf -= k; s -= k; }
        if (c > 0 && cfBuf > 0 && e.price > 0) { const k = Math.min(cfBuf, c * e.price); cfBuf -= k; c -= k / e.price; }
        if (s < 1e-12) s = 0; if (c < 1e-12) c = 0;
        const noPrice = c > 0 && !(e.price > 0);
        if (noPrice || s + c * (e.price || 0) >= minSol) { book(dep, s, c, e.price, r.t); counts.deposits++; }
        else counts.internalAdds++;
      }
    }
    // what came out of the positions and wasn't put back: in the user's own wallet (its coin valued at the latest pool price
    // the scan saw, not at the moment it came out)
    if (buf.sol + buf.coin * (lastPrice || 0) >= minSol || (buf.coin > 0 && !(lastPrice > 0))) book(ret, buf.sol, buf.coin, lastPrice, null);
    outAtTime = buf.sol + bufCoinV >= minSol ? buf.sol + bufCoinV : 0;
  }
  const rd = (o) => ({ sol: r9(o.sol), coin: r9(o.coin), valueSol: r9(o.valueSol) });
  return { method: hosted ? "hosted" : "selfRun", coinMint, deposited: rd(dep), returned: rd(ret), otherInflow: rd(other), net: r9(dep.valueSol - ret.valueSol), counts, priceMissing, firstAt, lastAt,
    feesClaimed: rd(fees), feesClaimedDays: feeDays, feesClaimedUndatedSol: r9(feesUndated), removed: rd(rem), flowPriceMissing,
    // what left the keeper's system for outside wallets: the returned side (hosted: sent to the owner; self-run: taken
    // out of the positions and not put back, its coin at the latest price or at the price it came out at, whichever is more)
    outflowSol: r9(Math.max(ret.valueSol, outAtTime)) };
}

// ---------- who to scan ----------

/**
 * The keepers to backfill: the stats' verified rows (verified(key) → true for a users' keeper that passed the on-chain
 * check; the project's keepers always), with the pools their report covers and how far back to look.
 */
export function backfillTargets({ reports = [], coins = [], hosted = [], projectWallets = PROJECT.wallets, verified = () => false, now = Date.now(), opts = {} } = {}) {
  const o = { ...BACKFILL_DEFAULTS, ...opts };
  const { rows } = rowsFrom({ reports, coins, hosted, projectWallets, now, onchain: (k) => ({ ok: !!verified(k) }) });
  const latest = new Map();
  for (const r of reports || []) if (r && B58.test(r.pool || "") && B58.test(r.owner || "")) { const k = `${r.pool}:${r.owner}`; if (!latest.has(k) || Number(r.at) > Number(latest.get(k).at)) latest.set(k, r); }
  const firstOf = new Map();
  for (const c of coins || []) if (c && num(c.first) > 0) { const k = `${c.pool}:${c.owner}`; firstOf.set(k, Math.min(firstOf.get(k) ?? Infinity, num(c.first))); }
  return rows.map((row) => {
    const r = latest.get(row.key), wallet = row.key.slice(row.key.indexOf(":") + 1);
    const bp = r?.backstopPool;
    const first = firstOf.get(row.key);
    return { key: row.key, pool: row.pool, wallet, owner: row.hosted ? row.owner : wallet, hosted: row.hosted, scope: row.scope,
      // the project's main pool always with its known 2% pool, even when the latest report doesn't name it
      pools: [...new Set([row.pool, ...(B58.test(bp || "") && bp !== row.pool ? [bp] : []), ...(row.pool === PROJECT.mainPool ? [PROJECT.backstopPool] : [])])],
      // a hosted keeper's wallet is its own: its whole history. A self-run wallet: from just before Morph first built for it.
      floorAt: row.hosted || !(first > 0) ? null : first - o.floorMarginMs };
  });
}

// ---------- the RPC (plain JSON-RPC, so tests can pass a fake) ----------

export function makeRpc(url, { fetchFn = fetch, timeoutMs = BACKFILL_DEFAULTS.requestTimeoutMs } = {}) {
  const post = async (body) => {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ac.signal });
      if (!r.ok) throw new Error(`RPC answered ${r.status}`);
      return await r.json();
    } catch (e) { throw new Error(String(e?.name === "AbortError" ? "RPC timeout" : e?.message ?? e).replace(/https?:\/\/\S+/g, "the RPC")); } // never the URL (it holds the key)
    finally { clearTimeout(t); }
  };
  const opt = { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" };
  return {
    async signatures(address, { before, until, limit = 200 } = {}) {
      const j = await post({ jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress", params: [address, { limit, commitment: "confirmed", ...(before ? { before } : {}), ...(until ? { until } : {}) }] });
      if (j.error) throw new Error(`getSignaturesForAddress: ${j.error.message || "error"}`);
      return Array.isArray(j.result) ? j.result : [];
    },
    // one batched request; an RPC that refuses batches gets them one by one. Per signature: the transaction, null = the
    // RPC answered that it has no such transaction (a miss: retried, skipped after maxMisses), undefined = the RPC failed
    // or wasn't asked (rate limit, timeout, past the deadline: retried next run, never counted as a miss)
    async transactions(sigs, { deadline = Infinity } = {}) {
      if (!sigs.length) return [];
      const one = (x) => (!x || x.error ? undefined : x.result === null ? null : x.result ?? undefined);
      try {
        const j = await post(sigs.map((s, i) => ({ jsonrpc: "2.0", id: i, method: "getTransaction", params: [s, opt] })));
        if (Array.isArray(j)) { const by = new Map(j.map((x) => [x?.id, one(x)])); return sigs.map((_, i) => by.get(i)); }
      } catch { /* fall through */ }
      // one by one; the first that fails ends it (the rest are undefined: retried next run), so a dead or slow RPC can't
      // eat the run, and none is started past the deadline
      const out = [];
      for (const s of sigs) {
        if (Date.now() >= deadline) break;
        try { const j = await post({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [s, opt] }); const v = one(j); if (v === undefined) break; out.push(v); }
        catch { break; }
      }
      while (out.length < sigs.length) out.push(undefined);
      return out;
    },
  };
}

// ---------- one run ----------

const freshState = (t) => ({ v: 1, key: t.key, wallet: t.wallet, owner: t.owner, hosted: t.hosted, pools: t.pools, floorAt: t.floorAt, meta: {}, head: null, scan: null, scans: 0, complete: false, records: [], sigs: 0, fetched: 0, skipped: 0, miss: null });

/** Scan one key until it's done or the run's budget is spent. Mutates st. Returns { fetched, done }. */
async function stepKey(st, { rpc, deadline, budget, o }) {
  const mints = new Set(Object.values(st.meta).flatMap((m) => [m.x, m.y]));
  const ctx = { wallet: st.wallet, owner: st.owner, mints, minSol: o.minSol };
  const seen = new Set(st.records.map((r) => r.g));
  if (!st.scan) st.scan = { top: null, before: null, until: st.head || null, k: st.scans + 1, i: 0 };
  const sc = st.scan;
  let fetched = 0;
  while (Date.now() < deadline && budget.left > 0) {
    const sigs = await rpc.signatures(st.wallet, { before: sc.before, until: sc.until, limit: o.sigPage });
    if (!sc.top && sigs.length) sc.top = sigs[0].signature;
    let end = sigs.length < o.sigPage;
    const list = [];
    for (const s of sigs) { if (st.floorAt && s.blockTime && s.blockTime * 1000 < st.floorAt) { end = true; break; } list.push(s); }
    for (let i = 0; i < list.length;) {
      if (Date.now() >= deadline || budget.left <= 0) return { fetched, done: false };
      const chunk = list.slice(i, i + Math.min(o.batch, budget.left));
      const want = chunk.filter((s) => !s.err && !seen.has(s.signature));
      const txs = await rpc.transactions(want.map((s) => s.signature), { deadline });
      const got = new Map(want.map((s, j) => [s.signature, txs[j]]));
      fetched += want.length; budget.left -= want.length; st.fetched += want.length;
      for (const s of chunk) {
        if (!s.err && !seen.has(s.signature)) {
          const tx = got.get(s.signature);
          // the RPC failed (not "no such transaction"): stop here, carry on from this signature next run, no miss counted
          if (tx === undefined) return { fetched, done: false, rpcError: true };
          if (tx === null) {
            // not returned: retried next run (from this signature on), skipped after maxMisses
            if (st.miss?.sig === s.signature) st.miss.n++; else st.miss = { sig: s.signature, n: 1 };
            if (st.miss.n < o.maxMisses) return { fetched, done: false, missed: true };
            st.skipped++; st.miss = null;
          } else {
            const rec = txRecord(tx, s.signature, ctx);
            if (rec) { rec.k = sc.k; rec.i = sc.i; st.records.push(rec); seen.add(s.signature); }
          }
        }
        sc.i++; st.sigs++; sc.before = s.signature;
      }
      i += chunk.length;
    }
    if (end) { st.head = sc.top || st.head; st.scans = sc.k; st.scan = null; st.complete = true; return { fetched, done: true }; }
  }
  return { fetched, done: false };
}

/** A summary entry for /api/project-stats: the ledger and how far the scan got. No wallet addresses in it. */
function summaryEntry(st, l, now) {
  return { complete: !!st.complete, hosted: !!st.hosted, method: l.method || null, error: l.error || null,
    deposited: l.deposited || null, returned: l.returned || null, otherInflow: l.otherInflow || null, net: l.net ?? null,
    counts: l.counts || null, priceMissing: l.priceMissing || 0, firstAt: l.firstAt ?? null, lastAt: l.lastAt ?? null,
    // what came out of the positions (see ledger): the Arena and the stats check a self-run keeper's reported LP fees
    // and outSol against these. Summaries written before these fields existed simply don't have them.
    feesClaimedSol: l.feesClaimed ? l.feesClaimed.valueSol : null, feesClaimed: l.feesClaimed || null, feesClaimedDays: l.feesClaimedDays || null,
    feesClaimedUndatedSol: l.feesClaimedUndatedSol ?? null, removedSol: l.removed ? l.removed.valueSol : null, removed: l.removed || null,
    outflowSol: l.outflowSol ?? null, flowPriceMissing: l.flowPriceMissing || 0,
    sigs: st.sigs, skipped: st.skipped, updatedAt: now };
}

/**
 * One backfill run.
 *   targets       from backfillTargets()
 *   store         { get(key) → object|null, set(key, object) } (the "deposits" Blobs store; tests pass a Map wrapper)
 *   rpc           from makeRpc()
 *   loadPoolMeta  async (pool) → { x, y, decX, decY, binStep }
 * Unfinished keys go first (the least recently worked on first), then finished ones for their new transactions.
 */
export async function runBackfill({ targets = [], store, rpc, loadPoolMeta, now = Date.now(), opts = {} }) {
  const o = { ...BACKFILL_DEFAULTS, ...opts };
  const deadline = (Number.isFinite(o.startedAt) ? o.startedAt : Date.now()) + o.deadlineMs;
  const summary = (await Promise.resolve(store.get(SUMMARY_KEY)).catch(() => null)) || { v: 1, entries: {} };
  summary.entries ||= {};
  if (summary.lock && now - summary.lock < o.lockMs) return { skipped: "another run is going" };
  summary.lock = now; await store.set(SUMMARY_KEY, summary);
  const run = { targets: targets.length, worked: 0, completed: 0, fetched: 0, errors: {}, pending: 0 };
  const order = targets.slice().sort((a, b) => {
    const ea = summary.entries[a.key], eb = summary.entries[b.key];
    return (ea?.complete ? 1 : 0) - (eb?.complete ? 1 : 0) || (ea?.updatedAt || 0) - (eb?.updatedAt || 0);
  });
  const budget = { left: o.maxTx };
  for (const t of order) {
    if (Date.now() >= deadline || budget.left <= 0) { run.pending++; continue; }
    const prev = summary.entries[t.key];
    // finished and looked at recently (an entry from before the fees / outflow fields is redone on this run)
    if (prev?.complete && now - (prev.updatedAt || 0) < o.refreshMs && prev.outflowSol !== undefined) continue;
    let st;
    try {
      st = (await store.get(t.key)) || freshState(t);
      if (st.v !== 1 || st.wallet !== t.wallet) st = freshState(t);
      // a keeper that started a 2% pool later: the new pool's events were kept already (records keep every DLMM event
      // of the wallet), so only its meta is needed. A hosted keeper whose owner changed starts over.
      if (st.owner !== t.owner || st.hosted !== t.hosted) st = freshState(t);
      st.pools = t.pools; st.floorAt = t.floorAt;
      // bounded: a slow pool read can't push the run past the deadline (it's read again next run)
      for (const p of t.pools) if (!st.meta[p]) {
        const left = Math.min(o.requestTimeoutMs, deadline - Date.now()); if (left < 1000) break;
        let timer;
        const m = await Promise.race([Promise.resolve().then(() => loadPoolMeta(p)).catch(() => null), new Promise((r) => { timer = setTimeout(() => r(null), left); })]);
        clearTimeout(timer);
        if (m) st.meta[p] = m;
      }
      // records only keep coin changes for mints known at scan time: until the pair's meta is there, don't scan
      if (!t.pools.some((p) => st.meta[p])) throw new Error("noPoolMeta");
      run.worked++;
      const r = await stepKey(st, { rpc, deadline, budget, o });
      run.fetched += r.fetched;
      if (r.done) run.completed++;
    } catch (e) {
      const why = String(e?.message ?? e).replace(/(https?|wss?):\/\/\S+/g, "the RPC").slice(0, 80); // never the RPC URL
      run.errors[why] = (run.errors[why] || 0) + 1;
      if (!st) continue;
    }
    // a finished key reading its new transactions reads them newest first: until that pass is through, the published
    // ledger stays the last complete one (a half-read pass could show an add without the remove that paid for it)
    const recs = st.complete && st.scan ? st.records.filter((x) => x.k !== st.scan.k) : st.records;
    const l = ledger(recs, { pools: st.pools, meta: st.meta, hosted: st.hosted, minSol: o.minSol });
    st.updatedAt = now;
    await store.set(t.key, st);
    summary.entries[t.key] = summaryEntry(st, l, now);
  }
  summary.at = now; summary.lock = null;
  await store.set(SUMMARY_KEY, summary);
  return run;
}
