// Phase 12, "Set up for graduation": a hosted keeper made while its coin is still on the launch curve, that starts by
// itself once the coin has graduated. This file reads the coin's stage and market price from Solana and decides when to
// start; Morph Guardian (guardian-src/hosted.mjs) acts on it, and /launch and /api/creator-share use its reads.
//
// Nothing here trusts a price site: the stage is the launchpad's own account, the price is what the graduated pool holds.
import { PublicKey } from "@solana/web3.js";
import { versionAtLeast, GRAD_PRESS } from "./hosted.mjs";
import { SOL, PROGRAM_OF, decodePumpCurve, decodeLaunchLab, pumpCurvePda, launchLabPoolPda, pumpSwapPoolPda, isB58 } from "./venues.mjs";

/** The first Morph Guardian version that knows the "Start" line and waits for graduation. */
export const GRAD_GUARDIAN = "1.6.0";
export const guardianHasGrad = (version) => versionAtLeast(version, GRAD_GUARDIAN);
export const GRAD_NOT_YET = "Starting at graduation isn't available yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";
export const GRAD_NOT_CURVE = "This coin isn't on a pump.fun or Raydium LaunchLab launch curve against SOL, so there's no graduation to wait for. Start the keeper the usual way.";
export const GRAD_NOT_SOL = "This coin's launch curve isn't against SOL, so Morph can't wait for its graduation yet.";
export const GRAD_OLD_AMM = "This coin graduates into Raydium's older pool type, which Morph can't wait for yet. Start the keeper after it graduates.";
export const GRAD_PLATFORM = "This coin was launched through a LaunchLab site Morph can't follow to its new pool yet. Start the keeper after it graduates.";
export const GRAD_PAIR = "Starting at graduation needs a pool with the coin as its first token and SOL as its second.";
const u128 = (b, o) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0];
const CPMM = PROGRAM_OF["raydium-cpmm"];
// LaunchLab moves a graduated coin into a Raydium CPMM pool for the pair, under the fee config its platform names. The pool's
// creator is then the coin's creator, LaunchLab itself or the platform's own wallet. Anyone could have opened a pool at that
// address first, so that name is checked too. Only the platforms checked on real graduated coins are taken (2026-12-22).
export const LAB_PLATFORMS = Object.freeze(["4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4", "4E876qZTE9FJMrBzgVtBrSrzz2TLivB5Y5QXPjB4gZL7"]); // Raydium's own, StonkFun
const LAB_AUTH = pda([Buffer.from("vault_auth_seed")], PROGRAM_OF.launchlab).toBase58();
export function labCpmmPda(mint, config) {
  const cfg = new PublicKey(config);
  const [a, b] = [mint, SOL].map((k) => new PublicKey(k).toBuffer()).sort(Buffer.compare);
  return pda([Buffer.from("pool"), cfg.toBuffer(), a, b], CPMM).toBase58();
}
/** The graduated coin's CPMM pool, or null while it can't be found. The platform's account: its own wallet at 16, fee config at 688, CPMM pool creator at 800. */
async function labPoolOf(conn, mint, platform, creator) {
  const p = await conn.getAccountInfo(new PublicKey(platform), "confirmed");
  if (!p || p.owner.toBase58() !== PROGRAM_OF.launchlab || p.data.length < 832) return null;
  const pool = labCpmmPda(mint, keyAt(p.data, 688)), a = await conn.getAccountInfo(new PublicKey(pool), "confirmed");
  const by = a && a.owner.toBase58() === CPMM && a.data.length >= 72 ? keyAt(a.data, 40) : null, own = [16, 800].map((o) => keyAt(p.data, o));
  return by && by !== NOBODY && [creator, LAB_AUTH, ...own].includes(by) ? pool : null;
}
const NOBODY = "11111111111111111111111111111111";
const keyAt = (b, o) => new PublicKey(b.subarray(o, o + 32)).toBase58();

/** LaunchLab's curve price (SOL per coin) from its own account: (virtual + real SOL) / (virtual - sold coins), or null. */
function labPrice(b) {
  const n = (o) => Number(b.readBigUInt64LE(o)), left = n(37) - n(53);
  const p = left > 0 ? ((n(45) + n(61)) / 1e9) / (left / 10 ** b[18]) : 0;
  return p > 0 && Number.isFinite(p) ? p : null;
}
/** pump.fun's curve price (SOL per coin; its coins have 6 decimals), or null. */
function pumpPrice(b) {
  const coins = Number(b.readBigUInt64LE(8)) / 1e6, p = coins > 0 ? Number(b.readBigUInt64LE(16)) / 1e9 / coins : 0;
  return p > 0 && Number.isFinite(p) ? p : null;
}

/**
 * Where the coin is: { launchpad: "pump.fun" | "Raydium LaunchLab" | null, stage: "curve" | "graduating" | "graduated" |
 * "none", pool, quote, price, creator, why }. pool: the launchpad's own graduated pool once it exists · price: the curve's, while
 * it trades there · why: a reason this coin can't be waited for, or null.
 * Throws when Solana can't be read: never a guess.
 */
export async function coinStage(conn, mint) {
  const [curveAcc, labAcc, swapAcc] = await conn.getMultipleAccountsInfo([pumpCurvePda(mint), launchLabPoolPda(mint, SOL), pumpSwapPoolPda(mint, SOL)].map((k) => new PublicKey(k)), "confirmed");
  if (curveAcc && curveAcc.owner.toBase58() === PROGRAM_OF.pumpfun) {
    const c = decodePumpCurve(curveAcc.data);
    if (!c) throw new Error("couldn't read the coin's launch curve");
    const swap = !!swapAcc && swapAcc.owner.toBase58() === PROGRAM_OF.pumpswap;
    return { launchpad: "pump.fun", stage: !c.complete ? "curve" : swap ? "graduated" : "graduating", pool: c.complete && swap ? pumpSwapPoolPda(mint, SOL) : null, quote: c.quoteMint,
      price: c.complete ? null : pumpPrice(curveAcc.data), creator: c.creator ?? null, why: c.quoteMint === SOL ? null : GRAD_NOT_SOL };
  }
  if (labAcc && labAcc.owner.toBase58() === PROGRAM_OF.launchlab) {
    const l = decodeLaunchLab(labAcc.data), creator = labAcc.data.length >= 365 ? keyAt(labAcc.data, 333) : null, platform = labAcc.data.length >= 205 ? keyAt(labAcc.data, 173) : null;
    const why = l?.migrateType !== 1 ? GRAD_OLD_AMM : !LAB_PLATFORMS.includes(platform) ? GRAD_PLATFORM : null;
    // status 0: trading on the curve · 1: moving · 2: moved. Without its Raydium pool readable it's still "graduating"
    const pool = l?.status >= 2 && !why ? await labPoolOf(conn, mint, platform, creator) : null;
    if (l?.mintA === mint) return { launchpad: "Raydium LaunchLab", stage: l.status === 0 ? "curve" : pool ? "graduated" : "graduating", pool, quote: l.mintB,
      price: l.status === 0 ? labPrice(labAcc.data) : null, creator, why };
  }
  return { launchpad: null, stage: "none", pool: null, quote: null, price: null, creator: null, why: GRAD_NOT_CURVE };
}

/** PumpSwap Pool / Raydium CPMM PoolState → { base, quote (vaults), virtualQuote (lamports) } for coin/SOL, or null. */
export function decodeMarketPool(owner, data, mint) {
  const b = Buffer.from(data);
  if (owner === PROGRAM_OF.pumpswap && b.length >= 211) {
    if (keyAt(b, 43) !== mint || keyAt(b, 75) !== SOL) return null;
    // "boosted" pools price on their real SOL plus virtual_quote_reserves (i128 after lp_supply, coin_creator and two bools)
    const v = b.length >= 261 ? u128(b, 245) : 0n;
    return { base: keyAt(b, 139), quote: keyAt(b, 171), virtualQuote: v < 1n << 64n ? v : 0n };
  }
  if (owner === PROGRAM_OF["raydium-cpmm"] && b.length >= 232) {
    const v0 = keyAt(b, 72), v1 = keyAt(b, 104), m0 = keyAt(b, 168), m1 = keyAt(b, 200);
    if (m0 === mint && m1 === SOL) return { base: v0, quote: v1, virtualQuote: 0n };
    if (m1 === mint && m0 === SOL) return { base: v1, quote: v0, virtualQuote: 0n };
  }
  return null;
}

/** { price (SOL per coin), sol (real SOL in the pool) } from the graduated pool's own vaults, or null when it isn't one. */
export async function marketPrice(conn, { mint, pool }) {
  if (!isB58(pool)) return null;
  const a = await conn.getAccountInfo(new PublicKey(pool), "confirmed");
  const p = a && decodeMarketPool(a.owner.toBase58(), a.data, mint);
  if (!p) return null;
  const [base, quote] = await Promise.all([p.base, p.quote].map((k) => conn.getTokenAccountBalance(new PublicKey(k), "confirmed")));
  const coins = Number(base.value.amount) / 10 ** base.value.decimals, sol = Number(quote.value.amount) / 1e9;
  const price = (sol + Number(p.virtualQuote) / 1e9) / coins;
  return price > 0 && Number.isFinite(price) ? { price, sol } : null;
}

// The owner decides when (they press Start once the coin has graduated). What is checked here is only that the money doesn't
// go in at a fake price: the market's price has to hold still over several readings, in a market that holds real SOL, and the
// Meteora pool has to be at it.
export const START = Object.freeze({ readings: 4, spanMs: 90_000, freshMs: 90_000, keepMs: 10 * 60_000, steadyPct: 10, minMarketSol: 20, poolOffPct: 3, minKeeperSol: 0.5 });

/** Keep the readings of the last few minutes. samples: [{ at, price, sol }], oldest first. */
export const addReading = (samples, r, now) => [...(samples || []).filter((s) => now - s.at < START.keepMs), { at: now, price: r.price, sol: r.sol }];

export const GRAD_SEND = "Send at least 0.6 SOL to your keeper wallet. A deposit can take a few minutes to show here.";

/**
 * Whether a waiting keeper may start. s: { stage, go (its owner pressed Start), samples, poolPrice (the Meteora pool's own price,
 * SOL per coin), blocked (someone's liquidity keeps that price from being moved) }
 * → { go: true } or { go: false, wait: "curve" | "graduating" | "press" | "thin" | "steady" | "pool", note }
 * "pool": everything else is ready and only the Meteora pool's price has to be moved to the market's.
 */
export function startDecision(s, now) {
  const no = (wait, note) => ({ go: false, wait, note });
  if (s.stage === "curve") return no("curve", "Your coin is still on its launch curve. Your SOL waits here. Press Start once it graduates.");
  if (s.stage !== "graduated") return no("graduating", "Your coin is graduating. Waiting for its new pool.");
  if (s.go !== true) return no("press", GRAD_PRESS);
  const list = (s.samples || []).filter((x) => now - x.at < START.keepMs), last = list.at(-1), recent = list.slice(-START.readings);
  if (last && last.sol < START.minMarketSol) return no("thin", `Not started yet: the coin's market holds under ${START.minMarketSol} SOL. It starts if that grows. You can withdraw any time.`);
  if (recent.length < START.readings || now - last.at > START.freshMs || last.at - recent[0].at < START.spanMs) return no("steady", "Starting: checking the price first (about 2 minutes).");
  if ((Math.max(...recent.map((x) => x.price)) / Math.min(...recent.map((x) => x.price)) - 1) * 100 > START.steadyPct) return no("steady", "Starting as soon as the price holds still for 2 minutes. It's jumping right now.");
  if (!(s.poolPrice > 0) || Math.abs(s.poolPrice / last.price - 1) * 100 > START.poolOffPct) return no("pool", s.blocked ? "Not started yet: someone's liquidity holds the Meteora pool at another price. It starts once that trades to the market's." : "Starting: moving the empty Meteora pool to the market's price.");
  return { go: true };
}

const DLMM_ID = PROGRAM_OF["meteora-dlmm"], GO_TO_A_BIN = [146, 72, 174, 224, 40, 253, 84, 174]; // sha256("global:go_to_a_bin")[0..8]
/** The price move Morph Guardian may sign: one go_to_a_bin in this pool, paid by the Guardian, nothing else (no account rent). */
export function checkSyncTx(tx, { pool, payer }) {
  const [ix] = tx.instructions, d = Uint8Array.from(ix?.data || []);
  if (tx.instructions.length !== 1 || ix.programId.toBase58() !== DLMM_ID || !GO_TO_A_BIN.every((b, i) => d[i] === b)) throw new Error("unexpected price sync; not signing");
  if (ix.keys[0]?.pubkey.toBase58() !== pool) throw new Error("the price sync is for another pool; not signing");
  if (tx.feePayer?.toBase58() !== payer || ix.keys.some((k) => k.isSigner && k.pubkey.toBase58() !== payer)) throw new Error("the price sync wants another signer; not signing");
  return true;
}
