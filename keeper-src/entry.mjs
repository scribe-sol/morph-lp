// Morph Keeper: re-morphs your Morph liquidity 24/7 from your own PC.
// Your private key stays on this computer: Morph's site only reads the pool and builds the
// transactions; this program signs them here and hands them back to send.
import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { readKey } from "./keyfile.mjs";
import { takeLock } from "./lock.mjs";
import { affordOpens, skipTinySide, fewerLegs, fitPutBack, putBackLeft, putBackFailed, putBackWaits, shortHolds } from "./afford.mjs";
import { startBatch, step, settles, seenLanded, withdrawn, opensLanded, openMaybe, triedOpen, cameOut, readable } from "./midbatch.mjs";
import { checkTx, txCostSol, priorityLamports, guardPools } from "./txguard.mjs";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519";
import { initialGenome, legsOf, creditFees, evolve, report, restGeneration, markout, resetHold, vsHoldOf } from "./swarm.mjs";
import { lsDefaults, initLS, tickLS, judgeLS, sizeLS, recordBurn, lsReport, burnableCoin } from "./laststand.mjs";
import { dustOf, leftoverSide, clampLeftover, leftoverCap, buildLeftover, addDust, subDust, reconcileDust, dustRedeposit, gasFloor, sweepableSol, keptSol, creatorFeesPct, launchLabSplit, ownCoin, inWallet, remorphFunds, firstDepositLine } from "./dust.mjs";
import { initMemory, openShape, closeShape, tickShape, pickWidth, nudge, memoryReport, widthLean, scaleLegs, lesson } from "./memory.mjs";
import { minWidthOpt, floorWidth } from "./width.mjs";
import { volShapeOn, widthFor, volLegs, ladderFactor, holdSplit, bornSplit, fetchVol, freshVol, volDue } from "./volshape.mjs";
import { pumpOpts, pumpHold, stepShift, stepCentre, upMarket, pumpReport, describePump } from "./chase.mjs";
import { quietOpts, readVolume, judgeQuiet, quietWidths, quietReport, sleepGenome } from "./quiet.mjs";
import { treasuryTxOk } from "./feesplit.mjs";
import { refreshHolder, holderActive, holderSplit, holderBalance, holderNote } from "./holder.mjs";
import { jarvisOpts, review as jarvisReview, jarvisReport, describe as describeJarvis } from "./jarvis.mjs";
import { ladderOpts, ladderTarget, ladderPlan, initLadder, recordLadder, ladderReport } from "./ladder.mjs";
import { routerOpts, routerLadder, routerPools, routerTargets, routerReport, routerIdle, readRouterVolumes, routerAwayBins, readRouterVenues, routerVenuePlan, routerLive } from "./router.mjs";
import { regimeOpts, readRegime, tickRegime, regimeReport } from "./regime.mjs";
import { crashOpts, crashArmed, YOUNG_MS, jumped, notReal, marketAgrees, tickCrash, judgeCrash, withSol, describeCrash, firedLine, backLine, crashReport } from "./crash.mjs";
import { launchOpts, launchPhase, launchHold, launchReport, countLaunch } from "./launch.mjs";
import { engineOpts, fetchPool, fetchCandles, searchShape, describeSearch, shapeTrigger, engineReport } from "./engine.mjs";
import { econOpts, econInputs, econDecision, econActive, econWidthLegs, econReport } from "./econ.mjs";
import { poolEconomics } from "../netlify/lib/economics.mjs";
import { genomeFromSwarm, quietFromGenome } from "../netlify/lib/genome.mjs";
import { hiveOpts, hiveRate, fetchCurve } from "./hive.mjs";
import { inheritOpts, econTraits, loadSeedRetry, bornLine, fetchLibrary, pickInherited } from "./inherit.mjs";
import { armorOpts, tickRange, rangePct, rescueAllowed, recordRescue, compoundDue, initTruth, truth50, truthAdd, truthOut, truthCompound, truthCard, pushEvent, telegram, armorReport, truthBasis, holdBasisFor } from "./armor.mjs";
import { policyOpts, policyStep, policyRemorphed, policyReport, describePolicy } from "./policy.mjs";
import { remorphOpts, initRemorph, seedLifetime, remorphGate, gateWithRescue, remorphWiden, recordRemorph, recordFailed, recordBlocked, tickOut, batchCost, shapeGeometry, anchorFrom, wallAbove, remorphReport, describeRemorph } from "./remorph.mjs";
import { legsForHeld } from "../netlify/lib/mix.mjs";
import { gateOpt, gateWhy, GATE_LATER } from "./gradgate.mjs";
import { sniperKeeperOpts, describeSniperKeeper, sniperRound, withBackoff } from "./sniperrun.mjs";
import { sniperReport } from "./sniper.mjs";
import { dlmmProKeeperOpts, describeDlmmPro, dlmmProRound, dlmmProReport } from "./dlmmprorun.mjs";
import { cfAddOpts, describeCfAdd, cfAddRound, cfResolve, cfAddReport } from "./cfadd.mjs";
import { solBelowOpts, initLedger, absorb, offerPlan, commitOpen, commitFailed, walletCoin as sbWalletCoin, park, reconcile, sendLegs, solOnlyLegs, wallOf, chaseOf, spentWall, say as sbSay, solBelowReport, describeSolBelow, proveWallet, strictWallet } from "./solbelow.mjs";
import { wallShadowOpts, describeWallShadow, recordSample, shadowPool, shadowDue, runShadow, shadowReport } from "./wallshadow.mjs";
import { venuesOpts, describeVenues, venueRound, venuesPending, venuesHeld } from "./venuekeep.mjs";
import { elockOpts, describeElock, elockRound } from "./elock.mjs";

const DIR = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(DIR, "settings.json"), "utf8"));
const SITE = (cfg.site || "https://morphliquidity.fun").replace(/\/$/, "");
const LOG = join(DIR, "keeper-log.txt");
const STATE = join(DIR, "state.json");
const IDLE = join(DIR, "idle.json"); // written while the keeper waits between rounds (see the end of the main loop)
// written to a second file and swapped in, so a keeper killed while saving never leaves half a state.json behind
const readState = (f) => { try { const s = JSON.parse(readFileSync(f, "utf8")); return s && typeof s === "object" ? s : null; } catch { return null; } };
const loadState = () => readState(STATE) || readState(`${STATE}.new`) || {};
let holdSaves = false; // several steps that belong together: saved in one write, at the end
const saveState = (st) => { // true once it's on disk
  if (holdSaves) return true;
  const s = JSON.stringify(st, null, 2);
  try { writeFileSync(`${STATE}.new`, s); renameSync(`${STATE}.new`, STATE); return true; }
  catch { try { writeFileSync(STATE, s); return true; } catch { return false; } } // (the swap can be refused while another program reads the file)
};
const BUILD = "__MORPH_KEEPER_BUILD__"; // site/build.ts puts the program's own hash here
const COIN = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const stamp = () => new Date().toLocaleString();
// Proof tape: every transaction this keeper sends, with the headline of what it was doing at the time
// (the last un-indented log line), published in the signed report so /live can list each action and why.
const TAPE = [];
let lastWhy = "";
const say = (m) => {
  const line = `${stamp()}  ${m}`; console.log(line); try { appendFileSync(LOG, line + "\n"); } catch {}
  const t = String(m);
  if (t && !/^\s/.test(t) && !t.startsWith("(")) lastWhy = t.replace(/\s*https?:\/\/\S+/g, "").slice(0, 120);
};
const taped = (sig) => { TAPE.push({ at: Date.now(), sig, why: lastWhy }); if (TAPE.length > 30) TAPE.splice(0, TAPE.length - 30); return sig; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadKey() {
  // Hosted keeper (run by Morph Guardian): the wallet lives in Turnkey, and Turnkey signs only what its policy allows.
  if (cfg.hosted) return { publicKey: new PublicKey(cfg.hosted.keeper), hosted: true };
  const p = join(DIR, "dev-key.txt"), who = cfg.feeSplit || cfg.policy?.mode === "lp" ? "your wallet" : "your dev wallet";
  if (!existsSync(p)) throw new Error(`dev-key.txt is missing. Paste ${who}'s private key into dev-key.txt (see README).`);
  return readKey(readFileSync(p), { who, want: cfg.devWallet });
}

async function api(path, body) {
  const r = await fetch(SITE + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}

// Instinct: the pool's price against the wider market (Jupiter's price for the coin, in SOL). A big gap means
// arbitrage is about to trade against the pool. Read-only; no key, nothing signed.
async function outsideGap(mint, poolPrice) {
  const SOL = "So11111111111111111111111111111111111111112";
  const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${mint},${SOL}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`price feed ${r.status}`);
  const j = await r.json();
  const coinUsd = Number(j?.[mint]?.usdPrice), solUsd = Number(j?.[SOL]?.usdPrice);
  if (!(coinUsd > 0 && solUsd > 0)) return { at: Date.now(), pct: null };
  return { at: Date.now(), pct: Math.round((poolPrice / (coinUsd / solUsd) - 1) * 10000) / 100 };
}

// The shape to keep: the current positions' layout around their centre (Spot = even across bins).
function legsFrom(pos) {
  const lo = Math.min(...pos.map((p) => p.lowerBinId)), hi = Math.max(...pos.map((p) => p.upperBinId));
  const c = Math.round((lo + hi) / 2), total = hi - lo + 1;
  return pos.map((p) => ({ fromOffset: p.lowerBinId - c, toOffset: p.upperBinId - c }))
    .sort((a, b) => a.fromOffset - b.fromOffset)
    .map((l) => {
      const above = Math.max(0, l.toOffset - Math.max(0, l.fromOffset) + 1);
      const below = Math.max(0, Math.min(0, l.toOffset) - l.fromOffset + 1);
      return { ...l, xValueShare: above / total, yValueShare: below / total };
    });
}

// network fees paid since the Truth Card last took them in (5,000 lamports a signature + priority fee)
let FEES_PAID = 0;
// transactions the network accepted (never reset): a batch that sent nothing (refused by checkTx, or its first send
// rejected) can tell from this, whatever FEES_PAID did meanwhile
let SENT = 0;
// An error with `unsure`: the transaction may have gone out and can still land (no answer, no final word from the chain).
const unsure = (e) => Object.assign(e, { unsure: true });
async function sendSigned(b64) {
  const r = await api("/api/send", { txs: [b64] }).catch((e) => { throw unsure(e); });
  if (r.results?.[0]?.ok) { FEES_PAID += txCostSol(b64); SENT++; }
  const x = r.results?.[0];
  if (!x?.ok) { const e = new Error(x?.err ? String(typeof x.err === "string" ? x.err : JSON.stringify(x.err)) : "send failed"); throw x?.sig && x.err ? e : unsure(e); }
  if (x.pending) {
    for (let i = 0; i < 40; i++) {
      await sleep(1500);
      const s = await api(`/api/status?sig=${x.sig}`).catch(() => ({ state: "pending" }));
      if (s.state === "confirmed") return taped(x.sig);
      if (s.state === "failed") throw new Error("failed on-chain: " + JSON.stringify(s.err));
    }
    throw unsure(new Error("not confirmed after 60s: " + x.sig));
  }
  return taped(x.sig);
}

async function main() {
  say(`Morph Keeper build ${/^[0-9a-f]{10}$/.test(BUILD) ? BUILD : "from source"}, Node ${process.versions.node}.`);
  const key = loadKey();
  // one keeper per folder (a hosted keeper: Morph Guardian already starts and stops exactly one)
  const lock = key.hosted ? { lost: () => false } : await takeLock(join(DIR, "keeper.lock"), { say });
  if (!lock) throw new Error("another copy of Morph Keeper is already running in this folder. Use that window, or close it first.");
  const me = key.publicKey.toBase58();
  // Sign a transaction with this keeper's wallet and return it base64-encoded, ready for /api/send.
  let hostedMod = null, guardianKey = null;
  if (key.hosted) {
    hostedMod = await import("../guardian-src/tk-sign.mjs");
    guardianKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(cfg.hosted.guardianKeyFile, "utf8"))));
  }
  const tkKey = key.hosted ? hostedMod.loadTurnkeyKey(cfg.hosted.turnkeyKeyFile) : null;
  async function signTx(tx) {
    if (!key.hosted) { tx.partialSign(key); return tx.serialize().toString("base64"); }
    const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const signed = await hostedMod.signTx({ key: tkKey, subOrgId: cfg.hosted.subOrgId, keeper: me, tx: raw });
    return Buffer.from(signed).toString("base64");
  }
  // The dashboard report is signed by the wallet itself, or for a hosted keeper by the Guardian that runs it.
  const signReport = (text) => key.hosted
    ? { sig: bs58.encode(ed25519.sign(new TextEncoder().encode(text), guardianKey.secretKey.slice(0, 32))), hostedBy: guardianKey.publicKey.toBase58() }
    : { sig: bs58.encode(ed25519.sign(new TextEncoder().encode(text), key.secretKey.slice(0, 32))) };
  // Every transaction the website builds is checked instruction by instruction before this keeper signs it
  // (keeper-src/txguard.mjs): only Meteora pool moves into and out of this wallet's own accounts, wrapping its
  // own SOL, its own creator-fee claims, Morph Guardian as operator, and a priority fee under the cap.
  const GUARDIAN = "D7GP66tVcLhSwTAhwcGYfFeE3dgmkhwHhC8veSvXc4mf";
  // the only Meteora pools this keeper may touch: its own pool and, once made, the Backstop's own pool. A hosted keeper:
  // its own pool and the Router pools its keeper wallet was made with, nothing else (guardian-src/hosted.mjs settings)
  const guardOpts = () => ({ me, guardian: GUARDIAN, maxPrioritySol: Number(cfg.maxPrioritySol) > 0 ? Number(cfg.maxPrioritySol) : 0.002,
    pools: guardPools(cfg, state) });
  if (cfg.devWallet && me !== cfg.devWallet) throw new Error(`dev-key.txt is the key for ${me}, but this keeper is set up for the wallet ${cfg.devWallet}. Paste that wallet's key.`);
  // Fee split (community keepers): the LP fees claimed on each re-morph go part back into the shape, part stays with
  // the owner, part goes to the Morph treasury. Not set = 100% back into the shape, as before.
  const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  // Wallet budget (settings "walletBudgetSol"): extra SOL the keeper may add from the wallet, ever. Counted in state.budgetUsed.
  const budgetSol = cfg.walletBudgetSol == null ? null : Math.max(0, Number(cfg.walletBudgetSol) || 0);
  const budgetLeft = () => budgetSol == null ? null : Math.max(0, budgetSol - (Number(state.budgetUsed) || 0));
  const split = (() => {
    const f = cfg.feeSplit; if (!f || f.enabled === false) return null;
    let p = Math.max(0, Number(f.pool) || 0), o = Math.max(0, Number(f.owner) || 0), t = Math.max(0, Number(f.treasury) || 0);
    const tw = typeof f.treasuryWallet === "string" && B58.test(f.treasuryWallet) && f.treasuryWallet !== me ? f.treasuryWallet : null;
    if (!tw) { o += t; t = 0; } // no treasury wallet set: its share stays with the owner
    // Referral: whoever referred this keeper gets part of the treasury's share (never more than it, never from the owner's)
    const rw = tw && typeof f.referrer === "string" && B58.test(f.referrer) && f.referrer !== me && f.referrer !== tw ? f.referrer : null;
    const r = rw ? Math.min(t, Math.max(0, Number(f.referral) || 0)) : 0;
    const sum = p + o + t; if (!(sum > 0)) return null;
    return { pool: p / sum, owner: o / sum, treasury: (t - r) / sum, treasuryWallet: tw, referral: r / sum, referrer: r > 0 ? rw : null };
  })();
  const pctS = (x) => `${Math.round(x * 1000) / 10}%`;
  let trigger = Number(cfg.trigger) || 0.6, cap = Number(cfg.maxReMorphsPerDay) || 24;
  const every = Math.max(30, Number(cfg.checkEverySeconds) || 60);
  const qOpt = quietOpts(cfg);
  const jOpt = jarvisOpts(cfg);
  const aOpt = armorOpts(cfg);
  const ldOpt = ladderOpts(cfg), laOpt = launchOpts(cfg), rgOpt = regimeOpts(cfg);
  const cgOpt = crashOpts(cfg); // Crash guard (keeper-src/crash.mjs, settings crashGuard / crashDrop / crashWindowMin / crashBackIn)
  const ecOpt = econOpts(cfg);
  const rtOpt = routerOpts(cfg); // Multi-pool Router: off unless router.enabled is true
  // the venue keeper's hook for Raydium CLMM / Orca moves ({ valueSol(pool), move(pool, valueSol) }: keeper-src/router.mjs
  // routerLive). null = no venue keeper: the Router reads and reports venue pools but never moves into them.
  const venueHook = null;
  const venueLive = routerLive(cfg, venueHook);
  // SOL-only wall (keeper-src/solbelow.mjs, settings policy.solBelow / policy.reoffer): off = everything as before
  const sbOpt = solBelowOpts(cfg);
  // Calm setting (netlify/lib/calmwall.mjs, settings calmWall; only with the wall): follows price up only past chaseBins and
  // chasePct, and never rebuilds the wall lower to add idle SOL: that waits until price is out of the wall
  const calmOn = cfg.calmWall === true && sbOpt.on;
  // Creator fees into the wall (keeper-src/cfadd.mjs, settings policy.creatorFeeMode "add"): off = creator fees go in with
  // re-morphs, as before
  const cfOpt = cfAddOpts(cfg, sbOpt.on);
  // settings creatorFeesPct (1–100, default 100): the share of claimed creator fees that goes into the pool; the rest
  // stays in the wallet as the owner's (state.cfKept: never swept, moved to the Backstop or put back as pool money)
  const cfPct = creatorFeesPct(cfg.creatorFeesPct);
  let cfOldSiteSaid = false;
  // Wall settings on paper (keeper-src/wallshadow.mjs, settings policy.wallShadow): off = nothing recorded, run or reported
  const wsOpt = wallShadowOpts(cfg, sbOpt);
  // Atlas (beta, off by default): the Sniper's limit orders (keeper-src/sniperrun.mjs, settings sniper.enabled) and DLMM
  // Pro (keeper-src/dlmmprorun.mjs, settings dlmmPro.enabled). Off: nothing of theirs runs, reads, sends or logs.
  const snOpt = sniperKeeperOpts(cfg), dpOpt = dlmmProKeeperOpts(cfg);
  // Raydium CLMM / Orca (beta, keeper-src/venuekeep.mjs, settings "venues"): without it nothing of theirs runs, reads, sends or logs
  const venOpt = venuesOpts(cfg);
  // Evolving Lock (keeper-src/elock.mjs, settings "lock"): without it nothing of it runs, reads, sends or logs
  const elOpt = elockOpts(cfg);
  // Deposit mix (settings "mix": "sol" | "token" | "both"; missing on older keepers = behave exactly as before). Set aside
  // while the SOL-only wall is on: with a mix the site mirrors withdrawn coin above price, which that mode never does.
  const MIX = ["sol", "token", "both"].includes(cfg.mix) && !sbOpt.on ? cfg.mix : null;
  // Evolution 2 (keeper-src/policy.mjs): only for keepers with a mix or a policy block in settings
  const pOpt = policyOpts(cfg);
  // Re-morph cost control (keeper-src/remorph.mjs): applies to every keeper
  const rmOpt = remorphOpts(cfg);
  // Minimum shape width (keeper-src/width.mjs, settings minWidthBins; off = shapes unchanged)
  const mwOpt = minWidthOpt(cfg);
  // Pump guard (keeper-src/chase.mjs, settings pumpGuard / pumpRecentreLagMin / pumpRecentreStep): off = re-centres as before
  const pgOpt = pumpOpts(cfg);
  // what /api/rebalance gets on top: only the mix, never a coin target, selling or a swap size: the keeper can't sign a
  // swap (txguard + Turnkey policy), so a batch with one built in would stall every re-morph.
  const mixArgs = () => (MIX ? { mix: MIX } : {});
  // what a built batch costs before it's signed: signatures, priority fees, and rent for new bin arrays (never refunded)
  const INIT_BIN_ARRAY = "235613b94ed44bd3", DLMM_ID = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
  const costOf = (txs) => batchCost(txs.map((tx) => ({ sigs: tx.signatures?.length || 1, priorityLamports: priorityLamports(tx.instructions),
    binArrays: tx.instructions.filter((ix) => ix.programId.toBase58() === DLMM_ID && Buffer.from(ix.data).subarray(0, 8).toString("hex") === INIT_BIN_ARRAY).length })));
  // new bin arrays a batch opens, each counted once (two opens can both carry the instruction for the same one)
  const newArrays = (txs) => new Set(txs.flatMap((tx) => tx.instructions.filter((ix) => ix.programId.toBase58() === DLMM_ID && Buffer.from(ix.data).subarray(0, 8).toString("hex") === INIT_BIN_ARRAY).map((ix) => ix.keys[1]?.pubkey.toBase58()))).size;
  // Not enough SOL for the opens (keeper-src/afford.mjs): said once, again only after 6 h or when the amount changes
  // (state.solShort: a re-morph; state.restoreHold: funds waiting in the wallet to go back)
  const payer = key.hosted ? `the keeper wallet ${me}` : "your wallet";
  const sayShort = (text, add, k = "solShort") => {
    const told = state[k];
    if (told?.saidAt && Math.abs(Date.now() - told.saidAt) < 6 * 3_600_000 && Math.abs(add - told.saidAdd) < 0.02) return;
    alert("sol", `${text} Add about ${add.toFixed(2)} SOL to ${payer}.`); state = { ...state, [k]: { ...state[k], saidAt: Date.now(), saidAdd: add } }; saveState(state);
  };
  // Putting funds back failed: the next try waits longer each time (state.putBack)
  const backOff = () => { state = { ...state, putBack: putBackFailed(state.putBack) }; saveState(state); };
  const backOffIn = () => `in ${Math.max(1, Math.ceil(((state.putBack?.until || 0) - Date.now()) / 60_000))} min`;
  // Armor alerts: a line in the log, an entry in the public feed on /live, and a Telegram message if one is set up
  const alert = (kind, text) => {
    say(text);
    if (aOpt.enabled) { state = { ...state, armorEvents: pushEvent(state.armorEvents, kind, text) }; saveState(state); telegram(aOpt, `Morph keeper (${(cfg.coin || COIN).slice(0, 4)}…): ${text}`); }
  };
  // Wallet dust (keeper-src/dust.mjs): what an open left in the wallet (its small safety margin). It is pool money:
  // counted in the Truth Card and put back on the next re-morph, never as new money.
  const keepDust = (add) => {
    const a = dustOf({ dust: add });
    if (!(a.sol > 0 || a.coin > 0)) return;
    state = { ...state, dust: addDust(state.dust, a) }; saveState(state);
  };
  // SOL-only wall: the bought-coin ledger (state.solBelow), and never counting coin the wallet no longer holds
  const sbSet = (L) => { state = { ...state, solBelow: { ...L, at: Date.now() } }; saveState(state); };
  // a wallet balance's coin, or NaN when it wasn't read (then nothing is proven from it)
  const sbTok = (b) => (b && b.token != null && Number.isFinite(Number(b.token)) ? Number(b.token) : NaN);
  const sbCheck = (bal) => {
    // (a reading without a token balance is no reading: the ledger is never wiped by a missing number)
    if (!sbOpt.on || !bal || !Number.isFinite(Number(bal.sol)) || bal.token == null || !Number.isFinite(Number(bal.token))) return;
    const c = reconcile(state.solBelow, ownCoin(Number(bal.token) || 0, state));
    if (!c.shrunk) return;
    sbSet(c.L);
    say(`SOL-only wall: the wallet holds less coin than counted (spent, sent or burned), so ${Math.round(c.shrunk.parked + c.shrunk.bought).toLocaleString()} coin no longer counts${c.shrunk.bought > 0 ? ` (${Math.round(c.shrunk.bought).toLocaleString()} of it bought coin, never offered now)` : ""}.`);
  };
  // never assume it's still there: shrink it to what the wallet really holds (after what state.restore claims)
  const checkDust = (bal) => {
    sbCheck(bal);
    const c = reconcileDust(state.dust, bal, state.restore);
    if (!c.shrunk) return;
    state = { ...state, dust: c.dust }; saveState(state);
    say(`Wallet dust: the wallet holds less than the re-morph leftovers counted (spent, paid in fees or burned), so ${c.shrunk.sol > 0 ? `${c.shrunk.sol.toFixed(6)} SOL` : ""}${c.shrunk.sol > 0 && c.shrunk.coin > 0 ? " + " : ""}${c.shrunk.coin > 0 ? `${Math.round(c.shrunk.coin).toLocaleString()} coin` : ""} no longer counts. Now ${c.dust.sol.toFixed(6)} SOL + ${Math.round(c.dust.coin).toLocaleString()} coin.`);
  };
  say(`Morph Keeper running for ${me}`);
  // keeper-src/swarm.mjs: vsHold = (end value + LP fees + anything withdrawn) − (start holdings + anything added), all at end prices
  say(`Instinct: agents are scored on vs just holding (end value + fees + anything withdrawn, minus what they held at the start + anything added, all at today's price), so coin sold into a pump counts against them. Memory picks widths the same way.${cfg.swarm?.netFitness === false ? " (swarm.netFitness: false no longer switches this off: fees alone can't win.)" : ""}`);
  if (aOpt.enabled) say(`Armor: Range Rescue ${aOpt.rescue ? "on" : "off"}, auto-compound ${aOpt.compound ? `at ${aOpt.compoundAtSol} SOL of fees` : "off"}, Truth Card on${aOpt.telegram ? ", Telegram alerts on" : ""}.`);
  if (split) say(`Fee split: ${pctS(split.pool)} of LP fees back into your shape, ${pctS(split.owner)} to your wallet${split.treasury ? `, ${pctS(split.treasury)} to the Morph treasury ${split.treasuryWallet}` : ""}${split.referrer ? `, ${pctS(split.referral)} to the wallet that referred you ${split.referrer}` : ""}.`);
  if (cfg.backstopPool?.enabled === true) say(`Fee Ladder: ${ldOpt.enabled ? `on. The share in the Backstop's higher-fee pool follows volatility (${Math.round(ldOpt.minShare * 100)}–${Math.round(ldOpt.maxShare * 100)}%), moved at most every ${ldOpt.everyMin} min` : "off in settings"}.`);
  say(rtOpt.enabled ? `Multi-pool Router: on. Every ${rtOpt.everyMinutes} min it weights the liquidity across this coin's pools by where the volume trades${cfg.backstopPool?.enabled === true ? " (it moves value between the main and 2% pools in place of the Fee Ladder's volatility target; other pools are report-only)" : " (no Backstop pool, so report-only)"}.` : "Multi-pool Router: off (turn on with router.enabled in settings).");
  say(`Regime: ${rgOpt.enabled ? `on. Reads the pool's 5-minute candles every ${rgOpt.everyMin} min; when the market switches between chop, trend, pump, dump and quiet, the Swarm evolves early` : "off in settings"}.`);
  say(`Launch Armor: ${laOpt.enabled ? `on for a pool's first ${laOpt.hours}h (wider shape, ${laOpt.minMinutesBetween} min between price re-morphs, ${laOpt.slippagePct}% slippage${laOpt.pauseMarketMaker ? ", no market-maker top-ups" : ""})` : "off in settings"}. JIT Watch: on.`);
  say(describeCrash(cgOpt));
  say(`Pool economics: ${ecOpt.enabled ? `on. Every ${ecOpt.everyHours}h it re-reads whether this pool pays a position this size, sets the next shape's width and side from it, and warns (it never withdraws) when the pool isn't paying` : "off in settings"}.`);
  // Species: inherited newborns match coins on the traits pool economics reads, so they need it on
  const inOpt = inheritOpts(cfg);
  say(`Inherited newborns: ${!inOpt.enabled ? "off in settings" : !ecOpt.enabled ? "off while pool economics is off (coins are matched on what it reads)" : "on. When Jarvis retires an agent, the newborn starts from a shape that worked on a similar coin"}.`);
  say(describeRemorph(rmOpt));
  say(describePolicy(pOpt));
  if (mwOpt) say(`Minimum shape width: ${mwOpt} bins. Any narrower main-pool shape is widened around price to at least that (within the 69-bins-a-position, 120-bins-from-price limits).`);
  say(describePump(pgOpt));
  if (sbOpt.on) say(describeSolBelow(sbOpt));
  else if (sbOpt.refused) say(`SOL-only wall (policy.solBelow): not used, ${sbOpt.refused}. Running as if it were off.`);
  if (cfg.creatorFeesToPool !== false && cfPct < 100) say(`Creator fees: ${cfPct}% of what's claimed goes into the pool, the other ${100 - cfPct}% stays in your wallet (creatorFeesPct).`);
  if (cfOpt.on || cfOpt.refused) say(describeCfAdd(cfOpt));
  if (wsOpt.on || wsOpt.refused) say(describeWallShadow(wsOpt));
  if (snOpt.on || snOpt.refused) say(describeSniperKeeper(snOpt));
  if (dpOpt.on || dpOpt.refused) say(describeDlmmPro(dpOpt));
  if (venOpt.on || venOpt.refused) say(describeVenues(venOpt));
  if (elOpt.on || elOpt.refused) say(describeElock(elOpt));
  say(MIX ? `Deposit mix: ${MIX === "sol" ? "SOL only" : MIX === "token" ? "tokens only" : "SOL + tokens"}. The keeper never swaps; whatever the wallet holds goes back into the pool (a side with no legs gets mirrored legs). Market-maker coin top-ups ${cfg.marketMaker?.enabled === true ? "on" : "off (turn on with marketMaker.enabled: true)"}. Truth Card scored against holding ${holdBasisFor(MIX) === "mix" ? "the mix you put in" : holdBasisFor(MIX) === "sol" ? "SOL" : "the token"}.`
    : sbOpt.on && cfg.mix ? `Deposit mix "${cfg.mix}": set aside while the SOL-only wall is on (it would put withdrawn coin back above price).` : "Deposit mix: not set in settings (older keeper), so it runs as before.");
  const swapKeys = ["coinTarget", "allowSell", "maxSwapPct"].filter((k) => cfg[k] != null);
  if (swapKeys.length) say(`Settings ${swapKeys.join(", ")} ignored: the keeper never swaps.`);
  say(`Pool ${cfg.pool}. Checks every ${every}s; re-morphs when price drifts ${Math.round(trigger * 100)}% of the way to the edge. Leave this window open.`);
  let legs = null; const done = [];
  let state = loadState(); // { legs, sol, coin }: the shape and amounts Morph should have in the pool
  const rawRemorph = state.remorph;
  state = { ...state, remorph: initRemorph(state.remorph, { lastAt: state.lastRemorphAt }) };
  // lifetime re-morph counter (report remorph.total): a keeper from before it starts from its Truth Card's re-morph
  // count, marked as a lower bound; the counters are saved now so countingSince stays put
  if (!(rawRemorph && rawRemorph.total != null) && state.truth?.compounds > 0)
    state = { ...state, remorph: seedLifetime({ ...state.remorph, total: undefined }, { compounds: state.truth.compounds, since: state.truth.startAt }) };
  if (!(rawRemorph && rawRemorph.total != null)) saveState(state);
  // SOL-only wall: a damaged ledger reads as no bought coin (nothing offered); it never stops the keeper
  if (sbOpt.on) {
    // (a ledger saved before proven wallet coin was tracked: its wallet part isn't offered until proven again)
    const { L, unproven } = strictWallet(state.solBelow);
    if (unproven > 0) say(`SOL-only wall: ${Math.round(unproven).toLocaleString()} bought coin in the wallet was counted before this keeper proved where its bought coin is, so it stays in the wallet (still counted, never offered) unless a later batch proves it.`);
    if (L.damaged) say("SOL-only wall: the bought-coin ledger in state.json was damaged, so it starts over with no bought coin (nothing is offered until the wall buys again).");
    else if (L.coin > 0) say(sbSay.holding(L));
    sbSet(L);
  } else if (state.solBelow || state.sbWall || state.bpSolOnly) {
    // Off after having been on: while off, the pool runs the old way (wallet coin above price, the ledger's coin sold or
    // moved), so nothing the ledger knew still holds. Its coin, cost, snap and parked count are dropped (lifetime counters
    // kept) and the next time it's turned on starts over with a fresh switch-over: no coin is ever offered on an old count.
    const L = initLedger(state.solBelow);
    const { sbWall, bpSolOnly, ...rest } = state;
    state = { ...rest, solBelow: { ...L, coin: 0, cost: 0, snap: null, parked: 0, at: Date.now() } }; saveState(state);
  }
  // Species: the quiet / sleep thresholds of the genome this Swarm was born from (kept in state, so a restart keeps them)
  if (state.genomeSleep) Object.assign(qOpt, quietFromGenome({ sleep: state.genomeSleep }, qOpt));
  // Site engine (settings.shape.engine = "site"): the keeper runs the website's shape search itself and keeps
  // that shape instead of the Swarm. See keeper-src/engine.mjs.
  const eOpt = engineOpts(cfg);
  const swarmOn = cfg.swarm?.enabled !== false && !eOpt.on;
  if (eOpt.on && !state.engineSince) { state = { ...state, engineSince: Date.now() }; saveState(state); }
  // Volatility shape (keeper-src/volshape.mjs, settings swarm.volShape; off = nothing below changes)
  const vsOn = swarmOn && volShapeOn(cfg);
  // (also while the Backstop is still about to move to its own pool: that move takes its whole share there)
  const vsSeparate = () => bpOn() && (!!state.bpMigrated || (!sbOpt.on && (state.bpFails || 0) < 3 && (state.volShape?.bpNoPool || 0) < 3));
  // how wide a shape opens now (null: off, or no reading)
  const vsWidth = async (separate) => {
    if (!vsOn || !state.swarm) return null;
    if (volDue(state.volShape)) {
      const vol = await fetchVol(cfg.pool), { failedAt, ...was } = state.volShape || {};
      state = { ...state, volShape: vol != null ? { ...was, at: Date.now(), vol } : { ...was, failedAt: Date.now() } }; saveState(state);
      if (vol == null) say("Volatility shape: couldn't read the candles. Trying again in a few minutes.");
    }
    return widthFor(freshVol(state.volShape), { separate });
  };
  // the Swarm's legs; with the volatility shape on, its split is kept in range first (evolution, Jarvis and Memory all pass here)
  const swarmLegs = () => {
    if (vsOn) state.swarm.weights = holdSplit(state.swarm.weights, { separate: vsSeparate() });
    return legsOf(state.swarm);
  };
  let engineLive = false; // the legs in use came from the site engine (the search already fit them to volatility)
  async function engineLegs(pos, why) {
    const s0 = pos.summary;
    try {
      say(why === "start" ? "Site engine: reading this pool's candles from Meteora and searching for a shape (the same search as the website)..." : "Site engine: price forced a re-morph, so searching again on fresh candles first...");
      const info = await fetchPool(cfg.pool);
      const candles = await fetchCandles(cfg.pool, eOpt.historyDays);
      const valueY = s0 ? s0.amountY + s0.amountX * (Number(pos.price) || 0) : 0;
      const r = searchShape(candles, info, { valueY, remorphCostY: Number(state.remorphCostSol) > 0 ? state.remorphCostSol : 0.003 }, eOpt);
      state = { ...state, engine: r }; saveState(state);
      say(describeSearch(r));
      if (eOpt.useShapeTrigger) trigger = shapeTrigger(r);
      engineLive = true;
      return r.legs;
    } catch (e) {
      state = { ...state, engine: { ...(state.engine || {}), failedAt: Date.now(), why: e.message } }; saveState(state);
      say(`Site engine: couldn't search right now (${e.message}).${state.engine?.legs?.length ? " Keeping the last shape it found." : " Using the base shape until it can."}`);
      return null;
    }
  }
  let swarmMinutes = Math.max(15, Number(cfg.swarm?.generationMinutes) || 60);
  // Auto settings: once a day Jarvis re-reads the coin (/api/autotune) and re-tunes the settings the user didn't change
  // on the keeper page. Bounded: every value is clamped to the same range the keeper page allows.
  const autoOn = cfg.auto?.enabled === true, autoLocked = new Set(Array.isArray(cfg.auto?.locked) ? cfg.auto.locked : []);
  const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v)));
  async function retune() {
    if (!autoOn || Date.now() - (state.autoAt || 0) < 24 * 3_600_000) return;
    state = { ...state, autoAt: Date.now() }; saveState(state);
    try {
      const j = await (await fetch(`${SITE}/api/autotune?pool=${cfg.pool}`)).json();
      if (!j?.settings) return;
      const t = j.settings, was = { trigger, cap, swarmMinutes, slip: cfg.slippagePct, cAt: aOpt.compoundAtSol, cH: aOpt.compoundEveryHours };
      if (!autoLocked.has("trigger") && !(eOpt.on && eOpt.useShapeTrigger && engineLive)) trigger = clampN(t.trigger, 0.3, 0.9);
      if (!autoLocked.has("maxReMorphsPerDay")) cap = Math.round(clampN(t.maxReMorphsPerDay, 1, 48));
      if (!autoLocked.has("generationMinutes")) swarmMinutes = Math.round(clampN(t.generationMinutes, 15, 240));
      if (!autoLocked.has("slippagePct")) cfg.slippagePct = clampN(t.slippagePct, 0.5, 5);
      if (!autoLocked.has("compoundAtSol")) aOpt.compoundAtSol = clampN(t.compoundAtSol, 0.005, 5);
      if (!autoLocked.has("compoundEveryHours")) aOpt.compoundEveryHours = clampN(t.compoundEveryHours, 0.5, 48);
      const changed = [was.trigger !== trigger && `re-morph at ${Math.round(trigger * 100)}% to the edge`, was.cap !== cap && `max ${cap} re-morphs a day`,
        was.swarmMinutes !== swarmMinutes && `evolves every ${swarmMinutes} min`, was.slip !== cfg.slippagePct && `${cfg.slippagePct}% slippage`,
        (was.cAt !== aOpt.compoundAtSol || was.cH !== aOpt.compoundEveryHours) && `compounds at ${aOpt.compoundAtSol} SOL after ${aOpt.compoundEveryHours}h`].filter(Boolean);
      state = { ...state, auto: { at: Date.now(), profile: j.profile, reasons: (j.reasons || []).slice(0, 8) } }; saveState(state);
      if (changed.length) alert("auto", `Jarvis re-tuned the settings (${j.profile} coin): ${changed.join(", ")}.`);
      else say(`Jarvis checked the coin (${j.profile}): settings still fit, nothing changed.`);
    } catch (e) { say(`Auto re-tune skipped this time: ${String(e?.message ?? e)}`); }
  }
  let lastReport = 0;
  let sbNearSaid = false; // SOL-only wall: "price is above the wall" said once per episode
  // the swarm report is signed with the dev wallet, so the dashboard only shows reports really from this keeper
  const lsOpt = { ...lsDefaults, ...(cfg.lastStand || {}) };
  // Only signs a transaction made of compute-budget settings and BurnChecked of our own coin, at most `maxRaw`.
  const burnOnly = (tx, maxRaw) => {
    const TOKEN = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"], CB = "ComputeBudget111111111111111111111111111111";
    let burns = 0;
    for (const ix of tx.instructions) {
      const pid = ix.programId.toBase58();
      if (pid === CB) continue;
      if (!TOKEN.includes(pid) || ix.data[0] !== 15 || ix.keys[1]?.pubkey.toBase58() !== (cfg.coin || COIN) || ix.keys[2]?.pubkey.toBase58() !== me) return false;
      if (Buffer.from(ix.data).readBigUInt64LE(1) > maxRaw) return false;
      burns++;
    }
    return burns === 1;
  };
  // Only signs a LaunchLab/CPMM creator-fee claim: paid by the dev wallet, and every instruction goes to compute
  // budget, Raydium LaunchLab, Raydium CPMM, or the token / associated-token programs.
  const claimOnly = (vtx) => {
    const ok = new Set(["ComputeBudget111111111111111111111111111111", "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"]);
    const keys = vtx.message.staticAccountKeys.map((k) => k.toBase58());
    if (keys[0] !== me) return false;
    return vtx.message.compiledInstructions.length > 0 && vtx.message.compiledInstructions.every((ix) => ok.has(keys[ix.programIdIndex]));
  };
  // Only signs the treasury's share of the fee split: compute budget, SOL to the treasury, the treasury's own token
  // account for this coin (created if missing) and coin into exactly that account. Nothing else, nothing more: the SOL
  // and coin caps are totals for the whole transaction (feesplit.mjs adds up every transfer), and the priority fee is capped.
  const splitOnly = (tx, treasury, maxLamports, maxCoin) => treasuryTxOk(tx, { me, mint: cfg.coin || COIN, treasury, maxLamports, maxCoin });
  // send the treasury what it's owed once it adds up to something worth a transaction (smaller bits wait)
  // send the treasury (and the referrer, if any) what they're owed once it adds up to something worth a transaction
  async function payOne(price, wallet, k, label) {
    const sp = state.split || {};
    const sol = sp[`owed${k}Sol`] || 0, coin = sp[`owed${k}Coin`] || 0;
    const sendSol = sol >= 0.002 ? sol : 0, sendCoin = coin * price >= 0.002 ? coin : 0;
    if (!sendSol && !sendCoin) return;
    try {
      const f = await api("/api/fee-split", { owner: me, treasury: wallet, mint: cfg.coin || COIN, sol: sendSol, coin: sendCoin });
      const tx = Transaction.from(Buffer.from(f.tx, "base64"));
      if (!splitOnly(tx, wallet, BigInt(Math.floor(sendSol * 1e9)), sendCoin)) throw new Error(`${label} transaction has unexpected instructions, refusing to sign`);
      const sig = await sendSigned(await signTx(tx));
      const cur = state.split || {};
      state.split = { ...cur, [`owed${k}Sol`]: sol - sendSol, [`owed${k}Coin`]: coin - sendCoin, [`paid${k}Sol`]: (cur[`paid${k}Sol`] || 0) + sendSol, [`paid${k}Coin`]: (cur[`paid${k}Coin`] || 0) + sendCoin, [`last${k}Paid`]: Date.now() };
      saveState(state);
      say(`  ${label} share sent: ${sendSol.toFixed(4)} SOL${sendCoin ? ` + ${Math.round(sendCoin).toLocaleString()} coin` : ""}  https://solscan.io/tx/${sig}`);
    } catch (e) { say(`  ${label} share not sent yet (${e.message}); it stays in your wallet and is tried again next re-morph.`); }
  }
  // Holder rate (keeper-src/holder.mjs): the fee split for this re-morph. Only read when the split pays Morph a cut;
  // a wallet holding 2,000,000+ Morph (seen on reads 6h apart) pays half of it. A failed read = the normal split.
  async function splitNow() {
    if (!split?.treasuryWallet) return split;
    const prev = state.holder || null, now = Date.now();
    const rec = await refreshHolder(prev, { now, read: async () => holderBalance(await Promise.race([api(`/api/holder?wallet=${me}`), sleep(15_000).then(() => { throw new Error("timed out"); })]), me) });
    if (rec !== prev) { state = { ...state, holder: rec }; saveState(state); }
    const on = holderActive(rec, now);
    // said once when it turns on and once when it turns off (the last state is kept in state.holderOn)
    const note = holderNote(state.holderOn, on, rec);
    if (note) { say(`  ${note}`); state = { ...state, holderOn: on }; saveState(state); }
    return holderSplit(split, on);
  }
  // the LP fees a re-morph claimed (fy SOL, fx coin), shared out by the split sx: what is owed is sent by payTreasury
  const bookSplit = (sx, fy, fx, px) => {
    const sp = state.split || {}, v = fy + fx * px;
    state = { ...state, split: { ...sp, toPool: (sp.toPool || 0) + v * sx.pool, toOwner: (sp.toOwner || 0) + v * sx.owner,
      owedSol: (sp.owedSol || 0) + fy * sx.treasury, owedCoin: (sp.owedCoin || 0) + fx * sx.treasury,
      owedRefSol: (sp.owedRefSol || 0) + fy * (sx.referral || 0), owedRefCoin: (sp.owedRefCoin || 0) + fx * (sx.referral || 0) } };
  };
  async function payTreasury(price) {
    if (split?.treasuryWallet) await payOne(price, split.treasuryWallet, "", "treasury");
    if (split?.referrer) await payOne(price, split.referrer, "Ref", "referrer");
  }
  const splitReport = () => split ? { pool: split.pool, owner: split.owner, treasury: split.treasury, treasuryWallet: split.treasuryWallet,
    toPool: state.split?.toPool || 0, toOwner: state.split?.toOwner || 0, toTreasury: (state.split?.paidSol || 0), treasuryCoin: state.split?.paidCoin || 0, owedSol: state.split?.owedSol || 0,
    referral: split.referral || 0, referrer: split.referrer || null, toReferrer: state.split?.paidRefSol || 0, referrerCoin: state.split?.paidRefCoin || 0, owedRefSol: state.split?.owedRefSol || 0, ...holderReport() } : null;
  // the holder rate in the report, only while it applies (else nothing is added: the report is as before)
  const holderReport = () => { const h = holderSplit(split, holderActive(state.holder, Date.now())); return h === split ? {} : { owner: h.owner, treasury: h.treasury, referral: h.referral, holder: { normalCut: h.normalCut, holderCut: h.holderCut } }; };
  // Instinct summary for the report: fees vs what price moves took, all time and this generation, and the outside price gap
  function instinctReport() {
    const g = state.swarm; if (!g) return null;
    const ids = ["scalper", "flank", "backstop"], sum = (o) => ids.reduce((t, id) => t + (Number(o?.[id]) || 0), 0);
    const r = (x) => Math.round(x * 1e6) / 1e6;
    const fees = sum(g.total), lost = sum(g.lossTotal), feesGen = sum(g.fees), lostGen = sum(g.loss);
    const vh = vsHoldOf(g);
    return { netFitness: true, scoredOn: "vsHold", vsHoldGen: vh ? r(sum(vh)) : null, since: g.lossSince || null, feesTotal: r(fees), lossTotal: r(lost), lossGen: r(lostGen), feesGen: r(feesGen),
      gapPct: state.gap?.pct ?? null, gapAt: state.gap?.at ?? null };
  }
  // ---- Species (roadmap phase 4): genomes ----
  // This Swarm as a Shape Genome, published in the report so others can copy it (netlify/lib/genome.mjs)
  function genomeOut() {
    if (!state.swarm) return null;
    try {
      const share = bpOn() && state.bpMigrated && Number.isFinite(state.ladderNow?.plan?.share) ? state.ladderNow.plan.share : null;
      return genomeFromSwarm(state.swarm, { quiet: qOpt, backstopShare: share, traits: state.econTraits || undefined,
        origin: { pool: cfg.pool, owner: me, mint: cfg.coin || COIN }, parent: state.genomeParent || undefined });
    } catch { return null; }
  }
  // A new Swarm: from the genome in settings ("genome": a genome file or an id "<pool>:<owner>"), else the base shape.
  // Never over a running Swarm: this only runs when there's none.
  async function birth() {
    let seed = null;
    if (cfg.genome) {
      // a one-off network / server failure is tried again (3 tries, 10 s apart) before falling back for good
      const what = typeof cfg.genome === "string" ? `"${cfg.genome.slice(0, 100)}"` : "the genome in settings";
      try { seed = await loadSeedRetry(cfg.genome, { site: SITE, attempts: 3, waitMs: 10_000, onRetry: (e, i) => say(`Genome: couldn't load ${what} (${String(e?.message ?? e)}). Trying again in 10 s (try ${i + 1} of 3)...`) }); }
      catch (e) { say(`Genome: couldn't load ${what} (${String(e?.message ?? e)})${e?.transient ? ` after ${e.attempts || 3} tries` : ""}. Starting from the base shape; this Swarm keeps it (the genome is only read when a Swarm is born).`); }
    }
    if (!seed) {
      Object.assign(qOpt, quietOpts(cfg)); // no genome thresholds left over from an earlier Swarm
      state = { ...state, swarm: initialGenome(), swarmPending: true, genomeParent: undefined, genomeSleep: undefined }; saveState(state);
      say("The Swarm is born: Scalper 40%, Flank 35%, Backstop 25% of the liquidity.");
      return;
    }
    Object.assign(qOpt, quietOpts(cfg), quietFromGenome(seed.genome, quietOpts(cfg)));
    state = { ...state, swarm: seed.swarm, swarmPending: true, genomeParent: seed.parent, genomeSleep: seed.genome.sleep || undefined }; saveState(state);
    say(bornLine(seed));
    if (seed.problems.length) say(`  Genome adjusted to the keeper's limits: ${seed.problems.slice(0, 3).join("; ")}.`);
    if (seed.genome.sleep) say(`  Quiet below ${Math.round(qOpt.enterPct * 100)}% of a normal hour's volume, asleep below ${Math.round(qOpt.sleepPct * 100)}% (from the genome).`);
  }
  // Inherited newborns: genomes from similar coins, refreshed every 6h (the last good list is kept in state)
  async function refreshLibrary() {
    if (!inOpt.enabled || !swarmOn || !state.swarm || jOpt.enabled === false || !state.econTraits) return;
    const lib = state.genomeLib || {};
    if (Date.now() - (lib.tried || 0) < (lib.failSaid ? 1 : inOpt.everyHours) * 3_600_000) return;
    try {
      const genomes = await fetchLibrary(state.econTraits, { site: SITE, exclude: `${cfg.pool}:${me}` });
      state = { ...state, genomeLib: { at: Date.now(), tried: Date.now(), genomes } };
      if (!lib.at) say(`Inherited newborns: ${genomes.length} genome${genomes.length === 1 ? "" : "s"} from other coins on hand.`);
    } catch (e) {
      if (!lib.failSaid) say(`Inherited newborns: couldn't load genomes from other coins (${String(e?.message ?? e)}). Jarvis uses random widths until it can.`);
      state = { ...state, genomeLib: { ...lib, tried: Date.now(), failSaid: true } };
    }
    saveState(state);
  }
  // The Hive: what other coins' pools learned about widths, refreshed every 6h (the last good answer is kept in state)
  const hvOpt = hiveOpts(cfg);
  async function refreshHive() {
    const h = state.hive || {};
    if (!hvOpt.enabled || !swarmOn || !state.swarm || Date.now() - (h.tried || 0) < (h.curve ? hvOpt.everyHours : 1) * 3_600_000) return;
    try {
      const curve = await fetchCurve({ site: SITE, exclude: cfg.pool });
      state = { ...state, hive: { at: Date.now(), tried: Date.now(), curve } };
      if (!h.curve) say(`The Hive: connected. It has learned from ${curve.coins} coins over ${curve.days} days of trading.`);
    } catch { state = { ...state, hive: { ...h, tried: Date.now() } }; } // no Hive: the keeper learns alone, as before
    saveState(state);
  }
  const hiveCurve = () => (hvOpt.enabled && Date.now() - (state.hive?.at || 0) < hvOpt.staleDays * 86_400_000 ? state.hive?.curve : null);
  const inheritHook = () => !inOpt.enabled || !state.genomeLib?.genomes?.length ? undefined
    : (agent, oldWidth, widths, rand) => pickInherited(agent, oldWidth, widths, state.genomeLib.genomes, state.econTraits, rand, { minSimilarity: inOpt.minSimilarity, selfId: `${cfg.pool}:${me}` });
  // Pools Morph created (report.poolsCreated): the main pool, when the setup says Morph's site created it (settings
  // poolCreated: { at, hadNone: true } for a coin that had no pool; the keeper can't see who created a pool itself), and
  // the 2% pool, when this keeper created it (not found). Keepers from before this, and pools made elsewhere: not listed.
  const poolsCreatedReport = () => {
    const out = [], pc = cfg.poolCreated;
    if (pc === true || (pc && typeof pc === "object" && pc.byMorph !== false))
      out.push({ pool: cfg.pool, role: "main", at: Number(pc?.at) > 0 ? Number(pc.at) : null, hadNone: pc?.hadNone === true, source: "settings" });
    if (state.bpCreated?.pool) out.push({ pool: state.bpCreated.pool, role: "backstop", at: Number(state.bpCreated.at) || null, hadNone: false, source: "keeper" });
    return out.length ? out : undefined;
  };
  async function publish() {
    try {
      // site engine: no Swarm, so the report carries the engine's pick instead of agents
      const head = swarmOn ? null : { pool: cfg.pool, owner: me, at: Date.now(), startedAt: state.engineSince || undefined, agents: [], engine: engineReport(state.engine), feeSplit: splitReport() || undefined, budget: budgetSol == null ? undefined : { limitSol: budgetSol, usedSol: Number(state.budgetUsed) || 0 } };
      const body = ({ ...(head || report(state.swarm, { pool: cfg.pool, owner: me, minutes: swarmMinutes, backstopPool: state.bpMigrated ? state.bpPool : null, memory: state.memory ? memoryReport(state.memory) : null, lastStand: state.ls ? lsReport(state.ls, lsOpt) : null, quiet: qOpt.enabled !== false ? quietReport(state.quiet, state.swarm?.liveWidths) : null, jarvis: jOpt.enabled !== false ? jarvisReport(state.jarvis) : null, feeSplit: splitReport(), instinct: instinctReport(), genome: genomeOut(), seededFrom: state.genomeParent || null, budget: budgetSol == null ? null : { limitSol: budgetSol, usedSol: Number(state.budgetUsed) || 0 } })),
        armor: aOpt.enabled ? armorReport(state, state.truthCard || null) : undefined,
        ladder: bpOn() && state.bpMigrated ? ladderReport(state.ladder, state.ladderNow?.plan, state.ladderNow?.t) : undefined,
        router: rtOpt.enabled ? state.routerNow || undefined : undefined,
        launch: state.launchPhase ? launchReport(state.launchPhase, laOpt, state.launchCount || null) : undefined,
        poolsCreated: poolsCreatedReport(),
        jit: state.jit || undefined,
        hive: hiveCurve() ? { at: state.hive.at, coins: state.hive.curve.coins, days: state.hive.curve.days } : undefined,
        crash: crashReport(state.crash, inWallet(state).sol),
        regime: regimeReport(state.regime) || undefined, economics: ecOpt.enabled ? econReport(state.econ) || undefined : undefined,
        policy: policyReport(state.policy, pOpt) || undefined, mix: MIX || undefined, pumpGuard: pumpReport(state.pumpGuard, pgOpt) || undefined,
        solBelow: solBelowReport(state.solBelow, sbOpt),
        creatorFeeAdd: cfOpt.on ? cfAddReport(state.cfAdd, cfOpt) : undefined,
        wallShadow: wsOpt.on ? shadowReport(state.wallShadow) : undefined,
        sniper: snOpt.on ? sniperReport(state.sniper, snOpt, Number(state.sniperPx?.[state.sniperPx.length - 1]?.[1]) || 0) || undefined : undefined,
        dlmmPro: dpOpt.on ? dlmmProReport(state.dlmmPro, dpOpt) || undefined : undefined,
        remorph: remorphReport(state.remorph, Date.now(), rmOpt, { unclaimedSol: state.feesNowSol || 0 }),
        tape: TAPE.length ? TAPE.slice() : undefined });
      // the server takes reports up to 60 KB: the tape is the first thing to go if a report runs long, then the
      // router's reasons and idle lines, then the genome's traits and results
      let text = JSON.stringify(body);
      if (text.length > 55_000 && body.tape) { delete body.tape; text = JSON.stringify(body); }
      if (text.length > 55_000 && body.router && (body.router.reasons || body.router.idle)) {
        const { reasons, idle, ...rest } = body.router; body.router = rest; text = JSON.stringify(body);
      }
      if (text.length > 55_000 && body.genome && (body.genome.traits || body.genome.results)) {
        const { traits, results, ...rest } = body.genome; body.genome = rest; text = JSON.stringify(body);
      }
      const { sig, hostedBy } = signReport(text);
      await api("/api/swarm", { report: text, sig, hostedBy }); lastReport = Date.now();
    } catch (e) { if (Date.now() - lastReport > 30 * 60_000) say(`(couldn't publish the swarm report: ${e.message})`); }
  }

  // SOL-only wall, nothing in the pool and nothing to put back yet: the Truth Card (what the position holds is in the
  // wallet now: SOL it pulled, bought and parked coin) and the signed report keep updating meanwhile.
  async function sbIdle(pos, bal, L) {
    if (!sbOpt.on) return;
    const px = Number(pos?.price) || 0;
    if (aOpt.enabled && state.truth && px > 0) {
      const wal = inWallet(state);
      // (the 2% pool still holds its share: counted, or the card would show it as lost)
      const bs = bpOn() && state.bpMigrated && bpPoolAddr() ? (await api(`/api/positions?pool=${bpPoolAddr()}&owner=${me}`).catch(() => null))?.summary : null;
      const sol = Math.max(wal.sol, Math.min(Number(state.sol) || 0, Number(bal?.sol) || 0)) + (bs ? bs.amountY + bs.feeY : 0), coin = wal.coin + sbWalletCoin(L).total + (bs ? bs.amountX + bs.feeX : 0);
      idleCard(px, sol, coin);
    }
    if ((swarmOn || eOpt.on) && Date.now() - lastReport > 5 * 60_000) await publish();
  }
  // the Truth Card in a round that doesn't reach the main block (the wall waiting in the wallet, the crash guard out)
  function idleCard(price, sol, coin) {
    if (!aOpt.enabled || !state.truth || !(price > 0)) return;
    const feesTotal = state.swarm?.total ? Object.values(state.swarm.total).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
    if (FEES_PAID > 0) { state.truth.networkFeesSol = (state.truth.networkFeesSol || 0) + FEES_PAID; FEES_PAID = 0; }
    state = { ...state, truthCard: truthCard(state.truth, { sol, coin, price, feesTotal, now: Date.now(), dust: dustOf(state), burned: { coin: state.ls?.totalCoin || 0, sol: state.ls?.totalSol || 0 } }) }; saveState(state);
  }

  // Wall settings on paper (only with policy.wallShadow on): one price sample a round, and at most every 6h the paper
  // replay of other wall settings (a few seconds at most (5 s limit)). Paper only: it never signs, sends or changes a setting, and nothing
  // in it can stop the round.
  function wsRound(pos) {
    try {
      const now = Date.now(), s = pos?.summary, px = Number(pos?.price) || 0;
      let st = recordSample(state.wallShadow, { now, bin: pos?.activeBinId, price: px, pool: cfg.pool });
      if (shadowDue(st, now)) {
        const r = runShadow(st, { now, current: sbOpt, legs: state.legs || legs, anchor: state.remorph?.anchor, cfg, every, positions: pos?.positions?.length || 0,
          wallSol: s ? s.amountY + s.feeY + (s.amountX + s.feeX) * px : (Number(state.sol) || 0) + (Number(state.coin) || 0) * px, costSol: Number(state.remorphCostSol) > 0 ? state.remorphCostSol : 0.003 });
        st = r.st;
        say(r.line);
      }
      state = { ...state, wallShadow: st };
    } catch { /* paper only: never into the main loop */ }
  }

  // A keeper that waited for its coin's graduation: nothing goes into the empty pool unless its price is the market's
  // (keeper-src/gradgate.mjs), and later re-morphs and put-backs only near it. Off for every other keeper.
  const gateOn = () => gateOpt(cfg) > 0, gatePct = () => (state.gradOpened ? GATE_LATER : gateOpt(cfg));
  const gateMarket = async () => (await api(`/api/grad?mint=${cfg.coin}&market=1`)).market;
  const openGate = async (builtBin = null) => {
    const [p, market] = await Promise.all([api(`/api/positions?pool=${cfg.pool}&owner=${me}&fresh=${Date.now()}`), gateMarket()]);
    return gateWhy({ pos: p, market, offPct: gatePct(), builtBin });
  };

  // Put the liquidity back if a re-morph stopped after pulling it (or the pool is empty for any reason). first: a hosted
  // keeper's first deposit (only the log line differs).
  async function redeploy(pos, first = false) {
    if (!state.legs?.length || !(state.sol > 0 || state.coin > 0)) { say("No Morph positions and nothing remembered to put back. Waiting."); return; }
    if (putBackWaits(state.putBack)) return; // the last try failed (and said when it tries again)
    let vsK = await vsWidth(vsSeparate());
    if (vsK > 1 && (state.quiet?.on || state.quiet?.sleep)) vsK = 1; // quiet or asleep: not the time for a wide one
    const bal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
    // the last try sent an open and the wallet has less since, but the pool still reads empty: the reading is behind, look
    // again next round rather than put the same money in twice (3 min at most)
    const last = state.restore?.plan ? state.restore : null;
    if (last && last.wallet.sol - bal.sol > 0.05 && Math.abs(Date.now() - last.at) < 180_000) { say("The pool still reads empty after the last try, but the wallet has paid for an open. Looking again next round."); return; }
    // SOL-only wall: putting the liquidity back is the SOL there is, plus the bought coin when it can go back on offer
    // (reoffer on, price at or above its average cost). The pool is empty, so all of the ledger's coin is in the wallet
    // (sbL0: the ledger with an empty, clean pool); the wallet's other coin (the dev bag, parked coin) never goes in.
    const sbL0 = sbOpt.on ? commitOpen(state.solBelow, [], { withdrawn: true }) : null;
    const sbRe = sbOpt.on ? offerPlan(sbL0, { price: Number(pos?.price) || 0, reoffer: sbOpt.reoffer, walletCoin: Math.max(0, ownCoin(Number(bal.token) || 0, state) - sbL0.parked) }) : null;
    const sol = Math.max(0, Math.min(state.sol, bal.sol - 0.08)), coin = sbOpt.on ? (sbRe.offer ? sbRe.coin : 0) : Math.max(0, Math.min(state.coin || 0, bal.token));
    if (sol <= 0.001 && coin <= 0) {
      say(`Wallet has ${bal.sol.toFixed(4)} SOL; not enough to put the liquidity back. Waiting.`);
      // SOL-only wall: say why the bought coin isn't going in, and keep the Truth Card and the report moving meanwhile
      if (sbOpt.on) { if (sbRe.wait) say(sbSay.wait(sbRe, Number(pos?.price) || 0)); await sbIdle(pos, bal, sbL0); }
      return;
    }
    // a side the wallet holds but no leg takes (a one-sided shape that got bought through) gets mirrored legs
    // (netlify/lib/mix.mjs; this keeper's pools are coin = X above price, SOL = Y below), so nothing is left stranded.
    // Only with a deposit mix in settings: older keepers put back exactly the legs they had, as before. (SOL-only wall:
    // state.legs is the full shape, coin legs above price included, so bought coin going back on offer has its legs.)
    const lgs = MIX ? legsForHeld(state.legs, coin > 0, sol > 0.001) : state.legs;
    if (lgs !== state.legs) say(`  ${coin > 0 && !state.legs.some((l) => l.xValueShare > 0) ? "Coin" : "SOL"} is held but the shape has no legs for it: mirroring the shape to the other side of price so it goes back in too.`);
    // the minimum width (settings minWidthBins) holds here too; /api/build doesn't rescale the shape
    let put = lgs;
    if (vsK != null) { const v = volLegs(put, vsK, put.length); put = v.legs; state = { ...state, lastVolFactor: v.k }; say(`  Volatility shape: put back at ${v.k}x the Swarm's width.`); }
    if (mwOpt) { const fw = floorWidth(put, mwOpt); if (fw.k !== 1) { put = fw.legs; say(`  Minimum width: shape ${fw.from} → ${fw.to} bins (minWidthBins ${mwOpt}).`); } }
    if (sbOpt.on) {
      put = sendLegs(put, sbOpt, sbRe);
      if (sbRe.offer) say(sbSay.offer(sbRe, Number(pos?.price) || 0)); else if (sbRe.wait) say(sbSay.wait(sbRe, Number(pos?.price) || 0));
    }
    // the positions' rent comes out of the same wallet: fewer positions, or less SOL, when it can't pay for all of them
    const noSol = (add) => sayShort(`Can't put the liquidity back yet (it is safe in ${key.hosted ? "the keeper wallet" : "your wallet"}): the wallet can't cover the deposits for the new positions (refunded when they close).`, add);
    let fit = fitPutBack(put, { sol, coin, wallet: bal.sol });
    // it doesn't all fit: a side worth under 1% gets no position of its own either
    if (fit.legs !== put && !sbOpt.on) fit = fitPutBack(skipTinySide(put, coin * (Number(pos?.price) || 0), sol), { sol, coin, wallet: bal.sol });
    if (fit.add > 0) { noSol(fit.add); if (sbOpt.on) await sbIdle(pos, bal, sbL0); return; }
    put = fit.legs;
    let solIn = fit.sol;
    const xs = put.reduce((a, l) => a + (l.toOffset >= 0 ? l.xValueShare : 0), 0), ys = put.reduce((a, l) => a + (l.fromOffset <= 0 ? l.yValueShare : 0), 0);
    const amounts = () => put.map((l) => ({ fromOffset: l.fromOffset, toOffset: l.toOffset,
      amountX: xs > 0 && l.toOffset >= 0 ? (coin * 0.995 * l.xValueShare) / xs : 0,
      amountY: ys > 0 && l.fromOffset <= 0 ? (solIn * 0.995 * l.yValueShare) / ys : 0 }));
    let legsAmt = amounts();
    // SOL-only wall: the pool is empty, so coin that came out of it is in the wallet (not bought coin: parked). Until these
    // opens have all landed the snap is what they would put in, stale (never measured against, nothing offered): if only
    // some land, the bought coin they put in stays the ledger's (in the pool), never parked as well
    if (sbOpt.on) sbSet(commitFailed(sbL0, { anyWithdrawn: true, allWithdrawn: true, openedLanded: [], openedMaybe: { amountX: legsAmt.reduce((t, l) => t + l.amountX, 0), amountY: legsAmt.reduce((t, l) => t + l.amountY, 0) } }));
    say(`${first ? "Opening the pool positions" : "Putting the liquidity back"}: ${solIn.toFixed(4)} SOL${coin > 0 ? ` + ${coin.toFixed(2)} coin` : ""} in ${legsAmt.length} pieces...`);
    let txs, plan = [], builtBin = null, spans = [];
    try {
      const build = async () => {
        const b = await api("/api/build", { pool: cfg.pool, user: me, slippagePct: 2, legs: legsAmt });
        txs = b.txs.map((t) => Transaction.from(Buffer.from(t, "base64"))); builtBin = Number.isInteger(b.activeBinId) ? b.activeBinId : NaN;
        plan = txs.map((_, i) => legsAmt[b.legIndex?.[i] ?? i]).map((l, i) => ({ sol: l.amountY, coin: sbOpt.on ? 0 : l.amountX, at: b.positions?.[i] }));
        spans = txs.map((_, i) => legsAmt[b.legIndex?.[i] ?? i]).map((l) => ({ fromBinId: builtBin + l.fromOffset, toBinId: builtBin + l.toOffset }));
        return affordOpens({ wallet: bal.sol, opens: txs.length, binArrays: newArrays(txs), solOut: legsAmt.reduce((t, l) => t + l.amountY, 0), feesSol: costOf(txs).networkSol });
      };
      let af = await build();
      // new bin arrays (known only now) don't fit: a little less SOL goes in, built once more
      if (!af.ok && solIn - af.short / 0.99 > 0.001) { solIn -= af.short / 0.99; legsAmt = amounts(); af = await build(); }
      if (!af.ok) throw Object.assign(new Error("not enough SOL"), { add: af.add });
      // every transaction is checked before any is sent, so a refusal never leaves the shape half put back
      for (const tx of txs) { const bad = checkTx(tx, guardOpts()); if (bad) throw new Error(`refusing to sign: ${bad}`); }
      // still the market's price, in the very bin these were built for (each open allows a few bins from there, no more)
      if (gateOn()) { const no = await openGate(txs.length ? builtBin : null).catch(() => gateWhy({})); if (no) throw Object.assign(new Error(no), { gate: no }); }
      // saved before the first one goes: if this stops anywhere (a failed or unanswered send, a crash), the next round knows
      // what went in (landed, or found in the pool) and puts back only the rest (afford.mjs putBackLeft)
      const left = (n) => { state = { ...state, restore: { sol: plan.slice(n).reduce((t, l) => t + l.sol, 0), coin: plan.slice(n).reduce((t, l) => t + l.coin, 0), plan, landed: n, put: { sol: solIn, coin: sbOpt.on ? 0 : coin }, wallet: { sol: bal.sol, token: Number(bal.token) || 0 }, at: Date.now() } }; saveState(state); };
      left(0);
      for (const [i, tx] of txs.entries()) {
        const sig = await sendSigned(await signTx(tx)); left(i + 1);
        say(`  open done  https://solscan.io/tx/${sig}`);
      }
    } catch (e) {
      // SOL-only wall: the wallet is read again, so bought coin whose open never landed (or was never built or sent) is
      // still proven to be there
      if (sbOpt.on) { const a2 = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null); sbSet(proveWallet(state.solBelow, { delta: sbTok(a2) - sbTok(bal), prevWal: sbL0.wal, other: 0, full: false })); }
      if (e.gate) { say(e.gate); return; } // nothing was sent
      if (e.add) { noSol(e.add); return; } // nothing was sent; it looks again next round
      backOff();
      throw new Error(`${e.message} (putting the liquidity back tries again ${backOffIn()})`);
    }
    // bin-array rent never comes back: the Truth Card counts it with the network fees; the open's margin is wallet dust
    FEES_PAID += costOf(txs).rentSol;
    keepDust(buildLeftover(solIn, coin, legsAmt));
    if (sbOpt.on) {
      state = { ...state, sbWall: { bin: pos?.activeBinId, price: Number(pos?.price) || 0 } };
      sbSet(commitOpen(state.solBelow, legsAmt, { withdrawn: false, offered: !!sbRe.offer, waited: !!sbRe.wait, price: Number(pos?.price) || 0 }));
      say(sbSay.wall(wallOf(legsAmt.map((l) => ({ amountY: l.amountY, fromBinId: l.fromOffset, toBinId: l.toOffset })), 0)));
    }
    if (sbOpt.on) state = { ...state, remorph: { ...state.remorph, anchor: anchorFrom(builtBin, spans) } };
    // This put back everything the stopped re-morph pulled (state.sol / state.coin already count it), so the
    // leftover note from that re-morph is settled. Keeping it would add the same amount again next round,
    // and that second time it comes out of the wallet's own SOL.
    if (state.restore || state.putBack || state.solShort || state.restoreHold) { state = { ...state, restore: null, putBack: null, solShort: null, restoreHold: null }; saveState(state); }
    say("Liquidity is back in the pool.");
  }

  // Hosted keeper, no positions yet: put what was sent to the keeper wallet into the pool, in the shape the site
  // engine picks (or a plain ±34-bin shape if it can't search yet). Keeps enough SOL for Meteora's deposits and fees.
  async function hostedFirstDeploy(pos) {
    const bal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
    if (!(bal.sol > 0.1) && !(Number(bal.token) > 0)) { if (Date.now() - (state.waitSaid || 0) > 3_600_000) { say(`Waiting for the first deposit: send SOL (and the coin, if you like) to ${me}.`); state = { ...state, waitSaid: Date.now() }; saveState(state); } return; }
    // this keeper puts SOL in as token Y: in a pool that lists SOL first the amounts would go in on the wrong side
    const sides = await api(`/api/pool?address=${cfg.pool}`);
    if (sides.mintY !== SOL_MINT) { if (Date.now() - (state.waitSaid || 0) > 3_600_000) { say("This pool lists SOL first, which this keeper can't run. Nothing was put in: withdraw to get your money back, and use another pool."); state = { ...state, waitSaid: Date.now() }; saveState(state); } return; }
    let lg = eOpt.on ? await engineLegs(pos, "start") : null;
    // calm setting: the first deposit already opens the Swarm's own shape
    if (!lg && calmOn && swarmOn) { if (!state.swarm) await birth(); lg = swarmLegs(); state = { ...state, swarmPending: false }; }
    if (!lg) lg = [{ fromOffset: -34, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 34, xValueShare: 0.5, yValueShare: 0 }];
    const reserve = lg.length * 0.0575 + 2 * 0.0715 + 0.05;
    const sol = Math.max(0, bal.sol - reserve), coin = Math.max(0, Number(bal.token) || 0);
    if (sol < 0.01 && coin <= 0) { say(`The keeper wallet has ${bal.sol.toFixed(4)} SOL: not enough yet for Meteora's refundable deposits (about ${reserve.toFixed(2)} SOL) plus liquidity.`); return; }
    // exactly sol: redeploy puts in min(state.sol, wallet - 0.08), so the reserve above stays in the wallet whole. (It
    // was sol + 0.08, which put 0.08 SOL more in than this line said and kept back 0.08 less than the rent it needs.)
    state = { ...state, legs: lg, sol, coin }; saveState(state);
    say(firstDepositLine({ walletSol: bal.sol, sol, coin, positions: lg.length }));
    await redeploy(pos, true);
  }

  // ---- The Backstop's own pool: same pair, higher fee tier (settings.backstopPool) ----
  // The Backstop agent's bands live in a second Meteora pool with a higher base fee, so the big moves
  // that reach it pay more. Its positions follow the main pool's price, not the second pool's.
  const bpCfg = cfg.backstopPool || {};
  const bpOn = () => bpCfg.enabled === true;
  const bpPoolAddr = () => state.bpPool || bpCfg.pool || null;
  // A batch that stopped partway, at a failed transaction or because the keeper was closed (keeper-src/midbatch.mjs): the
  // pool's money it left in the wallet goes back in next round. Booked in one write, which also clears the note.
  // after: the wallet now. fresh: something landed, so an older put-back's back-off isn't this money's.
  const settleBatch = (after, sx) => {
    const undo = structuredClone(state); // (truthAdd and truthOut change the card in place)
    const m = state.mid, main = m.pool === "main", first = m.landed === 0, fresh = !first;
    holdSaves = true;
    try {
      const out = cameOut(m, after);
      state = { ...state, mid: null };
      if (main && !m.held) {
        // no open was tried: the dust taken off before sending never left the wallet, so it counts again
        if (!triedOpen(m) && (m.dustIn?.sol > 0 || m.dustIn?.coin > 0)) state = { ...state, dust: addDust(state.dust, m.dustIn) };
        // (creator fees kept in the wallet by creatorFeesPct aren't pool money: the claim is the batch's first
        // transaction; one whose send failed may still have landed, so the wallet's gain shows it)
        if (first && m.kinds[0] === "claim" && m.kept > 0) { const got = Math.min(m.kept, Math.max(0, after.sol - m.before.sol - (m.llKept || 0))); if (got > 0) state = { ...state, cfKept: (Number(state.cfKept) || 0) + got }; }
      }
      // (funds already waiting there, not part of this re-morph, are added to what came out)
      const waits = m.restoring ? null : state.restore, waitSol = Number(waits?.sol) || 0, waitCoin = Number(waits?.coin) || 0;
      // (SOL-only wall: the coin is the ledger's or parked, below; it never goes back as a restore)
      const rs = out.sol + waitSol, rcn = (sbOpt.on ? 0 : out.coin) + waitCoin;
      if (rs > 0.01 || rcn >= 10_000 || rcn * (Number(m.price) || 0) >= 0.01) state = { ...state, restore: { sol: rs, coin: rcn }, ...(!m.restoring && fresh ? { putBack: null } : {}), ...(waits && main ? { sol: state.sol + waitSol, coin: (state.coin || 0) + waitCoin } : {}) };
      else if (m.restoring) state = { ...state, restore: null };
      // SOL-only wall: where the coin is now depends on which withdraws and opens landed (keeper-src/solbelow.mjs commitFailed)
      if (sbOpt.on && !main) { if (out.coin > 0) sbSet(park(state.solBelow, out.coin)); }
      else if (sbOpt.on && !m.held && m.sb) {
        // nothing reported landed, but the first transaction (the withdraw) may have landed anyway ("not confirmed
        // after 60s"): the reading this batch was built on is taken in now (what the wall bought is real either way),
        // so coin that came out is still counted (ledger or parked) instead of vanishing from the Truth Card; the snap
        // goes stale below, so nothing is measured twice and nothing is offered until an open lands in full
        if (sbOpt.on && first) sbAbsorb(m.sb);
        const w = m.kinds.map((k, i) => (k === "withdraw" ? i : -1)).filter((i) => i >= 0);
        sbSet(commitFailed(state.solBelow, { anyWithdrawn: w.some((i) => i < m.landed), allWithdrawn: w.length > 0 && w.every((i) => i < m.landed), openedLanded: [...opensLanded(m), ...(m.left ? [m.left] : [])], openedMaybe: openMaybe(m) }));
        // (crash guard: the positions it left in the pool, as if opened again; coin in them that isn't the wall's isn't in the wallet)
        if (sbOpt.on && m.left && w.every((i) => i < m.landed)) { const L = state.solBelow; sbSet({ ...L, parked: Math.max(0, L.parked - Math.max(0, L.snap.coin - L.snap.ledger)) }); }
        // the wallet re-read: coin that came in is proven the wall's only once the next reading shows ledger coin gone
        // from the pool that wasn't sold; none of it is offered before then
        if (sbOpt.on) sbSet(proveWallet(state.solBelow, { delta: sbTok(after) - m.before.token, prevWal: m.sb.wal, other: m.sb.other, full: false }));
      }
      // Truth Card: creator fees that came in are put in, wherever they are now; new wallet money only once it's all in the pool
      if (main && !m.held && aOpt.enabled && state.truth) {
        const full = m.landed >= m.kinds.length, put = { sol: full ? m.putIn?.sol || 0 : 0, coin: full ? m.putIn?.coin || 0 : 0, creatorFees: out.feesIn, price: m.price };
        if (put.sol > 0 || put.coin > 0 || put.creatorFees > 0) state.truth = truthAdd(state.truth, put);
        if (m.keep) state.truth = truthOut(state.truth, m.keep.sol + m.keep.coin * m.price);
      }
      // LP fees that came out with it are shared out as after any re-morph (the part that isn't the pool's was never in out)
      // (nor in what should be in the pool, which is what an empty pool gets back)
      if (m.keep) state = { ...state, sol: Math.max(0, (Number(state.sol) || 0) - m.keep.sol), coin: Math.max(0, (Number(state.coin) || 0) - m.keep.coin) };
      if (m.keep && sx) bookSplit(sx, m.keep.feeSol, m.keep.feeCoin, m.price);
      // the 2% pool's first positions: some are in, so it is followed from here on
      if (m.centre != null && opensLanded(m).length) { state = { ...state, bpMigrated: true, bpCenter: m.centre }; legs = legs && legs.filter((l) => l.agent !== "backstop"); }
      return out;
    } catch (e) { state = undo; throw e; } // all of it or nothing: the note stays until it is settled whole
    finally { holdSaves = false; saveState(state); }
  };
  // SOL-only wall: once a batch has started, the ledger takes in what the wall bought or sold since its last open
  const sbAbsorb = (sb) => {
    const a = absorb(state.solBelow, sb.read, { price: sb.price, feeKeep: sb.feeKeep });
    sbSet(a.L);
    if (a.odd) say(sbSay.odd(a)); else if (a.bought.coin > 0) say(sbSay.bought(a, a.L)); else if (a.sold.coin > 0) say(sbSay.sold(a, a.L)); else if (a.L.coin > 0) say(sbSay.holding(a.L));
  };
  // what should be in the pool, once a batch's first transaction has landed
  const countIn = (c) => { state = { ...state, sol: (Number(state.sol) || 0) + c.sol, coin: (Number(state.coin) || 0) + c.coin, ...(c.kept > 0 ? { cfKept: (Number(state.cfKept) || 0) + c.kept } : {}),
    ...(c.mm > 0 ? { coinAdds: [...(state.coinAdds || []), [Date.now(), c.mm]], coinAddedTotal: (state.coinAddedTotal || 0) + c.mm } : {}) }; };
  // what landed and what came out, read from the pool and the wallet; then settled. null: the wallet can't be read
  const settleRead = async () => {
    const there = await api(`/api/positions?pool=${state.mid.addr}&owner=${me}`);
    const after = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
    if (!readable(after)) return null;
    const sx = state.mid.feeKeep > 0 ? await splitNow() : null;
    // a creator-fee claim nobody saw landing: it did only if the fees aren't waiting any more
    if (state.mid.landed === 0 && state.mid.kinds[0] === "claim") {
      const c = await api(`/api/creator-fees?creator=${me}`).catch(() => null);
      if (!Number.isFinite(c?.claimable)) return null;
      const m = state.mid; state = { ...state, mid: { ...m, ...(c.claimable < m.claim / 2 ? { claimed: true } : { feesIn: 0, kept: 0 }) } };
    }
    const m = state.mid, n = withdrawn(seenLanded(m, (there.positions || []).map((p) => p.address)), there.positions || []);
    holdSaves = true;
    try { state = { ...state, mid: n }; if (m.landed === 0 && n.landed > 0) { if (n.count) countIn(n.count); if (sbOpt.on && n.sb) sbAbsorb(n.sb); } }
    finally { holdSaves = false; }
    return settleBatch(after, sx);
  };
  // a batch that stopped at an error. If its last transaction can still land, or nothing can be read now, the note stays:
  // the next rounds settle it before anything else moves money
  const settleNow = async (e) => {
    const out = e?.unsure ? null : await settleRead().catch(() => null);
    if (out) return;
    say(e?.unsure ? "  That transaction may still land, so the keeper waits up to 90 seconds before it counts what's in the wallet."
      : "  The wallet can't be read right now. What this step took out of the pool is noted and goes back in once it can be.");
    if (state.mid) { state = { ...state, mid: { ...state.mid, said: true } }; saveState(state); }
  };
  // a round that starts with a note: the keeper was closed, crashed or stopped partway. true once it's settled
  const recoverBatch = async () => {
    if (!Array.isArray(state.mid.kinds) || !Array.isArray(state.mid.was) || !state.mid.before) { say("The note of an earlier re-morph is damaged, so it is dropped. The keeper goes on with what is in the pool."); state = { ...state, mid: null }; saveState(state); return true; }
    if (!settles(state.mid)) {
      if (!state.mid.said) { say("The last re-morph was cut off partway. Its last transaction can still land, so the keeper waits up to 90 seconds before it counts what's in the wallet."); state = { ...state, mid: { ...state.mid, said: true } }; saveState(state); }
      return false;
    }
    const was = state.mid, out = await settleRead();
    if (!out) { say("A cut-off re-morph's money can't be counted yet: the wallet can't be read right now. Looking again next round."); return false; }
    if (was.landed === 0 && !(out.sol > 0) && !(out.coin > 0)) { say("Nothing of the last re-morph went through, so nothing has to go back."); return true; }
    say(`Picked up a re-morph that was cut off (the keeper was closed or stopped partway): ${out.sol.toFixed(4)} SOL + ${Math.round(out.coin).toLocaleString()} coin of the pool's money ${out.sol > 0.01 || out.coin >= 10_000 ? "was found in the wallet and is counted again" : "was left in the wallet, so it had finished"}.`);
    return true;
  };
  // the note of a batch about to be sent; without it on disk, nothing is sent
  const note = (m) => {
    const old = state.mid;
    if (old && !old.held) throw new Error("an earlier move isn't settled yet, so nothing was sent");
    state = { ...state, mid: startBatch(m) };
    if (!saveState(state)) { state = { ...state, mid: old }; throw new Error("couldn't save state.json (disk full, or the file is locked), so nothing was sent"); }
  };
  // ends the round: with a note still open, nothing else may move money
  const waits = () => Object.assign(new Error("a move isn't settled yet"), { waits: true });
  const signAndSend = async (b64s, kinds, onFirst) => {
    // every transaction is checked before any is sent (a Backstop re-centre withdraws first, then reopens)
    const txs = b64s.map((t) => Transaction.from(Buffer.from(t, "base64")));
    for (const tx of txs) { const bad = checkTx(tx, guardOpts()); if (bad) throw new Error(`refusing to sign: ${bad}`); }
    for (let i = 0; i < txs.length; i++) {
      if (state.mid) { state = { ...state, mid: step(state.mid) }; saveState(state); }
      const sig = await sendSigned(await signTx(txs[i]));
      if (state.mid) { holdSaves = true; try { state = { ...state, mid: step(state.mid, 1) }; if (i === 0) onFirst?.(); } finally { holdSaves = false; } saveState(state); }
      say(`  ${kinds?.[i] || "tx"} done  https://solscan.io/tx/${sig}`);
    }
  };
  // Re-morph cost control for the Backstop pool (re-centre, Fee Ladder): LP fees waiting there against the estimated cost of
  // its batch (the main pool's measured re-morph cost, scaled by how many positions each pool has)
  const bpGateFor = (bpPos, pos, reason) => {
    const b = bpPos?.summary || {}, px = Number(pos.price) || 0;
    const per = Number(state.remorphCostSol) > 0 ? state.remorphCostSol : 0.003;
    const est = per * Math.max(1, bpPos?.positions?.length || 1) / Math.max(1, pos.positions?.length || 1);
    return remorphGate(state.remorph, { reason, outOfRange: false, feesSinceLastSol: (Number(b.feeY) || 0) + (Number(b.feeX) || 0) * px, estCostSol: est, now: Date.now(), lastAt: state.remorph?.bpLastAt ?? null }, rmOpt);
  };
  // send a Backstop-pool batch and count it (cost, LP fees claimed) toward the daily re-morph limit, but only if
  // something was actually sent: a batch checkTx refused (or whose first send was rejected) cost nothing and moved nothing
  const bpNote = async (r, p, price) => {
    const before = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null), s = p.summary;
    if (!readable(before)) throw new Error("couldn't read the wallet, so nothing was sent");
    note({ pool: "backstop", addr: bpPoolAddr(), before, was: p.positions, kinds: r.kinds, opened: r.opened, out: { sol: s.amountY + s.feeY, coin: s.amountX + s.feeX }, price });
  };
  const bpSendCounted = async (r, reason) => {
    const f0 = FEES_PAID, s0 = SENT, txs = r.txs.map((t) => Transaction.from(Buffer.from(t, "base64"))), rent = costOf(txs).rentSol;
    const fees = (Number(r.before?.feeY) || 0) + (Number(r.before?.feeX) || 0) * (Number(r.price) || 0);
    let landed = false;
    try { await signAndSend(r.txs, r.kinds); landed = true; }
    finally {
      if (SENT > s0) {
        const cost = Math.max(0, FEES_PAID - f0) + rent;
        state = { ...state, remorph: recordRemorph(state.remorph, { costSol: cost, feesSol: fees, reason, pool: "backstop" }, rmOpt) }; saveState(state);
      }
      // bin-array rent never comes back: once the batch landed, the Truth Card counts it with the network fees (as the main pool's)
      if (landed) FEES_PAID += rent;
    }
  };
  // the Backstop's bands, widened like the main shape was on its last re-morph
  const backstopLegs = () => {
    const f = Number(state.lastVolFactor) || 1;
    const out = [];
    for (const l of legsOf(state.swarm).filter((x) => x.agent === "backstop")) {
      const lo = Math.round(l.fromOffset * f), hi = Math.round(l.toOffset * f), parts = Math.ceil((hi - lo + 1) / 69);
      // a Meteora position holds at most 69 bins: split a widened band, sharing its weight evenly
      for (let k = 0, at = lo; k < parts; k++) {
        const end = k === parts - 1 ? hi : at + Math.ceil((hi - lo + 1) / parts) - 1;
        out.push({ ...l, fromOffset: at, toOffset: end, xValueShare: l.xValueShare / parts, yValueShare: l.yValueShare / parts });
        at = end + 1;
      }
    }
    return out;
  };
  async function bpCreate(price) {
    const feeBps = Math.round((Number(bpCfg.feePct) || 2) * 100);
    say(`Creating the Backstop's ${feeBps / 100}% Morph pool...`);
    const r = await api("/api/create-pool", { user: me, mintX: cfg.coin || COIN, mintY: SOL_MINT, binStep: Number(bpCfg.binStep) || 100, feeBps, price, exactFee: true });
    if (!r.exists) await signAndSend([r.tx], ["create pool"]);
    // the keeper created this pool (not found): kept for the report (poolsCreated). The coin already had its main pool.
    state = { ...state, bpPool: r.pool, ...(r.exists ? {} : { bpCreated: { pool: r.pool, at: Date.now(), feeBps: r.feeBps } }) }; saveState(state);
    say(`Backstop pool ${r.exists ? "found" : "created"}: ${r.pool} (${r.feeBps / 100}% base fee).`);
  }
  // Router on a hosted keeper (cfg.hosted.routerPools): no move into or within the other pool while its price is away
  // from the main pool's (keeper-src/router.mjs routerAwayBins). Always false for a self-run keeper.
  const awayLine = (n) => `Router: other pool's price is ${n} bins away from the main pool; not moving there this round`;
  const routerAway = (otherActive, mainActive) => {
    const n = routerAwayBins(cfg, otherActive, mainActive);
    if (n && Date.now() - (state.routerAwaySaidAt || 0) > 30 * 60_000) { say(`${awayLine(n)}.`); state = { ...state, routerAwaySaidAt: Date.now() }; }
    return n > 0;
  };
  // put what the main re-morph held back into the Backstop pool, centred on the main pool's price
  async function bpDeploy(mainActive, before, sol, coin, why = "move") {
    if (!readable(before)) throw new Error("couldn't read the wallet");
    const pool = bpPoolAddr();
    const p2 = await api(`/api/positions?pool=${pool}&owner=${me}`);
    const a2 = p2.activeBinId;
    const away = routerAwayBins(cfg, a2, mainActive);
    if (away) throw Object.assign(new Error(awayLine(away)), { routerAway: true });
    const legs2 = backstopLegs();
    const xs = legs2.reduce((t, l) => t + (mainActive + l.toOffset >= a2 ? l.xValueShare : 0), 0);
    const ys = legs2.reduce((t, l) => t + (mainActive + l.fromOffset <= a2 ? l.yValueShare : 0), 0);
    const legsAmt = legs2.map((l) => ({ fromOffset: mainActive + l.fromOffset - a2, toOffset: mainActive + l.toOffset - a2,
      amountX: xs > 0 && mainActive + l.toOffset >= a2 ? (coin * 0.995 * l.xValueShare) / xs : 0,
      amountY: ys > 0 && mainActive + l.fromOffset <= a2 ? (sol * 0.995 * l.yValueShare) / ys : 0 }))
      .filter((l) => l.amountX > 0 || l.amountY > 0);
    if (!legsAmt.length) throw new Error("nothing to put in the Backstop pool");
    say(why === "ladder" ? `Adding ${sol.toFixed(4)} SOL + ${Math.round(coin).toLocaleString()} coin to the 2% pool in ${legsAmt.length} pieces...` : `Moving the Backstop into its pool: ${sol.toFixed(4)} SOL + ${Math.round(coin).toLocaleString()} coin in ${legsAmt.length} pieces...`);
    const b = await api("/api/build", { pool, user: me, slippagePct: 2.5, legs: legsAmt });
    // from here on the note is about this money: which of these opens landed decides what is still in the wallet
    note({ pool: "backstop", addr: pool, before, kinds: b.txs.map(() => "open"), opened: b.txs.map((_, i) => { const l = legsAmt[b.legIndex?.[i] ?? i]; return { position: b.positions?.[i], amountX: l?.amountX, amountY: l?.amountY }; }),
      sent: { sol, coin }, back: { sol, coin }, restoring: true, centre: mainActive });
    await signAndSend(b.txs, b.txs.map(() => "open"));
    FEES_PAID += costOf(b.txs.map((t) => Transaction.from(Buffer.from(t, "base64")))).rentSol;
    state = { ...state, mid: null, bpMigrated: true, bpCenter: mainActive };
    keepDust(buildLeftover(sol, coin, legsAmt)); saveState(state);
    if (why !== "ladder") say("The Backstop now lives in its own higher-fee pool.");
  }
  // Atlas: one Sniper or DLMM Pro step at the end of a round, only when nothing else in that round sent a transaction
  // (their wallet readings must not overlap another move). Their SDK code is loaded on first use, so with both off
  // none of it is ever loaded.
  let atlas = null;
  async function atlasRound(busy) {
    if (busy) return;
    const what = snOpt.on ? "Sniper" : "DLMM Pro";
    const io0 = { get: () => state, put: (patch) => { state = { ...state, ...patch }; saveState(state); }, say };
    // a step that keeps failing waits 1, 2, 4 … minutes (at most an hour) between tries, said once per wait
    await withBackoff("atlasHold", { ...io0, now: Date.now(), label: what }, async () => {
      if (!atlas) {
        // kept only once every import worked: a failed load is tried again next round, never left half-made
        const { Connection } = await import("@solana/web3.js");
        const a = { conn: new Connection(cfg.rpc, "confirmed") };
        if (snOpt.on) a.sniper = (await import("./sniperchain.mjs")).sniperChain({ rpc: cfg.rpc, me, pool: cfg.pool });
        if (dpOpt.on) { const m = await import("./dlmmprochain.mjs"); a.pro = m.proLib; a.wallet = m.proWallet(a.conn, me); }
        atlas = a;
      }
      // a hosted keeper (only one whose wallet was made with these rules gets this far) signs the checked bytes through Turnkey
      const signMsg = key.hosted ? (await import("./hostedsign.mjs")).turnkeyMessageSigner({ keeper: me,
        signTx: (raw) => hostedMod.signTx({ key: tkKey, subOrgId: cfg.hosted.subOrgId, keeper: me, tx: raw }) }) : undefined;
      const io = { ...io0, me, signer: key, ...(signMsg ? { signMsg } : {}), send: sendSigned, maxPrioritySol: guardOpts().maxPrioritySol };
      // Raydium / Orca on: a stopped re-morph's funds wait in the wallet; the Sniper and DLMM Pro don't count them as theirs
      // (nor the creator fees the owner kept by creatorFeesPct)
      const less = (w, mint) => {
        const h = venOpt.on ? venuesHeld(state, venOpt, mint) : { sol: 0, coin: 0 }, k = keptSol(w.sol - h.sol, 0, state);
        return { ...w, sol: Math.max(0, w.sol - h.sol - k), coin: Math.max(0, w.coin - h.coin) };
      };
      const wrap = venOpt.on || Number(state.cfKept) > 0;
      const out = !!state.crash?.fired; // crash guard out: the Sniper's orders are cancelled, and DLMM Pro opens nothing
      if (snOpt.on) return sniperRound({ ...io, o: out ? { ...snOpt, windDown: true } : snOpt, pool: cfg.pool, coin: cfg.coin || COIN, chain: !wrap ? atlas.sniper : { ...atlas.sniper, wallet: async (dlmm) => less(await atlas.sniper.wallet(dlmm), dlmm.tokenX.mint.address.toBase58()) } });
      return dlmmProRound({ ...io, o: out ? { ...dpOpt, open: null } : dpOpt, coin: cfg.coin || COIN, lib: atlas.pro, conn: atlas.conn, wallet: !wrap ? atlas.wallet : async (mint, program) => less(await atlas.wallet(mint, program), mint.toBase58()), legs: state.swarm ? legsOf(state.swarm) : state.baseLegs });
    });
  }
  // Raydium / Orca: one step at the end of a round in which nothing else sent a transaction. Its chain code (the venue
  // builders, the Raydium SDK, the keeper's own RPC) is loaded on first use, so without "venues" none of it is ever loaded.
  // Its network fees are kept in its own re-morph record, not in the Meteora pool's Truth Card.
  let venChain = null;
  async function venuesStep() {
    if (state.crash?.fired) return; // crash guard out: nothing is opened anywhere
    if (!venChain) { const { Connection } = await import("@solana/web3.js"); venChain = { conn: new Connection(cfg.rpc, "confirmed"), lib: (await import("./venuechain.mjs")).venueLib }; }
    const fees0 = FEES_PAID;
    try {
      await venueRound({ o: venOpt, me, lib: venChain.lib, conn: venChain.conn, signer: key, send: sendSigned, txCost: txCostSol, say,
        get: () => state, put: (patch) => { state = { ...state, ...patch }; saveState(state); },
        legs: state.swarm ? legsOf(state.swarm) : state.baseLegs, binStep: async () => (await fetchPool(cfg.pool)).binStepBps,
        trigger, rm: rmOpt, horizonH: Math.max(1, Number(cfg.remorphGain?.horizonHours) || 6) });
    } finally { FEES_PAID = fees0; }
  }
  // Evolving Lock: chain code (Meteora SDK, the keeper's RPC) loaded on first use
  let elChain = null;
  async function elockStep() {
    if (!elChain) elChain = (await import("./elockchain.mjs")).elockChain({ rpc: cfg.rpc, o: elOpt, me });
    await elockRound({ o: elOpt, me, chain: elChain, signer: key, say,
      send: async (tx, signer) => { tx.partialSign(signer); return sendSigned(tx.serialize().toString("base64")); },
      get: () => state, put: (patch) => { state = { ...state, ...patch }; saveState(state); } });
  }
  // Creator fees into the wall (keeper-src/cfadd.mjs): its chain code (the Meteora and pump.fun SDKs, the keeper's own
  // RPC) is loaded on first use, so with it off none of it is ever loaded
  let cfChain = null;
  const cfIo = () => ({ o: cfOpt, chain: async () => cfChain || (cfChain = (await import("./cfaddchain.mjs")).cfAddChain({ rpc: cfg.rpc, me, pool: cfg.pool, coin: cfg.coin || COIN })),
    get: () => state, put: (patch) => { state = { ...state, ...patch }; saveState(state); }, say, now: Date.now(), me, signer: key, send: sendSigned,
    guard: (tx) => checkTx(tx, guardOpts()), maxPrioritySol: guardOpts().maxPrioritySol, floorSol: gasFloor(cfg), truthOn: aOpt.enabled });
  // (created_at: seconds or milliseconds, depending on Meteora's API version)
  const madeAt = (p) => { const t = Number(p?.created_at); return t > 0 ? (t < 1e12 ? t * 1000 : t) : 0; };
  // when the pool was made (from Meteora, read once; tried again every waitMin minutes until it answers)
  async function readPoolAge(waitMin) {
    if (state.poolCreatedAt || Date.now() - (state.poolCreatedTry || 0) <= waitMin * 60_000) return;
    state = { ...state, poolCreatedTry: Date.now() };
    try { const j = await (await fetch(`https://dlmm.datapi.meteora.ag/pools/${cfg.pool}`, { signal: AbortSignal.timeout(15_000) })).json(); if (madeAt(j) > 0) state = { ...state, poolCreatedAt: madeAt(j) }; } catch {}
    saveState(state);
  }
  // ---- Crash guard (keeper-src/crash.mjs) ----
  // The coin's age: its oldest Meteora pool we know of. A young pool of an old coin: the coin's other pools are looked at once.
  async function coinBorn() {
    await readPoolAge(5);
    if (state.poolCreatedAt && !state.coinBornAt && Date.now() - state.poolCreatedAt < YOUNG_MS) {
      const coin = cfg.coin || COIN;
      const list = await fetch(`https://dlmm.datapi.meteora.ag/pools?query=${coin}&sort_by=pool_created_at:asc&page_size=20`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).then((j) => (Array.isArray(j?.data) ? j.data : null)).catch(() => null);
      if (list) { state = { ...state, coinBornAt: Math.min(state.poolCreatedAt, ...list.filter((p) => (p?.token_x?.address === coin || p?.token_y?.address === coin) && madeAt(p) > 0).map(madeAt)) }; saveState(state); }
    }
    return Math.min(state.poolCreatedAt || 0, state.coinBornAt || Infinity);
  }
  // Closes these positions into the wallet: a batch of withdraws with no opens. What comes out is booked by the same note
  // as a stopped re-morph (state.restore: the pool's money, waiting; the fee split's part taken off), so a crash partway is
  // settled the same way, and going back in later is an ordinary put-back.
  // (one reading without them can come from a node that is behind: they are gone only after three in a row)
  async function crashRead(addr, has) {
    for (let i = 0; ; i++) { const p = await api(`/api/positions?pool=${addr}&owner=${me}&fresh=${Date.now()}`); if (i === 2 || has(p.positions)) return p; await sleep(2000); }
  }
  async function crashPull(pool, addr, list) {
    const mine = (ps) => ps.filter((q) => list.includes(q.address)), p = await crashRead(addr, (ps) => mine(ps).length > 0), here = mine(p.positions);
    if (!here.length) return list; // out already
    const m = await api("/api/manage", { pool: addr, owner: me, action: "close", positions: here.map((q) => q.address) });
    const was = (m.positions || []).map((a) => here.find((q) => q.address === a)).filter(Boolean);
    if (!was.length || !m.txs?.length) throw new Error("the site couldn't build the crash guard's withdraw");
    const before = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
    if (!readable(before)) throw new Error("couldn't read the wallet, so nothing was sent");
    const sum = (a, k) => a.reduce((t, q) => t + (Number(q[k]) || 0), 0), left = p.positions.filter((q) => !was.includes(q));
    const price = Number(p.price) || 0, main = pool === "main", feeKeep = main && split ? 1 - split.pool : 0, kinds = m.txs.map(() => "withdraw");
    // SOL-only wall: its bought-coin count takes in this reading, and what stays in the pool
    const read = { amountX: sum(p.positions, "amountX"), amountY: sum(p.positions, "amountY"), feeX: sum(was, "feeX"), feeY: sum(was, "feeY") };
    const wall = sbOpt.on && main ? absorb(state.solBelow, read, { price, feeKeep }).L : null;
    const sb = wall && { sb: { read, price, feeKeep, wal: wall.wal, other: Math.max(0, read.amountX + read.feeX - (wall.snap?.ledger || 0)) }, left: { amountX: sum(left, "amountX"), amountY: sum(left, "amountY") } };
    note({ pool, addr, before, was, feeKeep, kinds, opened: [], price, out: { sol: sum(was, "amountY") + sum(was, "feeY"), coin: sum(was, "amountX") + sum(was, "feeX") }, ...sb });
    try { await signAndSend(m.txs, kinds, sbOpt.on && sb ? () => sbAbsorb(sb.sb) : undefined); }
    catch (e) { await settleNow(e); throw state.mid ? waits() : Object.assign(e, { tried: true }); }
    if (!(await settleRead())) throw waits();
    return was.map((q) => q.address); // (the site closes 20 at a time: the rest next round)
  }
  // a put-back that stopped partway: what of it still waits in the wallet, now that the pool can be read
  const putBackSeen = async (pos) => { if (state.restore?.plan) { const bal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`); state = { ...state, restore: putBackLeft(state.restore, bal, pos.positions.map((p) => p.address), pos.price) }; saveState(state); } };
  // true: the guard is out, and nothing else may move money this round
  async function crashRound(pos) {
    const now = Date.now(), px = Number(pos.price) || 0, fired = state.crash?.fired;
    if (fired && (cgOpt.mode === false || (cgOpt.backIn != null && cgOpt.backIn !== fired.key))) {
      // the owner wants back in: what came out goes back as funds waiting in the wallet, in the Swarm's shape
      const back = state.restore || { sol: 0, coin: 0 };
      state = { ...state, crash: null, ...(pos.summary ? {} : { sol: Number(back.sol) || 0, coin: Number(back.coin) || 0 }) };
      if (state.swarm) { state.swarm.startedAt = now; state.swarm.fees = { scalper: 0, flank: 0, backstop: 0 }; resetHold(state.swarm); }
      saveState(state); say("Crash guard: going back into the pool, as you asked.");
      return false;
    }
    if (!fired) {
      if (cgOpt.mode === false || (!pos.summary && !state.crash) || !(px > 0)) return false;
      const born = cgOpt.mode === "auto" ? await coinBorn() : 0;
      if (cgOpt.mode === "auto" && born > 0 && !crashArmed(cgOpt, born, now)) { if (state.crash) { state = { ...state, crash: null }; saveState(state); } return false; }
      const gap = () => outsideGap(cfg.coin || COIN, px).then((g) => g.pct).catch(() => null);
      const quietly = (why) => { if (now - (state.crash.saidAt || 0) > 30 * 60_000) { say(why); state = { ...state, crash: { ...state.crash, saidAt: now } }; saveState(state); } return false; };
      state = { ...state, crash: tickCrash(state.crash, px, now, cgOpt, jumped(state.crash, px) && notReal(await gap())) }; saveState(state);
      if (!crashArmed(cgOpt, born, now)) { if (!state.crashAgeSaid) { state = { ...state, crashAgeSaid: true }; saveState(state); say("Crash guard: off for now, this coin's age can't be read yet. It keeps trying."); } return false; }
      const j = judgeCrash(state.crash, now, cgOpt);
      if (!j.hit) return false;
      if (!marketAgrees(px, await gap(), j.line)) return quietly(`Crash guard: this pool's price is down ${Math.round(j.drop * 100)}%, but the wider market isn't, so it isn't treated as a crash. Looking again every round.`);
      // nothing in the pool right now (a re-morph stopped halfway): nothing to pull, and nothing goes back in during the crash
      if (!pos.summary) return !quietly(`Crash guard: price is down ${Math.round(j.drop * 100)}%, so what waits in the wallet doesn't go back into the pool yet.`);
      if ((await api(`/api/pool?address=${cfg.pool}`)).mintY !== SOL_MINT) return quietly("Crash guard: this pool lists SOL first, which it can't run on. Nothing was touched.");
      // the site's readings can be up to a minute old, so two in a row can be the same one: a new one has to say it too
      const live = await api(`/api/positions?pool=${cfg.pool}&owner=${me}&fresh=${Date.now()}`);
      if (!live.summary || !(live.price > 0 && live.price <= j.line)) return false;
      await putBackSeen(live);
      const c = { ...state.crash, fired: { at: now, dropPct: Math.round((1 - live.price / j.top) * 100), key: cgOpt.backIn, main: withSol(live), bp: null, gone: [] } };
      state = { ...state, crash: c };
      if (!saveState(state)) throw new Error("couldn't save state.json (disk full, or the file is locked), so nothing was sent");
      say(`Crash guard: price is down ${c.fired.dropPct}% from its high of the last ${cgOpt.windowMin} minutes. Taking the SOL out of the pool...`);
    }
    // out: whatever of the positions chosen then is still in the pool comes out, now or in a later round
    const set = (patch) => { state = { ...state, crash: { ...state.crash, fired: { ...state.crash.fired, ...patch } } }; saveState(state); };
    const hasBp = bpOn() && state.bpMigrated && !!bpPoolAddr(), bpPos = !hasBp ? null : await (state.crash.fired.bp ? api(`/api/positions?pool=${bpPoolAddr()}&owner=${me}`) : crashRead(bpPoolAddr(), (ps) => ps.length > 0)).catch(() => null);
    if (bpPos && !state.crash.fired.bp) set({ bp: withSol(bpPos) });
    let stopped = null, hold = null; // (a withdraw that failed costs its network fee: 1, 2, 4 ... 15 minutes between tries)
    for (const [pool, addr, list] of [["main", cfg.pool, state.crash.fired.main], ["backstop", bpPoolAddr(), state.crash.fired.bp || []]]) {
      const todo = list.filter((a) => !state.crash.fired.gone.includes(a));
      if (!todo.length || putBackWaits(state.crash.fired.hold)) continue;
      try { const gone = await crashPull(pool, addr, todo); set({ gone: [...state.crash.fired.gone, ...gone] }); }
      catch (e) { if (e.waits || state.mid) throw e; stopped = e; if (e.tried) hold = putBackFailed(state.crash.fired.hold); } // (one pool failing never holds up the other)
    }
    if (hold) set({ hold });
    const f = state.crash.fired, sol = inWallet(state).sol;
    if (!f.said && !stopped && (!hasBp || f.bp) && [...f.main, ...(f.bp || [])].every((a) => f.gone.includes(a))) { set({ said: now }); alert("crash", firedLine(f, sol, !!key.hosted, (Number(cfg.crashBackIn) || 0) + 1)); lastReport = 0; }
    else if (f.said && now - f.said > 6 * 3_600_000) { set({ said: now }); say(`Crash guard: still out. ${backLine(!!key.hosted, (Number(cfg.crashBackIn) || 0) + 1)}`); }
    // what the fee split owes is still sent (there is no next re-morph to do it)
    if (split && now - (f.paidAt || 0) > 3_600_000) { set({ paidAt: now }); await payTreasury(px); }
    const all = [...pos.positions, ...(bpPos?.positions || [])].filter((q) => !f.gone.includes(q.address)), sum = (k) => all.reduce((t, q) => t + (Number(q[k]) || 0), 0), wal = inWallet(state);
    if (!hasBp || bpPos) idleCard(px, sum("amountY") + sum("feeY") + wal.sol, sum("amountX") + sum("feeX") + wal.coin + (sbOpt.on ? sbWalletCoin(state.solBelow).total : 0));
    if ((swarmOn || eOpt.on) && now - lastReport > 5 * 60_000) await publish();
    if (stopped) throw stopped;
    return true;
  }
  for (;;) {
    if (lock.lost()) { say("Another copy of Morph Keeper was started in this folder, so this one stops."); process.exitCode = 1; return; }
    let puttingBack = false; // this round is putting back what a stopped re-morph left in the wallet
    let booking = null; // the state before several steps saved in one write: what to go back to if one of them throws
    const sent0 = SENT; // Atlas: did anything else send a transaction this round?
    let cfCtx = null; // creator fees into the wall: what this round saw (set only with the mode on)
    try {
      // a creator-fee add sent earlier but not confirmed then: booked once if it landed, dropped if it expired
      if (cfOpt.on && state.cfAdd?.pending) { try { const io = cfIo(); await cfResolve({ ...io, chain: await io.chain() }); } catch (e) { say(`Creator fees into the wall: couldn't check the add sent earlier (${e?.message || e}). Looking again next round.`); } }
      await retune();
      const pos = await api(`/api/positions?pool=${cfg.pool}&owner=${me}`);
      const s = pos.summary;
      let gateNo = null;
      if (s && gateOn() && !state.gradOpened) { state = { ...state, gradOpened: true }; saveState(state); }
      if (wsOpt.on) wsRound(pos);
      if (state.mid && !(await recoverBatch())) { /* a cut-off re-morph isn't settled yet: nothing else moves money before it is */ }
      else if (await crashRound(pos)) { /* the crash guard took the SOL out: nothing puts it back until the owner says so */ }
      else if (!s && gateOn() && (gateNo = await openGate().catch(() => gateWhy({})))) say(gateNo);
      else if (!s && key.hosted && !(state.legs?.length && (state.sol > 0 || state.coin > 0))) await hostedFirstDeploy(pos);
      else if (!s) await redeploy(pos);
      else {
        // a put-back that stopped partway: what it still has to put back, before anything below counts it
        await putBackSeen(pos);
        // The base shape is fixed and never re-read from the pool: the server widens or tightens it for volatility
        // on every re-morph, so re-reading an already-widened layout would make it grow each time.
        if (!legs) {
          if (!state.baseLegs?.length || state.baseVersion !== 2) {
            const half = Math.max(30, Math.min(80, Number(cfg.baseHalfWidth) || 80));
            const cuts = [-half, -Math.round(half * 0.6), -Math.round(half * 0.2), Math.round(half * 0.2), Math.round(half * 0.6), half];
            const segs = []; for (let i = 0; i < 5; i++) segs.push({ fromOffset: i ? cuts[i] + 1 : cuts[0], toOffset: cuts[i + 1] });
            const total = 2 * half + 1;
            state = { ...state, baseVersion: 2, baseLegs: segs.map((l) => {
              const above = Math.max(0, l.toOffset - Math.max(0, l.fromOffset) + 1), below = Math.max(0, Math.min(0, l.toOffset) - l.fromOffset + 1);
              return { ...l, xValueShare: above / total, yValueShare: below / total };
            }) }; saveState(state);
          }
          if (swarmOn) {
            if (!state.swarm) await birth();
            if (vsOn && !state.volShape?.on) {
              // first time on: the split moves to the outer bands once and a new generation starts; from there it evolves
              state.swarm.weights = bornSplit({ separate: vsSeparate(), backstop: state.swarm.weights.backstop });
              state.swarm.startedAt = Date.now(); state.swarm.fees = { scalper: 0, flank: 0, backstop: 0 }; state.swarm.loss = { scalper: 0, flank: 0, backstop: 0 }; resetHold(state.swarm);
              state = { ...state, volShape: { ...(state.volShape || {}), on: true, sinceGen: state.swarm.generation }, swarmPending: true };
              if (state.jarvis?.streak) state.jarvis.streak = { scalper: 0, flank: 0, backstop: 0 }; // failures under the old split don't count against the new one
              saveState(state);
              say("Volatility shape: on. Most of the liquidity moves to the outer bands, narrower in calm markets and wider in wild ones. The Swarm keeps evolving from there.");
            } else if (!vsOn && state.volShape) { const { volShape, ...rest } = state; state = rest; saveState(state); }
            legs = swarmLegs();
            if (bpOn() && state.bpMigrated) legs = legs.filter((l) => l.agent !== "backstop");
            const w = state.swarm.weights;
            say(`Swarm generation ${state.swarm.generation}: Scalper ${Math.round(w.scalper * 100)}%, Flank ${Math.round(w.flank * 100)}%, Backstop ${Math.round(w.backstop * 100)}%, ${legs[legs.length - 1].toOffset - legs[0].fromOffset + 1}-bin shape.`);
          } else if (eOpt.on) {
            // a recent search survives a restart; an old one is redone now
            const fresh = state.engine?.legs?.length && Date.now() - (state.engine.at || 0) < eOpt.refreshHours * 3_600_000;
            legs = fresh ? state.engine.legs : await engineLegs(pos, "start");
            if (fresh) { engineLive = true; if (eOpt.useShapeTrigger) trigger = shapeTrigger(state.engine); say(`Site engine: using the shape it found ${((Date.now() - state.engine.at) / 3_600_000).toFixed(1)}h ago (${state.engine.picked === "evolved" ? "evolved" : state.engine.picked}, ${legs[legs.length - 1].toOffset - legs[0].fromOffset + 1} bins). Searches again before the first re-morph price forces after ${eOpt.refreshHours}h.`); }
            if (!legs && state.engine?.legs?.length) { legs = state.engine.legs; engineLive = true; if (eOpt.useShapeTrigger) trigger = shapeTrigger(state.engine); }
            if (!legs) { legs = state.baseLegs; engineLive = false; say(`Keeping a ${legs[legs.length - 1].toOffset - legs[0].fromOffset + 1}-bin base shape in ${legs.length} pieces for now (the site widens it for volatility).`); }
          } else {
            legs = state.baseLegs;
            say(`Keeping a ${legs[legs.length - 1].toOffset - legs[0].fromOffset + 1}-bin base shape in ${legs.length} pieces (the site widens it for volatility).`);
          }
        }
        // Swarm: credit fees to the agents that earned them, evolve once a generation, publish a signed report
        let swarmDue = false;
        let bpNow = null, ladderUp = null;
        // Launch Armor: the pool's first hours (creation time from Meteora, read once)
        if (laOpt.enabled) await readPoolAge(30);
        const lPhase = launchPhase(state.poolCreatedAt, Date.now(), laOpt);
        if (lPhase.on !== !!state.launchPhase?.on) {
          if (lPhase.on) alert("launch", `Launch Armor on: this pool is in its first ${laOpt.hours}h. Shape ${Math.round((lPhase.k - 1) * 100)}% wider, ${laOpt.minMinutesBetween} min between price re-morphs, ${laOpt.slippagePct}% slippage${laOpt.pauseMarketMaker ? ", market-maker top-ups paused" : ""}. Off in ${lPhase.hoursLeft}h.`);
          else if (state.launchPhase?.on) alert("launch", "Launch Armor off: the launch window is over. Back to the normal shape and limits.");
        }
        state = { ...state, launchPhase: lPhase, launchCount: countLaunch(state.launchCount, !!state.launchPhase?.on, lPhase.on) };
        // JIT Watch: wallets that add liquidity right before swaps and pull it out seconds later
        if (Date.now() - (state.jit?.at || 0) > 10 * 60_000) {
          try {
            const j = await api(`/api/jit?pool=${cfg.pool}&owner=${me}`);
            const prevNewest = state.jit?.recent?.[0]?.at || 0;
            state = { ...state, jit: { at: Date.now(), checked: j.checked, windowMinutes: j.windowMinutes, lastHour: j.lastHour, last24h: j.last24h, wallets24h: j.wallets24h, recent: j.recent } };
            const fresh = (j.recent || []).filter((e) => e.at > prevNewest && Date.now() - e.at < 3_600_000);
            if (fresh.length && prevNewest) alert("jit", `JIT Watch: ${fresh.length} just-in-time liquidity ${fresh.length === 1 ? "move" : "moves"} in this pool (liquidity added, swapped through and pulled within ${fresh[0].slots} slots).`);
          } catch (e) { state = { ...state, jit: { ...(state.jit || {}), at: Date.now(), error: e.message } }; }
          saveState(state);
        }
        // Pool economics (keeper-src/econ.mjs): every economicsEveryHours, re-read whether this pool pays a position this
        // size. It only sets the width and side of the next natural re-morph and pauses idle-SOL sweeps while the pool
        // isn't paying: no transaction of its own, no forced re-morph, and it never withdraws.
        const ecDueAt = state.econ?.failedAt > (state.econ?.at || 0) ? state.econ.failedAt + 30 * 60_000 : (state.econ?.at || 0) + ecOpt.everyHours * 3_600_000;
        if (ecOpt.enabled && Date.now() >= ecDueAt) {
          try {
            const t1 = Math.floor(Date.now() / 1000);
            const info = await (await fetch(`https://dlmm.datapi.meteora.ag/pools/${cfg.pool}`)).json();
            if (!info?.address) throw new Error("Meteora didn't return this pool");
            const cj = await fetch(`https://dlmm.datapi.meteora.ag/pools/${cfg.pool}/ohlcv?timeframe=1h&start_time=${t1 - 50 * 3600}&end_time=${t1}`).then((r) => r.json()).catch(() => null);
            const ein = econInputs({ info, candles: cj?.data, summary: s, price: pos.price }), ec = poolEconomics(ein);
            state = { ...state, econTraits: econTraits(ein) || state.econTraits }; // Species: the pool traits genomes are matched on
            if (wsOpt.on) state = { ...state, wallShadow: shadowPool(state.wallShadow, { binStep: ein.binStepBps, feePct: ein.feePct }) };
            const prevEc = econActive(state.econ, ecOpt);
            const d = econDecision(prevEc, ec, { locked: autoLocked });
            state = { ...state, econ: { ...d, at: Date.now(), failedAt: null, why: null, reasons: ec.reasons } }; saveState(state);
            if (d.sitOut && !prevEc?.sitOut) alert("economics", d.log); else say(d.log);
          } catch (e) {
            state = { ...state, econ: { ...(state.econ || {}), failedAt: Date.now(), why: String(e?.message ?? e) } }; saveState(state);
            say(`Pool economics: couldn't read the pool right now (${String(e?.message ?? e)}). Trying again in 30 min; the last reading stays in force until it's 24h old.`);
          }
        }
        const ecNow = econActive(state.econ, ecOpt);
        await refreshHive();
        await refreshLibrary(); // Species: genomes from similar coins for Jarvis's newborns (every 6h)
        if (swarmOn && state.swarm) {
          let bpPos = null;
          if (bpOn() && state.bpMigrated && bpPoolAddr()) bpPos = await api(`/api/positions?pool=${bpPoolAddr()}&owner=${me}`).catch(() => null);
          bpNow = bpPos;
          const earned = creditFees(state.swarm, pos, bpPos);
          // Instinct: what price moves took from each agent since the last check (reported), and the vs-hold ledger the
          // agents are scored on (keeper-src/swarm.mjs)
          state.swarm.netWeight = 1;
          markout(state.swarm, pos, bpPos);
          if (!state.swarm.lossSince) state.swarm.lossSince = Date.now();
          if (Date.now() - (state.gap?.at || 0) > 5 * 60_000 && pos.price > 0) state = { ...state, gap: await outsideGap(cfg.coin || COIN, pos.price).catch(() => ({ at: Date.now(), pct: null })) };
          // Memory: track how the live shape is doing
          if (!state.memory) state = { ...state, memory: initMemory() };
          const sleeping = !!state.sleepShape;
          if (!sleeping && !state.memory.current && s.halfWidth) openShape(state.memory, { widths: state.swarm.liveWidths || state.swarm.widths, weights: state.swarm.weights, volFactor: state.lastVolFactor, active: pos.activeBinId, value: s.amountY + s.amountX * pos.price, halfWidth: s.halfWidth });
          if (!sleeping) { const w = state.swarm.liveWidths || state.swarm.widths, k = s.halfWidth / ((state.bpMigrated ? w.scalper + w.flank : w.scalper + w.flank + w.backstop) || 1);
            tickShape(state.memory, { added: earned, drift: s.drift, scalperBins: w.scalper * k, held: { x: s.amountX + s.feeX, y: s.amountY + s.feeY, price: pos.price } }); }
          // keep the Backstop's bands lined up with the main pool's price
          let recentred = false;
          if (bpPos?.summary && Number.isInteger(pos.activeBinId)) {
            const off = Math.abs(pos.activeBinId - (state.bpCenter ?? pos.activeBinId));
            const bw = Math.max(1, state.swarm.widths.backstop);
            // Pump guard (keeper-src/chase.mjs): in a trend up or pump the Backstop pool doesn't follow price up straight away
            // either, and then moves only part of the way (its bands below keep buying the dip back)
            const bpUp = pos.activeBinId > (state.bpCenter ?? pos.activeBinId) && off > Math.max(4, Math.round(bw * 0.3));
            const bpReach = Math.round((state.swarm.widths.scalper + state.swarm.widths.flank + bw) * (Number(state.lastVolFactor) || 1));
            const bpPg = pumpHold(state.pumpGuardBp, { regime: state.regime?.name, up: bpUp, outside: Math.max(0, off - bpReach), half: bpReach, now: Date.now() }, pgOpt);
            state = { ...state, pumpGuardBp: bpPg.st };
            const bpCentre = bpUp && upMarket(state.regime?.name) && Number.isInteger(state.bpCenter) ? stepCentre(state.bpCenter, pos.activeBinId, pgOpt.step) : pos.activeBinId;
            if (bpPg.hold && !state.bpReshape && Date.now() - (state.bpPumpSaidAt || 0) > 30 * 60_000) { say(`Backstop pool: ${bpPg.why}.`); state = { ...state, bpPumpSaidAt: Date.now() }; }
            // Re-morph cost control: the Backstop pool's re-centre has to pay for itself too (its own clock, the shared daily limit)
            // SOL-only wall: once the 2% pool is a SOL-only wall (state.bpSolOnly), it is never rebuilt while it holds coin it
            // bought (price came down into it): a rebuild would pull that coin out (parked for good) and reopen only the SOL
            // left, so every dip would shrink the 2% pool. Held, the coin sells back at what it was bought at as price climbs.
            const bpSbHeld = sbOpt.on && !!state.bpSolOnly && (bpPos.summary.amountX + bpPos.summary.feeX) * (Number(pos.price) || 0) >= Math.max(0.005, 0.02 * (bpPos.summary.amountY + bpPos.summary.feeY + (bpPos.summary.amountX + bpPos.summary.feeX) * (Number(pos.price) || 0)));
            if (bpSbHeld && (state.bpReshape || off > Math.max(4, Math.round(bw * 0.3))) && Date.now() - (state.bpGateSaidAt || 0) > 30 * 60_000) { say("Backstop pool: holding it where it is (SOL-only wall: it holds coin it bought on the way down, which sells back as price climbs; rebuilding it now would pull that coin out)."); state = { ...state, bpGateSaidAt: Date.now() }; }
            const bpWant = !bpSbHeld && (state.bpReshape || (off > Math.max(4, Math.round(bw * 0.3)) && !bpPg.hold)) && done.filter((t) => Date.now() - t < 86_400_000).length < cap && !routerAway(bpPos.activeBinId, pos.activeBinId);
            const bpGate = bpWant ? bpGateFor(bpPos, pos, state.bpReshape ? "optional" : "backstop") : null;
            if (bpWant && !bpGate.ok && Date.now() - (state.bpGateSaidAt || 0) > 30 * 60_000) { say(`Backstop re-centre skipped: ${bpGate.why}`); state = { ...state, bpGateSaidAt: Date.now() }; }
            if (bpWant && bpGate.ok) {
              say(state.bpReshape ? `Rebuilding the Backstop pool at its new width (${bw} bins)...` : `Price moved ${off} bins since the Backstop was placed. Re-centring the Backstop pool${bpCentre !== pos.activeBinId ? ` part of the way, on bin ${bpCentre} (pump guard: ${Math.round(pgOpt.step * 100)}% of the way to price)` : ""}...`);
              try {
                const r2 = await api("/api/rebalance", { pool: bpPoolAddr(), owner: me, legs: sbOpt.on ? solOnlyLegs(backstopLegs()) : backstopLegs(), positions: bpPos.positions.map((p) => p.address), slippagePct: 2.5, centerBinId: bpCentre, noScale: true, ...mixArgs() });
                await bpNote(r2, bpPos, pos.price);
                await bpSendCounted(r2, "backstop"); done.push(Date.now());
                state = { ...state, bpCenter: bpCentre, bpReshape: false, mid: null }; saveState(state);
                // a part-way move leaves price above the new centre: restart the pump guard's clock, so the next step up
                // waits the lag again instead of following at the cost control's pace
                if (bpCentre !== pos.activeBinId) { state = { ...state, pumpGuardBp: { ...(state.pumpGuardBp || {}), since: null } }; saveState(state); }
                // (a Fee Ladder move's leftover is in its restore instead: it reads the wallet). The server's number is never
                // trusted past what this batch withdrew (keeper-src/dust.mjs clampLeftover).
                // SOL-only wall: the 2% pool reopens SOL only; the coin it held stays in the wallet, parked (never offered)
                const lo2 = leftoverSide(r2.leftover);
                keepDust(clampLeftover(sbOpt.on ? { ...lo2, coin: 0 } : lo2, leftoverCap(bpPos.summary, null)));
                if (sbOpt.on) {
                  state = { ...state, bpSolOnly: true }; saveState(state);
                  const c2 = (Number(r2.before?.amountX) || 0) + (Number(r2.before?.feeX) || 0);
                  if (c2 > 0) { sbSet(park(state.solBelow, c2)); say(`  SOL-only wall: ${Math.round(c2).toLocaleString()} coin from the 2% pool stays in the wallet (parked, never offered).`); }
                }
                say("Backstop pool re-centred.");
                recentred = true;
              } catch (e) { say(`  Backstop re-centre stopped: ${e.message}. Will try again next round.`); if (state.mid) { await settleNow(e); if (state.mid) throw waits(); } }
            }
          }
          // Multi-pool Router (keeper-src/router.mjs, only with router.enabled): every everyMinutes, read the 24h volume of
          // this coin's pools (read-only). Main <-> 2% pool moves go through the Fee Ladder's path just below; other pools are report-only.
          if (rtOpt.enabled) {
            const bpA = bpPos ? bpPoolAddr() : null;
            // read again on schedule, or straight away once a new Backstop pool shows up
            const fresh = Date.now() - (state.router?.readAt || 0) >= rtOpt.everyMinutes * 60_000 || (bpA && !(state.router?.vols || []).some((v) => v.pool === bpA));
            if (fresh) {
              const vols = await readRouterVolumes({ main: cfg.pool, backstop: bpA, coin: cfg.coin || COIN, o: rtOpt }).catch(() => null);
              // the coin's Raydium CLMM and Orca pools too (read-only), with discover on or venue pools listed in settings
              const vens = rtOpt.discover || (Array.isArray(cfg.venues) && cfg.venues.length) ? await readRouterVenues({ coin: cfg.coin || COIN }).catch(() => []) : [];
              const vs = Array.isArray(vols) ? vols : [];
              state = { ...state, router: { ...state.router, readAt: Date.now(), vols: [...vs, ...vens.filter((v) => !vs.some((x) => x.pool === v.pool))] } };
            }
            const bs = bpPos?.summary, px = pos.price;
            const mV = s.amountY + s.feeY + (s.amountX + s.feeX) * px, bV = bs ? bs.amountY + bs.feeY + (bs.amountX + bs.feeX) * px : 0;
            const rp = routerPools(state.router?.vols, cfg.pool, bpA, mV, bV, venueHook && ((p) => venueHook.valueSol(p))), rt = routerTargets(rp, rtOpt);
            const venuePlan = routerVenuePlan(rp, rt, rtOpt, state.router?.venueAt, Date.now(), venueLive);
            state = { ...state, routerNow: routerReport(rp, rt, rtOpt, { at: Date.now(), readAt: state.router?.readAt, venuePlan }) }; saveState(state);
            if (fresh) {
              say(rt.ok ? `Multi-pool Router: ${state.routerNow.pools.filter((r) => r.targetPct != null).map((r) => `${r.role === "main" ? "main pool" : r.role === "backstop" ? "2% pool" : `${r.venue ? `${r.venue} ` : ""}pool ${r.pool.slice(0, 4)}…`} has ${r.volSharePct}% of the volume (Morph ${r.ourSharePct}%, target ${r.targetPct}%)`).join("; ")}.` : `Multi-pool Router: ${rt.reasons[0]}`);
              for (const line of routerIdle(rp, rt)) say(`Multi-pool Router: ${line}`);
              if (state.routerNow.venue && !state.routerNow.venue.move?.live) say(state.routerNow.venue.line);
            }
          }
          // Fee Ladder: keep the share in the 2% pool matched to volatility (or, with the router on, to where the volume trades)
          if (bpPos && Array.isArray(bpPos.positions) && !sleeping && !state.restore && (ldOpt.enabled || rtOpt.enabled) && !sbOpt.on) {
            const b = bpPos.summary || { amountX: 0, amountY: 0, feeX: 0, feeY: 0 }, px = pos.price;
            const mainV = s.amountY + s.feeY + (s.amountX + s.feeX) * px, bpV = b.amountY + b.feeY + (b.amountX + b.feeX) * px;
            const rl = rtOpt.enabled ? routerLadder(state.router?.vols, cfg.pool, bpPoolAddr(), mainV, bpV, rtOpt, state.ladder?.lastAt, Date.now(), ldOpt) : null;
            const t = rl ? rl.t : ladderTarget(state.swarm.weights.backstop, (vsOn && ladderFactor(state.volShape?.vol)) || state.lastVolFactor, ldOpt);
            const plan = rl ? rl.plan : ladderPlan(mainV, bpV, t, ldOpt, state.ladder?.lastAt);
            state = { ...state, ladderNow: { t, plan }, ladder: initLadder(state.ladder) };
            if (plan.dir === "up") { if (!routerAway(bpPos.activeBinId, pos.activeBinId)) ladderUp = { ...plan, rung: t.rung }; }
            else if (plan.dir === "down" && !recentred && !state.restore && done.filter((x) => Date.now() - x < 86_400_000).length < cap && !routerAway(bpPos.activeBinId, pos.activeBinId) && (() => {
              const g = bpGateFor(bpPos, pos, "ladder");
              if (!g.ok && Date.now() - (state.ladderGateSaidAt || 0) > 30 * 60_000) { say(`Fee Ladder move skipped: ${g.why}`); state = { ...state, ladderGateSaidAt: Date.now() }; }
              return g.ok;
            })()) {
              say(plan.line || `Fee Ladder: market is ${t.rung}. ${Math.round(plan.share * 100)}% of the liquidity is in the 2% pool, target ${Math.round(t.target * 100)}%. Moving ${Math.round(plan.hold * 100)}% of it back to the main pool...`);
              try {
                const r3 = await api("/api/rebalance", { pool: bpPoolAddr(), owner: me, legs: backstopLegs(), positions: bpPos.positions.map((p) => p.address), slippagePct: 2.5, centerBinId: pos.activeBinId, noScale: true, holdBack: plan.hold, ...mixArgs() });
                await bpNote(r3, bpPos, px);
                const b0 = state.mid.before;
                await bpSendCounted(r3, "ladder"); done.push(Date.now());
                const b1 = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
                if (!readable(b1)) throw new Error("couldn't read the wallet after it");
                const sol = Math.max(0, Math.min(b1.sol - b0.sol, b1.sol - 0.1));
                const coin = Math.max(0, (Number(b1.token) || 0) - (Number(b0.token) || 0));
                state = { ...state, mid: null, bpCenter: pos.activeBinId, restore: { sol, coin, why: "ladder" }, ladder: recordLadder(state.ladder, "down", plan.share, t.target, t.rung) }; saveState(state);
                alert("ladder", `Fee Ladder: moved ${sol.toFixed(4)} SOL + ${Math.round(coin).toLocaleString()} coin from the 2% pool toward the main pool (${t.rung === "router" ? "Multi-pool Router, by volume" : `market ${t.rung}`}). It goes into the main shape on the next re-morph.`);
              } catch (e) {
                // anything that came out is in the wallet: hand it to the main pool's restore path
                if (state.mid) await settleNow(e);
                state = { ...state, ladder: { ...state.ladder, lastAt: Date.now() } }; saveState(state);
                say(`  Fee Ladder move stopped: ${e.message}. Will look again in ${rl ? rtOpt.everyMinutes : ldOpt.everyMin} min.`);
                if (state.mid) throw waits();
              }
            }
          }
          // Router across venues: a priced move between the main pool and a Raydium CLMM / Orca pool, only through the venue
          // keeper's hook, only for a pool turned on in settings "venues", never in a round the Fee Ladder moved
          const vm = rtOpt.enabled ? state.routerNow?.venue?.move : null;
          if (vm?.live && venueHook && !sleeping && !state.restore && !ladderUp) {
            const out = vm.to === cfg.pool, vPool = out ? vm.from : vm.to;
            say(state.routerNow.venue.line);
            state = { ...state, router: { ...state.router, venueAt: Date.now() } }; saveState(state);
            try {
              const r = await venueHook.move(vPool, out ? -vm.valueSol : vm.valueSol);
              if (r?.ok === true) alert("router", `Router: moved ${Number(r.movedSol ?? vm.valueSol).toFixed(4)} SOL of value ${out ? "back to the main pool" : "into the venue pool"} (by volume).`);
              else say(`  Router venue move stopped: ${String(r?.why || "the venue keeper refused it").slice(0, 200)}. Will look again in ${rtOpt.everyMinutes} min.`);
            } catch (e) { say(`  Router venue move stopped: ${e.message}. Will look again in ${rtOpt.everyMinutes} min.`); }
          }
          // Sleep mode: an hour that ran asleep isn't judged, so nothing evolves and Jarvis gives no strikes
          const asleepNow = qOpt.enabled !== false && qOpt.sleep !== false && !!state.quiet?.sleep;
          if (asleepNow && restGeneration(state.swarm, swarmMinutes)) say(`Asleep: generation ${state.swarm.generation} restarts its clock. A dead hour isn't counted, so no evolution and no strikes from Jarvis.`);
          // Regime: when the market changes character (chop → pump, trend → quiet...), evolve early instead of waiting out the hour
          let regimeShift = null;
          if (rgOpt.enabled && Date.now() - (state.regime?.at || 0) > rgOpt.everyMin * 60_000) {
            try {
              const t1 = Math.floor(Date.now() / 1000), t0 = t1 - 2 * 3600;
              const j = await (await fetch(`https://dlmm.datapi.meteora.ag/pools/${cfg.pool}/ohlcv?timeframe=5m&start_time=${t0}&end_time=${t1}`)).json();
              const rt = tickRegime(state.regime, readRegime(j.data || []), rgOpt);
              state = { ...state, regime: rt.r };
              if (rt.changed) {
                regimeShift = rt.changed;
                const l = rt.r.last;
                alert("regime", `Market regime: ${rt.changed.from} → ${rt.changed.to} (last hour ${l.movePct > 0 ? "+" : ""}${l.movePct}%, volume ${l.volumeRatio}× the hour before). ${asleepNow ? "Asleep, so the Swarm waits." : `The Swarm evolves now instead of at the end of the hour${Date.now() - state.swarm.startedAt < rgOpt.minGenMinutes * 60_000 ? ` (once the generation is ${rgOpt.minGenMinutes} min old)` : ""}.`}`);
              }
            } catch { state = { ...state, regime: { ...(state.regime || {}), at: Date.now() } }; }
            saveState(state);
          }
          if (regimeShift) state = { ...state, regimeEvolve: true };
          const genMin = state.regimeEvolve ? Math.min(swarmMinutes, rgOpt.minGenMinutes) : swarmMinutes;
          const ev = asleepNow ? null : evolve(state.swarm, genMin, Math.random, (agent, w) => {
            const p = pickWidth(state.memory, agent, w, Math.random, hiveRate(hiveCurve(), agent, state.swarm.widths, state.econTraits, { backstopAway: !!(bpOn() && state.bpMigrated) }));
            if (p.why === "hive" && p.width !== w) say(`The Hive: ${agent} width ${w} → ${p.width}, from what worked on other coins. Its own results take over as it scores its own shapes.`);
            if (p.why === "memory") say(`Memory: ${agent} width ${w} → ${p.width}, the width remembered shapes did best at vs just holding.`);
            return p.width;
          });
          if (!ev && !asleepNow) { const n = nudge(state.memory, state.swarm, { minWidthBins: mwOpt }); if (n) { say(`Memory: ${n}`); swarmDue = true; state = { ...state, swarmPending: true }; legs = swarmLegs(); if (bpOn() && state.bpMigrated) legs = legs.filter((l) => l.agent !== "backstop"); } }
          if (ev) {
            if (state.regimeEvolve) { ev.entry.regime = state.regime?.name || null; state = { ...state, regimeEvolve: false }; }
            if (vsOn) {
              state.swarm.weights = holdSplit(state.swarm.weights, { separate: vsSeparate() });
              ev.entry.weightsAfter = { ...state.swarm.weights };
              ev.moved = Object.keys(state.swarm.weights).reduce((t, id) => t + Math.abs(state.swarm.weights[id] - ev.entry.weightsBefore[id]), 0);
            }
            const a = ev.entry.weightsAfter, f = ev.entry.fees;
            say(`Swarm evolved to generation ${state.swarm.generation}. Fees last generation: Scalper ${f.scalper.toFixed(4)}, Flank ${f.flank.toFixed(4)}, Backstop ${f.backstop.toFixed(4)} SOL. New split: Scalper ${Math.round(a.scalper * 100)}%, Flank ${Math.round(a.flank * 100)}%, Backstop ${Math.round(a.backstop * 100)}%.`);
            legs = swarmLegs();
            if (bpOn() && state.bpMigrated) legs = legs.filter((l) => l.agent !== "backstop");
            if (ev.moved > 0.08) { swarmDue = true; state = { ...state, swarmPending: true }; }
            // Jarvis reviews the generation: agents that keep failing die and are reborn, a failing lineage is rolled back
            if (jOpt.enabled !== false) {
              const bw0 = state.swarm.widths.backstop;
              const jr = jarvisReview(state.swarm, state.jarvis, { ...jOpt, inherit: inheritHook(), sinceGen: vsOn && state.volShape?.sinceGen <= state.swarm.generation ? state.volShape.sinceGen : undefined });
              state = { ...state, jarvis: jr.j };
              for (const a of jr.acts) alert("jarvis", describeJarvis(a));
              if (jr.acts.length) {
                legs = swarmLegs();
                if (bpOn() && state.bpMigrated) legs = legs.filter((l) => l.agent !== "backstop");
                swarmDue = true; state = { ...state, swarmPending: true };
                if (state.bpMigrated && state.swarm.widths.backstop !== bw0) state = { ...state, bpReshape: true };
                const w = state.swarm.weights, wd = state.swarm.widths;
                say(`Jarvis's genome: Scalper ${Math.round(w.scalper * 100)}% at ${wd.scalper} bins, Flank ${Math.round(w.flank * 100)}% at ${wd.flank}, Backstop ${Math.round(w.backstop * 100)}% at ${wd.backstop}.`);
              }
            }
          }
          if (state.swarmPending) swarmDue = true;
          saveState(state);
          if (ev || Date.now() - lastReport > 5 * 60_000) await publish();
        }
        // Last Stand: burn coin from the wallet during slow bleeds, sized by creator fees since the last burn
        {
          const now = Date.now();
          if (!state.ls?.seeded) {
            // fill in recent price history from Meteora's 5-minute candles, so Last Stand can judge the trend right away
            try {
              const t1 = Math.floor(now / 1000), t0 = t1 - (lsOpt.hours + 1) * 3600;
              const r = await fetch(`https://dlmm.datapi.meteora.ag/pools/${cfg.pool}/ohlcv?timeframe=5m&start_time=${t0}&end_time=${t1}`);
              const j = await r.json();
              const old = (j.data || []).filter((d) => d.close > 0).map((d) => [d.timestamp * 1000 + 300_000, d.close]).filter((x) => x[0] < now);
              const ls0 = initLS(state.ls);
              state = { ...state, ls: { ...ls0, seeded: true, samples: [...old, ...ls0.samples].sort((x, y) => x[0] - y[0]) } };
              say(`Last Stand: loaded ${old.length} price points from the last ${lsOpt.hours + 1}h.`);
            } catch (e) { state = { ...state, ls: { ...initLS(state.ls), seeded: true } }; say(`Last Stand: couldn't load price history (${e.message}); building it from live checks.`); }
          }
          state = { ...state, ls: tickLS(initLS(state.ls), pos.price, now, lsOpt) };
          const j = judgeLS(state.ls, pos.price, now, lsOpt);
          if (j.awake !== state.ls.awake) say(j.awake ? `Last Stand awake: ${j.why}.` : `Last Stand back to sleep: ${j.why}.`);
          state.ls = { ...state.ls, awake: j.awake, why: j.why };
          if (lsOpt.enabled && j.awake) {
            const lsBal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
            if (lsBal) checkDust(lsBal);
            // only the wallet's own coin: never the pool's coin waiting there to go back (dust, a stopped re-morph's coin)
            const held = burnableCoin(Number(lsBal?.token) || 0, state);
            // (SOL-only wall: the bought coin waiting in the wallet is pool money, like dust: never burned)
            const burnable = sbOpt.on ? Math.max(0, held - sbWalletCoin(state.solBelow).bought) : held;
            const z = sizeLS(state.ls, pos.price, burnable, now, lsOpt);
            if (z.coin >= 1) {
              try {
                const b = await api("/api/burn", { owner: me, mint: cfg.coin || COIN, amount: z.coin });
                const tx = Transaction.from(Buffer.from(b.tx, "base64"));
                if (tx.feePayer?.toBase58() !== me) throw new Error("not paid by your wallet");
                if (!burnOnly(tx, BigInt(b.raw))) throw new Error("transaction is not a plain burn of Morph, refusing to sign");
                const sig = await sendSigned(await signTx(tx));
                state.ls = recordBurn(state.ls, { coin: z.coin, sol: z.sol, sig, now, drop: j.drop });
                alert("laststand", `Last Stand burned ${z.coin.toLocaleString()} coin (worth ${z.sol.toFixed(4)} SOL, matching creator fees earned)  https://solscan.io/tx/${sig}`);
                saveState(state); await publish();
              } catch (e) { say(`  Last Stand burn stopped: ${e.message}`); }
            }
          }
          saveState(state);
        }
        // Evolution 2 (keeper-src/policy.mjs), after the regime tick: width and re-morph frequency for this market, coin
        // top-ups paused in a dump or a dead market; in lp mode also the coin share and exits the genes want (report-only)
        const pvX = (s.amountX + s.feeX) * (Number(pos.price) || 0), pvY = s.amountY + s.feeY;
        const pol = policyStep(state.policy, { regime: state.regime, mix: MIX, coinShare: pvX + pvY > 0 ? pvX / (pvX + pvY) : 0, price: pos.price, econ: ecNow }, pOpt);
        if (pOpt.on) {
          const was = state.policy?.last;
          state = { ...state, policy: pol.st };
          if (!was || was.widthMult !== pol.widthMult || was.triggerMult !== pol.triggerMult || was.pauseTopUps !== pol.pauseTopUps || was.coinTarget !== pol.coinTarget)
            say(`Evolution 2 (${pOpt.mode} mode, market ${state.regime?.name || "not read yet"}): ${pol.why.length ? pol.why.join("; ") : "no change to the shape"}${pol.coinTarget != null ? `; coin share target ${Math.round(pol.coinTarget * 100)}% (report-only, the keeper can't swap)` : ""}.`);
          if (pol.exitWanted && Date.now() - (state.policy.exitSaidAt || 0) > 6 * 3_600_000) {
            alert("policy", `Evolution 2: the genes would exit now (${pol.exitWhy}). The keeper never withdraws on its own${pol.exit ? "" : pOpt.mode === "lp" ? " (allowExit is off)" : ""}; withdraw from the app if you agree.`);
            state = { ...state, policy: { ...state.policy, exitSaidAt: Date.now() } };
          }
        }
        // Where price is against the shape as it was built (keeper-src/remorph.mjs shapeGeometry): measured from the bin the
        // last re-morph centred on, so a one-sided shape isn't read as "off centre" and re-morphed every round
        const geo0 = shapeGeometry(s, pos.activeBinId, state.remorph?.anchor);
        // SOL-only wall (keeper-src/solbelow.mjs chaseOf / spentWall): the wall sits below price by design, so price a little
        // above it is not "out of range" (following it up is an optional re-morph that must pay for itself) unless it is
        // policy.chaseBins and chasePct above; price falling into the wall never re-morphs by itself; a spent wall (price went
        // through it, it holds only coin it can't offer) is held, never withdrawn. Off: geo is exactly shapeGeometry's.
        const sbG = sbOpt.on ? chaseOf(sbOpt, { lo: s.lowerBinId, hi: s.upperBinId, active: pos.activeBinId, price: pos.price, ref: state.sbWall, anchorBin: geo0.anchored ? state.remorph?.anchor?.bin : null, ledger: state.solBelow }) : null;
        const sbSpent = sbOpt.on ? spentWall(state.solBelow, absorb(state.solBelow, s, { price: pos.price, feeKeep: split ? 1 - split.pool : 0 }).L, { wallSol: s.amountY, poolCoin: s.amountX, price: pos.price, reoffer: sbOpt.reoffer }) : null;
        const geo = sbG?.near ? { ...geo0, out: false } : geo0;
        // price above a shape that is all SOL: it waits below price by design, and follows once price has stayed out outMinutes
        const wallUp = geo.out ? wallAbove(s, geo, pos.price) : false;
        if (sbG?.near && !sbNearSaid) say(sbSay.near(sbG, sbOpt));
        sbNearSaid = !!sbG?.near;
        const wallLine = (out) => `Working normally: price is ${geo.outside} bin${geo.outside === 1 ? "" : "s"} above your SOL, which waits just below price to buy dips. If price stays up there, the keeper moves it up to follow in about ${Math.max(1, Math.ceil(rmOpt.outMinutes - out))} min.`;
        const trig = Math.min(1, trigger * (pol.triggerMult || 1));
        const feesNow = Math.max(0, s.feeY + s.feeX * (Number(pos.price) || 0));
        const ot = tickOut(state.remorph, geo.out, Date.now());
        state = { ...state, remorph: ot.st, feesNowSol: Math.round(feesNow * 1e6) / 1e6 };
        // Armor: time in range, the Truth Card, and whether fees are due to be compounded. In range is read from the real
        // position edges (shapeGeometry: out = 2+ bins past the nearest opened edge, or past it with price 2+ bins from
        // the anchor), so a one-sided wall that price has moved away from counts as out, not as idle "in range" time
        // (time in range is the real one: a SOL-only wall price is above isn't earning, even when following it is optional)
        const inRange = !geo0.out;
        let outOfRange = false, compound = false, unclaimed = 0;
        if (aOpt.enabled) {
          const now = Date.now();
          const tr = tickRange(state.range, inRange, now);
          state = { ...state, range: tr.r };
          if (tr.event === "out" && wallUp && !sbSpent?.hold) { alert("range", wallLine(ot.minutesOut)); state = { ...state, wallSaidAt: now }; }
          else if (tr.event === "out") alert("range", `Out of range: price is ${geo.outside} bin${geo.outside === 1 ? "" : "s"} past the edge of the positions (${Math.abs(geo.drift)} from where the shape was centred). ${sbSpent?.hold ? "The SOL-only wall is spent: holding it, no re-morph while its coin can't be offered." : sbG?.near ? "The SOL-only wall sits below price by design: it follows only when a re-morph pays for itself or price is far above it." : aOpt.rescue ? "Range Rescue is rebuilding around the new price." : "Waiting for the next re-morph."}`);
          else if (tr.event?.back) alert("range", `Back in range after ${tr.event.minutes} min.`);
          outOfRange = !inRange && !sbG?.near;
          const bs = bpNow?.summary;
          // pool money waiting in the wallet counts too: a stopped re-morph's (restore) and the re-morphs' leftovers (dust).
          // Dust is checked against the wallet every 30 min, so the card never counts dust that has gone.
          if ((dustOf(state).sol > 0 || dustOf(state).coin > 0) && now - (state.dustCheckedAt || 0) > 30 * 60_000) {
            const wb = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
            if (wb) { checkDust(wb); state = { ...state, dustCheckedAt: now }; }
          }
          const dust = dustOf(state), wal = inWallet(state);
          // SOL-only wall: coin it took out of the pool and keeps in the wallet (parked + bought coin) is still the position's
          const sbW = sbOpt.on ? sbWalletCoin(state.solBelow).total : 0;
          const sol = s.amountY + s.feeY + (bs ? bs.amountY + bs.feeY : 0) + wal.sol;
          const coin = s.amountX + s.feeX + (bs ? bs.amountX + bs.feeX : 0) + wal.coin + sbW;
          const feesTotal = state.swarm?.total ? Object.values(state.swarm.total).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
          // a new card tracks from now: fees and bin-array rent paid before it (e.g. a hosted keeper's first deploy) aren't its costs
          if (!state.truth && pos.price > 0) { state = { ...state, truth: initTruth(null, { sol, coin, price: pos.price, feesTotal, now, holdBasis: holdBasisFor(cfg.mix), deposit: cfg.deposit }) }; FEES_PAID = 0; say(`Truth Card: tracking from now. ${sol.toFixed(4)} SOL + ${Math.round(coin).toLocaleString()} coin in the pool${bs ? "s" : ""}.`); }
          if (state.truth && state.truth.h50Sol == null) state = { ...state, truth: truth50(state.truth, pos.price, now) };
          // Truth Card basis: scored against holding the mix chosen at deploy (cards made before the basis existed get it now)
          if (state.truth && !state.truth.holdBasis) state = { ...state, truth: truthBasis(state.truth, holdBasisFor(cfg.mix), pos.price, { deposit: cfg.deposit, now }) };
          if (state.truth && FEES_PAID > 0) { state.truth.networkFeesSol = (state.truth.networkFeesSol || 0) + FEES_PAID; FEES_PAID = 0; }
          state = { ...state, truthCard: truthCard(state.truth, { sol, coin, price: pos.price, feesTotal, now, dust, burned: { coin: state.ls?.totalCoin || 0, sol: state.ls?.totalSol || 0 } }) };
          if (!state.lastRemorphAt) state = { ...state, lastRemorphAt: now };
          unclaimed = s.feeY + s.feeX * pos.price;
          compound = compoundDue(unclaimed, state.lastRemorphAt, aOpt, now);
          saveState(state);
        }
        // remember what should be in the pool, in case a re-morph stops halfway
        state = { ...state, legs, sol: s.amountY + s.feeY, coin: s.amountX + s.feeX }; saveState(state);
        const driftedRaw = Math.abs(geo.drift) > trig * geo.half && !(sbG?.intoWall || sbG?.near);
        // Launch Armor: a price re-morph waits a few minutes after the last one (out of range still goes straight away)
        const held = driftedRaw && inRange && launchHold(state.launchPhase || {}, laOpt, state.lastRemorphAt, Date.now());
        if (held) say(`Launch Armor: price drifted ${Math.abs(geo.drift)} bins, waiting until ${laOpt.minMinutesBetween} min after the last re-morph.`);
        // Re-morph only when it pays. Past the re-morph point but still inside the shape, a re-morph goes ahead only if the
        // fees it should win back are at least `remorphGain.multiple` (3) × what a re-morph costs in network fees: the fee
        // rate since the last re-morph, over the next `horizonHours` (6), times how far off-centre the price is (the share of
        // the shape's earning power that's drifted away). Out of range, putting funds back and moving the Backstop never wait.
        const gOpt = { on: cfg.remorphGain?.enabled !== false, multiple: Math.max(1, Number(cfg.remorphGain?.multiple) || 3), horizonH: Math.max(1, Number(cfg.remorphGain?.horizonHours) || 6) };
        const remorphCost = Number(state.remorphCostSol) > 0 ? state.remorphCostSol : 0.003;
        const sinceHrs = Math.max(0.5, (Date.now() - (state.lastRemorphAt || Date.now())) / 3_600_000);
        const feeRate = Math.max(0, s.feeY + s.feeX * (Number(pos.price) || 0)) / sinceHrs; // SOL an hour since the last re-morph
        const remorphGain = feeRate * gOpt.horizonH * Math.min(1, Math.abs(geo.drift) / Math.max(1, geo.half));
        const pays = !gOpt.on || !inRange || remorphGain >= gOpt.multiple * remorphCost;
        if (driftedRaw && !held && !pays && Date.now() - (state.gainSaidAt || 0) > 30 * 60_000) {
          say(`Price is ${Math.abs(geo.drift)} bins from centre, past the re-morph point but still in range. Waiting: a re-morph should win back about ${remorphGain.toFixed(5)} SOL of fees over ${gOpt.horizonH}h, less than ${gOpt.multiple}× its ${remorphCost.toFixed(4)} SOL cost. It re-morphs when that changes or price leaves the range.`);
          state = { ...state, gainSaidAt: Date.now() }; saveState(state);
        }
        // Pump guard (keeper-src/chase.mjs): in a trend up or pump, price past the re-morph point above the centre (or out of
        // the shape above it) waits pumpRecentreLagMin (at most 4h; at once when far above) before the shape moves up, and
        // optional re-morphs wait with it. Putting funds back and moving the Backstop to its own pool never wait. Off: never holds.
        const pg = pumpHold(state.pumpGuard, { regime: state.regime?.name, up: geo.drift > 0 && (driftedRaw || geo.out), outside: geo.outside, half: geo.half, now: Date.now() }, pgOpt);
        state = { ...state, pumpGuard: pg.st };
        const pumpWait = pg.hold;
        const drifted = driftedRaw && !held && pays && !pumpWait;
        // creator fees: when enough has built up, re-morph anyway so it goes into the pool
        const useFees = cfg.creatorFeesToPool !== false;
        // creator fees live on pump.fun by default; settings.creatorFees = "launchlab" for Raydium LaunchLab / StonkFun coins
        const llFees = useFees && cfg.creatorFees === "launchlab";
        const waiting = !useFees ? 0 : llFees
          ? Number((await api(`/api/creator-fees?creator=${me}&mint=${cfg.coin || COIN}`).catch(() => ({}))).launchlab?.total) || 0
          : (await api(`/api/creator-fees?creator=${me}`).catch(() => ({ claimable: 0 }))).claimable;
        const topUp = useFees && waiting >= Math.max(Number(cfg.topUpAtSol) || 0.05, state.sleepShape ? qOpt.sleepTopUpSol : 0);
        // Evolving market maker: keep coin above price worth `coinSideRatio` of the SOL below price.
        // Tops up from the wallet when buyers have taken it, within per-top-up, daily and total limits.
        const mm = cfg.marketMaker || {};
        let addCoin = 0;
        // Pool economics "sol-bid-ask": the SOL side only, so no coin is added above price (coin already in the position stays)
        // with a deposit mix in settings, top-ups only when marketMaker.enabled is true (older keepers: on unless false);
        // Evolution 2 pauses them in a dump or a dead market
        // (never with the SOL-only wall: no coin from the wallet goes above price)
        const mmOn = (MIX ? mm.enabled === true : mm.enabled !== false) && !sbOpt.on;
        if (mmOn && !(pOpt.on && pol.pauseTopUps) && pos.price > 0 && !state.sleepShape && !(state.launchPhase?.on && laOpt.pauseMarketMaker) && !ecNow?.solOnly) {
          const ratio = Number(mm.coinSideRatio) || 0.5, perTopUp = Number(mm.maxPerTopUp) || 2_500_000;
          const perDay = Number(mm.maxPerDay) || 5_000_000, total = Number(mm.maxTotal) || 10_000_000;
          const gapMin = Number(mm.minMinutesBetween) || 15;
          const adds = (state.coinAdds || []).filter((a) => Date.now() - a[0] < 86_400_000);
          const today = adds.reduce((t, a) => t + a[1], 0), ever = state.coinAddedTotal || 0;
          const last = (state.coinAdds || []).reduce((t, a) => Math.max(t, a[0]), 0);
          const wantCoin = (ratio * (s.amountY + s.feeY)) / pos.price; // coin units worth ratio × SOL side
          const need = wantCoin - (s.amountX + s.feeX);
          if (need > wantCoin * 0.25 && Date.now() - last > gapMin * 60_000) {
            // never more than a slice of what the wallet holds right now, so the dev bag is never sold all at once
            // the wallet's own coin only (not dust or a stopped re-morph's coin waiting to go back: that isn't new money)
            // (nor a stopped Raydium / Orca re-morph's coin)
            const held = Math.max(0, ownCoin(Number((await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`)).token) || 0, state) - (venOpt.on ? venuesHeld(state, venOpt, cfg.coin || COIN).coin : 0));
            const slice = held * (Number(mm.maxShareOfWalletPerTopUp) || 0.25);
            addCoin = Math.floor(Math.max(0, Math.min(need, perTopUp, perDay - today, total - ever, slice)));
          }
          if (addCoin < 100_000) addCoin = 0;
        }
        // Funds left in the wallet by a re-morph that stopped halfway: put them back in the shape.
        let addSol = 0, restoring = false;
        if (state.restore && !(state.restore.sol > 0 || state.restore.coin > 0)) { state = { ...state, restore: null }; saveState(state); }
        if (state.restore && (state.restore.sol > 0 || state.restore.coin > 0)) {
          const bal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
          // the wallet reads no coin at all while some waits to go back: likely a failed read, so nothing goes back this round;
          // five rounds of it in a row and it's really gone
          const noCoin = !sbOpt.on && state.restore.coin > 0 && !(Number(bal.token) > 0), zeros = noCoin ? (state.restore.zeros || 0) + (bal.tokenUnread ? 0 : 1) : 0; // (a read the site says failed doesn't count)
          if (zeros >= 5) {
            say(`The wallet has read 0 coin ${zeros} rounds in a row: the ${Math.round(state.restore.coin).toLocaleString()} coin waiting to go back into the pool is gone (sent, sold or burned), so it no longer counts.`);
            state = { ...state, restore: state.restore.sol > 0 ? { ...state.restore, coin: 0, zeros: 0 } : null }; saveState(state);
          } else if (zeros || state.restore.zeros) { state = { ...state, restore: { ...state.restore, zeros } }; saveState(state); }
          // the last try failed, or there's too little SOL for it: those funds wait in the wallet and this round is an ordinary one
          if (state.restore && !(noCoin && zeros < 5) && !putBackWaits(state.putBack) && !shortHolds(state.restoreHold, bal)) {
            addSol = Math.max(0, Math.min(state.restore.sol || 0, bal.sol - 0.08 - 0.05));
            // SOL-only wall: coin never goes back as a restore (bought coin waits for the re-offer check, other coin is parked)
            const rc = sbOpt.on ? 0 : Math.max(0, Math.min(state.restore.coin || 0, Number(bal.token) || 0));
            if (addSol < 0.01) addSol = 0;
            const back = rc >= 10_000 || rc * (Number(pos.price) || 0) >= 0.01;
            if (back) addCoin = Math.max(addCoin, rc >= 10_000 ? Math.floor(rc) : rc);
            restoring = addSol > 0 || back;
            if (!restoring) { if (sbOpt.on && state.restore.coin > 0) sbSet(park(state.solBelow, state.restore.coin)); const rs = state.restore; state = { ...state, restore: null }; saveState(state);
              // too little spare SOL to put it back now: still the pool's money, so it waits as wallet dust (never the owner's kept creator fees)
              if (rs.sol >= 0.01) keepDust({ sol: Math.min(rs.sol, Math.max(0, bal.sol - (Number(state.cfKept) || 0))), coin: sbOpt.on ? 0 : Math.min(rs.coin || 0, Number(bal.token) || 0) }); }
          }
        }
        // Idle SOL sweep: SOL sitting in the wallet above the gas reserve goes back into the shape
        // (not while pool economics says to sit out: no new SOL into a pool that isn't paying)
        let sweep = false;
        // (Atlas on: idle SOL stays in the wallet, where the Sniper's budget or a DLMM Pro open takes it from)
        if (!restoring && !ecNow?.sitOut && cfg.walletSolReserve != null && !snOpt.on && !dpOpt.on && Date.now() - (state.lastSweep || 0) > 60 * 60_000 && (!calmOn || pos.activeBinId > s.upperBinId) && !state.restore && !(venOpt.on && venuesPending(state, venOpt))) {
          const bal = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
          // re-morph dust isn't idle wallet SOL: it goes back as a restore, never as new money against the budget
          // nor the creator fees the owner kept (creatorFeesPct): shrunk to what the wallet still holds above the reserve
          const kept = bal ? keptSol(bal.sol, Number(cfg.walletSolReserve), state) : 0;
          if (bal && kept !== (Number(state.cfKept) || 0)) { state = { ...state, cfKept: kept }; saveState(state); }
          const extra = bal ? sweepableSol(bal.sol, Number(cfg.walletSolReserve), state.dust, kept) : 0;
          // Wallet budget: the most SOL the keeper may ever add from the wallet on top of what's already in
          // the position. Re-morphs only put back what they took out, plus fees; this sweep is the one way new
          // wallet SOL goes in, so it's capped here. null = no cap (older settings files).
          const cap = budgetLeft();
          const take = cap == null ? extra : Math.floor(Math.min(extra, cap) * 1e4) / 1e4;
          if (cap != null && extra >= (Number(cfg.sweepMinSol) || 0.2) && take < (Number(cfg.sweepMinSol) || 0.2) && !state.budgetFullSaid) { say(`Wallet budget used up (${budgetSol} SOL): not adding any more SOL from the wallet.`); state = { ...state, budgetFullSaid: true }; saveState(state); }
          if (take >= (Number(cfg.sweepMinSol) || 0.2)) { addSol = take; sweep = true; if (!calmOn) { state = { ...state, lastSweep: Date.now() }; saveState(state); } }
        }
        // Backstop pool: create it once, then move the Backstop's share there on the next re-morph
        let migrate = false;
        if (bpOn() && swarmOn && state.swarm && !state.bpMigrated && !state.restore && (state.bpFails || 0) < 3 && !sbOpt.on) {
          if (!bpPoolAddr()) { try { await bpCreate(pos.price); } catch (e) { if (vsOn) state = { ...state, volShape: { ...state.volShape, bpNoPool: (state.volShape?.bpNoPool || 0) + 1 } }, legs = swarmLegs(); say(`Couldn't create the Backstop pool: ${e.message}. Will try again next round.`); } }
          if (bpPoolAddr()) migrate = !cfg.hosted?.routerPools || !routerAway((await api(`/api/positions?pool=${bpPoolAddr()}&owner=${me}`).catch(() => null))?.activeBinId, pos.activeBinId);
        }
        // Quiet mode: when volume dries up, pull the Scalper in tight around price; back to normal when it returns
        let quietDue = false;
        if (swarmOn && state.swarm && qOpt.enabled !== false) {
          if (Date.now() - (state.quiet?.checkedAt || 0) > (state.quiet?.sleep ? qOpt.sleepCheckMinutes : qOpt.checkMinutes) * 60_000) {
            try {
              const vol = await readVolume(cfg.pool, cfg.volumeApi || undefined);
              const was = !!state.quiet?.on, q = judgeQuiet(state.quiet, vol, qOpt);
              if (q.on && !was) say(`Quiet mode on: $${Math.round(vol.lastHour).toLocaleString()} traded in the last hour vs $${Math.round(vol.normal).toLocaleString()} in a normal hour. Pulling the Scalper in tight around price.`);
              else if (!q.on && was) say(`Quiet mode off: $${Math.round(vol.lastHour).toLocaleString()} traded in the last hour (normal $${Math.round(vol.normal).toLocaleString()}). Back to the full Swarm shape.`);
              if (q.sleep && !state.quiet?.sleep) alert("sleep", `Sleep mode on: only $${Math.round(vol.lastHour).toLocaleString()} traded in the last hour (normal $${Math.round(vol.normal).toLocaleString()}). Winding the shape down to one tight band at price, pausing evolution, checking every ${Math.round(qOpt.sleepCheckEverySeconds / 60)} min.`);
              else if (!q.sleep && state.quiet?.sleep) {
                alert("sleep", `Awake: $${Math.round(vol.lastHour).toLocaleString()} traded in the last hour (normal $${Math.round(vol.normal).toLocaleString()}). Back to the Swarm shape; generation ${state.swarm.generation} starts fresh now.`);
                state.swarm.startedAt = Date.now(); state.swarm.fees = { scalper: 0, flank: 0, backstop: 0 }; resetHold(state.swarm);
              }
              state = { ...state, quiet: q }; saveState(state);
            } catch (e) { state = { ...state, quiet: { ...(state.quiet || {}), checkedAt: Date.now(), why: `couldn't read volume: ${e.message}` } }; saveState(state); }
          }
          // re-morph when the live shape doesn't match the mode (not while putting funds back)
          const wantSleep = qOpt.sleep !== false && !!state.quiet?.sleep;
          if (!restoring && (wantSleep !== !!state.sleepShape || (!wantSleep && !!state.quiet?.on !== !!state.quietShape))) quietDue = true;
        }
        if (ladderUp && (state.restore || migrate || state.sleepShape)) ladderUp = null;
        // site engine: check in with the dashboard every 5 minutes (the Swarm does this from its own block)
        if (eOpt.on && Date.now() - lastReport > 5 * 60_000) await publish();
        // SOL-only wall spent (see sbSpent): no withdraw or re-morph, unless this round puts back the pool's own SOL (a
        // restore: a stopped re-morph's SOL, which reopens a real wall). Creator fees and idle wallet SOL wait while it is
        // held (they stay claimable / in the wallet): a 0.05 SOL top-up must not pull the whole spent wall out of the pool
        // and reopen a wall that small (and, at the switch-over, park every coin it bought for good).
        const sbHold = sbSpent?.hold && !restoring ? sbSpent : null;
        // SOL-only wall, switch-over: until the first SOL-only open has landed (state.sbWall), the pool is still the old
        // two-sided shape and keeps selling the coin it holds above price. One re-morph does the switch now (its coin comes
        // out and is parked, the SOL reopens as the wall), as a one-off: within the daily limits and the failure back-off,
        // not held for payback. Not while the old shape is spent (held above), and not for a few coin of dust.
        const sbSwitch = !!sbOpt.on && !state.sbWall && !sbHold && (s.amountX + s.feeX) * (Number(pos.price) || 0) >= 0.01;
        if (cfOpt.on) cfCtx = { waiting, price: pos.price, sbOn: !!sbOpt.on, hold: !!sbHold, restoring: !!state.restore, switching: sbSwitch, busy: false };
        const due = drifted || topUp || addCoin > 0 || restoring || sweep || swarmDue || migrate || quietDue || compound || outOfRange || !!ladderUp || (!!sbG?.near && !calmOn) || sbSwitch;
        // Optional re-morphs (a new Swarm split, quiet/sleep shape, compounding, the fee ladder, adding creator fees,
        // idle SOL or market-maker coin) wait until `optionalRemorphHours` (default 6) after the last re-morph: every
        // re-morph pays network fees and locks in what price moves did to the position. Price passing the trigger or
        // leaving the range, putting funds back, and moving the Backstop never wait.
        const gapH = cfg.optionalRemorphHours == null ? 6 : Math.max(0, Number(cfg.optionalRemorphHours) || 0);
        const deposit = calmOn && sweep && addSol >= Math.max(0.5, 0.1 * (s.amountY + s.feeY + (s.amountX + s.feeX) * (Number(pos.price) || 0)));
        const must = drifted || outOfRange || restoring || migrate || sbSwitch || deposit;
        const sinceLast = Date.now() - (state.lastRemorphAt || 0);
        // Fee guard: while the network fees this keeper has paid are more than the LP fees its liquidity has earned
        // (Truth Card numbers: fees put back in, fees paid out, fees waiting now), optional re-morphs pause. Alerts once
        // when it pauses and once when it resumes. Off with "feeGuard": false.
        const tcd = state.truth;
        const lpEarned = tcd ? (Number(tcd.compoundedSol) || 0) + (Number(tcd.outSol) || 0) + unclaimed : 0, netPaid = Number(tcd?.networkFeesSol) || 0;
        const feesPaused = cfg.feeGuard !== false && !!tcd && netPaid > 0.005 && netPaid > lpEarned;
        if (feesPaused !== !!state.feesPaused) {
          state = { ...state, feesPaused }; saveState(state);
          alert("fees", feesPaused ? `Optional re-morphs paused: network fees paid (${netPaid.toFixed(4)} SOL) are more than the LP fees earned (${lpEarned.toFixed(4)} SOL). Re-morphs that price forces still run.`
            : `Optional re-morphs back on: LP fees earned (${lpEarned.toFixed(4)} SOL) are above the network fees paid (${netPaid.toFixed(4)} SOL).`);
        }
        const tooSoon = due && !must && ((gapH > 0 && !!state.lastRemorphAt && sinceLast < gapH * 3_600_000) || feesPaused);
        const today = done.filter((t) => Date.now() - t < 86_400_000).length;
        // Re-morph cost control (keeper-src/remorph.mjs): every re-morph must pay for itself. Putting funds back is never held;
        // moving the Backstop only to the daily limit; a shape fully out of range for 15 min goes ahead (within the daily
        // limit); everything else waits at least minMinutes since the last re-morph AND until the LP fees earned since then
        // (plus creator fees it would add) cover payback × its estimated cost. The estimate is the measured cost of recent
        // re-morphs; once the batch is built its exact cost (signatures, priority fees, new bin arrays) is checked again.
        const rmReason = restoring ? "restore" : migrate || sbSwitch || deposit ? "migrate" : geo.out ? "out-of-range" : drifted ? "drift" : "optional";
        const rmEst = Number(state.remorphCostSol) > 0 ? state.remorphCostSol : 0.003;
        const rmBenefit = feesNow + (topUp && !llFees ? (cfPct < 100 ? waiting * 0.98 * cfPct / 100 : waiting * 0.98) : 0);
        const rmArgs = { reason: rmReason, outOfRange: geo.out, minutesOut: ot.minutesOut, feesSinceLastSol: rmBenefit, estCostSol: rmEst, now: Date.now() };
        // Range Rescue: past the daily limit (the keeper's maxReMorphsPerDay, or the cost control's maxPerDay, which counts
        // Backstop, ladder, restore and failed attempts too), still allowed a few re-morphs a day (armor.rescuePerDay), only
        // to get back in range. Then the gate is asked as "rescue", which skips its daily cap (the 15-min out wait stays).
        const rg = gateWithRescue(state.remorph, rmArgs, rmOpt, { today, cap, outOfRange, rescueAllowed: outOfRange && rescueAllowed(state.range, aOpt) });
        let rmGate = rg.gate;
        const rescue = rg.rescue;
        rmArgs.reason = rg.args.reason; // the batch's second look (exact cost) asks with the same reason
        // a built batch that failed the exact-cost check holds the next attempt for 15 min (unless price is fully out of range)
        if (rmGate.ok && rmGate.kind === "pays" && state.remorph.holdUntil > Date.now()) rmGate = { ok: false, kind: "hold", why: `${state.remorph.blocked || "the last built re-morph cost more than the fees since cover"} (looks again in ${Math.ceil((state.remorph.holdUntil - Date.now()) / 60_000)} min).` };
        // too little SOL for the opens last time (nothing was sent): looks again once the wallet has more, or after 30 min
        let shortHold = false;
        if (due && state.solShort?.max != null) {
          const b = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
          if (shortHolds(state.solShort, b)) shortHold = state.solShort.max === 0;
          else state = { ...state, solShort: b && b.sol > state.solShort.wallet + 0.005 ? null : { saidAt: state.solShort.saidAt, saidAdd: state.solShort.saidAdd } };
        }
        if (sbHold) { if (Date.now() - (state.sbHoldSaidAt || 0) > 30 * 60_000) { say(sbSay.spent(sbHold, pos.price)); state = { ...state, sbHoldSaidAt: Date.now() }; saveState(state); } }
        else if (pumpWait && !restoring && !migrate) say(`Pump guard: ${pg.why}. Price is ${geo.drift} bins above centre${geo.outside > 0 ? `, ${geo.outside} past the top of the shape` : ""}.${due && (topUp || swarmDue || compound || addCoin > 0 || sweep || quietDue || ladderUp) ? " Optional re-morphs wait too." : ""}`);
        else if (!due) say(`${state.sleepShape ? "Asleep, in shape" : "In shape"}. Price is ${Math.abs(geo.drift)} bins from centre (re-morph at ${Math.ceil(trig * geo.half)}). Creator fees waiting: ${waiting.toFixed(4)} SOL.`);
        else if (tooSoon && feesPaused) say(`In shape. Optional re-morphs are paused until LP fees earned (${lpEarned.toFixed(4)} SOL) pass the network fees paid (${netPaid.toFixed(4)} SOL).`);
        else if (tooSoon) say(`In shape. An optional re-morph (${[swarmDue && "new Swarm split", quietDue && "quiet/sleep shape", compound && "compounding", ladderUp && "fee ladder", topUp && "creator fees", sweep && "idle SOL", addCoin > 0 && "coin top-up", sbG?.near && "following price up to the SOL-only wall"].filter(Boolean).join(", ")}) waits until ${gapH}h after the last one (${(sinceLast / 3_600_000).toFixed(1)}h so far). Price is ${Math.abs(geo.drift)} bins from centre (re-morph at ${Math.ceil(trig * geo.half)}).`);
        else if (today >= cap && !rescue && !restoring) say(`Re-morph due, but already did ${today} in 24h (limit ${cap}). Skipping.`);
        else if (!rmGate.ok && wallUp && (rmGate.kind === "soon" || rmGate.kind === "payback")) {
          const line = wallLine(ot.minutesOut);
          state = { ...state, remorph: recordBlocked(state.remorph, line, Date.now()) };
          if (Date.now() - (state.wallSaidAt || 0) > 5 * 60_000 - 1000) { say(line); state = { ...state, wallSaidAt: Date.now() }; }
          saveState(state);
        }
        else if (!rmGate.ok) { state = { ...state, remorph: recordBlocked(state.remorph, rmGate.why, Date.now()) }; saveState(state); say(`Re-morph skipped: ${rmGate.why}`); }
        else if (shortHold) { /* said when it was found; nothing is sent until the wallet has more SOL */ }
        // creator fees into the wall: a re-morph never runs while an add sent earlier may still land (its claim would find
        // ~0 fees and its deposit could take the wallet's own SOL; the fees would be counted twice). At most 3 min.
        else if (cfOpt.on && state.cfAdd?.pending && Date.now() - state.cfAdd.pending.at < 180_000) say("Re-morph waits: the creator-fee add sent earlier hasn't landed or expired yet.");
        else remorphRun: {
          puttingBack = restoring;
          if (cfCtx) cfCtx.busy = true; // (creator fees into the wall: never in a round that re-morphs)
          if (compound && !drifted && !swarmDue && !restoring && !topUp && !addCoin && !sweep && !migrate && !quietDue) say(`Auto-compound: ${unclaimed.toFixed(4)} SOL of LP fees waiting. Claiming them and putting them back into the shape...`);
          else if (outOfRange && wallUp) say(`Price stayed above your SOL. Moving it up to follow, around bin ${pos.activeBinId}...`);
          else if (outOfRange) say(`Range Rescue: price left the shape. Rebuilding around bin ${pos.activeBinId}...`);
          else if (sbG?.near && !drifted) say(sbSay.chase(sbG));
          else if (sbSwitch && !drifted) say("SOL-only wall: switching over. The coin in the pool comes out and stays in the wallet (parked, never offered); its SOL reopens below price as the wall...");
          if (quietDue && !swarmDue && !drifted && !restoring && !topUp && !addCoin && !sweep && !migrate) say(state.quiet?.sleep ? "Re-morphing into the sleep shape..." : state.quiet?.on ? "Re-morphing into the quiet shape..." : "Re-morphing back into the full shape...");
          else if (swarmDue && !drifted && !restoring && !topUp && !addCoin) say("Re-morphing into the evolved swarm shape...");
          else if (restoring && state.restore?.why === "ladder") say(`Fee Ladder: putting ${addSol.toFixed(4)} SOL${addCoin > 0 ? ` + ${addCoin.toLocaleString()} coin` : ""} from the 2% pool into the main shape...`);
          else if (restoring) say(`Putting back what a stopped re-morph left in the wallet: ${addSol.toFixed(4)} SOL${addCoin > 0 ? ` + ${addCoin.toLocaleString()} coin` : ""}...`);
          else if (sweep && !drifted && !addCoin) say(`Moving ${addSol.toFixed(4)} idle SOL from the wallet into the pool (keeping ${cfg.walletSolReserve} SOL for gas)...`);
          else if (drifted || topUp || addCoin > 0) say(drifted ? `Price drifted ${geo.drift} bins. Re-morphing...` : addCoin > 0 ? `Market maker top-up: adding ${addCoin.toLocaleString()} coin above price to match the SOL side...` : `${waiting.toFixed(4)} SOL of creator fees waiting. Adding them to the pool...`);
          // Volatility shape: how wide this shape opens, read before the wallet is (null: off or no reading, all as before)
          let vsK = await vsWidth(vsSeparate() || migrate);
          // the wallet couldn't pay for all the positions last time: no wider than the Swarm's own, so they can be put together
          if (vsK > 1 && state.solShort?.max > 0) vsK = 1;
          const readBal = () => api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).then((b) => (readable(b) ? b : null)).catch(() => null);
          const before = (await readBal()) ?? (await readBal()); // (a coin side that couldn't be read is no reading)
          if (ladderUp && !drifted && !swarmDue && !topUp && !addCoin && !sweep) say(ladderUp.line || `Fee Ladder: market is ${ladderUp.rung}. ${Math.round(ladderUp.share * 100)}% of the liquidity is in the 2% pool, target ${Math.round(ladderUp.target * 100)}%. Moving ${Math.round(ladderUp.hold * 100)}% of the main pool there...`);
          if (migrate) say(`Moving the Backstop (${Math.round(state.swarm.weights.backstop * 100)}% of the shape) to its own pool: re-morphing the main pool without it...`);
          // Site engine: a re-morph that price forces is the moment to look again, at most every refreshHours
          if (eOpt.on && (drifted || outOfRange || !engineLive) && !restoring && Date.now() - Math.max(state.engine?.at || 0, state.engine?.failedAt || 0) > (engineLive ? eOpt.refreshHours * 3_600_000 : 30 * 60_000)) {
            const nl = await engineLegs(pos, "re-morph"); if (nl) legs = nl;
          }
          let mainLegs = migrate ? legs.filter((l) => l.agent !== "backstop") : legs;
          // Memory: lean the whole shape wider or tighter, from what paid best at this time of day
          let lean = 1;
          const sleepOn = swarmOn && state.swarm && qOpt.enabled !== false && qOpt.sleep !== false && !!state.quiet?.sleep && !restoring;
          const quietOn = swarmOn && state.swarm && qOpt.enabled !== false && !!state.quiet?.on && !restoring && !sleepOn;
          const sg = sleepOn ? sleepGenome(state.swarm, qOpt, (bpOn() && state.bpMigrated) || migrate) : null;
          const liveW = sleepOn ? sg.widths : quietOn ? quietWidths(state.swarm.widths, qOpt) : null;
          if (sleepOn) {
            let sl = legsOf({ ...state.swarm, widths: sg.widths, weights: sg.weights }).filter((l) => l.toOffset >= l.fromOffset);
            if ((bpOn() && state.bpMigrated) || migrate) sl = sl.filter((l) => l.agent !== "backstop");
            mainLegs = sl;
            say(`Sleep shape: one band of ${sg.widths.scalper} bins either side of price holding the Scalper's and Flank's liquidity${(bpOn() && state.bpMigrated) || migrate ? "; the Backstop pool stays as it is" : `, Backstop narrowed to ${sg.widths.backstop} bins`}.`);
          }
          if (quietOn) {
            let ql = legsOf({ ...state.swarm, widths: liveW });
            if ((bpOn() && state.bpMigrated) || migrate) ql = ql.filter((l) => l.agent !== "backstop");
            mainLegs = ql;
            say(`Quiet shape: Scalper ${state.swarm.widths.scalper} → ${liveW.scalper} bins, Flank ${state.swarm.widths.flank} → ${liveW.flank} bins, same split.`);
          }
          if (vsK != null && !quietOn && !sleepOn) {
            const ew = volLegs(mainLegs, vsK);
            mainLegs = ew.legs; vsK = ew.k;
            say(`Volatility shape: price moves about ${Math.round(state.volShape.vol * 100)}% a day, so the shape opens at ${ew.k}x the Swarm's width.`);
          } else vsK = null;
          if (swarmOn && state.memory && !restoring && !quietOn && !sleepOn && vsK == null) {
            const wl = widthLean(state.memory);
            lean = wl.k;
            if (lean !== 1) mainLegs = scaleLegs(mainLegs, lean);
            const prev = state.memory.lastLean;
            state.memory.lastLean = { at: Date.now(), k: lean, block: wl.block, why: wl.why };
            if (lean !== 1 && (!prev || prev.k !== lean)) { lesson(state.memory, `Shape ${lean > 1 ? Math.round((lean - 1) * 100) + "% wider" : Math.round((1 - lean) * 100) + "% tighter"} this ${wl.block}: ${wl.why}.`); }
            if (lean !== 1) say(`Memory: making the shape ${lean > 1 ? Math.round((lean - 1) * 100) + "% wider" : Math.round((1 - lean) * 100) + "% tighter"} (${wl.why}).`);
          }
          // Pool economics: the width this pool's fees and depth call for (not the sleep or quiet shapes, which are their own)
          if (ecNow && ecNow.widthFactor !== 1 && !sleepOn && !quietOn && vsK == null) {
            const ew = econWidthLegs(mainLegs, ecNow.widthFactor);
            if (ew.k !== 1) { mainLegs = ew.legs; say(`Pool economics: shape ${ew.k > 1 ? Math.round((ew.k - 1) * 100) + "% wider" : Math.round((1 - ew.k) * 100) + "% tighter"} for this pool's fees and depth${ew.k !== ecNow.widthFactor ? ` (${ecNow.widthFactor}x asked, held to the shape limits)` : ""}.`); }
          }
          // Launch Armor: a wider shape for the pool's first hours, easing back to normal
          let lk = state.launchPhase?.on && !sleepOn ? Number(state.launchPhase.k) || 1 : 1;
          // Evolution 2 (wider in a pump) × re-morph cost control (wider while re-morphs cluster), after economics and held
          // to the same shape limits; while Launch Armor already widens, only what goes beyond it is added
          const rmWiden = remorphWiden(state.remorph, Date.now(), rmOpt, { next: true });
          const wantK = (pOpt.on ? pol.widthMult || 1 : 1) * rmWiden;
          if (wantK > 1.001 && !sleepOn && !quietOn) {
            const ew = econWidthLegs(mainLegs, lk > 1 ? Math.max(1, wantK / lk) : wantK);
            if (ew.k !== 1) { mainLegs = ew.legs; say(`Shape ${Math.round((ew.k - 1) * 100)}% wider: ${[pOpt.on && pol.widthMult > 1 && `${pol.widthMult}× for the ${state.regime?.name || ""} market (Evolution 2)`, rmWiden > 1 && `${rmWiden}× because re-morphs have been close together (cost control)`].filter(Boolean).join(", ")}${lk > 1 ? ", on top of Launch Armor" : ""}.`); }
          }
          if (vsK != null) lk = Math.min(lk, Math.max(1, 199 / Math.max(1, ...mainLegs.map((l) => Math.max(Math.abs(l.fromOffset), Math.abs(l.toOffset)))))); // the site takes 200 bins at most
          if (lk > 1) { mainLegs = scaleLegs(mainLegs, lk); say(`Launch Armor: shape ${Math.round((lk - 1) * 100)}% wider (${state.launchPhase.hoursLeft}h of the launch window left).`); }
          // Minimum width (settings minWidthBins): last, so nothing above can take the shape under it. The site scales an
          // unscaled shape for volatility afterwards, so a tightening factor it used last time is allowed for.
          if (mwOpt) {
            const fw = floorWidth(mainLegs, mwOpt, { serverFactor: (eOpt.on && engineLive) || vsK != null ? 1 : Math.min(1, Number(state.lastVolFactor) || 1) });
            if (fw.k !== 1) { mainLegs = fw.legs; say(`Minimum width: shape ${fw.from} → ${fw.to} bins (minWidthBins ${mwOpt}${fw.short ? ", as far as the position limits allow" : ""}).`); }
          }
          // Pump guard step (keeper-src/chase.mjs): in a trend up or pump with price above where the shape was centred, the
          // shape moves only pumpRecentreStep of the way up; the bins below price keep the SOL so a dip buys the coin back
          if (pgOpt.step < 1 && upMarket(state.regime?.name) && geo.drift > 0 && !sleepOn) {
            const sh = stepShift(mainLegs, { drift: geo.drift, step: pgOpt.step });
            if (sh.d > 0) { mainLegs = sh.legs; say(`Pump guard: moving the shape ${geo.drift - sh.d} of the ${geo.drift} bins up to price (${Math.round(pgOpt.step * 100)}%); its centre stays ${sh.d} bins below price so a dip buys the coin back.`); }
          }
          // SOL-only wall (keeper-src/solbelow.mjs): only the shape's lower half, SOL only, unless the coin the wall bought is
          // back at or above its average cost (reoffer: true): then that coin, and only that coin, goes above price as well.
          // Decided from this round's reading; the ledger itself is moved on from the batch's own reading once it lands.
          let sbPlan = null, sbCoin = 0;
          if (sbOpt.on) {
            const proj = absorb(state.solBelow, s, { price: pos.price, feeKeep: split ? 1 - split.pool : 0 }).L;
            sbPlan = offerPlan(proj, { price: pos.price, reoffer: sbOpt.reoffer, walletCoin: before ? Math.max(0, ownCoin(Number(before.token) || 0, state) - proj.parked) : 0 });
            sbCoin = sbPlan.offer ? sbPlan.coin : 0;
            mainLegs = sendLegs(mainLegs, sbOpt, sbPlan);
            if (sbPlan.offer) say(sbSay.offer(sbPlan, pos.price)); else if (sbPlan.wait) say(sbSay.wait(sbPlan, pos.price));
          }
          // LaunchLab creator fees: claim them to the wallet first (signed here), then add that SOL (creatorFeesPct of it) to
          // the pool below. llClaimed: the part going into the pool; llKept: the part that stays in the wallet as the owner's
          let llClaimed = 0, llKept = 0;
          if (llFees && waiting > 0) {
            try {
              const c = await api("/api/claim-creator-fees", { owner: me, mint: cfg.coin || COIN });
              const b0 = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
              for (const t of c.txs || []) {
                const vtx = VersionedTransaction.deserialize(Buffer.from(t, "base64"));
                if (!claimOnly(vtx)) throw new Error("claim transaction has unexpected instructions, refusing to sign");
                if (key.hosted) throw new Error("a hosted keeper doesn't claim creator fees");
                vtx.sign([key]);
                const sig = await sendSigned(Buffer.from(vtx.serialize()).toString("base64"));
                say(`  creator fees claimed  https://solscan.io/tx/${sig}`);
              }
              const b1 = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`);
              const got = Math.max(0, Math.floor((b1.sol - b0.sol) * 1e6) / 1e6);
              ({ into: llClaimed, kept: llKept } = launchLabSplit(got, cfPct));
              if (llKept > 0) { state = { ...state, cfKept: (Number(state.cfKept) || 0) + llKept }; say(`  ${llKept.toFixed(4)} SOL of it stays in your wallet (creatorFeesPct ${cfPct}%).`); }
              // already in the wallet, so counted now: it must not depend on the re-morph batch landing
              // (and noted as money waiting to go in until it does: moved into the batch's own note right before that is sent)
              if (llClaimed > 0) { addSol += llClaimed; state = { ...state, sol: state.sol + llClaimed, restore: { ...(state.restore || {}), sol: (Number(state.restore?.sol) || 0) + llClaimed, coin: Number(state.restore?.coin) || 0 } }; if (aOpt.enabled && state.truth) state.truth = truthAdd(state.truth, { creatorFees: llClaimed, price: pos.price }); saveState(state); }
              else if (llKept > 0) saveState(state);
            } catch (e) { say(`  LaunchLab creator-fee claim stopped: ${e.message}`); }
          }
          const slip = state.launchPhase?.on ? Math.max(Number(cfg.slippagePct) || 1, laOpt.slippagePct) : Number(cfg.slippagePct) || 1;
          // Wallet dust (keeper-src/dust.mjs): the leftovers of earlier opens go back in with this re-morph, as pool money
          // (a restore), never as new money: not "put in", not against the wallet budget, not a market-maker top-up. Capped by
          // what the wallet holds now (before this batch), after the SOL and coin this re-morph already takes from it, the gas
          // floor and rent for any extra positions. Not when part of this re-morph moves on to the Backstop pool (migrate,
          // Fee Ladder up): that move takes whatever the batch leaves in the wallet, so dust added here would just ride along.
          let dustIn = { sol: 0, coin: 0 };
          if (before) checkDust(before);
          const dust0 = dustOf(state);
          if (before && !migrate && !ladderUp && (dust0.sol > 0 || dust0.coin > 0)) {
            const extraPositions = Math.max(0, mainLegs.length - pos.positions.length);
            // (SOL-only wall: dust coin stays in the wallet, still counted, never put above price)
            dustIn = dustRedeposit(sbOpt.on ? { ...dust0, coin: 0 } : dust0, before, { floorSol: gasFloor(cfg), rentSol: extraPositions * 0.0575 + 0.0715, addingSol: addSol - llClaimed, addingCoin: addCoin + sbCoin, minCoin: Math.min(1, 0.001 / (Number(pos.price) || 1)) });
            if (dustIn.sol > 0 || dustIn.coin > 0) say(`  plus ${dustIn.sol.toFixed(6)} SOL${dustIn.coin > 0 ? ` + ${Math.round(dustIn.coin).toLocaleString()} coin` : ""} left in the wallet by earlier re-morphs (pool money going back, not new money).`);
            else if (dust0.sol >= 0.01 && Date.now() - (state.dustWaitSaidAt || 0) > 6 * 3_600_000) { say(`  Wallet dust: ${dust0.sol.toFixed(4)} SOL waits in the wallet (counted on the Truth Card): not enough SOL above the ${gasFloor(cfg).toFixed(2)} SOL gas floor and rent to put it back yet.`); state = { ...state, dustWaitSaidAt: Date.now() }; }
          }
          // what this re-morph takes from the wallet, and the part of it that is new money (never the dust)
          const funds0 = remorphFunds({ addSol, addCoin, llClaimed, sweep, restoring, dustIn });
          // SOL-only wall: bought coin going back on offer is pool money (it came out of the pool), never "put in" or a top-up
          let funds = sbCoin > 0 ? { ...funds0, sendCoin: funds0.sendCoin + sbCoin } : funds0;
          // the last build needed more SOL than the wallet has (state.solShort): the same range in fewer positions, and none
          // for a side worth under 1% (0.0575 SOL of rent for a few cents; it waits in the wallet as dust)
          if (state.solShort?.max > 0) {
            const xV = (s.amountX + s.feeX + funds.sendCoin) * (Number(pos.price) || 0), yV = s.amountY + s.feeY + funds.sendSol + (useFees && !llFees ? waiting : 0);
            if (!sbOpt.on) mainLegs = skipTinySide(mainLegs, xV, yV);
            mainLegs = fewerLegs(mainLegs, state.solShort.max, { x: xV > 0, y: yV > 0, factor: (eOpt.on && engineLive) || vsK != null ? 1 : Number(state.lastVolFactor) || 1 });
          }
          const ask = () => api("/api/rebalance", { pool: cfg.pool, owner: me, legs: mainLegs, positions: pos.positions.map((p) => p.address), slippagePct: slip, claimCreatorFees: useFees && !llFees, creatorFeesPct: useFees && !llFees && cfPct < 100 ? cfPct : undefined, addCoin: funds.sendCoin || undefined, addSol: funds.sendSol || undefined,
            noScale: (eOpt.on && engineLive) || vsK != null || calmOn || undefined, holdBack: migrate ? state.swarm.weights.backstop : ladderUp ? ladderUp.hold : undefined, feeKeep: split ? 1 - split.pool : undefined, ...mixArgs() });
          let r = await ask();
          // Can the wallet pay for the opens (keeper-src/afford.mjs)? Everything the withdraws and the claim bring back is counted.
          const wallet = before ? Number(before.sol) + llClaimed + llKept : NaN;
          const affords = (kept = 0) => {
            const txs = r.txs.map((t) => Transaction.from(Buffer.from(t, "base64"))), side = r.leftover?.xIsSol ? "X" : "Y", out = r.before || s;
            return affordOpens({ wallet, solIn: (Number(out[`amount${side}`]) || 0) + (Number(out[`fee${side}`]) || 0) + (Number(r.creatorFees) || 0) + kept, closes: pos.positions.length,
              opens: r.kinds.filter((k) => k === "open").length, binArrays: newArrays(txs), solOut: (r.opened || []).reduce((t, o) => t + (Number(o[`amount${side}`]) || 0), 0), feesSol: costOf(txs).networkSol });
          };
          // Funds going back that don't leave enough for the positions' deposits: a little less SOL goes in and it is built
          // again. What was cut stays in the wallet, counted as dust (booked right before the batch is sent).
          let trimmed = 0;
          for (let i = 0; restoring && i < 3; i++) {
            const af = affords(), cut = af.short / 0.99 + 0.0001;
            if (af.ok || !(cut <= addSol - llClaimed + dustIn.sol)) break;
            const d = Math.min(cut, dustIn.sol);
            dustIn = { ...dustIn, sol: dustIn.sol - d }; addSol -= cut - d; trimmed += cut - d; funds = { ...funds, sendSol: Math.max(0, funds.sendSol - cut) };
            say(`  ${cut.toFixed(4)} SOL less goes in for now, to cover the deposits for the new positions (refunded when they close).`);
            r = await ask();
          }
          const isMM = funds.isMM;
          // creator fees this batch claims but leaves in the wallet (creatorFeesPct): the owner's, never pool money. The
          // server's number, capped by what its own put-in implies (kept = claimed − 98% × pct of it); 0 at 100%
          const cfKeptMain = cfPct >= 100 || typeof r.creatorFeesKept !== "number" ? 0
            : Math.min(Math.max(0, r.creatorFeesKept), Math.max(0, Number(r.creatorFees) || 0) * (100 / (0.98 * cfPct) - 1) * 1.000001 + 1e-9);
          if (cfPct < 100 && typeof r.creatorFeesKept !== "number" && r.creatorFees > 0 && !cfOldSiteSaid && (cfOldSiteSaid = true)) say(`  the site didn't answer creatorFeesPct (an older version?): all ${r.creatorFees.toFixed(4)} SOL of creator fees go into the pool this time.`);
          // Check every transaction of the batch before sending any: a refusal halfway through would leave the
          // withdrawn funds in the wallet and the shape not reopened.
          const batch = r.txs.map((t) => Transaction.from(Buffer.from(t, "base64")));
          for (const tx of batch) { const bad = checkTx(tx, guardOpts()); if (bad) throw new Error(`refusing to sign: ${bad}`); }
          // SOL-only wall: the pool's token X is SOL (the site says so): the wall's sides would be the wrong way round. The
          // mode is refused from here on (as if off); nothing of this batch is signed, it rebuilds next round.
          if (sbOpt.on && r.leftover?.xIsSol === true) {
            sbOpt.on = false; sbOpt.reoffer = false; sbOpt.refused = "this pool's token X is SOL (the wall needs the coin as token X)";
            say(`SOL-only wall (policy.solBelow): not used, ${sbOpt.refused}. Running as if it were off; nothing sent, it rebuilds next round.`);
            break remorphRun;
          }
          // SOL-only wall, second look: the offer was decided on this round's reading; the batch opens at the price the site
          // built it at. If that's below the bought coin's cost (or its reading isn't clean), nothing is signed this round.
          if (sbOpt.on && sbPlan?.offer) {
            const rpx = Number(r.price) || 0;
            const chk = offerPlan(absorb(state.solBelow, r.before, { price: rpx, feeKeep: split ? 1 - split.pool : 0 }).L, { price: rpx, reoffer: sbOpt.reoffer, walletCoin: sbCoin });
            if (!chk.offer) {
              say(`SOL-only wall: price moved while the re-morph was built (${chk.why}), so bought coin isn't offered. Nothing sent; it rebuilds next round.`);
              break remorphRun;
            }
          }
          // Re-morph cost control, second look: the exact cost of this batch (signatures, priority fees, rent for new bin
          // arrays) against the fees since the last re-morph. Only for re-morphs that had to pay for themselves (not putting
          // funds back, not a shape out of range for 15 min), and not after LaunchLab fees were already claimed this round.
          const bc = costOf(batch);
          if (rmGate.kind === "pays" && !llClaimed) {
            const g2 = remorphGate(state.remorph, { ...rmArgs, estCostSol: bc.totalSol, now: Date.now() }, rmOpt);
            if (!g2.ok) {
              const why = `${g2.why}${bc.binArrays ? ` This one would also open ${bc.binArrays} new bin array${bc.binArrays === 1 ? "" : "s"} (about ${bc.rentSol} SOL of rent that never comes back).` : ""}`;
              state = { ...state, remorph: recordBlocked(state.remorph, why, Date.now(), 15) }; saveState(state);
              say(`Re-morph skipped after building it: ${why}`);
              break remorphRun; // nothing was signed or sent

            }
          }
          // Not enough SOL for the opens: nothing is sent and the liquidity stays where it is
          const af = affords(cfKeptMain);
          if (!af.ok) {
            puttingBack = false;
            if (!Number.isFinite(wallet)) { saveState(state); say("Re-morph waits: couldn't read the wallet, so nothing was sent. Trying again next round."); break remorphRun; }
            const opens = r.kinds.filter((k) => k === "open").length, was = state.solShort || {}, max = Math.max(0, Math.min(af.fits, (was.max > 0 ? was.max : opens) - 1)), add = af.add;
            if (max > 0) {
              if (!was.max) say(`The wallet is about ${add.toFixed(2)} SOL short of the deposits for ${opens} new positions (refunded when they close). Nothing was sent; trying fewer positions next round.`);
              state = { ...state, solShort: { ...was, max, add, wallet, at: Date.now() } };
            } else if (restoring) {
              // only the funds going back wait: ordinary re-morphs go on without them
              state = { ...state, solShort: null, restoreHold: { ...(state.restoreHold || {}), wallet, at: Date.now() } };
              sayShort(`Funds from a stopped re-morph are safe in ${key.hosted ? "the keeper wallet" : "your wallet"} but can't go back into the pool yet: the wallet can't cover the deposits for the new positions (refunded when they close).`, add, "restoreHold");
            } else {
              state = { ...state, solShort: { ...was, max, add, wallet, at: Date.now() } };
              sayShort("Re-morph is waiting, your liquidity stays in the pool: the wallet can't cover the deposits for the new positions (refunded when they close).", add);
            }
            saveState(state);
            break remorphRun;
          }
          if (rescue) say(`Range Rescue: price is outside the shape and the daily limit is used up. Rebuilding anyway (${aOpt.rescuePerDay - (state.range?.rescueTimes || []).filter((t) => Date.now() - t < 86_400_000).length} rescue${aOpt.rescuePerDay === 1 ? "" : "s"} left today).`);
          if (bc.binArrays) say(`  This re-morph opens ${bc.binArrays} new bin array${bc.binArrays === 1 ? "" : "s"}: about ${bc.rentSol} SOL of rent that never comes back.`);
          // What should be in the pool counts the creator fees and what's being added once the first transaction has
          // landed (saved before the next one goes): a batch that was refused, or whose first step failed, moved nothing
          // (the fees weren't claimed), so counting them then would make the keeper put back SOL that isn't there.
          const counts = { sol: (r.creatorFees || 0) + addSol - llClaimed, coin: addCoin, kept: cfKeptMain, mm: isMM ? addCoin : 0 };
          // Wallet dust going back in is taken off the count before anything is sent: if this batch stops after an open
          // (or the keeper is stopped mid-batch) the dust may already be in the pool, and counting it on would make the next
          // re-morph put the same amount in again from the owner's own SOL. Given back below only if no open was tried.
          // (in one write with the note of this batch, below: a keeper closed partway finds the money again)
          if (state.mid) throw waits();
          // a keeper started at a graduation: never re-morphed around a price that isn't the coin's market price
          if (gateOn()) { const no = gateWhy({ pos: { price: r.price }, market: await gateMarket().catch(() => null), offPct: GATE_LATER }); if (no) { puttingBack = false; say(no); break remorphRun; } }
          booking = structuredClone(state); holdSaves = true;
          if (llClaimed > 0) { const w = { ...state.restore, sol: Math.max(0, state.restore.sol - llClaimed) }; state = { ...state, restore: restoring || w.sol > 1e-9 || w.coin > 0 ? w : null }; }
          if (dustIn.sol > 0 || dustIn.coin > 0) state = { ...state, dust: subDust(state.dust, dustIn) };
          // SOL cut from the funds going back (above): from the restore to the dust, before anything is sent
          if (trimmed > 0) { state = { ...state, restore: { ...state.restore, sol: Math.max(0, (Number(state.restore?.sol) || 0) - trimmed) } }; keepDust({ sol: trimmed, coin: 0 }); }
          // SOL-only wall: this batch's reading taken in (what sbAbsorb saves) and the coin that could come out of the pool
          // without being the wall's (the reading's other coin, coin fees kept out of the pool): for the wallet re-read
          const sbRead = sbOpt.on ? absorb(state.solBelow, r.before, { price: Number(r.price) || pos.price, feeKeep: split ? 1 - split.pool : 0 }).L : null;
          const sbOther = sbRead ? Math.max(0, (Number(r.before?.amountX) || 0) + (Number(r.before?.feeX) || 0) - (sbRead.snap?.ledger || 0)) : 0;
          state = { ...state, mid: startBatch({ pool: "main", addr: cfg.pool, before, was: pos.positions, feeKeep: split ? 1 - split.pool : 0, kinds: r.kinds, opened: r.opened, price: Number(r.price) || pos.price,
            out: { sol: Math.max(s.amountY + s.feeY, (Number(r.before?.amountY) || 0) + (Number(r.before?.feeY) || 0)), coin: Math.max(s.amountX + s.feeX, (Number(r.before?.amountX) || 0) + (Number(r.before?.feeX) || 0)) },
            sent: { sol: funds.sendSol, coin: funds.sendCoin }, back: restoring ? { sol: addSol - llClaimed, coin: addCoin } : null, restoring, dustIn, putIn: { sol: funds.putInSol, coin: funds.putInCoin },
            claim: waiting, feesIn: r.creatorFees || 0, kept: cfKeptMain, llIn: llClaimed, llKept, count: counts,
            sb: sbRead ? { read: r.before, price: Number(r.price) || pos.price, feeKeep: split ? 1 - split.pool : 0, wal: sbRead.wal, other: sbOther } : null }) };
          holdSaves = false;
          if (!saveState(state)) { state = booking; throw new Error("couldn't save state.json (disk full, or the file is locked), so nothing was sent"); }
          let failed = null; let ok = true; const fees0 = FEES_PAID, sent0 = SENT;
          for (let i = 0; i < batch.length; i++) {
            try {
              if (i > 0) { state = { ...state, mid: step(state.mid) }; saveState(state); }
              const sig = await sendSigned(await signTx(batch[i]));
              holdSaves = true; state = { ...state, mid: step(state.mid, 1) }; if (i === 0) { countIn(counts); if (sbOpt.on) sbAbsorb(state.mid.sb); } holdSaves = false; saveState(state);
              say(`  ${r.kinds[i]} done  https://solscan.io/tx/${sig}`);
            } catch (e) { holdSaves = false; say(`  ${r.kinds[i]} failed: ${e.message}`); ok = false; failed = e; break; }
          }
          // the daily limit and Range Rescue count an attempt only if something was actually sent: a first send that was
          // rejected moved nothing and cost nothing (it backs off instead, below)
          const sentAny = SENT > sent0;
          if (sentAny) done.push(Date.now());
          if (sentAny && rescue) { state = { ...state, range: recordRescue(state.range) }; saveState(state); }
          if (ok) {
            // everything landed: booked in one write, further down, which also clears the note
            const sx = split && r.before ? await splitNow() : null; // the holder rate, when it applies; else the same split
            booking = structuredClone(state); holdSaves = true;
            // Wallet dust: what went back in is settled; this batch's own leftover is the new dust. With migrate / Fee Ladder up
            // the leftover isn't added here: the Backstop move below takes it from the wallet (and counts its own leftover).
            // The dust that went in was already taken off before sending. The server's leftover is an untrusted number: it is
            // never counted past what this batch withdrew and was sent, nor past what the wallet really gained (dust.mjs).
            {
              const raw0 = !migrate && !ladderUp ? leftoverSide(r.leftover) : { sol: 0, coin: 0 };
              // SOL-only wall: coin left in the wallet is the ledger's (bought) or parked, never dust that goes back in
              const raw = sbOpt.on ? { ...raw0, coin: 0 } : raw0;
              if (raw.sol > 0 || raw.coin > 0) {
                const after = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
                const extraRent = Math.max(0, mainLegs.length - pos.positions.length) * 0.0575;
                const lo = clampLeftover(raw, leftoverCap(s, { sol: funds.sendSol, coin: funds.sendCoin }, before, after && { ...after, sol: after.sol - cfKeptMain - llKept }, bc.totalSol + extraRent, r.creatorFees));
                if (lo.clamped) say(`  the server's leftover (${raw.sol.toFixed(6)} SOL + ${Math.round(raw.coin).toLocaleString()} coin) is more than this batch could have left: counting ${lo.sol.toFixed(6)} SOL + ${Math.round(lo.coin).toLocaleString()} coin.`);
                state = { ...state, dust: addDust(state.dust, lo) }; saveState(state);
              }
              if (dustIn.sol > 0 || dustIn.coin > 0 || raw.sol > 0 || raw.coin > 0) {
                const d = dustOf(state);
                say(`  Wallet dust now ${d.sol.toFixed(6)} SOL + ${Math.round(d.coin).toLocaleString()} coin (the opens' safety margin): counted on the Truth Card, put back next re-morph.`);
              }
            }
            // SOL-only wall: the snap is what this batch opened; coin that came out without being bought by the wall is parked
            if (sbOpt.on) {
              // (where and at what price it was built: how far price later sits above the wall is read as a % from this)
              state = { ...state, sbWall: { bin: r.activeBinId, price: Number(r.price) || 0 } };
              sbSet(commitOpen(state.solBelow, r.opened, { withdrawn: true, offered: !!sbPlan?.offer, waited: !!sbPlan?.wait, price: Number(r.price) || 0 }));
              // the wallet read again: never more of its coin proven bought than really came in
              const sbAfter = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
              if (sbOpt.on) sbSet(proveWallet(state.solBelow, { delta: sbTok(sbAfter) - sbTok(before), prevWal: sbRead.wal, other: sbOther, full: true }));
              say(sbSay.wall(wallOf(r.opened, r.activeBinId)));
            }
            // Truth Card: what came in from the wallet, what went out, and the fees that went back in
            if (sweep && calmOn) state = { ...state, lastSweep: Date.now() };
            if (sweep && budgetSol != null) state = { ...state, budgetUsed: Math.round(((Number(state.budgetUsed) || 0) + funds.putInSol) * 1e6) / 1e6 };
            if (aOpt.enabled && state.truth) {
              const px = Number(r.price) || pos.price;
              const fv = (Number(r.before?.feeY) || 0) + (Number(r.before?.feeX) || 0) * px;
              const back = split ? split.pool : 1;
              state.truth = truthAdd(state.truth, { sol: funds.putInSol, coin: funds.putInCoin, creatorFees: r.creatorFees || 0, price: px });
              if (split) state.truth = truthOut(state.truth, fv * (1 - back));
              if (fv > 0) state.truth = truthCompound(state.truth, fv * back);
              if (compound && fv > 0) say(`  auto-compound: ${(fv * back).toFixed(4)} SOL of LP fees back in the shape.`);
            }
            // what a re-morph really costs in network fees (the site engine charges it to every re-morph a shape would make)
            const cost = FEES_PAID - fees0;
            state = { ...state, lastRemorphAt: Date.now(), remorphCostSol: cost > 0 ? Math.round((Number(state.remorphCostSol) > 0 ? state.remorphCostSol * 0.7 + cost * 0.3 : cost) * 1e6) / 1e6 : state.remorphCostSol }; saveState(state);
            // Re-morph cost control: count it (network fees + bin-array rent, the LP fees it claimed, the width it used) and
            // remember the bin it centred on, so drift is measured from there (one-sided shapes included)
            {
              const px = Number(r.price) || pos.price, claimed = (Number(r.before?.feeY) || 0) + (Number(r.before?.feeX) || 0) * px;
              const rm = recordRemorph(state.remorph, { costSol: cost + bc.rentSol, feesSol: claimed, reason: rmArgs.reason, widen: rmWiden }, rmOpt);
              state = { ...state, remorph: { ...rm, anchor: anchorFrom(r.activeBinId, r.opened) }, policy: pOpt.on ? policyRemorphed(state.policy) : state.policy }; saveState(state);
              // pump guard: the shape just moved, so its clock starts over (a move up after this waits the lag again)
              if (state.pumpGuard?.since) { state = { ...state, pumpGuard: { ...state.pumpGuard, since: null } }; saveState(state); }
              // bin-array rent leaves the wallet for good, so the Truth Card counts it with the network fees
              if (bc.rentSol > 0) FEES_PAID += bc.rentSol;
              const rr = remorphReport(state.remorph, Date.now(), rmOpt);
              say(`  re-morph cost about ${(cost + bc.rentSol).toFixed(4)} SOL (LP fees claimed ${claimed.toFixed(4)} SOL). Last 24h: ${rr.last24h} re-morph${rr.last24h === 1 ? "" : "s"}, ${rr.costSol24h.toFixed(4)} SOL in costs, ${rr.feesSol24h.toFixed(4)} SOL of LP fees claimed.`);
            }
            // (what was put back is in the pool now)
            let wasBack = null;
            if (restoring) { wasBack = state.restore?.why === "ladder" ? "Fee Ladder move done." : "Wallet funds are back in the pool."; if (sbOpt.on && state.restore?.coin > 0) sbSet(park(state.solBelow, state.restore.coin)); state = { ...state, restore: null, putBack: null, restoreHold: null }; }
            if (sx) bookSplit(sx, Number(r.before.feeY) || 0, Number(r.before.feeX) || 0, Number(r.price) || pos.price);
            // what this batch held back for the 2% pool is still in the wallet: the note stays until it's there
            state = { ...state, mid: migrate || ladderUp ? { ...step(state.mid), held: true, restoring: true, back: { sol: 0, coin: 0 }, dustIn: null, feeKeep: 0 } : null };
            holdSaves = false; saveState(state);
            const pct = r.volatility ? Math.round((r.volatility.factor - 1) * 100) : 0;
            say(`Re-morphed. New shape around bin ${r.activeBinId}${pct ? ` (${pct > 0 ? pct + "% wider" : -pct + "% tighter"} for current volatility)` : ""}, ${split ? pctS(split.pool) + " of" : ""} LP fees put back in${r.creatorFees > 0 ? `, plus ${r.creatorFees.toFixed(4)} SOL of creator fees${cfKeptMain > 0 ? ` (${cfKeptMain.toFixed(4)} SOL more stays in your wallet)` : ""}` : ""}.`);
            if (split && r.before) {
              const fx = Number(r.before.feeX) || 0, fy = Number(r.before.feeY) || 0, px = Number(r.price) || pos.price, v = fy + fx * px;
              if (v > 0) say(`  fee split: ${(v * sx.pool).toFixed(4)} SOL back in, ${(v * sx.owner).toFixed(4)} SOL to you${sx.treasury ? `, ${(v * sx.treasury).toFixed(4)} SOL owed to the treasury` : ""}${sx.referral ? `, ${(v * sx.referral).toFixed(4)} SOL owed to your referrer` : ""} (worth, at today's price)${sx.holder ? " at the holder rate" : ""}.`);
              await payTreasury(px);
            }
            if (vsK != null) { state = { ...state, lastVolFactor: vsK }; saveState(state); }
            if (r.volatility?.factor) { state = { ...state, lastVolFactor: r.volatility.factor }; if (vsOn && state.volShape) { const { vol, at, ...rest } = state.volShape; state = { ...state, volShape: rest }; } saveState(state); } // (the site's reading is the newer one)
            if (swarmOn && state.swarm && !restoring) { state = { ...state, quietShape: quietOn, sleepShape: sleepOn, swarm: { ...state.swarm, liveWidths: liveW || undefined } }; saveState(state); }
            const feesIn = (r.creatorFees || 0) + llClaimed;
            if (llClaimed > 0) say(`  plus ${llClaimed.toFixed(4)} SOL of LaunchLab creator fees.`);
            if (feesIn > 0) { state = { ...state, ls: { ...initLS(state.ls), bank: initLS(state.ls).bank + feesIn } }; saveState(state); }
            if (swarmOn && state.swarm && sleepOn) { if (state.memory) { closeShape(state.memory, "sleep"); saveState(state); } }
            else if (swarmOn && state.swarm) {
              if (!state.memory) state = { ...state, memory: initMemory() };
              const why = drifted ? "price moved" : topUp ? "creator fees" : swarmDue ? "evolved" : addCoin > 0 && !restoring ? "top-up" : migrate ? "backstop moved" : "other";
              const fresh = await api(`/api/positions?pool=${cfg.pool}&owner=${me}`).catch(() => null);
              const fs = fresh?.summary;
              openShape(state.memory, { widths: state.swarm.liveWidths || state.swarm.widths, weights: state.swarm.weights, volFactor: state.lastVolFactor, active: r.activeBinId,
                value: fs ? fs.amountY + fs.amountX * (Number(fresh.price) || pos.price) : s.amountY + s.amountX * pos.price, halfWidth: fs?.halfWidth, lean }, why);
              const last = state.memory.shapes[state.memory.shapes.length - 1];
              if (last && last.at > Date.now() - 6 * 3_600_000 && last.minutes >= 1) say(`Memory: last shape lived ${last.minutes} min, earned ${last.fees.toFixed(4)} SOL, price in the Scalper band ${last.inRangePct}% of the time. Remembering ${state.memory.shapes.length} shapes.`);
              saveState(state);
            }
            if (migrate) {
              legs = legs.filter((l) => l.agent !== "backstop");
              const after = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
              const sol = readable(after) ? Math.max(0, Math.min(after.sol - before.sol - cfKeptMain - llKept, after.sol - 0.1)) : 0;
              const coin = readable(after) ? Math.max(0, (Number(after.token) || 0) - (Number(before.token) || 0)) : 0;
              try { await bpDeploy(r.activeBinId, after, sol, coin); }
              catch (e) { legs = swarmLegs(); if (state.mid) await settleNow(e); state = { ...state, bpFails: (state.bpFails || 0) + (e.routerAway ? 0 : 1) }; if (vsOn && !state.bpMigrated) legs = swarmLegs(); saveState(state); say(`Couldn't open the Backstop pool positions (${e.message}). Putting it back in the main pool next round.${state.bpFails >= 3 ? " Giving up on the Backstop pool after 3 tries." : ""}`); }
            }
            if (ladderUp && !migrate) {
              const after = await api(`/api/balance?owner=${me}&mint=${cfg.coin || COIN}`).catch(() => null);
              const sol = readable(after) ? Math.max(0, Math.min(after.sol - before.sol - cfKeptMain - llKept, after.sol - 0.1)) : 0;
              const coin = readable(after) ? Math.max(0, (Number(after.token) || 0) - (Number(before.token) || 0)) : 0;
              try {
                await bpDeploy(r.activeBinId, after, sol, coin, "ladder");
                state = { ...state, ladder: recordLadder(initLadder(state.ladder), "up", ladderUp.share, ladderUp.target, ladderUp.rung) }; saveState(state);
                alert("ladder", `Fee Ladder: moved ${sol.toFixed(4)} SOL + ${Math.round(coin).toLocaleString()} coin into the 2% pool (${ladderUp.rung === "router" ? "Multi-pool Router, by volume" : `market ${ladderUp.rung}`}).`);
              } catch (e) {
                if (state.mid) await settleNow(e);
                state = { ...state, ladder: { ...initLadder(state.ladder), lastAt: Date.now() } }; saveState(state);
                say(`  Fee Ladder: couldn't open the 2% pool positions (${e.message}). Putting it back in the main pool next round.`);
              }
            }
            if (state.solShort) { state = { ...state, solShort: null }; saveState(state); }
            puttingBack = false;
            if (wasBack) say(wasBack);
            if (state.swarmPending) { state = { ...state, swarmPending: false }; saveState(state); }
            if (swarmOn || eOpt.on) await publish();
          } else {
            // what came out into the wallet is worked out and goes back in next round
            await settleNow(failed);
            // if anything was sent, the attempt cost what landed and counts toward the daily limit, and the shape isn't the
            // one planned any more; either way the next attempt backs off (5 min, doubling to 30 while it keeps failing).
            // Putting withdrawn funds back is never held by the backoff.
            if (sentAny) state = { ...state, remorph: { ...recordRemorph(state.remorph, { costSol: Math.max(0, FEES_PAID - fees0), feesSol: 0, reason: rmArgs.reason, widen: rmWiden, failed: true }, rmOpt), anchor: null } };
            state = { ...state, remorph: recordFailed(state.remorph, Date.now()) }; saveState(state);
            puttingBack = false; if (restoring) backOff();
            const backoff = Math.round((state.remorph.failHoldUntil - Date.now()) / 60_000);
            alert("error", sentAny ? `A re-morph stopped at a failed step. Anything withdrawn is back in the wallet; the keeper puts it back next round. Other re-morphs wait ${backoff} min.`
              : `A re-morph failed before anything was sent (no daily slot used). Trying again in ${backoff} min.`);
          }
        }
      }
    } catch (e) {
      // (stopped while booking a batch that landed whole: its note is still there, so the next round settles it)
      if (holdSaves) { holdSaves = false; if (booking) state = booking; saveState(state); }
      if (!e.waits) { if (puttingBack) backOff(); say(`Problem: ${e.message}. Trying again ${puttingBack ? backOffIn() : "next round"}.`); }
    }
    // Creator fees into the wall: one step at the end of a round in which nothing else sent a transaction (never a re-morph)
    if (cfOpt.on && cfCtx && SENT === sent0 && !state.mid) { try { await cfAddRound(cfCtx, cfIo()); } catch (e) { try { say(`Creator fees into the wall: step error (skipped this round): ${e?.message || e}`); } catch {} } }
    if ((snOpt.on || dpOpt.on) && !state.mid) { try { await atlasRound(SENT > sent0); } catch (e) { try { say(`Atlas step error (skipped this round): ${e?.message || e}`); } catch {} } }
    if (venOpt.on && SENT === sent0 && !state.mid) { try { await venuesStep(); } catch (e) { try { say(`Raydium / Orca step error (skipped this round): ${e?.message || e}`); } catch {} } }
    if (elOpt.on && !state.mid) { try { await elockStep(); } catch (e) { try { say(`Evolving Lock step error (skipped this round): ${e?.message || e}`); } catch {} } }
    const waitMs = (state.sleepShape ? Math.max(every, Number(qOpt.sleepCheckEverySeconds) || 180) : every) * 1000;
    // between rounds nothing is in flight: say so (with when the wait ends), so a host (Morph Guardian) that needs to
    // restart this keeper does it here and never in the middle of a re-morph
    try { const t0 = Date.now(); writeFileSync(IDLE, JSON.stringify({ at: t0, until: t0 + waitMs, pid: process.pid })); } catch {}
    await sleep(waitMs);
  }
}

main().catch((e) => { say(`Can't start: ${e.message}`); process.exitCode = 1; });
