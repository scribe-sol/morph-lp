// Last Stand: the swarm's fourth agent. When price bleeds slowly (down dropPct% over `hours` and
// not bouncing), it burns Morph from the dev wallet. Each burn is sized by the creator fees earned
// since the last burn (feeShare of their SOL value, at the current price), capped at maxWalletPct of
// the wallet's coin and spaced minMinutes apart. It never buys, sells or trades.
import { ownCoin } from "./dust.mjs";

export const lsDefaults = { enabled: false, dropPct: 15, hours: 2, feeShare: 1, maxWalletPct: 10, minMinutes: 15, minSol: 0.01 };

export function initLS(ls) {
  return { samples: [], bank: 0, lastBurnAt: 0, awake: false, burns: [], totalCoin: 0, totalSol: 0, ...(ls || {}) };
}

// record a price sample (keeps the last hours + 1)
export function tickLS(ls, price, now, o) {
  if (!(price > 0)) return ls;
  const keep = (o.hours + 1) * 3600_000;
  const last = ls.samples[ls.samples.length - 1];
  const samples = last && now - last[0] < 50_000 ? ls.samples : [...ls.samples, [now, price]];
  return { ...ls, samples: samples.filter((s) => now - s[0] <= keep) };
}

const at = (ls, t) => { let best = null; for (const s of ls.samples) if (s[0] <= t) best = s; return best; };

// is the chart in a slow bleed right now?
export function judgeLS(ls, price, now, o) {
  const then = at(ls, now - o.hours * 3600_000);
  if (!then || now - then[0] > o.hours * 3600_000 + 15 * 60_000) return { awake: false, why: "watching (needs " + o.hours + "h of price history)" };
  const drop = 1 - price / then[1];
  const half = at(ls, now - 30 * 60_000);
  const bouncing = half && price > half[1] * 1.03;
  if (drop * 100 >= o.dropPct && !bouncing) return { awake: true, drop, why: `price down ${(drop * 100).toFixed(1)}% over ${o.hours}h with no bounce` };
  return { awake: false, drop, why: bouncing ? "price is bouncing" : `price down ${(Math.max(0, drop) * 100).toFixed(1)}% over ${o.hours}h` };
}

// the wallet coin Last Stand may size a burn from: never the pool's own coin waiting in the wallet to go back in
// (re-morph dust, state.dust.coin, or a stopped re-morph's coin, state.restore.coin; see dust.mjs)
export const burnableCoin = (walletCoin, st) => ownCoin(walletCoin, st);

// how much coin to burn now (0 if not due)
export function sizeLS(ls, price, walletCoin, now, o) {
  if (now - (ls.lastBurnAt || 0) < o.minMinutes * 60_000) return { coin: 0, why: "spacing" };
  const sol = ls.bank * o.feeShare;
  if (sol < o.minSol) return { coin: 0, why: `only ${ls.bank.toFixed(4)} SOL of creator fees since the last burn` };
  let coin = Math.floor(sol / price);
  const cap = Math.floor(walletCoin * o.maxWalletPct / 100);
  if (coin > cap) coin = cap;
  return { coin, sol: coin * price };
}

export function recordBurn(ls, { coin, sol, sig, now, drop }) {
  return { ...ls, bank: Math.max(0, ls.bank - sol / 1), lastBurnAt: now, totalCoin: ls.totalCoin + coin, totalSol: ls.totalSol + sol,
    burns: [...ls.burns, { at: now, coin, sol, sig, drop }].slice(-50) };
}

export function lsReport(ls, o) {
  if (!ls) return undefined;
  return { enabled: !!o.enabled, awake: !!ls.awake, why: ls.why, bank: ls.bank, totalCoin: ls.totalCoin, totalSol: ls.totalSol,
    rule: { dropPct: o.dropPct, hours: o.hours, feeShare: o.feeShare, maxWalletPct: o.maxWalletPct, minMinutes: o.minMinutes }, burns: ls.burns.slice(-10) };
}
