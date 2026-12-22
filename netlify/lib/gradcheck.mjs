// Checks /launch runs on a built transaction before the wallet is asked (Phase 12). Kept apart from the builders, so the
// page doesn't load pump.fun's SDK. Also run by /api/grad on what it built.
import bs58 from "bs58";

const CB = "ComputeBudget111111111111111111111111111111", DLMM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", SOL = "So11111111111111111111111111111111111111112";
const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", PUMP_FEES = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
/** A whole percent from 1 to 100, or null. */
export const cleanPct = (v) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null; };


const has = (d, part) => { outer: for (let i = 0; i + part.length <= d.length; i++) { for (let j = 0; j < part.length; j++) if (d[i + j] !== part[j]) continue outer; return true; } return false; };
const share = (addr, bps) => [...bs58.decode(addr), bps & 255, bps >> 8];
const starts = (d, disc) => disc.every((x, i) => d[i] === x);
/** Compute budget: only the unit limit and price, and at most 0.002 SOL of priority fee in all. */
function checkBudget(tx) {
  let units = 200_000 * tx.instructions.length, price = 0;
  for (const ix of tx.instructions) {
    if (ix.programId.toBase58() !== CB) continue;
    const d = Uint8Array.from(ix.data || []), n = (len) => { let v = 0; for (let i = len; i > 0; i--) v = v * 256 + d[i]; return v; };
    if (d[0] === 2 && d.length === 5) units = n(4); else if (d[0] === 3 && d.length === 9) price = n(8); else throw new Error("unexpected compute setting; not signing");
  }
  if ((Math.min(units, 1_400_000) * price) / 1e6 > 2_000_000) throw new Error("the network fee is too high; not signing");
}
// pump.fun's three steps, in order: [program, instruction, where the coin stands in its accounts]
const SHARE_STEPS = [[PUMP, [32, 246, 191, 52, 8, 201, 73, 186], 2], [PUMP_FEES, [195, 78, 86, 76, 111, 52, 251, 213], 4], [PUMP_FEES, [189, 13, 136, 99, 187, 164, 237, 35], 4]];
/** Run on the page before the wallet is asked: exactly pump.fun's three fee-sharing steps for this coin, paid and signed by the creator alone, naming these shares. */
export function checkShareTx(tx, { owner, mint, keeper, pct }) {
  const bps = pct * 100, steps = tx.instructions.filter((ix) => ix.programId.toBase58() !== CB);
  checkBudget(tx);
  if (steps.length !== 3 || steps.some((ix, i) => { const [p, disc, at] = SHARE_STEPS[i]; return ix.programId.toBase58() !== p || !starts(Uint8Array.from(ix.data || []), disc) || ix.keys[at]?.pubkey.toBase58() !== mint; })) throw new Error("unexpected step in the fee setup; not signing");
  const want = [...share(keeper, bps), ...(bps < 10_000 ? share(owner, 10_000 - bps) : [])];
  let named = 0;
  for (const ix of tx.instructions) {
    if (ix.keys.some((k) => k.isSigner && k.pubkey.toBase58() !== owner)) throw new Error("the fee setup wants another signer; not signing");
    const d = Uint8Array.from(ix.data || []);
    // the list's length (u32) stands right before the first share, so nobody else can be on it
    if (ix.programId.toBase58() === PUMP_FEES && has(d, [bps < 10_000 ? 2 : 1, 0, 0, 0, ...want])) named++;
  }
  if (named !== 1) throw new Error("the fee setup doesn't name your keeper wallet and share; not signing");
  if (tx.feePayer?.toBase58() !== owner) throw new Error("not paid by your wallet; not signing");
  return true;
}

const CREATE_POOL = [73, 59, 36, 120, 237, 83, 108, 198]; // sha256("global:initialize_lb_pair2")[0..8]
/** Run on /launch before the wallet is asked: the transaction only opens a Meteora pool for this coin against SOL, paid by the owner. */
export function checkPoolTx(tx, { owner, mint }) {
  const ok = [DLMM_ID, CB];
  checkBudget(tx);
  let made = 0;
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58(), keys = ix.keys.map((k) => k.pubkey.toBase58());
    if (!ok.includes(p)) throw new Error("unexpected program in the new pool; not signing");
    if (ix.keys.some((k) => k.isSigner && k.pubkey.toBase58() !== owner)) throw new Error("the new pool wants another signer; not signing");
    if (p === DLMM_ID && !starts(Uint8Array.from(ix.data || []), CREATE_POOL)) throw new Error("unexpected step in the new pool; not signing");
    if (p === DLMM_ID && keys.includes(mint) && keys.includes(SOL)) made++;
  }
  if (made !== 1 || tx.feePayer?.toBase58() !== owner) throw new Error("the new pool isn't for this coin and wallet; not signing");
  return true;
}
