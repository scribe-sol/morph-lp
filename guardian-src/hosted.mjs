// Hosted keepers on Morph Guardian: make each user's Turnkey keeper wallet, run a keeper for it, and send everything
// back to the owner when they ask. The keeper is the same program people download (keeper-src/), started here with
// "hosted" settings, so it signs through Turnkey and Turnkey's policy (guardian-src/policy.mjs) has the last word.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, appendFileSync, rmSync, renameSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, createCloseAccountInstruction, getMint } from "@solana/spl-token";
import { coinRefusal, TOKEN } from "../netlify/lib/token22.mjs";
import { hostedMessage, guardianMessage, cleanHostedOptions, hostedGenome, hostedCaps, capRefusal, SIGN_WINDOW_MS, ROUTER_MAX_POOLS, routerThin, routerPoolClosed } from "../netlify/lib/hosted.mjs";
import { solWallPolicy } from "../netlify/lib/solwall.mjs";
import { SOL_FIRST, withCalm } from "../netlify/lib/calmwall.mjs";
import { volShapeSwarm } from "../netlify/lib/volswitch.mjs";
// Evolution 2 risk genes for a dev's own coin (scripts/export-policy.mjs), bundled into the guardian program
import coinPolicy from "../site/policy/coin.json" with { type: "json" };
import launchPolicy from "../site/policy/launch.json" with { type: "json" };
import { coinStage, marketPrice, startDecision, addReading, checkSyncTx, START, GRAD_PAIR, GRAD_SEND } from "../netlify/lib/gradstart.mjs";
import { createKeeperWallet, loadTurnkeyKey, signTx, tkKeyFile, proIdlTag } from "./turnkey.mjs";
import { payOutSharedFees, sharedFeeStatus } from "./sharedfees.mjs";
import { SOL_MINT, P, DLMM_PRO } from "./policy.mjs";
import { policyVersion, selftestFile, hostedFeatures } from "./selftest.mjs";
import { withdrawSequence, closeDlmm } from "./withdraw.mjs";
import { ATLAS_ONE_ONLY, ROUTER_NOT_WITH_ATLAS } from "../netlify/lib/hosted.mjs";
import { cancelOrderTxs } from "./ordercancel.mjs";
import { proClient, loadProPool, readPosition, buildClosePosition } from "../netlify/lib/dlmmpro.mjs";
import { proGuard, checkProBatch } from "../keeper-src/dlmmproguard.mjs";
import proPkg from "../netlify/lib/dlmmpro-sdk.cjs";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
const { createProgram, decodeAccount } = dlmmPkg;
const DLMM = dlmmPkg.default ?? dlmmPkg;
const proSdk = proPkg.default && proPkg.DlmmProClient === undefined ? proPkg.default : proPkg;
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// DLMM Pro on a hosted keeper: few enough ranges that the whole open (open + fund) fits in one transaction, which is all
// its Turnkey policy allows (netlify/lib/dlmmpro.mjs oneTx). A shape that still doesn't fit is refused by the keeper.
export const HOSTED_PRO_MAX_RANGES = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Every DLMM pool a keeper wallet's policy names: its own pool, then the Router pools it was made with (if any). */
export const poolsOf = (rec) => [rec.pool, ...(Array.isArray(rec.routerPools) ? rec.routerPools.filter((x) => B58.test(x) && x !== rec.pool).slice(0, ROUTER_MAX_POOLS) : [])];

/** DLMM Pro requests signed with a resume, each once (id from the request's time): only on a wallet made with DLMM Pro
 * after Meteora's DLMM Pro upgrade (rec.proIdl), as hostedKeeperSettings runs them; an older DLMM Pro wallet is told why. */
export function proRequests(rec, opts, rAt) {
  const ok = rec.dlmmPro === true && rec.proIdl === proIdlTag();
  return {
    proOpen: ok && opts.dlmmProOpen ? { id: `hosted-${rAt}`, sol: opts.dlmmProOpen.sol, coin: opts.dlmmProOpen.coin } : null,
    proClose: ok && opts.dlmmProClose ? { id: `hosted-${rAt}` } : null,
    proRefused: rec.dlmmPro === true && !ok && (opts.dlmmProOpen || opts.dlmmProClose) ? "This keeper wallet was made before Meteora's DLMM Pro upgrade. Withdraw, then press Start with DLMM Pro ticked: you get a new keeper wallet." : null,
  };
}

/** Whether this server's record of a keeper may be put aside for a new keeper wallet in the same pool (the owner signed
 * an enroll at enrollAt): the keeper is stopped and not running, its last withdraw finished (rec.withdrawn: true; a
 * record from before that flag counts when no withdraw failed), nothing is broken, and the enroll was signed after the
 * last request handled here (the withdraw). The record put aside is never run or signed for again. */
export function canArchive(rec, enrollAt, running) {
  return !!rec && !rec.broken && rec.stopped === true && !running && rec.withdrawn !== false && !rec.wFailAt && Number(enrollAt) > Number(rec.handled || 0);
}

/** Read from the chain, right before a record is put aside: why it may not be (the note for the owner), or null. The
 * old keeper wallet must be empty (at most 5000 lamports, as a withdrawal's final check; no coin or wrapped-SOL account;
 * no pool position; no limit order or DLMM Pro position when it was made with them), and the new wallet's own checks
 * (io.checks: what create() runs first) must pass, so a request that would fail keeps the old wallet. Any read that
 * fails refuses too. io: { balance, tokenAccount, positions, orders, pro, checks } */
export async function prepareArchive(rec, io) {
  try {
    const left = [], n = (x, one) => `${x.length} ${one}${x.length > 1 ? "s" : ""}`;
    const lamports = await io.balance();
    if (lamports > 5000) left.push(`${+(lamports / 1e9).toFixed(9)} SOL`);
    if (await io.tokenAccount()) left.push("a token account");
    const pos = await io.positions(); if (pos.length) left.push(n(pos, "pool position"));
    if (rec.limitOrders === true) { const o = await io.orders(); if (o.length) left.push(n(o, "limit order")); }
    if (rec.dlmmPro === true) { const p = await io.pro(); if (p.length) left.push(n(p, "DLMM Pro position")); }
    if (left.length) return `No new keeper wallet was made: the old one still holds ${left.join(", ")}. Withdraw again first.`;
    // pump.fun's fee sharing can't be pointed at another wallet, and an archived keeper wallet is never signed for again
    if (await io.fees?.()) return "No new keeper wallet was made: this one receives your coin's pump.fun creator fees, and that can't be moved. Start it again without the new options.";
    await io.checks();
    return null;
  } catch (e) { return `No new keeper wallet was made: ${String(e?.message || e)}`; }
}

// what POST /api/manage answers (404) when the keeper has no position in the pool (netlify/lib/manage.mjs)
const NO_POSITIONS = "no positions for this wallet in this pool";

/** The last step of a hosted withdrawal: all the keeper wallet's SOL to the owner, minus the network fee. The balance
 * is read until two reads a moment apart agree (a node that hasn't caught up with the transaction before reports a
 * stale, higher balance), and a transfer refused for being a few lamports short is read and tried again (3 tries).
 * Returns the signature, or null when there was nothing above the fee to send. */
export async function sendSolHome({ conn, keeper, owner, send, log = () => {}, wait = sleep, tries = 3 }) {
  for (let attempt = 1; ; attempt++) {
    let bal = await conn.getBalance(keeper, "confirmed");
    for (let i = 0; i < 5; i++) { await wait(1500); const again = await conn.getBalance(keeper, "confirmed"); if (again === bal) break; bal = again; }
    const probe = new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper, toPubkey: owner, lamports: 1 }));
    probe.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash; probe.feePayer = keeper;
    const quoted = await conn.getFeeForMessage(probe.compileMessage(), "confirmed").catch(() => null);
    const fee = Math.max(5000, Number(quoted?.value ?? 5000) || 5000);
    if (bal <= fee) return null;
    try {
      const sig = await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: keeper, toPubkey: owner, lamports: bal - fee })));
      log(`hosted: SOL home ${sig}`);
      return sig;
    } catch (e) {
      const text = String(e?.message || e) + JSON.stringify(e?.logs || "");
      if (attempt >= tries || !/insufficient lamports|insufficient funds for rent|InsufficientFundsForRent|custom program error: 0x1\b|"Custom":1\b/i.test(text)) throw e;
      log(`hosted: SOL home came up short (try ${attempt}/${tries}); reading the balance again`);
      await wait(3000);
    }
  }
}
// every call to the site gets a time limit, so one hung request can't stall every hosted keeper
const fetch = (url, init = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(20_000), ...init });
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };

// Hosted keepers run only once the Turnkey self-test (guardian-src/selftest.mjs) has passed for the current policy.
export function hostedEnabled(dir, cfg) {
  if (!cfg.turnkeyOrgId || !existsSync(tkKeyFile(dir)) || !existsSync(join(dir, "keeper", "morph-keeper.mjs"))) return false;
  try { const t = JSON.parse(readFileSync(selftestFile(dir), "utf8")); return t.pass === true && t.policyVersion === policyVersion(); } catch { return false; }
}

/**
 * settings.json for a hosted keeper (pure; tested in test/solwall-setting.test.mjs). rec: the guardian's record, whose
 * settings hold only what the owner signed (genome, router, mix, solBelow, volShape). site / dir: the guardian's site and folder;
 * coinPolicy: the Evolution 2 genes for a dev's own coin.
 */
export function hostedKeeperSettings(rec, { site, dir, coinPolicy = null, launchPolicy = null }) {
  // SOL-only wall (opt-in, signed by the owner): its settings are fixed in netlify/lib/solwall.mjs, never the owner's or
  // the site's numbers. Off: nothing added, the same settings as before it existed.
  const wall = solWallPolicy(rec.settings?.solBelow === true);
  // Phase 8 (beta): only for a keeper wallet made with the matching Turnkey rules (rec.limitOrders / rec.dlmmPro).
  // A wallet made without them gets none of this: exactly the settings it always had.
  // (DLMM Pro also needs the wallet made with today's DLMM Pro interface: rec.proIdl, see turnkey.mjs proIdlTag)
  const lo = rec.limitOrders === true, pro = rec.dlmmPro === true && B58.test(rec.proPool || "") && rec.proIdl === proIdlTag();
  // the Sniper: on when the owner signed it on; signed off later, or with the SOL-only wall on, it winds down (cancels
  // its own orders back into the keeper wallet, places none)
  const sniper = lo && typeof rec.settings?.sniper === "boolean" ? { enabled: true, ...(rec.settings.sniper && !wall.solBelow ? {} : { windDown: true }) } : null;
  const req = (r, keys) => (r && typeof r.id === "string" && r.id ? Object.fromEntries(keys.filter((k) => r[k] != null).map((k) => [k, r[k]])) : null);
  const proOpen = pro ? req(rec.settings?.dlmmProOpen, ["id", "sol", "coin"]) : null, proClose = pro ? req(rec.settings?.dlmmProClose, ["id"]) : null;
  // Multi-pool Router pools (only a keeper wallet made with them, rec.routerPools): the keeper's Backstop pool is the
  // first of them (the Router moves value between the main pool and that pool, keeper-src/router.mjs), and the
  // keeper's own transaction check takes no other pool (keeper-src/entry.mjs guardOpts). It stays on whatever the
  // Router box says, so liquidity already in that pool keeps being looked after; the box turns the volume weighting
  // on or off. Without them: exactly the settings it always had (no Backstop pool).
  const rp = poolsOf(rec).slice(1);
  // the calm setting (signed, netlify/lib/calmwall.mjs) goes over the rest, and only with the wall on
  return withCalm({
    site, pool: rec.pool, coin: rec.coin, devWallet: rec.keeper,
    hosted: { keeper: rec.keeper, owner: rec.owner, subOrgId: rec.subOrgId, turnkeyKeyFile: tkKeyFile(dir), guardianKeyFile: join(dir, "guardian-key.json"),
      ...(lo ? { limitOrders: true } : {}), ...(pro ? { dlmmPro: true, proPool: rec.proPool } : {}), ...(rp.length ? { routerPools: rp } : {}) },
    ...(sniper ? { sniper } : {}),
    ...(pro && !sniper ? { dlmmPro: { enabled: true, pool: rec.proPool, maxRanges: HOSTED_PRO_MAX_RANGES, ...(proOpen ? { open: proOpen } : {}), ...(proClose ? { close: proClose } : {}) } } : {}),
    checkEverySeconds: 60, trigger: 0.6, maxReMorphsPerDay: 8, slippagePct: 1, // the downloadable keeper's defaults
    swarm: { enabled: true, generationMinutes: 60, netFitness: true, ...volShapeSwarm(rec.settings?.volShape === true) }, jarvis: { enabled: true },
    creatorFeesToPool: false, topUpAtSol: 0, marketMaker: { enabled: false }, backstopPool: rp.length ? { enabled: true, pool: rp[0] } : { enabled: false }, lastStand: { enabled: false },
    armor: { enabled: true, rangeRescue: true, rescuePerDay: 6, autoCompound: true, compoundAtSol: 0.03, compoundEveryHours: 3 },
    // a keeper that waited for its coin to graduate: its launch window opens at the graduation, not when the pool was made
    // (and until its first positions are open it checks the pool's price itself, right before the money goes in: keeper-src/gradgate.mjs)
    ...(rec.settings?.gradStart === true ? { launchGate: { offPct: START.poolOffPct } } : {}),
    launchArmor: { enabled: true, ...(rec.grad?.startedAt > 0 ? { launchedAt: rec.grad.at, ...(launchPolicy?.armor || {}) } : {}) }, feeLadder: { enabled: false }, auto: { enabled: true, locked: [] },
    // pool economics: re-read every 6h; sets the next re-morph's width and side, never withdraws (keeper-src/econ.mjs)
    economics: { enabled: true }, economicsEveryHours: 6,
    // new SOL sent to the keeper wallet goes into the pool on the next re-morph (keeps a little for fees)
    walletSolReserve: 0.05, sweepMinSol: 0.02,
    // Species (phase 4): newborn agents may take their width from a similar coin's genome (on by default); the owner's
    // chosen genome seeds the Swarm; the Multi-pool Router moves liquidity between pools, so it is off unless they asked
    inherit: { enabled: true },
    ...(rec.settings?.genome ? { genome: rec.settings.genome } : {}),
    router: { enabled: rec.settings?.router === true },
    // Deposit choice: keepers made before it have no mix and keep behaving exactly as before (the keeper reads a
    // missing mix as "both"). Newer ones deploy only what the owner chose; coin exposure stays opt-in (coinCap 0),
    // and the Evolution 2 policy runs in "coin" mode (never exits, never sells coin; a hosted keeper can't swap anyway).
    // the deposit typed at Start isn't passed on: the owner may send a different amount, so the Truth Card takes
    // its basis from what the keeper actually opens with (tracking), in the mix the owner chose
    ...(rec.settings?.mix ? { mix: rec.settings.mix, coinCap: 0 } : {}),
    // (the SOL-only wall needs the policy block too, also on a keeper from before the deposit choice)
    ...(rec.settings?.mix || wall.solBelow ? {
      policy: { mode: "coin", ...(coinPolicy?.genes ? { genes: coinPolicy.genes } : {}), source: coinPolicy?.source || "default", allowExit: false, ...wall },
    } : {}),
  }, wall.solBelow ? rec.settings?.calm : null);
}

/** The Sniper and DLMM Pro read the chain themselves: settings get the guardian's own RPC, only when one of them is in. */
export function withAtlasRpc(settings, rpc) {
  if (!(settings?.sniper || settings?.dlmmPro) || typeof rpc !== "string" || !/^https?:\/\/\S+$/.test(rpc)) return settings;
  return { ...settings, rpc };
}

// loadPool: only the tests pass their own
export function startHosted({ dir, cfg, me, conn, say, loadPool = (pool) => DLMM.create(conn, new PublicKey(pool)) }) {
  const tk = loadTurnkeyKey(tkKeyFile(dir));
  const HDIR = join(dir, "hosted"); mkdirSync(HDIR, { recursive: true, mode: 0o700 });
  const recFile = (owner, pool) => join(HDIR, `${owner}_${pool}.json`);
  const loadRec = (owner, pool) => { try { return JSON.parse(readFileSync(recFile(owner, pool), "utf8")); } catch { return null; } };
  const saveRec = (r) => writeFileSync(recFile(r.owner, r.pool), JSON.stringify(r, null, 2), { mode: 0o600 });
  const kids = new Map(); // keeper -> { proc, stop }

  // Creator fees: if the owner made the keeper wallet a pump.fun fee recipient, the Guardian pays the shares out
  // (permissionless, Guardian pays the network fee) every 30 minutes; the SOL lands in the keeper wallet and the
  // keeper adds it to the pool. Runs in the background so a slow RPC never holds up the other keepers.
  let guardianKp = null;
  try { guardianKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(dir, "guardian-key.json"), "utf8")))); } catch {}
  const feeAt = new Map(), feeBusy = new Set();
  function payFees(rec) {
    if (!guardianKp || feeBusy.has(rec.keeper) || Date.now() - (feeAt.get(rec.keeper) || 0) < 30 * 60_000) return;
    feeBusy.add(rec.keeper); feeAt.set(rec.keeper, Date.now());
    payOutSharedFees({ conn, mint: rec.coin, keeper: rec.keeper, payer: guardianKp })
      .then((r) => { if (r.sent) { say(`hosted: creator fees paid out for ${rec.keeper.slice(0, 4)}…: ${(r.keeperLamports / 1e9).toFixed(4)} SOL to the keeper wallet (${r.sent})`); try { appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "creator-fees", owner: rec.owner, pool: rec.pool, keeper: rec.keeper, sig: r.sent, lamports: r.keeperLamports, at: Date.now() }) + "\n"); } catch {} } })
      .catch((e) => say(`hosted: creator fees for ${rec.keeper.slice(0, 4)}…: ${e.message}`))
      .finally(() => feeBusy.delete(rec.keeper));
  }

  // notes are public on the site: keep them short and free of links or long ids from error messages
  const clean = (s) => String(s || "").replace(/https?:\/\/\S+/g, "[link]").replace(/[0-9a-f-]{32,}/gi, "[id]").slice(0, 160);
  let lastAt = 0;
  async function report(update) {
    lastAt = Math.max(Date.now(), lastAt + 1); // strictly increasing, the site refuses older updates
    const up = { ...update, note: clean(update.note), at: lastAt };
    const gsig = bs58.encode(ed25519.sign(new TextEncoder().encode(guardianMessage(up)), me.secretKey.slice(0, 32)));
    const r = await fetch(`${cfg.site}/api/hosted`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ update: up, gsig }) });
    if (!r.ok) say(`hosted: couldn't post the update for ${up.owner.slice(0, 4)}… (${(await r.json().catch(() => ({}))).error || r.status})`);
  }

  // the owner's request, checked here (not trusting the site): signed by their wallet, recent, for this pool
  const signedBy = (k, action) => {
    const s = k.signed;
    if (!s || s.action !== action || s.owner !== k.owner || s.pool !== k.pool || !(Math.abs(Date.now() - Number(s.at)) < SIGN_WINDOW_MS * 3)) return 0;
    // the options (genome, router) are part of what the owner signed; junk options make the whole request not count
    const { options, error } = action === "withdraw" ? { options: {}, error: null } : cleanHostedOptions(s);
    if (error) return 0;
    return verify(hostedMessage(action, { owner: s.owner, pool: s.pool, at: s.at, ...options }), s.sig, s.owner) ? Number(s.at) : 0;
  };
  // the keeper settings a signed start request chose (only what was signed; nothing from the site's own record)
  const signedOptions = (k) => {
    const { options } = cleanHostedOptions(k.signed || {});
    const out = {};
    if (options.genome != null) { const g = hostedGenome(options.genome); if (g) out.genome = g; }
    if (typeof options.router === "boolean") out.router = options.router;
    if (options.routerPools) out.routerPools = options.routerPools;
    if (options.mix) out.mix = options.mix;
    if (options.deposit) out.deposit = options.deposit;
    if (typeof options.solBelow === "boolean") out.solBelow = options.solBelow;
    if (typeof options.volShape === "boolean") out.volShape = options.volShape;
    if (options.calm) out.calm = options.calm;
    if (options.gradStart === true) out.gradStart = true;
    if (options.gradGo === true) out.gradGo = true;
    if (typeof options.sniper === "boolean") out.sniper = options.sniper;
    if (options.dlmmPro) out.dlmmPro = options.dlmmPro;
    if (options.dlmmProOpen) out.dlmmProOpen = options.dlmmProOpen;
    if (options.dlmmProClose) out.dlmmProClose = true;
    return out;
  };

  async function readPoolMints(pool) {
    const info = await conn.getAccountInfo(new PublicKey(pool));
    if (!info || info.owner.toBase58() !== P.DLMM) throw new Error("not a Meteora DLMM pool");
    const lb = decodeAccount(createProgram(conn), "lbPair", info.data);
    const mintX = lb.tokenXMint.toBase58(), mintY = lb.tokenYMint.toBase58();
    if (mintX !== SOL_MINT && mintY !== SOL_MINT) throw new Error("not a coin/SOL pool");
    if (mintX === SOL_MINT) throw new Error(SOL_FIRST);
    const coin = mintX === SOL_MINT ? mintY : mintX;
    // pools with farming rewards need an instruction the keeper policy doesn't allow, so they're refused up front
    if ((lb.rewardInfos || []).some((r) => r?.mint && !r.mint.equals(PublicKey.default))) throw new Error("pools with farming rewards aren't supported for hosted keepers yet");
    const m = await conn.getAccountInfo(new PublicKey(coin));
    if (!m) throw new Error("couldn't read the coin");
    const coinProgram = m.owner.toBase58();
    const mint = await getMint(conn, new PublicKey(coin), "confirmed", m.owner);
    const why = coinRefusal(coinProgram, mint.tlvData);
    if (why) throw new Error(why);
    return { mintX, mintY, coin, coinProgram, decimals: mint.decimals, binStep: lb.binStep, solReserve: mintX === SOL_MINT ? lb.reserveX : lb.reserveY };
  }

  // The Sniper / DLMM Pro asked for at enroll: refused (before any wallet is made) unless this guardian's self-test for
  // that policy passed and the pools fit. Returns what the new wallet's policy gets.
  async function atlasChecks(opts, { pool, mintX, mintY, coin, coinProgram }) {
    const limitOrders = opts.sniper === true, proPool = typeof opts.dlmmPro === "string" ? opts.dlmmPro : null;
    if (!limitOrders && !proPool) return { limitOrders: false, proPool: null };
    if (limitOrders && proPool) throw new Error(ATLAS_ONE_ONLY);
    const feats = hostedFeatures(dir);
    if (limitOrders && !feats.includes("sniper")) throw new Error("the Sniper isn't open for hosted keepers yet. Sign again without it.");
    if (proPool && !feats.includes("dlmmPro")) throw new Error("DLMM Pro isn't open for hosted keepers yet. Sign again without it.");
    if (mintY !== SOL_MINT || mintX !== coin) throw new Error("the Sniper and DLMM Pro need the coin as the pool's first token and SOL as its second");
    if (limitOrders) {
      const dlmm = await DLMM.create(conn, new PublicKey(pool));
      if (!dlmmPkg.isSupportLimitOrder(dlmm.lbPair)) throw new Error("this pool doesn't take limit orders, so the Sniper can't run on it");
      if ((dlmm.tokenX.transferHookAccountMetas || []).length) throw new Error("the coin has a transfer hook: the Sniper doesn't support it");
    }
    if (proPool) {
      if (proPool === pool) throw new Error("the DLMM Pro pool must be a DLMM Pro pool");
      const info = await conn.getAccountInfo(new PublicKey(proPool));
      if (!info || info.owner.toBase58() !== DLMM_PRO) throw new Error("that isn't a Meteora DLMM Pro pool");
      const p = await loadProPool(proClient(conn), new PublicKey(proPool));
      if (p.tokenXMint.toBase58() !== coin || p.tokenYMint.toBase58() !== SOL_MINT) throw new Error("the DLMM Pro pool must be this coin against SOL (coin first)");
      if (p.withReward) throw new Error("DLMM Pro pools with liquidity-mining rewards aren't supported for hosted keepers");
      if (proSdk.getTokenProgram(p.tokenXFlag).toBase58() !== coinProgram || proSdk.getTokenProgram(p.tokenYFlag).toBase58() !== P.TOKEN) throw new Error("the DLMM Pro pool's token programs don't match the coin");
    }
    return { limitOrders, proPool };
  }

  // The Multi-pool Router's pools asked for at enroll, read on chain again here (not trusting the site): each a Meteora
  // DLMM pool of exactly this pair (same coin and SOL, same order, so the same keeper token accounts and token
  // programs) and the same bin step (the keeper places its bands there by the main pool's bin numbers), no farming rewards,
  // enabled and activated, at least ROUTER_MIN_SOL SOL and ROUTER_MIN_SHARE of the main pool's SOL (solReserve) in its SOL
  // reserve. Refused before any wallet is made
  // unless this guardian's Router self-test passed. Returns the pools the new wallet's policy gets ([] for none).
  async function routerChecks(opts, { pool, mintX, mintY, binStep, solReserve }) {
    const rp = Array.isArray(opts.routerPools) ? opts.routerPools : [];
    if (!rp.length) return [];
    if (!hostedFeatures(dir).includes("router")) throw new Error("the Multi-pool Router isn't open for hosted keepers yet. Sign again without it.");
    if (opts.router !== true || rp.length > ROUTER_MAX_POOLS || new Set(rp).size !== rp.length) throw new Error("the Router's pools don't fit");
    if (opts.sniper === true || opts.dlmmPro) throw new Error(ROUTER_NOT_WITH_ATLAS);
    const solOf = async (acct) => Number((await conn.getTokenAccountBalance(acct, "confirmed"))?.value?.amount) / 1e9;
    const mainSol = await solOf(solReserve);
    for (const x of rp) {
      if (x === pool) throw new Error("the Router's other pool must be another pool");
      const info = await conn.getAccountInfo(new PublicKey(x));
      if (!info || info.owner.toBase58() !== P.DLMM) throw new Error("the Router's other pool isn't a Meteora DLMM pool");
      const lb = decodeAccount(createProgram(conn), "lbPair", info.data);
      if (lb.tokenXMint.toBase58() !== mintX || lb.tokenYMint.toBase58() !== mintY) throw new Error("the Router's other pool isn't the same coin/SOL pair");
      if ((lb.rewardInfos || []).some((r) => r?.mint && !r.mint.equals(PublicKey.default))) throw new Error("pools with farming rewards aren't supported for hosted keepers yet");
      if (Number(lb.binStep) !== Number(binStep)) throw new Error("the Router's other pool must have the same bin step as the main pool");
      const closed = await routerPoolClosed(lb, () => conn.getSlot("confirmed"));
      if (closed) throw new Error(`the Router's other pool ${closed}`);
      const thin = routerThin(await solOf(mintX === SOL_MINT ? lb.reserveX : lb.reserveY), mainSol);
      if (thin) throw new Error(`the Router's other pool ${thin}`);
    }
    return [...rp];
  }

  async function create(k) {
    const at = signedBy(k, "enroll");
    // a request too old to trust (Guardian was down or busy): say so, so the owner can simply sign again
    if (!at) { if (k.signed?.action === "enroll") await report({ owner: k.owner, pool: k.pool, status: "failed", note: "Your request expired before Morph Guardian got to it. Sign again to make your keeper wallet." }); return; }
    try {
      const { mintX, mintY, coin, coinProgram, decimals, binStep, solReserve } = await readPoolMints(k.pool);
      // Phase 8 (beta), opted in at enroll only: the keeper wallet gets the matching Turnkey rules, checked first
      const opts = signedOptions(k);
      const { limitOrders, proPool } = await atlasChecks(opts, { pool: k.pool, mintX, mintY, coin, coinProgram });
      const routerPools = await routerChecks(opts, { pool: k.pool, mintX, mintY, binStep, solReserve });
      if (opts.gradStart) {
        if (mintX !== coin || mintY !== SOL_MINT) throw new Error(GRAD_PAIR);
        const st = await coinStage(conn, coin);
        if (st.why) throw new Error(st.why);
      }
      say(`hosted: making a Turnkey keeper wallet for ${k.owner.slice(0, 4)}… in ${k.pool.slice(0, 4)}…`);
      appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "create", owner: k.owner, pool: k.pool, at: Date.now() }) + "\n", { mode: 0o600 });
      const w = await createKeeperWallet({ key: tk, orgId: cfg.turnkeyOrgId, owner: k.owner, pool: k.pool, mintX, mintY, coinProgram,
        ...(limitOrders ? { limitOrders: true } : {}), ...(proPool ? { dlmmPro: true, proPool } : {}), ...(routerPools.length ? { routerPools } : {}),
        onSubOrg: (subOrgId, keeper) => appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "sub-org", owner: k.owner, pool: k.pool, subOrgId, keeper, at: Date.now() }) + "\n") });
      // a new keeper deploys SOL only unless its owner signed another deposit choice
      const { dlmmPro: _p, dlmmProOpen: _o, dlmmProClose: _c, routerPools: _r, ...kept } = opts;
      saveRec({ owner: k.owner, pool: k.pool, mintX, mintY, coin, coinProgram, decimals, ...w, ...(limitOrders ? { limitOrders: true } : {}), ...(proPool ? { dlmmPro: true, proPool } : {}),
        ...(routerPools.length ? { routerPools } : {}),
        createdAt: Date.now(), stopped: false, handled: at, settings: { ...kept, mix: opts.mix || "sol" } });
      await report({ owner: k.owner, pool: k.pool, status: "ready", keeper: w.keeper, subOrgId: w.subOrgId, note: opts.gradStart ? "Send SOL to your keeper wallet. It waits there until the coin graduates." : "Send SOL to your keeper wallet to start." });
    } catch (e) {
      // a half-made wallet is kept on record (never remade or reused automatically) so it can be checked by hand
      if (e.subOrgId) saveRec({ owner: k.owner, pool: k.pool, subOrgId: e.subOrgId, keeper: e.keeper || null, broken: true, error: String(e.message).slice(0, 200), createdAt: Date.now(), stopped: true, handled: at });
      say(`hosted: couldn't make the keeper wallet for ${k.owner.slice(0, 4)}…: ${e.message}`);
      await report({ owner: k.owner, pool: k.pool, status: "failed", note: `Couldn't make the keeper wallet: ${e.message}` });
    }
  }

  const settingsFor = (rec) => hostedKeeperSettings(rec, { site: cfg.site, dir, coinPolicy, launchPolicy });

  const writeSettings = (rec) => { const kdir = join(HDIR, rec.keeper); mkdirSync(kdir, { recursive: true, mode: 0o700 }); writeFileSync(join(kdir, "settings.json"), JSON.stringify(withAtlasRpc(settingsFor(rec), cfg.rpc), null, 2), { mode: 0o600 }); };
  // The keeper writes idle.json ({ at, until, pid }) when it starts waiting between rounds (keeper-src/entry.mjs main
  // loop). It's idle only if that marker is from the process running now and the wait has at least 10 s left, so a
  // restart never lands in the middle of a re-morph. No marker (an older keeper build): never counts as idle.
  function keeperIdle(keeper) {
    const ent = kids.get(keeper);
    if (!ent?.proc?.pid) return false;
    try {
      const m = JSON.parse(readFileSync(join(HDIR, keeper, "idle.json"), "utf8")), now = Date.now();
      return m?.pid === ent.proc.pid && Number(m.at) <= now && now < Number(m.until) - 10_000;
    } catch { return false; }
  }

  /** Whether the keeper has anything to run: it ran before (its own state.json has a shape), or its wallet holds what the
   * keeper waits for (keeper-src/entry.mjs hostedFirstDeploy: over 0.1 SOL, or any of the coin) or pool positions. A read
   * that fails counts as yes: an unreadable chain never keeps a funded keeper from starting. */
  async function hasFunds(rec) {
    // Sniper orders and DLMM Pro positions aren't read here: such a wallet can hold funds there, so it always starts
    if (rec.limitOrders === true || rec.dlmmPro === true) return true;
    try { const s = JSON.parse(readFileSync(join(HDIR, rec.keeper, "state.json"), "utf8")); if (s?.legs?.length || s?.baseLegs?.length || s?.swarm) return true; } catch {}
    try {
      const keeper = new PublicKey(rec.keeper);
      if ((await conn.getBalance(keeper, "confirmed")) > 0.1e9) return true;
      const ata = getAssociatedTokenAddressSync(new PublicKey(rec.coin), keeper, true, new PublicKey(rec.coinProgram || TOKEN));
      if ((await conn.getMultipleAccountsInfo([ata], "confirmed"))[0] && Number((await conn.getTokenAccountBalance(ata, "confirmed"))?.value?.amount) > 0) return true;
      for (const pool of poolsOf(rec)) if ((await positionsOf(rec, pool)).length) return true;
      return false;
    } catch { return true; }
  }

  // ---- keepers waiting for their coin to graduate (netlify/lib/gradstart.mjs) ----
  // Read in the background, so a slow answer never holds up the other keepers; the loop below only acts on what was read.
  const grads = new Map(); // keeper -> { busy, readAt, funded, stage, at (first seen graduated), go (its owner pressed Start), samples, poolPrice, blocked, wait, syncs }
  /** Whether its first positions are (or were) open: from then on it's a keeper like any other. The keeper notes it in its own
   * state.json, which goes with a withdraw, so a later start is judged afresh. */
  async function gradOpened(rec) {
    try { if (JSON.parse(readFileSync(join(HDIR, rec.keeper, "state.json"), "utf8"))?.gradOpened === true) return true; } catch {}
    return rec.grad?.startedAt > 0 && !kids.has(rec.keeper) && (await positionsOf(rec, rec.pool)).length > 0;
  }
  // since when it waits: made, or started again by its owner
  const gradSince = (rec) => Math.max(Number(rec.createdAt) || 0, Number(rec.handled) || 0);
  // while it waits: once a minute, every 4 minutes for a wallet nobody funded within 2 hours. Once its owner pressed Start:
  // every round, slower while the market is too thin
  function gradEvery(rec, g) {
    if (!g.funded && Date.now() - gradSince(rec) > 2 * 3_600_000) return 240_000;
    return g.go ? (g.wait === "thin" ? 120_000 : 20_000) : 60_000;
  }
  function gradRead(rec) {
    const g = grads.get(rec.keeper) || { samples: [], at: rec.grad?.at || 0 };
    grads.set(rec.keeper, g);
    if ((rec.grad?.go > 0) !== !!g.go) { g.go = rec.grad?.go > 0; g.readAt = 0; } // (pressed just now: looked at right away)
    if (g.busy || Date.now() - (g.readAt || 0) < gradEvery(rec, g)) return g;
    g.busy = true; g.readAt = Date.now();
    (async () => {
      g.sol = (await conn.getBalance(new PublicKey(rec.keeper), "confirmed")) / 1e9;
      g.funded = g.sol >= START.minKeeperSol;
      const st = await coinStage(conn, rec.coin);
      g.stage = st.stage;
      if (st.stage !== "graduated") return;
      if (!g.at) { g.at = Date.now(); say(`hosted: ${rec.coin.slice(0, 4)}… graduated; its keeper ${rec.keeper.slice(0, 4)}… can start when its owner says so`); }
      if (!g.go || !g.funded) { g.samples = []; g.wait = "press"; return; } // nothing to judge yet
      const m = await marketPrice(conn, { mint: rec.coin, pool: st.pool });
      if (!m) return;
      const dlmm = await loadPool(rec.pool);
      g.poolPrice = Number((await dlmm.getActiveBin()).pricePerToken);
      g.samples = addReading(g.samples, m, Date.now());
      // everything else is ready and nobody has traded the Meteora pool to the market's price yet: moved there without a
      // trade (Meteora lets anyone do that while no liquidity is in the way). The Guardian pays the network fee only.
      g.wait = startDecision(g, Date.now()).wait;
      if (g.wait !== "pool") g.blocked = false;
      // (at most every 2 minutes and 20 times a day)
      g.syncs = (g.syncs || []).filter((t) => Date.now() - t < 86_400_000);
      if (g.wait === "pool" && g.syncs.length < 20 && Date.now() - (g.syncs.at(-1) || 0) > 120_000) {
        const active = (await dlmm.getActiveBin()).binId;
        g.blocked = !dlmm.canSyncWithMarketPrice(m.price, active);
        if (!g.blocked && guardianKp) { g.syncs.push(Date.now()); await syncPool(rec, dlmm, m.price); }
      }
    })().catch((e) => say(`hosted: reading ${rec.coin.slice(0, 4)}…'s graduation: ${e.message}`)).finally(() => { g.busy = false; });
    return g;
  }
  async function syncPool(rec, dlmm, price) {
    const tx = await dlmm.syncWithMarketPrice(price, guardianKp.publicKey);
    checkSyncTx(tx, { pool: rec.pool, payer: guardianKp.publicKey.toBase58() });
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash; tx.lastValidBlockHeight = bh.lastValidBlockHeight;
    tx.sign(guardianKp);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    const c = await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
    if (c?.value?.err) throw new Error(`price sync ${sig} failed on-chain`);
    say(`hosted: moved the empty part of pool ${rec.pool.slice(0, 4)}… to the market price (${sig})`);
  }

  /** The keeper program on this server knows the price check a graduation start depends on (keeper-src/gradgate.mjs). */
  const gateReady = () => { try { return readFileSync(join(dir, "keeper", "morph-keeper.mjs"), "utf8").includes("launchGate"); } catch { return false; } };
  const calmReady = () => { try { return readFileSync(join(dir, "keeper", "morph-keeper.mjs"), "utf8").includes("calmWall"); } catch { return false; } };
  function startKid(rec) {
    if (kids.has(rec.keeper)) return;
    const kdir = join(HDIR, rec.keeper); mkdirSync(kdir, { recursive: true, mode: 0o700 });
    copyFileSync(join(dir, "keeper", "morph-keeper.mjs"), join(kdir, "morph-keeper.mjs"));
    writeSettings(rec);
    const ent = { proc: null, stop: false };
    kids.set(rec.keeper, ent);
    const go = () => {
      if (ent.stop) return;
      const p = spawn(process.execPath, [join(kdir, "morph-keeper.mjs")], { cwd: kdir, stdio: ["ignore", "pipe", "pipe"] });
      ent.proc = p;
      const log = (d) => { try { appendFileSync(join(kdir, "keeper-stdout.txt"), d); } catch {} };
      p.stdout.on("data", log); p.stderr.on("data", log);
      p.on("exit", (code) => { ent.proc = null; if (!ent.stop) { say(`hosted: keeper ${rec.keeper.slice(0, 4)}… stopped (${code}); restarting in 30s`); setTimeout(go, 30_000); } });
    };
    go();
    say(`hosted: keeper ${rec.keeper.slice(0, 4)}… running for ${rec.owner.slice(0, 4)}…`);
  }
  // when each keeper was last stopped (a transaction it sent just before can still land for about a minute)
  const stoppedAt = new Map(), SETTLE_MS = 90_000;
  async function stopKid(keeper) {
    const ent = kids.get(keeper); if (!ent) return;
    ent.stop = true; kids.delete(keeper); stoppedAt.set(keeper, Date.now());
    if (ent.proc) { ent.proc.kill("SIGTERM"); for (let i = 0; i < 20 && ent.proc; i++) await sleep(500); }
  }

  // Each transaction gets its own fresh blockhash right before signing, and only counts once it landed without an error.
  async function sendSigned(rec, tx) {
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash; tx.lastValidBlockHeight = bh.lastValidBlockHeight; tx.feePayer = new PublicKey(rec.keeper);
    const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    const signed = await signTx({ key: tk, subOrgId: rec.subOrgId, keeper: rec.keeper, tx: raw });
    const sig = await conn.sendRawTransaction(signed, { skipPreflight: false, maxRetries: 5 });
    const c = await conn.confirmTransaction({ signature: sig, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, "confirmed");
    if (c?.value?.err) throw new Error(`transaction ${sig} failed on-chain: ${JSON.stringify(c.value.err)}`);
    return sig;
  }
  // fresh=: a query the CDN hasn't seen, so the answer is a new chain read, not the cached one (/api/positions is cached
  // for up to 40 seconds, which showed positions a withdrawal had just closed)
  const positionsOf = async (rec, pool = rec.pool) => {
    const r = await fetch(`${cfg.site}/api/positions?pool=${pool}&owner=${rec.keeper}&fresh=${Date.now()}`);
    if (!r.ok) throw new Error(`couldn't read the keeper's positions (${r.status})`);
    const j = await r.json();
    if (!Array.isArray(j.positions)) throw new Error("couldn't read the keeper's positions");
    return j.positions;
  };

  // What the keeper itself made, from its own state (keeper-src: state.sniper.orders, state.dlmmPro.nftMint). Anyone can
  // make a limit order or a DLMM Pro position owned by the keeper wallet; only the keeper's own may stop a withdrawal.
  const keeperState = (rec) => { try { return JSON.parse(readFileSync(join(HDIR, rec.keeper, "state.json"), "utf8")) || {}; } catch { return {}; } };
  // Every limit order owned by the keeper wallet on its pool (fresh read)
  async function ordersOf(rec) {
    const dlmm = await DLMM.create(conn, new PublicKey(rec.pool));
    const list = await dlmm.getLimitOrderByUserAndLbPair(new PublicKey(rec.keeper));
    const mine = keeperState(rec).sniper?.orders || {};
    return (Array.isArray(list) ? list : []).map((o) => {
      const id = typeof o.publicKey === "string" ? o.publicKey : o.publicKey.toBase58();
      return { dlmm, id, own: Object.prototype.hasOwnProperty.call(mine, id),
        bins: (o.limitOrderData?.limitOrderBinData || []).map((b) => b.binId).filter((b) => Number.isInteger(b)) };
    });
  }
  // in pieces that fit (guardian-src/ordercancel.mjs); an order with no bins is just closed
  const cancelTxsOf = (rec, o) => cancelOrderTxs(o.dlmm, o, { wallet: rec.keeper, pool: rec.pool });
  // DLMM Pro positions this keeper wallet holds in its own DLMM Pro pool (the position NFTs are Token-2022, 1 of 0
  // decimals). The keeper's own (state.dlmmPro.nftMint) always counts; others are read in batches, at most MAX_NFTS of
  // them, and ones that can't be closed by a withdrawal (locked liquidity, a reward pool, another pool, unreadable)
  // are left out, so nobody can stall a withdrawal by sending the keeper wallet such a position.
  const MAX_NFTS = 200;
  async function proPositionsOf(rec) {
    const keeper = new PublicKey(rec.keeper), ownMint = keeperState(rec).dlmmPro?.nftMint || null;
    const r = await conn.getParsedTokenAccountsByOwner(keeper, { programId: new PublicKey(TOKEN22) }, "confirmed");
    let mints = [...new Set((r?.value || []).map((a) => a.account?.data?.parsed?.info).filter((i) => i?.tokenAmount?.amount === "1" && i.tokenAmount.decimals === 0).map((i) => i.mint))];
    mints = [...(mints.includes(ownMint) ? [ownMint] : []), ...mints.filter((m) => m !== ownMint)];
    if (mints.length > MAX_NFTS) { say(`hosted: the keeper wallet holds ${mints.length} NFTs; only the first ${MAX_NFTS} are checked for DLMM Pro positions`); mints = mints.slice(0, MAX_NFTS); }
    const out = [], client = proClient(conn);
    for (let i = 0; i < mints.length; i += 100) {
      const batch = mints.slice(i, i + 100);
      const infos = await conn.getMultipleAccountsInfo(batch.map((m) => proSdk.derivePosition(new PublicKey(m))), "confirmed");
      for (const [j, mint] of batch.entries()) {
        if (!infos[j] || infos[j].owner.toBase58() !== DLMM_PRO) continue;
        const own = mint === ownMint;
        let pos = null;
        try { pos = await readPosition({ client, nftMint: new PublicKey(mint) }); } catch (e) { if (own) throw e; }
        if (!own && (!pos || pos.pool.toBase58() !== rec.proPool || pos.withReward || pos.slots.some((x) => x.lockedLiquidity !== "0"))) { say(`hosted: left a DLMM Pro position the keeper didn't open (${mint.slice(0, 4)}…)`); continue; }
        out.push({ id: mint, mint, pos, own });
      }
    }
    return out;
  }
  async function closeProTxs(rec, { mint, pos }) {
    const r = await buildClosePosition({ client: proClient(conn), nftMint: new PublicKey(mint), owner: new PublicKey(rec.keeper) });
    const p = pos._pool;
    const pool = { address: rec.proPool, tokenXMint: p.tokenXMint.toBase58(), tokenYMint: p.tokenYMint.toBase58(),
      tokenXProgram: proSdk.getTokenProgram(p.tokenXFlag).toBase58(), tokenYProgram: proSdk.getTokenProgram(p.tokenYFlag).toBase58() };
    // the keeper's own DLMM Pro check before anything is signed (Turnkey's policy has the last word)
    const batch = checkProBatch(proGuard(proSdk), r.txs.map((t) => t.tx), { kind: "close", nftMint: mint }, { me: rec.keeper, pool });
    if (batch.why) throw new Error(`refusing to sign a DLMM Pro close (${batch.why})`);
    return r.txs.map((t) => t.tx);
  }

  // Everything back to the owner (guardian-src/withdraw.mjs withdrawSequence): limit orders and DLMM Pro positions
  // first (only wallets made with them can have any), then the DLMM positions (liquidity + fees into the keeper wallet),
  // unwrap SOL, send the coin, then send the SOL. Every one of these is a transaction the policy allows.
  async function withdrawAll(rec) {
    const keeper = new PublicKey(rec.keeper), owner = new PublicKey(rec.owner);
    const coin = new PublicKey(rec.coin), wsol = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), keeper, true);
    // the coin's own token program (records made before Token-2022 support are classic coins)
    const prog = new PublicKey(rec.coinProgram || TOKEN);
    const kCoin = getAssociatedTokenAddressSync(coin, keeper, true, prog), oCoin = getAssociatedTokenAddressSync(coin, owner, true, prog);
    const send = async (tx) => sendSigned(rec, tx);
    await withdrawSequence(rec, {
      log: say, send,
      // a Sniper order or DLMM Pro open the keeper sent just before it stopped can land until its blockhash expires
      listOrders: () => ordersOf(rec), cancelOrderTxs: (o) => cancelTxsOf(rec, o),
      listPro: () => proPositionsOf(rec), closeProTxs: (x) => closeProTxs(rec, x),
      // checked again (the site reads the chain), not assumed: every position must be gone before the tokens and SOL go home
      // (in every pool the wallet's policy names: a Router wallet's other pool too)
      closePositions: async () => { for (const pool of poolsOf(rec)) await closeDlmm({
        list: () => positionsOf(rec, pool), send: (tx) => sendSigned(rec, tx), log: say,
        async build() {
          const r = await fetch(`${cfg.site}/api/manage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pool, owner: rec.keeper, action: "close" }) });
          const m = await r.json();
          // the site's own fresh chain read found nothing to close: an earlier read was behind (closeDlmm reads again)
          if (r.status === 404 && m.error === NO_POSITIONS) return null;
          if (!Array.isArray(m.txs)) throw new Error(m.error || "couldn't build the withdrawal");
          return m.txs.map((t) => Transaction.from(Buffer.from(t, "base64")));
        },
      }); },
      async tokensHome() {
        const tx = new Transaction();
        if (await conn.getAccountInfo(wsol)) tx.add(createCloseAccountInstruction(wsol, keeper, keeper));
        const cb = await conn.getTokenAccountBalance(kCoin).catch(() => null);
        if (cb) {
          const amt = BigInt(cb.value.amount);
          if (amt > 0n) {
            tx.add(createAssociatedTokenAccountIdempotentInstruction(keeper, oCoin, owner, coin, prog));
            tx.add(createTransferCheckedInstruction(kCoin, coin, oCoin, keeper, amt, cb.value.decimals, [], prog));
          }
          tx.add(createCloseAccountInstruction(kCoin, keeper, keeper, [], prog));
        }
        if (tx.instructions.length) say(`hosted: tokens home ${await sendSigned(rec, tx)}`);
      },
      solHome: () => sendSolHome({ conn, keeper, owner, send: (tx) => sendSigned(rec, tx), log: say }),
      async finalCheck() {
        let acct = await conn.getAccountInfo(kCoin);
        for (let i = 0; i < 6 && acct; i++) { await sleep(2000); acct = await conn.getAccountInfo(kCoin); }
        if (acct) throw new Error("the coin account didn't close");
        // read a few times before calling it stuck: right after the send a lagging node can still show the old balance
        let left = await conn.getBalance(keeper, "confirmed");
        for (let i = 0; i < 6 && left > 5000; i++) { await sleep(2000); left = await conn.getBalance(keeper, "confirmed"); }
        if (left > 5000) throw new Error("some SOL is still in the keeper wallet");
      },
    });
  }

  async function tick() {
    let list = [], caps = null;
    try { const j = await (await fetch(`${cfg.site}/api/hosted?guardian=1`)).json(); list = j.keepers || []; caps = j.caps || hostedCaps(); }
    catch (e) { say(`hosted: couldn't read the list: ${e.message}`); return; }
    const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    for (const k of list) {
      // owner and pool name files on this server: only real-looking addresses get that far
      if (!B58.test(String(k?.owner || "")) || !B58.test(String(k?.pool || ""))) continue;
      try {
        let rec = loadRec(k.owner, k.pool);
        if (!rec) { if (k.status === "creating") await create(k); continue; }
        if (rec.broken) { // left for a person to look at
          if (k.status === "creating") await report({ owner: k.owner, pool: k.pool, status: "failed", note: "This keeper wallet needs a manual check by Morph before it can run. No funds were sent to it." });
          continue;
        }
        // a new keeper wallet asked for in this pool (the site takes such an enroll only for a keeper stopped with
        // everything sent back: netlify/lib/hosted.mjs renewsKeeper), checked here again. This record is kept under
        // another name (never loaded, run or signed for again; still found by the turnkey-diag / fees-check commands)
        // and the new wallet is made. A keeper that isn't stopped is left as it is below, and the site gets it back.
        if (k.status === "creating" && !k.keeper && rec.stopped === true) {
          const eAt = signedBy(k, "enroll");
          // every refusal names the old keeper wallet, so the site hands its record back (functions/hosted.mjs update)
          const back = (note) => report({ owner: rec.owner, pool: rec.pool, status: "failed", keeper: rec.keeper, note });
          if (!eAt) { await back("Your request expired before Morph Guardian got to it. Your keeper wallet is unchanged; no new one was made."); continue; }
          if (!canArchive(rec, eAt, kids.has(rec.keeper))) { await back("No new keeper wallet was made: this one's last withdraw didn't finish. Withdraw again first."); continue; }
          const why = await prepareArchive(rec, {
            balance: () => conn.getBalance(new PublicKey(rec.keeper), "confirmed"),
            tokenAccount: async () => {
              const keeper = new PublicKey(rec.keeper);
              const coinAta = getAssociatedTokenAddressSync(new PublicKey(rec.coin), keeper, true, new PublicKey(rec.coinProgram || TOKEN));
              return (await conn.getMultipleAccountsInfo([coinAta, getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), keeper, true)], "confirmed")).some(Boolean);
            },
            positions: async () => { const out = []; for (const pool of poolsOf(rec)) out.push(...(await positionsOf(rec, pool))); return out; },
            orders: () => ordersOf(rec), pro: () => proPositionsOf(rec),
            fees: async () => (await sharedFeeStatus(conn, rec.coin, rec.keeper)).shared,
            checks: async () => { const m = await readPoolMints(k.pool); await atlasChecks(signedOptions(k), { pool: k.pool, ...m }); await routerChecks(signedOptions(k), { pool: k.pool, ...m }); },
          });
          if (why) { say(`hosted: keeper ${rec.keeper?.slice(0, 4)}… kept: ${why}`); await back(why); continue; }
          renameSync(recFile(rec.owner, rec.pool), join(HDIR, `${rec.owner}_${rec.pool}.old-${Number(rec.createdAt) || Date.now()}.json`));
          appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ step: "archive", owner: rec.owner, pool: rec.pool, keeper: rec.keeper, at: Date.now() }) + "\n", { mode: 0o600 });
          say(`hosted: keeper ${rec.keeper?.slice(0, 4)}… put aside for a new keeper wallet in ${rec.pool.slice(0, 4)}…`);
          await create(k);
          continue;
        }
        const wAt = signedBy(k, "withdraw"), rAt = signedBy(k, "resume");
        // a withdraw that was asked for but is too old to act on: never start the keeper again because of it
        if (k.status === "withdrawing" && !wAt) {
          rec = { ...rec, stopped: true, withdrawn: false, ...(rec.grad?.go ? { grad: { ...rec.grad, go: 0 } } : {}) }; saveRec(rec); await stopKid(rec.keeper);
          await report({ owner: rec.owner, pool: rec.pool, status: "failed", keeper: rec.keeper, note: "Your withdraw request expired before it finished. The keeper is stopped. Ask again to withdraw." });
          continue;
        }
        if (wAt && wAt > (rec.handled || 0) && !(rec.wFailAt === wAt && rec.wTries >= 3)) {
          // stop the keeper first and keep it stopped; the request counts as handled only once everything is home
          rec = { ...rec, stopped: true, withdrawn: false, ...(rec.grad?.go ? { grad: { ...rec.grad, go: 0 } } : {}) }; saveRec(rec);
          await stopKid(rec.keeper);
          // a Sniper order or DLMM Pro open the keeper sent just before it stopped can land for about a minute: such a
          // wallet's withdrawal waits for a later tick (the request stays good for 30 minutes), never holding up the
          // others. A wallet made without them never waits. With no stop on record (e.g. after a Guardian restart, when the
          // old keeper process may have sent something just before) it counts as stopped now.
          if (rec.limitOrders === true || rec.dlmmPro === true) {
            if (!stoppedAt.has(rec.keeper)) stoppedAt.set(rec.keeper, Date.now());
            if (Date.now() - stoppedAt.get(rec.keeper) < SETTLE_MS) continue;
          }
          try {
            // creator fees still at pump.fun for this wallet come along (whatever goes wrong there never holds up a withdraw)
            if (rec.coin && guardianKp) await Promise.race([payOutSharedFees({ conn, mint: rec.coin, keeper: rec.keeper, payer: guardianKp }).catch((e) => say(`hosted: creator fees before a withdraw: ${e.message}`)), new Promise((r) => setTimeout(r, 20_000).unref?.())]);
            await withdrawAll(rec);
            // one-off DLMM Pro requests are done with: the keeper's memory of them goes with state.json below
            const { dlmmProOpen: _o, dlmmProClose: _c, ...settingsLeft } = rec.settings || {};
            rec = { ...rec, handled: wAt, wFailAt: 0, wTries: 0, withdrawn: true, ...(rec.settings ? { settings: settingsLeft } : {}) }; saveRec(rec);
            // a fresh start next time: the keeper's memory of the old positions and SOL would size the next deploy wrong
            for (const f of ["state.json", "state.json.new"]) try { rmSync(join(HDIR, rec.keeper, f), { force: true }); } catch {}
            await report({ owner: rec.owner, pool: rec.pool, status: "withdrawn", keeper: rec.keeper, note: "Everything was sent back to your wallet." });
          } catch (e) {
            const tries = rec.wFailAt === wAt ? (rec.wTries || 0) + 1 : 1;
            rec = { ...rec, wFailAt: wAt, wTries: tries }; saveRec(rec);
            say(`hosted: withdraw for ${rec.owner.slice(0, 4)}… ${tries >= 3 ? "stopped after 3 tries" : `not finished yet (try ${tries}/3, retrying)`}: ${e.message}`);
            await report({ owner: rec.owner, pool: rec.pool, status: "failed", keeper: rec.keeper,
              note: tries >= 3 ? "Withdraw didn't finish after 3 tries. Ask again to retry. You can also move everything yourself: your Phantom wallet is the only owner of the keeper wallet on Turnkey." : "Withdraw didn't finish yet. Retrying in a minute." });
          }
          continue;
        }
        let resumeNote = null, noted = false;
        if (rAt && rAt > (rec.handled || 0)) {
          // options signed with the resume replace the old ones (kept for the next start). A running keeper is never
          // restarted for a genome: it only seeds a fresh Swarm, and a running Swarm keeps its own shape. It is
          // restarted only when the router or SOL-only wall setting really changed, and then only between rounds
          // (keeperIdle). The keeper reads settings.json when it starts: with the wall turned on it then makes its own
          // one-time switch-over at its next round (keeper-src/entry.mjs sbSwitch, a "migrate" re-morph: the old shape's
          // coin comes out and stays in the keeper wallet, the SOL reopens as the wall); turned off, it drops the wall's
          // bought-coin count and runs the usual shape again.
          const opts = signedOptions(k), running = kids.has(rec.keeper);
          const routerChanged = typeof opts.router === "boolean" && opts.router !== (rec.settings?.router === true);
          const wallChanged = typeof opts.solBelow === "boolean" && opts.solBelow !== (rec.settings?.solBelow === true);
          const volChanged = typeof opts.volShape === "boolean" && opts.volShape !== (rec.settings?.volShape === true);
          const calmChanged = !!opts.calm && opts.calm !== rec.settings?.calm;
          // a new deposit choice (mix / deposit) never restarts a running keeper: it goes into settings.json for the next start
          const mixChanged = !!opts.mix && opts.mix !== rec.settings?.mix;
          // Phase 8 (beta): the Sniper only on a wallet made with its rules; DLMM Pro requests only on one made with DLMM
          // Pro (each once, by the request's time); the DLMM Pro pool is fixed at enroll. Anything else is dropped here.
          const sniperRefused = opts.sniper === true && rec.limitOrders !== true;
          if (rec.limitOrders !== true) delete opts.sniper;
          const pressed = opts.gradGo === true && rec.settings?.gradStart === true;
          delete opts.gradStart; delete opts.gradGo; // (chosen at enroll only; Start is kept in rec.grad)
          delete opts.dlmmPro; delete opts.routerPools; // (Router pools are fixed at enroll: rec.routerPools)
          const { proOpen, proClose, proRefused } = proRequests(rec, opts, rAt);
          delete opts.dlmmProOpen; delete opts.dlmmProClose;
          const sniperChanged = typeof opts.sniper === "boolean" && opts.sniper !== (rec.settings?.sniper === true);
          let settings = Object.keys(opts).length ? { ...(rec.settings || {}), ...opts } : rec.settings;
          if (settings && opts.solBelow === false) { const { calm: _calm, ...rest } = settings; settings = rest; } // (calm goes with the wall)
          if (proOpen || proClose) { const { dlmmProOpen: _o, dlmmProClose: _c, ...rest } = settings || {}; settings = { ...rest, ...(proOpen ? { dlmmProOpen: proOpen } : { dlmmProClose: proClose }) }; }
          // the owner pressed Start on a keeper made before its coin graduated
          if (pressed) rec = { ...rec, grad: { ...rec.grad, go: rAt } };
          rec = { ...rec, stopped: false, withdrawn: false, handled: rAt, settings, restartFor: running && (routerChanged || wallChanged || calmChanged) ? rAt : 0 }; saveRec(rec);
          // the volatility shape, the Sniper switch and DLMM Pro requests are read at the keeper's start too: restarted between rounds the same way
          if (running && (volChanged || sniperChanged || proOpen || proClose)) { rec = { ...rec, restartFor: rAt }; saveRec(rec); }
          // the settings file is brought up to date now, so any later start of this keeper uses what the owner chose
          if (running) writeSettings(rec);
          resumeNote = [
            routerChanged ? `Multi-pool Router ${opts.router ? "on" : "off"}${running ? ": the keeper restarts between rounds to apply it." : "."}` : null,
            wallChanged ? `SOL-only wall ${opts.solBelow ? "on" : "off"}${running ? ": applied at the keeper's next round." : "."}` : null,
            volChanged ? `Volatility shape ${opts.volShape ? "on" : "off"}${running ? ", from the keeper's next re-morph." : "."}` : null,
            calmChanged ? `Calm setting on${running ? ": applied at the keeper's next round." : "."}` : null,
            // notes are cut at 160 characters: the shorter genome line when the router line is there too
            opts.genome ? (routerChanged || wallChanged || volChanged ? "Genome saved for the next fresh Swarm; a running Swarm keeps its own shape." : "Genome saved: it seeds the Swarm the next time this keeper starts fresh; a running Swarm keeps evolving its own shape.") : null,
            mixChanged && !routerChanged && !wallChanged && !volChanged && !opts.genome ? `Deposit choice saved: ${opts.mix === "sol" ? "SOL only" : opts.mix === "token" ? "tokens only" : "SOL + tokens"}.` : null,
            sniperRefused ? "This keeper wallet was made without the Sniper's rules. Withdraw, then press Start with the Sniper ticked: you get a new keeper wallet." : null,
            sniperChanged ? `Sniper (beta) ${opts.sniper ? "on" : "off: its open orders are cancelled back into the keeper wallet"}${running ? " at the keeper's next round." : "."}` : null,
            proRefused,
            proOpen ? `DLMM Pro open asked for${running ? ": done at the keeper's next round." : "."}` : null,
            proClose ? `DLMM Pro close asked for${running ? ": done at the keeper's next round." : "."}` : null,
          ].filter(Boolean).join(" ") || null;
          if (running) { await report({ owner: rec.owner, pool: rec.pool, status: "running", keeper: rec.keeper, note: resumeNote || "Running." }); noted = true; }
        }
        // put away or withdrawn here, but the site never heard: said again, or its owner would send SOL to a keeper that never looks
        if (rec.settings?.gradStart === true && rec.stopped && rec.withdrawn && k.status === "ready") await report({ owner: rec.owner, pool: rec.pool, status: "withdrawn", keeper: rec.keeper, note: "This keeper is stopped. Start it again any time." });
        // a router or SOL-only wall change waiting to be applied: restart only while the keeper waits between rounds,
        // never mid re-morph
        if (rec.restartFor && !rec.stopped) {
          if (!kids.has(rec.keeper)) { rec = { ...rec, restartFor: 0 }; saveRec(rec); }
          else if (keeperIdle(rec.keeper)) {
            say(`hosted: keeper ${rec.keeper.slice(0, 4)}… restarting between rounds for new settings`);
            await stopKid(rec.keeper);
            rec = { ...rec, restartFor: 0 }; saveRec(rec);
          }
        }
        if (!rec.stopped && kids.has(rec.keeper) && rec.coin) payFees(rec); // pump.fun shared creator fees -> keeper wallet
        // it runs here but the site still lists it as waiting or stopped (a "running" report that got lost): said again
        if (!noted && !rec.stopped && kids.has(rec.keeper) && ["ready", "withdrawn"].includes(k.status)) await report({ owner: rec.owner, pool: rec.pool, status: "running", keeper: rec.keeper, note: "Running." });
        // chosen at enroll: this keeper starts only after its coin has graduated and its owner pressed Start. Checked at every start
        // until its first positions are open; one that runs but hasn't opened yet still gets its pool's price moved
        const waits = rec.settings?.gradStart === true && !rec.stopped && k.status !== "withdrawing" && !(await gradOpened(rec));
        // started but not open yet, and the market has turned meanwhile: it goes back to waiting (stopped between rounds)
        if (waits && kids.has(rec.keeper) && startDecision(gradRead(rec), Date.now()).wait === "thin" && keeperIdle(rec.keeper)) await stopKid(rec.keeper);
        if (waits && !kids.has(rec.keeper) && !(await gradOpened(rec))) {
          const g = gradRead(rec);
          if (g.at && g.at !== rec.grad?.at) { rec = { ...rec, grad: { ...rec.grad, at: g.at } }; saveRec(rec); }
          // nobody funded it for a week: put away like a withdrawn one (its owner can still start it again), so it isn't read forever
          if (g.sol < 0.001 && Date.now() - gradSince(rec) > 7 * 86_400_000
            && (await conn.getBalance(new PublicKey(rec.keeper), "confirmed").catch(() => 1e9)) < 1e6) { // (looked at again right now: g.sol can be minutes old)
            rec = { ...rec, stopped: true, withdrawn: true, grad: { ...rec.grad, go: 0 } }; saveRec(rec); grads.delete(rec.keeper);
            await report({ owner: rec.owner, pool: rec.pool, status: "withdrawn", keeper: rec.keeper, note: "Nothing was sent to this keeper wallet for a week, so it was put away. Start it again any time." });
            continue;
          }
          const d = startDecision(g, Date.now());
          // (its own record is the one asking for a place, so it isn't counted)
          const full = d.go && g.funded === true && !!capRefusal(list.filter((x) => x !== k), rec.owner, caps);
          if (!d.go || g.funded !== true || full) {
            const note = !g.stage ? "Reading the coin's launch curve." : !g.funded ? GRAD_SEND : full ? "Graduated and ready. Waiting for a free place on Morph's servers." : d.note;
            if (!g.stage && k.status === "ready" && k.note) continue; // (just started: what it said last still stands)
            if (rec.coin) payFees(rec);
            if (k.status !== "ready" || clean(note) !== k.note) await report({ owner: rec.owner, pool: rec.pool, status: "ready", keeper: rec.keeper, note });
            continue;
          }
        }
        if (rec.settings?.gradStart === true && waits && !kids.has(rec.keeper) && !gateReady()) { say("hosted: this keeper program can't check a pool's price before it opens; keepers waiting for a graduation don't start until it's updated"); continue; }
        // an older keeper program would open its usual narrow shape first: it waits, with the SOL in the keeper wallet
        if (rec.settings?.solBelow === true && rec.settings?.calm && !rec.stopped && !kids.has(rec.keeper) && k.status !== "withdrawing" && !calmReady()) { say("hosted: this keeper program doesn't know the calm setting; keepers with it don't start until it's updated"); continue; }
        if (!waits && !rec.stopped && !kids.has(rec.keeper) && k.status !== "withdrawing" && !(await hasFunds(rec))) {
          // nothing in the keeper wallet yet: it stays "ready" (never "running") and is looked at again next tick. Shared
          // creator fees are still paid out to it: they can be its first deposit.
          if (rec.coin) payFees(rec);
          if (k.status !== "ready") await report({ owner: rec.owner, pool: rec.pool, status: "ready", keeper: rec.keeper, note: "Send SOL to your keeper wallet to start." });
          continue;
        }
        if (!rec.stopped && !kids.has(rec.keeper) && k.status !== "withdrawing") {
          if (waits) { rec = { ...rec, grad: { ...rec.grad, startedAt: Date.now() } }; saveRec(rec); }
          startKid(rec);
          if (waits) k.status = k.status === "running" ? k.status : "starting"; // (takes its place for the ones after it in this round)
          if (!noted && (k.status !== "running" || resumeNote)) await report({ owner: rec.owner, pool: rec.pool, status: "running", keeper: rec.keeper, note: resumeNote || "Running." });
        }
      } catch (e) { say(`hosted: ${k.owner?.slice(0, 4)}…: ${e.message}`); }
    }
  }
  say(`hosted keepers: on (Turnkey organization ${cfg.turnkeyOrgId.slice(0, 8)}…)`);
  (async () => { for (;;) { await tick(); await sleep(30_000); } })();
  return { stopAll: async () => { for (const k of [...kids.keys()]) await stopKid(k); } };
}
