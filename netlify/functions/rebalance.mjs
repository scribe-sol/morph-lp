// POST /api/rebalance { pool, owner, legs:[{fromOffset,toOffset,xValueShare,yValueShare}], positions?:string[], slippagePct?, addCoin?, claimCreatorFees?,
//   creatorFeesPct?, centerBinId?, holdBack?, noScale?, feeKeep? }
//   creatorFeesPct (1–100, default 100): with claimCreatorFees, all creator fees are claimed but only this % of them (of
//   the 98% re-morphs use) goes into the shape; the rest stays in the wallet (answer: creatorFees = SOL put in,
//   creatorFeesKept = the claimed SOL that isn't put in; 0 at 100%, as before).
//   feeKeep (0–1) leaves that share of the claimed LP fees in the wallet instead of putting it back into the shape.
//   centerBinId centres the shape on that bin; holdBack (0–0.5) leaves that share in the wallet;
//   noScale skips the volatility widening (used for a satellite pool that follows the main pool).
// → every transaction for one rebalance (withdraw → swap → reopen), in send order, for the wallet to sign.
//   leftover { x, y (raw base units, strings), decX, decY, xIsSol }: what stays in the wallet and isn't put back
//   (the reopen's small safety margin, or a side with no leg). The keeper counts it and puts it back next re-morph.
// pdaPositions: true reopens each segment at a program address (initialize_position_pda): those "open" transactions
//   need only the wallet, and opened[].pda is true for them (false = a position key signs too, as before).
// mix ("sol" | "token" | "both", optional): the owner's deposit choice. With it, whatever the wallet holds after the
//   withdraw is reopened (a one-sided shape gets mirrored legs for the other token instead of stranding it), and a swap
//   runs only on opt-in: coinTarget (0–1, buy coin toward it), allowSell (true: may sell coin toward coinTarget, or
//   toward the shape's mix), maxSwapPct (0–50, default 50: most of the value a swap may move). allowSwap is unchanged.
//   The answer then adds mix, heldLegs (the legs actually filled) and swap.reason. coinTarget/maxSwapPct/allowSell need mix.
//   Without mix the answer is exactly as before.
// simulate: true (testing only) adds simulation: [{ err, unitsConsumed, logs, signers }] per tx (each run on its own,
//   unsigned, against today's chain, so an open that needs an earlier withdraw's funds can fail there) and registers nothing.
import { connection, handle, HttpError, loadPool, newAccounts, pubkey } from "../lib/dlmm.mjs";
import { buildRebalance, MIXES, MAX_SWAP_PCT } from "../lib/rebalance.mjs";
import { creatorFeeBalance, creatorFeeClaimIxs } from "../lib/creatorfees.mjs";
import { splitCreatorFees } from "../../keeper-src/dust.mjs";
import { Transaction } from "@solana/web3.js";
import { registerCoin, rememberBuild } from "../lib/registry.mjs";
import { simulateAll } from "../lib/pdapos.mjs";

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad json");
  const owner = pubkey(b.owner, "wallet");
  const legs = Array.isArray(b.legs) ? b.legs : [];
  if (!legs.length || legs.length > 8) throw new HttpError(400, "1–8 shape segments required");
  for (const l of legs) {
    const ok = Number.isInteger(l.fromOffset) && Number.isInteger(l.toOffset) && l.toOffset >= l.fromOffset &&
      l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200 &&
      Number.isFinite(l.xValueShare) && Number.isFinite(l.yValueShare) && l.xValueShare >= 0 && l.yValueShare >= 0;
    if (!ok) throw new HttpError(400, "invalid shape segment");
  }
  // the deposit mix and its swap opt-ins (all optional; checked strictly so a typo can't turn into a swap)
  const has = (k) => b[k] !== undefined && b[k] !== null;
  if (has("mix") && !MIXES.includes(b.mix)) throw new HttpError(400, `mix must be one of ${MIXES.join(", ")}`);
  if (!has("mix") && (has("coinTarget") || has("maxSwapPct") || has("allowSell"))) throw new HttpError(400, "coinTarget, maxSwapPct and allowSell need mix");
  if (has("coinTarget") && !(typeof b.coinTarget === "number" && b.coinTarget >= 0 && b.coinTarget <= 1)) throw new HttpError(400, "coinTarget must be a number from 0 to 1");
  if (has("maxSwapPct") && !(typeof b.maxSwapPct === "number" && b.maxSwapPct >= 0 && b.maxSwapPct <= MAX_SWAP_PCT)) throw new HttpError(400, `maxSwapPct must be a number from 0 to ${MAX_SWAP_PCT}`);
  if (has("allowSell") && typeof b.allowSell !== "boolean") throw new HttpError(400, "allowSell must be true or false");
  const mixOpts = has("mix") ? { mix: b.mix, coinTarget: has("coinTarget") ? b.coinTarget : null, maxSwapPct: has("maxSwapPct") ? b.maxSwapPct : null, allowSell: b.allowSell === true } : {};
  const only = Array.isArray(b.positions) ? b.positions.slice(0, 20).map((p) => pubkey(p, "position").toBase58()) : undefined;
  const slippagePct = Math.min(5, Math.max(2.5, Number(b.slippagePct) || 2.5));
  const { dlmm } = await loadPool(b.pool);
  const conn = await connection();
  // optional: coin added from the wallet, so the shape also has liquidity above price
  const addCoin = Math.max(0, Number(b.addCoin) || 0);
  const SOL = "So11111111111111111111111111111111111111112";
  const coinIsX = dlmm.tokenX.publicKey.toBase58() !== SOL;
  if (addCoin > 0) {
    const mint = coinIsX ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey;
    const accs = await conn.getParsedTokenAccountsByOwner(owner, { mint });
    const have = accs.value.reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
    if (addCoin > have) throw new HttpError(400, `you hold ${have.toLocaleString()} of this coin, less than the ${addCoin.toLocaleString()} you want to add`);
  }
  // optional: claim the creator's pump.fun fees first and put that SOL (or creatorFeesPct of it) into the shape too
  const preTxs = []; let creatorFees = 0, creatorFeesKept = 0;
  if (b.claimCreatorFees) {
    const claimable = await creatorFeeBalance(conn, owner).catch(() => 0);
    if (claimable >= 0.001) {
      const ixs = await creatorFeeClaimIxs(conn, owner);
      if (ixs.length) { preTxs.push({ tx: new Transaction().add(...ixs), kind: "claim" }); ({ into: creatorFees, kept: creatorFeesKept } = splitCreatorFees(claimable, b.creatorFeesPct, 0.98)); }
    }
  }
  // optional: SOL added straight from the wallet (keeps 0.05 SOL back for fees and rent)
  let addSol = Math.max(0, Number(b.addSol) || 0);
  if (addSol > 0) {
    const bal = (await conn.getBalance(owner)) / 1e9;
    if (addSol > bal - 0.05) throw new HttpError(400, `you have ${bal.toFixed(4)} SOL; keep about 0.05 for fees, so add at most ${Math.max(0, bal - 0.05).toFixed(4)}`);
  }
  const solAdd = creatorFees + addSol;
  let r;
  const centerBinId = Number.isInteger(b.centerBinId) ? b.centerBinId : null;
  const holdBack = Math.min(0.5, Math.max(0, Number(b.holdBack) || 0));
  // positionKeys: new position addresses made in the browser, one per shape segment (the browser signs with them after the wallet).
  // With mix, mirrored legs can add segments (up to 8 in all), so up to 8 keys are taken; unused ones are ignored.
  const positionKeys = Array.isArray(b.positionKeys) ? b.positionKeys.slice(0, mixOpts.mix ? 8 : legs.length).map((k) => pubkey(k, "position key")) : null;
  try { r = await buildRebalance({ conn, dlmm, owner, legs, only, slippagePct, preTxs, centerBinId, holdBack, positionKeys, allowSwap: b.allowSwap === true, pdaPositions: b.pdaPositions === true, noScale: !!b.noScale, feeKeep: Math.min(1, Math.max(0, Number(b.feeKeep) || 0)), ...mixOpts,
    addX: (coinIsX ? addCoin : 0) + (coinIsX ? 0 : solAdd), addY: (coinIsX ? 0 : addCoin) + (coinIsX ? solAdd : 0) }); }
  catch (e) { throw new HttpError(400, e?.message ?? String(e)); }
  const simulation = b.simulate === true ? await simulateAll(conn, r.txs) : null;
  if (!simulation) await Promise.all([
    registerCoin({ pool: dlmm.pubkey.toBase58(), owner: owner.toBase58(), mintX: dlmm.tokenX.publicKey.toBase58(), mintY: dlmm.tokenY.publicKey.toBase58() }),
    rememberBuild({ owner: owner.toBase58(), pool: dlmm.pubkey.toBase58(), positions: (r.opened || []).map((o) => o.position) }),
  ]);
  return {
    txs: r.txs.map((t) => t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64")),
    newAccounts: await newAccounts(conn, r.txs), kinds: r.kinds, activeBinId: r.activeBinId, price: r.price, before: r.before, swap: r.swap, opened: r.opened,
    volatility: r.volatility, heldBack: r.heldBack, compounded: r.compounded, keptFees: r.keptFees, added: r.added, creatorFees, creatorFeesKept, leftover: r.leftover,
    ...(r.mix ? { mix: r.mix, heldLegs: r.heldLegs } : {}),
    ...(simulation ? { simulation } : {}),
  };
});

export const config = { path: "/api/rebalance" };
