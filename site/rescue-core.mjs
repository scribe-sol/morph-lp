// /rescue's pure half: which positions of a wallet need help, the shape "Move" reopens, and what transactions cost.
// No DOM and no network, so test/rescue.test.mjs runs it in Node.
import { MAX_LEG_BINS, MAX_LEGS, MAX_OFFSET } from "../netlify/lib/mix.mjs";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const FEES_WORTH = 0.002; // SOL: fewer fees than this aren't worth an approval
export const MAX_POSITIONS = 20; // the most /api/rebalance and /api/manage take when positions are named
const JOIN = 30; // positions this close (bins) are parts of one shape (Morph opens a shape as several positions, sometimes with a gap at the price)
const NEAR = 0.1; // price in the outer tenth of the range: nearly out (not for a side still waiting for its first trade)

/** Bins covered by at least one position. @param {any[]} ps */
export function coveredBins(ps) {
  let n = 0, end = -Infinity;
  for (const p of [...ps].sort((a, b) => a.lowerBinId - b.lowerBinId)) {
    if (p.upperBinId <= end) continue;
    n += p.upperBinId - Math.max(end + 1, p.lowerBinId) + 1; end = p.upperBinId;
  }
  return n;
}
const sum = (ps, k) => ps.reduce((t, p) => t + (p[k] || 0), 0);
/** Value in SOL of x and y in pool p, or null when neither side is SOL. @param {any} p @param {number} x @param {number} y */
export const solValue = (p, x, y) => (p.mintY === SOL_MINT ? x * p.price + y : p.mintX === SOL_MINT ? x + (p.price > 0 ? y / p.price : 0) : null);

/**
 * What's wrong in one pool of GET /api/mine. state: "out" | "near" | "ok"; targets: the positions to move or take out
 * (only those, never a healthy one in the same pool), with what they hold. only: the one side they hold ("x"/"y") or null.
 * fell: the coin's price is below the middle of their range. @param {any} p
 */
export function diagnose(p) {
  const shapes = [];
  for (const q of [...p.positions].sort((a, b) => a.lowerBinId - b.lowerBinId)) {
    const s = shapes[shapes.length - 1];
    if (s && q.lowerBinId - s.hi <= JOIN) { s.ps.push(q); s.hi = Math.max(s.hi, q.upperBinId); } else shapes.push({ lo: q.lowerBinId, hi: q.upperBinId, ps: [q] });
  }
  const at = p.activeBinId, bad = shapes.filter((s) => at < s.lo || at > s.hi);
  const near = shapes.filter((s) => !bad.includes(s) && s.hi - s.lo >= 10 && sum(s.ps, "amountX") > 0 && sum(s.ps, "amountY") > 0 && Math.min(at - s.lo, s.hi - at) <= (s.hi - s.lo) * NEAR);
  const state = bad.length ? "out" : near.length ? "near" : "ok";
  // a time-locked position can't come out yet: never a target, unless there's nothing else (stuck: then there's no fix to offer)
  const all = (bad.length ? bad : near).flatMap((s) => s.ps), free = all.filter((q) => !q.locked), stuck = all.length > 0 && !free.length;
  const can = stuck ? all : free, targets = can.slice(0, MAX_POSITIONS);
  const x = sum(targets, "amountX"), y = sum(targets, "amountY"), feeX = sum(targets, "feeX"), feeY = sum(targets, "feeY");
  const mid = targets.length ? (Math.min(...targets.map((q) => q.lowerBinId)) + Math.max(...targets.map((q) => q.upperBinId))) / 2 : at;
  return {
    state, targets, stuck, locked: all.length - free.length, more: can.length - targets.length,
    // what a move would put back isn't what the wallet gets: fees paid to another wallet, or a coin that takes a cut of every transfer
    noMove: targets.some((q) => q.feesAway) ? "fees" : p.taxX > 0 || p.taxY > 0 ? "tax" : null, x, y, feeX, feeY, bins: coveredBins(targets),
    only: x > 0 && !(y > 0) ? "x" : y > 0 && !(x > 0) ? "y" : null,
    fell: p.mintX === SOL_MINT ? at > mid : at < mid, // the pool's price is Y per X: with SOL as X it goes up when the coin drops
    solOut: bad.length ? solValue(p, sum(all, "amountX"), sum(all, "amountY")) : 0,
  };
}

/** Fees worth collecting. A pool with no SOL has no SOL value: there, 1% of what's in it. @param {any} p */
export const feesWorth = (p) => (p.feesSol != null ? p.feesSol >= FEES_WORTH : p.feeX * p.price + p.feeY > 0.01 * (p.amountX * p.price + p.amountY));

/**
 * The steps of a move are built together, so two that share price storage the pool doesn't have yet both create it, and
 * the second would fail once the first has landed. Only the first keeps it. @param {any[]} txs in the order they land
 */
export function storageOnce(txs) {
  const seen = new Set();
  for (const t of txs) t.instructions = t.instructions.filter((ix) => { if (!isInitArray(ix)) return true; const k = ix.keys[1].pubkey.toBase58(), first = !seen.has(k); seen.add(k); return first; });
  return txs;
}

/**
 * An even shape `bins` wide centred on the active bin, as /api/rebalance takes it: at most 8 segments of 69 bins, at most
 * 200 bins from price (so 401 wide). X goes on the bins at and above price, Y at and below; the price's own bin takes half
 * of each. @param {number} bins
 */
export function moveLegs(bins) {
  const n = Math.min(2 * MAX_OFFSET + 1, MAX_LEGS * MAX_LEG_BINS, Math.max(1, Math.round(bins) || 1));
  const lo = -Math.floor(n / 2), parts = Math.ceil(n / MAX_LEG_BINS), out = [];
  const count = (a, b) => Math.max(0, b - a + 1), up = lo + n - 1 + 0.5, down = -lo + 0.5; // bins on each side, the price's bin as a half
  for (let k = 0; k < parts; k++) {
    const from = lo + Math.floor((k * n) / parts), to = lo + Math.floor(((k + 1) * n) / parts) - 1, mid = from <= 0 && to >= 0 ? 0.5 : 0;
    out.push({ fromOffset: from, toOffset: to, xValueShare: (count(Math.max(1, from), to) + mid) / up, yValueShare: (count(from, Math.min(-1, to)) + mid) / down });
  }
  return out;
}

// Rents, as the app counts them (site/app.ts RENT_POSITION, RENT_BINARRAY)
export const RENT = { position: 0.0575, binArray: 0.0715, account: 0.00204 };
const CB = "ComputeBudget111111111111111111111111111111", ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const INIT_BIN_ARRAY = "35,86,19,185,78,212,75,211";
const isInitArray = (ix) => ix.programId.toBase58() === DLMM && Array.from(ix.data.subarray(0, 8)).join() === INIT_BIN_ARRAY;
/**
 * What these unsigned transactions cost, read from the transactions themselves (SOL): network (base and priority fees),
 * storage (new price storage in the pool, never refunded) and accounts (new token accounts in the wallet). gone: all three.
 * @param {any[]} txs web3.js Transactions @param {string[] | null} [fresh] the token accounts that don't exist yet (the API's newAccounts); unknown: all count
 */
export function costOf(txs, fresh = null) {
  let network = 0; const arrays = new Set(), accounts = new Set();
  for (const t of txs) {
    let units = 200_000 * t.instructions.length, micro = 0;
    const signers = new Set([String(t.feePayer)]);
    for (const ix of t.instructions) {
      const id = ix.programId.toBase58(), d = ix.data, v = new DataView(d.buffer, d.byteOffset, d.byteLength);
      for (const k of ix.keys) if (k.isSigner) signers.add(k.pubkey.toBase58());
      if (id === CB && d[0] === 2) units = v.getUint32(1, true);
      else if (id === CB && d[0] === 3) micro = Number(v.getBigUint64(1, true));
      else if (isInitArray(ix)) arrays.add(ix.keys[1].pubkey.toBase58());
      else if (id === ATA && ix.keys[3]?.pubkey.toBase58() !== SOL_MINT && (!fresh || fresh.includes(ix.keys[1].pubkey.toBase58()))) accounts.add(ix.keys[1].pubkey.toBase58()); // (the one for wrapped SOL is closed again)
    }
    network += (signers.size * 5000 + Math.ceil((Math.min(units, 1_400_000) * micro) / 1e6)) / 1e9;
  }
  const storage = arrays.size * RENT.binArray, acc = accounts.size * RENT.account;
  return { network, storage, accounts: acc, gone: network + storage + acc };
}
