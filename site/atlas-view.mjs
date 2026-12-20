// Atlas (beta) on /live: the pure half of "Deploy Morph shape here (beta)" on a Raydium CLMM or Orca
// coin/SOL pool. Which shape, how the amounts split over its legs, and the preview of what /api/venue-build answered.
// No DOM; site/atlas-deploy.ts does the clicks and the wallet. Unit-tested in test/venue-raydium.test.mjs.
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

// ---- closing the owner's own positions (POST /api/venue-build { action: "close" }) ----------------------------------
const WHIRLPOOL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
// decrease_liquidity_v2, collect_fees_v2, close_position_with_token_extensions, collect_reward_v2
const [DECREASE, COLLECT, CLOSE, REWARD] = ["3a7fbc3e4f52c460", "cf755fbfe5b4e20f", "01b6873b9b1963df", "b16b25b4a01331d1"];
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const hex8 = (d) => Array.from(Uint8Array.from(d).subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join("");
const k58 = (k) => (k?.toBase58 ? k.toBase58() : String(k));
const u64le = (d, o) => new DataView(Uint8Array.from(d).buffer).getBigUint64(o, true);

/** Every close transaction of an answer checked in the page before the wallet is asked, with the wallet and pool the
 *  page knows itself, and the minimum amounts it shows ("At least") as the floor. Raydium: the full close guard
 *  (checkCloseTx). Orca: the shared part (no SOL in, the owner's own token accounts, the owner the only signer), then
 *  exactly [withdraw (left out when empty)], collect fees, collect each reward, close, all on this position (its NFT in
 *  the owner's own account), withdraw and collect from this pool, into the owner's own accounts, rent to the owner (its
 *  full guard, checkOrcaCloseTx, needs Node-only modules and runs on the server).
 *  Rewards (ctx.rewards, from the answer): each paid only to the owner's own account for its mint, derived here from the
 *  wallet; the venue program itself refuses a vault or mint that isn't the pool's reward. A close that comes in two
 *  (step "withdraw", then "close") must be two transactions in a row for the same position, each checked for its part.
 *  guard: makeRaydiumGuard(solanaWeb3.PublicKey). Returns a list of problems ([] = fine). */
export function atlasCheckClose(b, txs, { owner, pool, coin, venue }, guard) {
  if (!b || b.pool !== pool || b.venue !== venue || b.owner !== owner) return ["the answer is for another wallet, pool or venue"];
  if (!Array.isArray(b.positions) || !Array.isArray(txs) || txs.length !== b.positions.length) return ["the answer doesn't match its transactions"];
  if (!txs.length) return [];
  const solIsA = b.mintA === "So11111111111111111111111111111111111111112";
  if (!((b.mintA === coin && !solIsA) || (b.mintB === coin && solIsA))) return ["the pool isn't this coin and SOL"];
  // a position appears once, or twice in a row as its two steps (withdraw, then close)
  const mints = b.positions.map((p) => p?.nftMint), steps = b.positions.map((p) => p?.step ?? null);
  const paired = steps.every((st, k) => st === null || (st === "withdraw" ? steps[k + 1] === "close" && mints[k + 1] === mints[k] : steps[k - 1] === "withdraw" && mints[k - 1] === mints[k]));
  if (!paired || new Set(mints).size !== mints.length - steps.filter((st) => st === "close").length) return ["the answer closes one position twice"];
  const out = [];
  txs.forEach((tx, k) => {
    const p = b.positions[k];
    const uint = (v) => (typeof v === "string" && /^\d{1,20}$/.test(v) ? BigInt(v) : null);
    const minSol = uint(p?.min?.solLamports), minCoin = uint(p?.min?.coinRaw);
    if (typeof p?.nftMint !== "string" || minSol == null || minCoin == null) { out.push(`transaction ${k + 1}: no position or minimum amounts to check it against`); return; }
    const minA = solIsA ? minSol : minCoin, minB = solIsA ? minCoin : minSol;
    const step = p.step ?? null, rewards = p.ctx?.rewards ?? [];
    if (!Array.isArray(rewards) || rewards.length > 3 || (step && !rewards.length) || rewards.some((r) => ![TOKEN, T22].includes(r?.program) || typeof r?.mint !== "string" || typeof r?.vault !== "string")) { out.push(`transaction ${k + 1}: unexpected rewards`); return; }
    const ctx = { ...(p.ctx || {}), owner, pool, mintA: b.mintA, mintB: b.mintB, solMax: 0n, minA, minB, rewards, step };
    let bad;
    if (venue === "orca") {
      bad = guard.checkCommonTx(tx, ctx, WHIRLPOOL);
      const msg = tx.compileMessage(), signers = msg.accountKeys.slice(0, msg.header.numRequiredSignatures).map(k58);
      if (signers.length !== 1 || signers[0] !== owner) bad.push("someone other than the owner signs");
      const mine = [guard.ata(owner, b.mintA, ctx.programA), guard.ata(owner, b.mintB, ctx.programB)], nftAcc = guard.ata(owner, p.nftMint, T22);
      const ixs = tx.instructions.filter((ix) => k58(ix.programId) === WHIRLPOOL);
      const tags = ixs.map((ix) => hex8(ix.data)).join(",");
      const take = [COLLECT, ...rewards.map(() => REWARD)].join(",");
      const ok = step === "close" ? [CLOSE] : step === "withdraw" ? [`${DECREASE},${take}`, take] : [`${DECREASE},${take},${CLOSE}`, `${take},${CLOSE}`];
      let nReward = 0;
      if (!ok.includes(tags)) { bad.push("Whirlpool instructions other than withdraw, collect fees, collect rewards and close, in that order"); }
      else for (const ix of ixs) {
        const h = hex8(ix.data), d = Uint8Array.from(ix.data), key = (i) => (ix.keys[i] ? k58(ix.keys[i].pubkey) : null);
        if (h === DECREASE) {
          if (ix.keys.length !== 15 || d.length !== 41 || d[40] !== 0) { bad.push("unexpected withdraw instruction"); continue; }
          if (key(0) !== pool || key(4) !== owner || key(6) !== nftAcc) bad.push("the withdraw names another pool or position");
          if (key(9) !== mine[0] || key(10) !== mine[1]) bad.push("the withdraw pays out to accounts that aren't the owner's own");
          if (u64le(d, 24) < minA || u64le(d, 32) < minB) bad.push("minimum amounts out below what the page shows");
        } else if (h === COLLECT) {
          if (ix.keys.length !== 13 || d.length !== 9 || d[8] !== 0) { bad.push("unexpected collect-fees instruction"); continue; }
          if (key(0) !== pool || key(1) !== owner || key(3) !== nftAcc) bad.push("collects from another pool or position");
          if (key(6) !== mine[0] || key(8) !== mine[1]) bad.push("the fees go to accounts that aren't the owner's own");
        } else if (h === REWARD) {
          const r = rewards[nReward++];
          if (ix.keys.length !== 9 || d.length !== 10 || d[8] !== r.index || d[9] !== 0) { bad.push("unexpected collect-reward instruction"); continue; }
          if (key(0) !== pool || key(1) !== owner || key(3) !== nftAcc) bad.push("collects a reward from another pool or position");
          if (key(4) !== guard.ata(owner, r.mint, r.program) || key(5) !== r.mint || key(7) !== r.program) bad.push("a reward goes to an account that isn't the owner's own for its mint");
          if (key(6) !== r.vault || [ctx.vaultA, ctx.vaultB].includes(key(6))) bad.push("a reward comes from an account that isn't its vault");
        } else {
          if (ix.keys.length !== 6 || d.length !== 8) { bad.push("unexpected close instruction"); continue; }
          if (key(0) !== owner || key(1) !== owner || key(3) !== p.nftMint || key(4) !== nftAcc || key(5) !== T22) bad.push("closes another position, or its rent goes to someone other than the owner");
        }
      }
    } else bad = guard.checkCloseTx(tx, { ...ctx, nftMint: p.nftMint });
    for (const x of bad) out.push(`transaction ${k + 1}: ${x}`);
  });
  return out;
}

/** What closing would bring back, before the wallet opens. Returns HTML. */
export function atlasClosePreviewHtml(b, { sym = "coin", venueLabel = "Raydium CLMM", esc = escHtml } = {}) {
  if (!b || !Array.isArray(b.positions) || !b.positions.length) return `<p class="mute">This wallet has no ${esc(venueLabel)} positions in this pool that Morph can close.</p>`;
  const d = b.decimals || { sol: 9, coin: 0 };
  const amt = (s, c) => [s > 0 ? `${esc(solPlain(s))} SOL` : "", c > 0 ? `${esc(solPlain(c))} ${esc(sym)}` : ""].filter(Boolean).join(" + ") || "0";
  let sol = 0, coin = 0;
  // a position closed in two transactions has one row (its second step brings back only rent)
  const shown = b.positions.filter((p) => p.step !== "close");
  const rows = shown.map((p, i) => {
    const s = units(p.expected?.solLamports, 9), c = units(p.expected?.coinRaw, d.coin);
    const ms = units(p.min?.solLamports, 9), mc = units(p.min?.coinRaw, d.coin);
    sol += s; coin += c;
    return `<tr><td>${i + 1}</td><td>${esc(pctText(p.lowPct))} to ${esc(pctText(p.highPct))}</td><td>${amt(s, c)}</td><td>${amt(ms, mc)}</td></tr>`;
  }).join("");
  const n = shown.length, t = b.positions.length;
  const nr = Array.isArray(b.rewardMints) ? b.rewardMints.length : 0;
  const rewards = nr ? ` This pool pays rewards: what your positions earned of ${nr === 1 ? "its reward token" : `its ${nr} reward tokens`} is collected to your wallet too.` : "";
  const notes = (Array.isArray(b.notes) ? b.notes : []).slice(0, 4).map((x) => `<p class="mute small" style="margin:4px 0">${esc(x)}</p>`).join("");
  return `<p style="margin:6px 0">Close <b>${n}</b> ${esc(venueLabel)} position${n === 1 ? "" : "s"}: about <b>${esc(solPlain(sol))} SOL</b>${coin > 0 ? ` and <b>${esc(solPlain(coin))} ${esc(sym)}</b>` : ""} back to your wallet, fees included, plus the positions' rent.${rewards} ${t === n ? "One transaction per position." : `${t} transactions (some positions take two).`}</p>`
    + `<table class="pos" style="margin-top:6px"><thead><tr><th>#</th><th>Coin price range (from today)</th><th>Back at today's price</th><th>At least</th></tr></thead><tbody>${rows}</tbody></table>${notes}`;
}
/** What each close transaction of an answer does, for the page's log: [{ no: its position's row in the table (1-based),
 *  step: null (the whole close) | "withdraw" | "close" }]. Both steps of a position closed in two carry its number. */
export function atlasCloseSteps(b) {
  let no = 0;
  return (Array.isArray(b?.positions) ? b.positions : []).map((p) => ({ no: p?.step === "close" ? no : ++no, step: p?.step ?? null }));
}
/** The log line for a close transaction that landed (link: its Solscan link, already HTML). */
export const atlasCloseLanded = (s, link) => (s.step === "withdraw" ? `Position ${s.no}: withdrew (step 1 of 2) · ${link}` : `Position ${s.no} closed · ${link}`);
/** After a stop with `landed` transactions through: the plain note when the last one was a withdraw whose close didn't
 *  follow (the position is empty and still open), else null. */
export function atlasCloseHalfway(steps, landed) {
  const s = steps[landed - 1];
  return s?.step === "withdraw" ? `Position ${s.no} is empty now (what it held is in your wallet), but it isn't closed yet. Press "Your positions here" again to finish closing it.` : null;
}
/** The body of the close request: the wallet the page is connected to now, the pool it clicked, its coin. */
export const atlasCloseRequest = ({ venue, pool, owner, coin }) => ({ action: "close", venue, pool, owner, mint: coin });
