// GET /api/pnl?owner=<wallet>&pool=<pool>
// Profit and loss for one wallet in one DLMM pool, for the shareable PNL card on /me.
// Numbers come from Meteora's own indexer (deposits, withdrawals and fees, each valued when it happened),
// so they match what Meteora shows. Read-only, and the card never shows the wallet.
//   now: the positions open right now (what Meteora's "open positions" view shows)
//   all: every position this wallet ever had in the pool, open and closed. This is the honest number
//        for a keeper, which closes and reopens positions all the time.
import { handleCached, HttpError, pubkey } from "../lib/dlmm.mjs";

const API = "https://dlmm.datapi.meteora.ag";
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

async function get(path) {
  const r = await fetch(`${API}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new HttpError(502, `Meteora's data service answered ${r.status}`);
  return r.json();
}

// pools this wallet has closed positions in, up to 300 pools
async function closedPools(user) {
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const j = await get(`/portfolio?user=${user}&page=${page}&page_size=100`);
    out.push(...(j.pools || []));
    if (!j.hasNext) break;
  }
  return out;
}

export default handleCached(30, async (req) => {
  const q = new URL(req.url).searchParams;
  const user = pubkey(q.get("owner"), "wallet").toBase58();
  const pool = pubkey(q.get("pool"), "pool").toBase58();
  const [open, closed] = await Promise.all([get(`/portfolio/open?user=${user}&page_size=100`), closedPools(user)]);
  const o = (open.pools || []).find((p) => p.poolAddress === pool) || null;
  const c = closed.find((p) => p.poolAddress === pool) || null;
  if (!o && !c) return { pool, indexed: false, solPrice: n(open.solPrice) };

  const now = o ? {
    pnlSol: n(o.pnlSol), pnlUsd: n(o.pnl), pct: n(o.pnlSolPctChange),
    valueSol: n(o.balancesSol), valueUsd: n(o.balances),
    feesSol: n(o.unclaimedFeesSol), feesUsd: n(o.unclaimedFees),
    depositSol: n(o.totalDepositSol), positions: n(o.openPositionCount),
  } : null;

  // PNL = value now + withdrawn + fees − deposited, each valued in SOL when it happened.
  // % is PNL over what's still in: deposited − withdrawn. If you've already taken out more than
  // you put in, there's no fair % to show, so it's left out.
  const pnlSol = (now?.pnlSol ?? 0) + n(c?.pnlSol);
  const pnlUsd = (now?.pnlUsd ?? 0) + n(c?.pnlUsd);
  const deposited = (now?.depositSol ?? 0) + n(c?.totalDepositSol);
  const withdrawn = n(c?.totalWithdrawalSol);
  const netIn = deposited - withdrawn;
  const all = {
    pnlSol, pnlUsd,
    pct: netIn > 1e-9 ? (pnlSol / netIn) * 100 : null,
    valueSol: now?.valueSol ?? 0, valueUsd: now?.valueUsd ?? 0,
    feesSol: n(c?.totalFeeSol) + (now?.feesSol ?? 0), feesUsd: n(c?.totalFeeUsd ?? c?.totalFee) + (now?.feesUsd ?? 0),
    netInSol: netIn,
  };
  return {
    pool, indexed: true, solPrice: n(open.solPrice),
    symX: o?.tokenX ?? c?.tokenX ?? null, symY: o?.tokenY ?? c?.tokenY ?? null,
    now, all, closedBefore: !!c,
  };
});

export const config = { path: "/api/pnl" };
