// The hidden Atlas beta on /live (?atlas=1): the pure half of "Deploy Morph shape here (beta)" on a Raydium CLMM or Orca
// coin/SOL pool. Which shape, how the amounts split over its legs, and the preview of what /api/venue-build answered.
// No DOM; site/atlas-deploy.ts does the clicks and the wallet. Unit-tested in test/venue-raydium.test.mjs.
// NOT YET TESTED ON CHAIN: the ?atlas=1 flag stays until the owner has made a small real-money test.
import { genomePlan } from "./genome-shape.mjs";
import { escHtml, solPlain } from "./venues-view.mjs";

/** Morph's default shape: the Swarm's starting widths and weights (keeper-src/swarm.mjs). */
export const ATLAS_GENOME = Object.freeze({
  kind: "morph-genome", name: "Morph default",
  widths: { scalper: 16, flank: 32, backstop: 32 }, weights: { scalper: 0.4, flank: 0.35, backstop: 0.25 },
});
export const DEFAULT_BIN_STEP = 100; // Morph's standard coin/SOL Meteora pool: 1% bins

/** The bin step the shape is read in: the page's own Meteora pool's, else the coin's first Meteora pool's, else 1%. */
export function atlasBinStep(v, currentPool = "") {
  const rows = Array.isArray(v?.venues) ? v.venues : [];
  const ok = (r) => r && r.venue === "meteora-dlmm" && Number.isInteger(r.binStep) && r.binStep >= 1 && r.binStep <= 1000;
  const here = rows.find((r) => ok(r) && r.pool === currentPool) || rows.find(ok);
  return here ? here.binStep : DEFAULT_BIN_STEP;
}

/**
 * The shape's legs with amounts for /api/venue-build: offsets read in the coin's price (above 0: coin, below 0: SOL),
 * `sol` and `coin` in whole tokens. The coin goes to legs at or above price and the SOL to legs at or below, each in
 * its agent's share, as /app splits a deposit. A leg across price needs both tokens, so with only SOL it becomes a SOL
 * leg just below price (and with only the coin, a coin leg just above), instead of being left out. SOL is rounded
 * down to whole lamports.
 */
export function atlasLegs({ sol = 0, coin = 0 } = {}, genome = ATLAS_GENOME) {
  const S = Number.isFinite(sol) && sol > 0 ? sol : 0, C = Number.isFinite(coin) && coin > 0 ? coin : 0;
  const plan = genomePlan(genome);
  if (!plan) return [];
  const segs = plan.segments;
  const xs = segs.filter((g) => g.toOffset >= 0).reduce((t, g) => t + g.xValueShare, 0);
  const ys = segs.filter((g) => g.fromOffset <= 0).reduce((t, g) => t + g.yValueShare, 0);
  return segs.map((g) => {
    let { fromOffset, toOffset } = g;
    const across = fromOffset <= 0 && toOffset >= 0;
    // (a one-bin leg at 0 becomes the bin just below, or just above, the price)
    if (across && C === 0 && S > 0) { toOffset = -1; fromOffset = Math.min(fromOffset, -1); }
    if (across && S === 0 && C > 0) { fromOffset = 1; toOffset = Math.max(toOffset, 1); }
    return {
      fromOffset, toOffset,
      sol: ys > 0 && g.fromOffset <= 0 ? Math.floor(((S * g.yValueShare) / ys) * 1e9) / 1e9 : 0,
      coin: xs > 0 && g.toOffset >= 0 ? (C * g.xValueShare) / xs : 0,
    };
  }).filter((l) => l.sol > 0 || l.coin > 0);
}

/** The deploy guard's context for the transaction of position k, from what this page knows itself (the wallet, the
 *  pool it clicked, the coin, the amounts it sent) and, only where the venue program enforces it anyway, from the
 *  answer (vaults, token programs). Caps are the smaller of what the answer says and what the page sent. */
export function atlasTxCtx(b, k, { owner, pool, coin, legs }) {
  const p = b.positions[k], leg = legs[b.legIndex[k]];
  if (!p || !leg) return null;
  const d = Number.isInteger(b.decimals?.coin) && b.decimals.coin >= 0 && b.decimals.coin <= 18 ? b.decimals.coin : null;
  if (d == null) return null;
  const sentSol = BigInt(Math.floor((Number(leg.sol) || 0) * 1e9)), sentCoin = BigInt(Math.floor((Number(leg.coin) || 0) * 10 ** d));
  const min = (a, c) => (a < c ? a : c);
  const solMax = min(BigInt(p.solLamports), sentSol), coinMax = min(BigInt(p.coinRaw), sentCoin);
  const solIsA = b.mintA === "So11111111111111111111111111111111111111112";
  return {
    owner, pool, mintA: b.mintA, mintB: b.mintB, vaultA: b.vaultA, vaultB: b.vaultB, programA: b.programA, programB: b.programB,
    tickSpacing: b.tickSpacing, tickLower: p.tickLower, tickUpper: p.tickUpper, solMax, maxA: solIsA ? solMax : coinMax, maxB: solIsA ? coinMax : solMax,
    coinMatches: (b.mintA === coin && !solIsA) || (b.mintB === coin && solIsA),
  };
}

/** Every transaction of an answer checked by the deploy guard in the page, before the wallet is asked. guard: what
 *  makeRaydiumGuard(solanaWeb3.PublicKey) returns. Raydium gets the full check; Orca the shared part (its own full guard,
 *  checkOrcaTx, needs Node-only modules). Returns a list of problems ([] = fine). */
export function atlasCheckAll(b, txs, { owner, pool, coin, legs, venue }, guard) {
  const out = [];
  if (!b || b.pool !== pool || b.venue !== venue) return ["the answer is for another pool or venue"];
  if (!Array.isArray(b.positions) || !Array.isArray(txs) || txs.length !== b.positions.length || !Array.isArray(b.legIndex)) return ["the answer doesn't match its transactions"];
  // each position must be a different leg of the request (two positions on one leg would add up past what was entered)
  if (b.legIndex.length !== txs.length || new Set(b.legIndex).size !== b.legIndex.length) return ["the answer uses one leg twice"];
  txs.forEach((tx, k) => {
    const ctx = atlasTxCtx(b, k, { owner, pool, coin, legs });
    if (!ctx) { out.push(`transaction ${k + 1}: can't tell what it may take`); return; }
    if (!ctx.coinMatches) { out.push(`transaction ${k + 1}: the pool isn't this coin and SOL`); return; }
    const p = venue === "orca" ? guard.checkCommonTx(tx, ctx, "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc") : guard.checkDeployTx(tx, ctx);
    for (const x of p) out.push(`transaction ${k + 1}: ${x}`);
  });
  return out;
}

const pctText = (p) => `${p > 0 ? "+" : ""}${Number(p).toFixed(Math.abs(p) < 10 ? 1 : 0)}%`;
const units = (raw, d) => { const n = Number(raw); return Number.isFinite(n) && Number.isInteger(d) ? n / 10 ** d : 0; };

/** What /api/venue-build answered, in plain words, before the wallet opens. sym: the coin's symbol. Returns HTML. */
export function atlasPreviewHtml(b, { sym = "coin", venueLabel = "Raydium CLMM", esc = escHtml } = {}) {
  if (!b || !Array.isArray(b.positions) || !b.positions.length) return `<p class="mute">Nothing to open.</p>`;
  const d = b.decimals || { sol: 9, coin: 0 };
  const amt = (s, c) => [s > 0 ? `${esc(solPlain(s))} SOL` : "", c > 0 ? `${esc(solPlain(c))} ${esc(sym)}` : ""].filter(Boolean).join(" + ") || "0";
  let sol = 0, coin = 0;
  const rows = b.positions.map((p, i) => {
    const s = units(p.solLamports, d.sol), c = units(p.coinRaw, d.coin);
    const es = units(p.expected?.solLamports, d.sol), ec = units(p.expected?.coinRaw, d.coin);
    sol += s; coin += c;
    return `<tr><td>${i + 1}</td><td>${esc(pctText(p.lowPct))} to ${esc(pctText(p.highPct))}</td><td>${amt(s, c)}</td><td>${p.expected ? amt(es, ec) : "?"}</td></tr>`;
  }).join("");
  const n = b.positions.length;
  const arrays = units(b.rentLamports?.tickArrays ?? b.tickArrayRentLamports, 9), posRent = units(b.rentLamports?.positions, 9);
  const rent = arrays > 0 || posRent > 0
    ? ` Rent: ${arrays > 0 ? `<b>${esc(solPlain(arrays))} SOL</b> for new tick arrays (kept by the pool, not returned)` : "no new tick arrays"}${posRent > 0 ? `, and about ${esc(solPlain(posRent))} SOL for the positions' own accounts (mostly returned when they're closed)` : ""}.`
    : "";
  const notes = (Array.isArray(b.notes) ? b.notes : []).slice(0, 6).map((t) => `<p class="mute small" style="margin:4px 0">${esc(t)}</p>`).join("");
  return `<p style="margin:6px 0">Open <b>${n}</b> ${esc(venueLabel)} position${n === 1 ? "" : "s"} with up to <b>${esc(solPlain(sol))} SOL</b>${coin > 0 ? ` and <b>${esc(solPlain(coin))} ${esc(sym)}</b>` : ""}.${rent} Your wallet asks you to approve ${n} transaction${n === 1 ? "" : "s"}, one at a time.</p>`
    + `<table class="pos" style="margin-top:6px"><thead><tr><th>#</th><th>Coin price range (from today)</th><th>At most</th><th>At today's price</th></tr></thead><tbody>${rows}</tbody></table>${notes}`;
}
