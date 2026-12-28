// Hosted keepers ("Run it here"): Morph Guardian runs the keeper for you, from a keeper wallet that lives in Turnkey.
// Shared by the site's API (functions/hosted.mjs), the page (site/run.ts) and the guardian (guardian-src/hosted.mjs).
//
// Every request a user makes is a message signed by their own wallet (costs nothing, moves nothing). Every update the
// guardian makes is signed by the guardian key. Both sides check both signatures, so neither the site nor anyone
// in between can make the guardian create, start or empty a keeper wallet that its owner didn't ask for.

import { calmBins, CALM_ALONE, CALM_NEEDS_WALL } from "./calmwall.mjs";
import { normalizeGenome, genomeId, AGENTS } from "./genome.mjs";
import { SOL_WALL_NEEDS_SOL } from "./solwall.mjs";

// Off until Morph Guardian's Turnkey self-test has passed on the live server; then flipped to true.
export const HOSTED_OPEN = true;

export const HOSTED_ACTIONS = ["enroll", "withdraw", "resume"];
export const SIGN_WINDOW_MS = 10 * 60_000; // a signed request is good for 10 minutes

/**
 * What the owner signs. genome / router / mix / deposit / solBelow: the options chosen with the request (lines only when
 * given; pass them through cleanHostedOptions first, so both sides print exactly the same numbers).
 * @param {string} action
 * @param {{ owner: string, pool: string, at: number | string, genome?: any, router?: boolean, mix?: string, deposit?: { sol: number, coin: number, price: number, at: number }, solBelow?: boolean, volShape?: boolean, calm?: number, gradStart?: boolean, gradGo?: boolean }} p
 */
export function hostedMessage(action, { owner, pool, at, genome, router, routerPools, mix, deposit, solBelow, volShape, calm, gradStart, gradGo, sniper, dlmmPro, dlmmProOpen, dlmmProClose }) {
  const rp = Array.isArray(routerPools) && routerPools.length > 0;
  const what = {
    // (with Router pools it names them too, so the signed text says exactly where the keeper may move)
    enroll: `Create my Morph keeper wallet for this pool. Morph Guardian may run the keeper in it: Meteora moves in this pool${rp ? " and the multi-pool router pools below" : ""} only, money out only to my wallet.`,
    withdraw: "Stop my hosted Morph keeper and send everything in its keeper wallet back to my wallet.",
    resume: "Start my hosted Morph keeper again.",
  }[action];
  if (!what) throw new Error("unknown action");
  const opts = (genome != null && genome !== "" ? `genome: ${genomeLine(genome)}\n` : "")
    + (typeof router === "boolean" ? `multi-pool router: ${router ? "on (moves liquidity between this coin's pools)" : "off"}\n` : "")
    // (Morph Guardian 1.4.2 and later; a line only when given, so older requests sign what they always did)
    + (rp ? `multi-pool router pools: ${routerPools.join(", ")} (my keeper wallet may also make Meteora moves in these pools; money out only to my wallet)\n` : "")
    + (MIXES.includes(mix) ? `deposit mix: ${MIX_NAMES[mix]}\n` : "")
    + (deposit && typeof deposit === "object" ? `deposit: ${plainNumber(deposit.sol)} SOL + ${plainNumber(deposit.coin)} coins at ${plainNumber(deposit.price)} SOL per coin, time ${plainNumber(deposit.at)}\n` : "")
    + (typeof solBelow === "boolean" ? `SOL-only wall: ${solBelow ? "on (SOL below price only; coin I already hold is never put above price)" : "off"}\n` : "")
    // (Morph Guardian 1.5.0 and later)
    + (typeof volShape === "boolean" ? `Volatility shape: ${volShape ? "on (narrower liquidity when calm, wider when wild)" : "off"}\n` : "")
    // (Morph Guardian 1.7.0 and later)
    + (calm ? `Calm setting: on (the wall is ${calm} bins deep and moves at most once a day)\n` : "")
    // (Morph Guardian 1.6.0 and later)
    + (gradStart === true ? "Start: only when I press Start after the coin graduates from its launch curve (until then my SOL waits in my keeper wallet)\n" : "")
    + (gradGo === true ? "Start now: put the SOL in my keeper wallet to work (the coin has graduated)\n" : "")
    // Phase 8 (beta, Morph Guardian 1.4.0 and later): lines only when given, so older requests sign what they always did
    + (typeof sniper === "boolean" ? `Sniper (beta): ${sniper ? "on (limit orders in this pool: dip buys and take-profits, paid from and back into my keeper wallet)" : "off (open limit orders are cancelled back into my keeper wallet)"}\n` : "")
    + (typeof dlmmPro === "string" && dlmmPro ? `DLMM Pro (beta) pool: ${dlmmPro} (my keeper wallet may also hold a DLMM Pro position in that pool; money out only to my wallet)\n` : "")
    + (dlmmProOpen && typeof dlmmProOpen === "object" ? `DLMM Pro open: up to ${plainNumber(dlmmProOpen.sol)} SOL + ${plainNumber(dlmmProOpen.coin)} coins from my keeper wallet\n` : "")
    + (dlmmProClose === true ? "DLMM Pro close: withdraw and close the DLMM Pro position, back into my keeper wallet\n" : "");
  return `Morph hosted keeper: ${action}\n${what}\nwallet: ${owner}\npool: ${pool}\n${opts}time: ${at}`;
}

/** What the guardian signs when it reports back. */
export function guardianMessage(update) {
  const { owner, pool, status, keeper = "", subOrgId = "", at, note = "" } = update;
  return `Morph Guardian hosted update\nwallet: ${owner}\npool: ${pool}\nstatus: ${status}\nkeeper: ${keeper}\nturnkey: ${subOrgId}\nnote: ${String(note).slice(0, 200)}\ntime: ${at}`;
}

// How many keepers Morph's servers run at once: in all, and per owner. Env (Netlify): MORPH_HOSTED_MAX and
// MORPH_HOSTED_MAX_PER_OWNER. The defaults fit Morph Guardian's server today (961 MB: about 130 MB for itself and 104 MB
// per keeper at rest, up to about 180 MB at its busiest); raise them with a bigger server. Checked when a keeper would take a new place
// (functions/hosted.mjs): a new keeper wallet, or starting again one that was withdrawn and is empty. A keeper that has
// its place or holds anything is never held back, and a deposit or withdraw never looks at them.
const capOf = (v, d) => (/^\d+$/.test(String(v ?? "").trim()) ? Number(v) : d);
export const hostedCaps = (env = {}) => ({ total: capOf(env.MORPH_HOSTED_MAX, 3), perOwner: capOf(env.MORPH_HOSTED_MAX_PER_OWNER, 2) });
export const HOSTED_FULL = "Morph's servers are full right now. Nothing was sent. You can download the keeper instead.";
export const hostedOwnerFull = (n) => `You already have ${n} keepers on Morph's servers, the most one wallet can have. Nothing was sent. Stop & withdraw one on /run first, or download the keeper instead.`;
export const CREATING_MS = 30 * 60_000; // a request older than this is never made (the guardian refuses it)
export const READY_HOLDS_MS = 2 * 60 * 60_000; // a keeper wallet nobody funded keeps its place this long
/** What a waiting keeper's note says once its owner can press Start (the pages show the button by it). */
export const GRAD_PRESS = "Your coin has graduated. Press Start when you want your keeper to go in.";
/** A keeper waiting for its coin to graduate: nothing runs for it, so it takes no place. Its owner presses Start after
 * that, and Morph Guardian starts it (status "running") once a place is free. These many may wait; one nobody funded gives its spot back after 2 hours (it still waits). */
export const GRAD_ALONE = "A keeper made before graduation doesn't go together with the Sniper, DLMM Pro or the Router's other pool.";
export const waitsForGrad = (r) => r?.settings?.gradStart === true && (r.status === "ready" || r.status === "creating");
export const WAITING_MAX = 60, WAITING_PER_OWNER = 5;
/** Why one more keeper can't be set to wait for graduation, or null. empty: keeper wallets known to hold nothing. */
export function waitRefusal(others, owner, empty = new Set(), now = Date.now()) {
  const on = (others || []).filter((r) => waitsForGrad(r) && !(now - Number(r.createdAt || 0) > READY_HOLDS_MS && (!r.keeper || empty.has(r.keeper))));
  if (on.filter((r) => r.owner === owner).length >= WAITING_PER_OWNER) return `You already have ${WAITING_PER_OWNER} keepers waiting for a graduation, the most one wallet can have. Nothing was sent.`;
  return on.length >= WAITING_MAX ? "Too many keepers are waiting for a graduation right now. Nothing was sent. Try again later." : null;
}
/** Whether a record takes a place: it has a keeper wallet that isn't withdrawn, or one is being made right now. One still
 * "ready" (waiting for its first deposit) after 2 hours stops counting; it is left as it is and a later deposit still
 * starts it. (Morph Guardian moves a funded one to "running", and leaves an unfunded one "ready".) A
 * withdrawn one takes its place again from the moment its owner asks to start it. */
export const startsAgain = (r, now = Date.now()) => !!r?.keeper && r.status === "withdrawn" && r.request?.action === "resume" && now - Number(r.updatedAt || 0) < CREATING_MS;
export const takesPlace = (r, now = Date.now()) => !!r && !waitsForGrad(r) && (r.keeper ? (r.status !== "withdrawn" || startsAgain(r, now)) && !(r.status === "ready" && now - Number(r.updatedAt || 0) > READY_HOLDS_MS) : r.status === "creating" && now - Number(r.updatedAt || 0) < CREATING_MS);
/** Why a new keeper wallet for `owner` can't be made next to the records in `others`, or null. */
export function capRefusal(others, owner, caps, now = Date.now()) {
  const on = (others || []).filter((r) => takesPlace(r, now));
  if (on.filter((r) => r.owner === owner).length >= caps.perOwner) return hostedOwnerFull(caps.perOwner);
  return on.length >= caps.total ? HOSTED_FULL : null;
}

/** A plain decimal string in whole base units (lamports at 9, a coin's smallest unit at its decimals); null if it isn't one or has more decimals than that. */
export function toUnits(str, decimals) {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(String(str));
  if (!m) return null;
  const frac = (m[2] || "").replace(/0+$/, "");
  if (frac.length > decimals) return null;
  return BigInt(m[1] + frac.padEnd(decimals, "0"));
}

export const STATUSES = ["creating", "ready", "running", "withdrawing", "withdrawn", "failed"];

// ---- Hosted keeper options (phase 4, Species): a Shape Genome to start from, and the opt-in Multi-pool Router ----
// The owner signs them with the request, so the guardian only ever runs options the owner chose. A request without
// options signs exactly the message it always did (keepers and guardians from before these options keep working).
export const GENOME_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}:[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const MAX_GENOME_JSON = 4096;

/**
 * Check the options from a request. genome: a Copy-Swarm id "<pool>:<owner>" or a genome object (as from a file);
 * router: true / false; solBelow: true / false (the SOL-only wall: only the switch is taken from the request, the
 * settings it writes are fixed in netlify/lib/solwall.mjs). Leaving one out leaves it unchanged. Anything else in the
 * request (a policy block, chaseBins, ...) is never read. Returns { options, error }.
 */
export function cleanHostedOptions(b = {}) {
  const options = {};
  const g = b?.genome;
  if (g != null && g !== "") {
    if (typeof g === "string") {
      if (!GENOME_ID.test(g)) return { options: {}, error: "genome must be a Copy-Swarm id (<pool>:<owner>) or a genome file" };
      options.genome = g;
    } else if (typeof g === "object" && !Array.isArray(g)) {
      let size = Infinity; try { size = JSON.stringify(g).length; } catch {}
      if (size > MAX_GENOME_JSON) return { options: {}, error: "that genome file is too big" };
      const { genome, problems } = normalizeGenome(g);
      if (!genome) return { options: {}, error: `not a genome: ${problems.join("; ")}` };
      options.genome = g; // kept as sent: the signed message describes normalizeGenome() of exactly this
    } else return { options: {}, error: "genome must be a Copy-Swarm id (<pool>:<owner>) or a genome file" };
  }
  if (b?.router != null) {
    if (typeof b.router !== "boolean") return { options: {}, error: "router must be true or false" };
    options.router = b.router;
  }
  // Multi-pool Router pools (enroll only: they are written into the keeper wallet's Turnkey policy, fixed for good)
  if (b?.routerPools != null) {
    const rp = b.routerPools;
    if (!Array.isArray(rp) || !rp.length || rp.length > ROUTER_MAX_POOLS || rp.some((x) => typeof x !== "string" || !B58.test(x)) || new Set(rp).size !== rp.length)
      return { options: {}, error: `routerPools must be 1 to ${ROUTER_MAX_POOLS} pool addresses` };
    options.routerPools = [...rp];
  }
  if (b?.mix != null) {
    if (!MIXES.includes(b.mix)) return { options: {}, error: "mix must be sol, token or both" };
    options.mix = b.mix;
  }
  if (b?.deposit != null) {
    const d = cleanDeposit(b.deposit);
    if (!d) return { options: {}, error: "deposit must be { sol, coin, price, at } with plain numbers of 0 or more" };
    options.deposit = d;
  }
  if (b?.solBelow != null) {
    if (typeof b.solBelow !== "boolean") return { options: {}, error: "solBelow must be true or false" };
    options.solBelow = b.solBelow;
  }
  // the volatility shape: only the switch is taken (netlify/lib/volswitch.mjs)
  if (b?.volShape != null) {
    if (typeof b.volShape !== "boolean") return { options: {}, error: "volShape must be true or false" };
    options.volShape = b.volShape;
  }
  // the calm setting (netlify/lib/calmwall.mjs): the wall's depth in bins, only ever with the wall itself
  if (b?.calm != null && b.solBelow !== false) {
    if (!calmBins(b.calm) || options.solBelow !== true) return { options: {}, error: CALM_NEEDS_WALL };
    options.calm = b.calm;
  }
  // the owner pressed Start on a keeper made before its coin graduated (resume only)
  if (b?.gradGo != null) {
    if (b.gradGo !== true) return { options: {}, error: "gradGo must be true" };
    options.gradGo = true;
  }
  // made before the coin graduates (enroll only, only ever true: netlify/lib/gradstart.mjs)
  if (b?.gradStart != null) {
    if (b.gradStart !== true) return { options: {}, error: "gradStart must be true" };
    options.gradStart = true;
  }
  // Phase 8 (beta): the Sniper (true / false), a DLMM Pro pool (enroll only: it is written into the keeper wallet's
  // policy), and one-off DLMM Pro open / close requests for a keeper made with DLMM Pro
  if (b?.sniper != null) {
    if (typeof b.sniper !== "boolean") return { options: {}, error: "sniper must be true or false" };
    options.sniper = b.sniper;
  }
  if (b?.dlmmPro != null && b.dlmmPro !== "") {
    if (typeof b.dlmmPro !== "string" || !B58.test(b.dlmmPro)) return { options: {}, error: "dlmmPro must be a DLMM Pro pool address" };
    options.dlmmPro = b.dlmmPro;
  }
  if (b?.dlmmProOpen != null) {
    const o = cleanProOpen(b.dlmmProOpen);
    if (!o) return { options: {}, error: "dlmmProOpen must be { sol, coin }: plain numbers of 0 or more, not both 0" };
    options.dlmmProOpen = o;
  }
  if (b?.dlmmProClose != null) {
    if (b.dlmmProClose !== true) return { options: {}, error: "dlmmProClose must be true" };
    options.dlmmProClose = true;
  }
  if (options.calm && (options.genome || options.volShape || options.router || options.routerPools || options.sniper || options.dlmmPro || options.gradStart)) return { options: {}, error: CALM_ALONE };
  // the wall is built from SOL: a tokens-only deposit has none to build it with
  if (options.solBelow === true && options.mix === "token") return { options: {}, error: SOL_WALL_NEEDS_SOL };
  // the keeper runs one of them at a time (both would spend the same wallet SOL and coin), and the wall already buys dips
  if (options.sniper === true && options.dlmmPro) return { options: {}, error: ATLAS_ONE_ONLY };
  if (options.sniper === true && options.solBelow === true) return { options: {}, error: SNIPER_NOT_WITH_WALL };
  // their own opens don't go through the price check a graduation start depends on (keeper-src/gradgate.mjs)
  if (options.gradStart && (options.sniper === true || options.dlmmPro || options.routerPools)) return { options: {}, error: GRAD_ALONE };
  if (options.dlmmProOpen && options.dlmmProClose) return { options: {}, error: "ask for a DLMM Pro open or a close, not both at once" };
  if (options.routerPools && options.router !== true) return { options: {}, error: "Router pools only come with the Router on" };
  // shortcut: one extra policy part per new keeper wallet (each has its own Turnkey self-test); allow both once a combined self-test exists
  if (options.routerPools && (options.sniper === true || options.dlmmPro)) return { options: {}, error: ROUTER_NOT_WITH_ATLAS };
  return { options, error: null };
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const ATLAS_ONE_ONLY = "Pick the Sniper or DLMM Pro, not both: they would spend the same SOL and coin in your keeper wallet.";
export const ROUTER_NOT_WITH_ATLAS = "A new keeper wallet can have the Router's pools or the Sniper / DLMM Pro, not both yet. Untick one of them.";
export const SNIPER_NOT_WITH_WALL = "The Sniper can't run with the SOL-only wall: the wall already buys dips. Turn one of them off.";

/** { sol, coin } for a DLMM Pro open, as plain numbers of 0 or more (12 significant digits), not both 0; or null. */
export function cleanProOpen(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const out = {};
  for (const k of ["sol", "coin"]) {
    const v = d[k] == null || d[k] === "" ? 0 : d[k];
    if (typeof v !== "number" && typeof v !== "string") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > DEP_MAX[k]) return null;
    out[k] = p12(n);
  }
  return out.sol > 0 || out.coin > 0 ? out : null;
}

// ---- Phase 8 on hosted keepers: which Morph Guardian can take these options ----
/** The first Morph Guardian version (guardian-src/guardian.mjs VERSION) that signs-checks the Phase 8 lines above. */
export const ATLAS_GUARDIAN = "1.4.0";
/** Whether a version string (e.g. "1.3.1") is at least `min`. Anything unreadable: no. */
export function versionAtLeast(version, min) {
  const a = String(version ?? "").trim().split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  const b = String(min).split(".").map(Number);
  if (a.length !== 3 || a.some((x) => !Number.isFinite(x))) return false;
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return true;
}
export const ATLAS_FEATURES = ["sniper", "dlmmPro", "router"];
/**
 * Which Phase 8 options a hosted keeper can be offered, from Morph Guardian's last signed heartbeat: its version must
 * know them (ATLAS_GUARDIAN or later) AND it must report the feature (its Turnkey self-test for that policy passed).
 * router: the Multi-pool Router's pools in a new keeper wallet, the same way from ROUTER_GUARDIAN on.
 * Returns { sniper, dlmmPro, router } (booleans); anything missing or unreadable: all false (options hidden).
 */
export function atlasReady(beat) {
  const ok = versionAtLeast(beat?.version, ATLAS_GUARDIAN);
  const f = Array.isArray(beat?.features) ? beat.features : [];
  return { sniper: ok && f.includes("sniper"), dlmmPro: ok && f.includes("dlmmPro"), router: versionAtLeast(beat?.version, ROUTER_GUARDIAN) && f.includes("router") };
}
export const ATLAS_NOT_YET = "That option isn't available for hosted keepers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";
export const SNIPER_NEEDS_NEW_WALLET = "This keeper wallet was made without the Sniper's limit-order rules, so it can't run the Sniper. Withdraw, then press Start with the Sniper ticked: you get a new keeper wallet.";
export const PRO_NEEDS_NEW_WALLET = "Withdraw, then press Start with DLMM Pro ticked: you get a new keeper wallet.";

// ---- The Multi-pool Router on hosted keepers ----
// The Router moves value between the main pool and one other pool of the same coin/SOL pair (keeper-src/router.mjs,
// through the Backstop pool's path). A hosted keeper wallet's Turnkey policy names every pool it may use, fixed when
// the wallet is made, so the other pool is picked then: the deepest other DLMM pool of this exact pair and bin step
// (Meteora's list is sorted by TVL), open for trading, holding at least ROUTER_MIN_SOL SOL and ROUTER_MIN_SHARE of the main
// pool's SOL (a thin pool is cheap to push around, so liquidity put there could be traded against).
/** The first Morph Guardian version that writes Router pools into a new keeper wallet's policy. */
export const ROUTER_GUARDIAN = "1.4.2";
/** Other pools a keeper wallet's policy may name (the Router moves between the main pool and one other pool). */
export const ROUTER_MAX_POOLS = 1;
/** The least SOL a Router pool must hold, read on chain from its SOL reserve. */
export const ROUTER_MIN_SOL = 5;
/** ...and at least this share of the main pool's SOL reserve. */
export const ROUTER_MIN_SHARE = 0.25;
/** Why a Router pool's SOL reserve is too thin next to the main pool's (both in SOL), or null. */
export function routerThin(sol, mainSol) {
  if (!(sol >= ROUTER_MIN_SOL)) return `holds under ${ROUTER_MIN_SOL} SOL`;
  if (!(sol >= ROUTER_MIN_SHARE * Number(mainSol))) return `holds under ${ROUTER_MIN_SHARE * 100}% of the main pool's SOL`;
  return null;
}
/** Why a Router pool isn't open (as bond/ check_pool): disabled, or not activated yet; null when open. lb: its lbPair;
 * slotNow: async () => the current slot (read only for a pool that activates at a slot). */
export async function routerPoolClosed(lb, slotNow) {
  if (Number(lb?.status) !== 0) return "is disabled"; // PairStatus::Enabled = 0
  const at = Number(lb?.activationPoint ?? 0), type = Number(lb?.activationType);
  if (at === 0) return null;
  const now = type === 0 ? Number(await slotNow()) : type === 1 ? Date.now() / 1000 : NaN;
  return now >= at ? null : "isn't open for trading yet";
}
export const ROUTER_NOT_YET = "The Multi-pool Router isn't available for hosted keepers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";

// ---- A new keeper wallet for a pool that already has one ----
/** The first Morph Guardian version that archives a stopped keeper's record and makes the new wallet (guardian-src/hosted.mjs). */
export const NEW_WALLET_GUARDIAN = "1.4.1";
export const NEW_WALLET_NOT_YET = "A new keeper wallet for this pool isn't available yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";
/**
 * Whether an enroll for a pool that already has a keeper wallet makes a new one. Only for a keeper that is stopped
 * with everything sent back (status "withdrawn", no request of the last 30 minutes still waiting), and only when the
 * request asks for what that wallet's Turnkey policy can't do: the Sniper on a wallet made without it, DLMM Pro
 * (a wallet made before Meteora's DLMM Pro upgrade can't run it, and the site can't tell which ones are), or the
 * Router's pools on a wallet made without them. Any other
 * enroll leaves the existing wallet alone, as before: a pump.fun fee recipient set to it would keep paying it.
 */
export function renewsKeeper(cur, options = {}, now = Date.now()) {
  if (!cur?.keeper || cur.status !== "withdrawn") return false;
  if (cur.request && now - Number(cur.request.at) < SIGN_WINDOW_MS * 3) return false;
  return !!options.dlmmPro || (options.sniper === true && cur.settings?.sniperWallet !== true)
    || (Array.isArray(options.routerPools) && options.routerPools.length > 0 && !(cur.settings?.routerPools?.length > 0));
}

// ---- Deposit choice: what goes into the pool (SOL only, tokens only, or both) and what the owner put in ----
// A new hosted keeper gets mix "sol" unless the owner chose otherwise. Keepers from before this option have no mix
// in their settings, and the keeper then behaves exactly as it always did.
export const MIXES = ["sol", "token", "both"];
const MIX_NAMES = { sol: "SOL only", token: "tokens only", both: "SOL + tokens" };
const DEP_MAX = { sol: 1e7, coin: 1e15, price: 1e9, at: 1e14 };
const p12 = (x) => { const n = Number(Number(x).toPrecision(12)); return Math.abs(n) < 1e-18 ? 0 : n; };

/** { sol, coin, price, at } as plain numbers of 0 or more (12 significant digits; at in whole ms), or null. */
export function cleanDeposit(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const out = {};
  for (const k of ["sol", "coin", "price", "at"]) {
    const v = d[k] == null || d[k] === "" ? 0 : d[k];
    if (typeof v !== "number" && typeof v !== "string") return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > DEP_MAX[k]) return null;
    out[k] = k === "at" ? Math.round(n) : p12(n);
  }
  return out;
}

/** A number written out in full (never 1.8e-7), the same in every browser and in Node. */
export function plainNumber(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return "0";
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a >= 1e-6 && a < 1e21) return String(n);
  if (a >= 1e21) return BigInt(Math.round(n)).toString();
  return n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "") || "0";
}

const pc1 = (x) => `${Math.round(x * 1000) / 10}%`;
/** One line that pins down a genome object's shape exactly (what the keeper gets), for the signed message. */
export function genomeLine(g) {
  if (typeof g === "string") return g;
  const { genome: n } = normalizeGenome(g);
  if (!n) return "invalid";
  const parts = [`file "${n.name}"`, AGENTS.map((a) => `${a} ${n.widths[a]} bins ${pc1(n.weights[a])}`).join(", ")];
  if (n.fee?.backstopShare != null) parts.push(`2% pool share ${pc1(n.fee.backstopShare)}`);
  if (n.sleep) parts.push(`quiet ${Object.keys(n.sleep).sort().map((k) => `${k} ${n.sleep[k]}`).join(" ")}`);
  const from = genomeId(n.origin);
  if (from) parts.push(`copied from ${from}`);
  return parts.join("; ");
}

/**
 * What a hosted keeper gets from a signed genome option: the id as is, or the signed parts of a genome object
 * (shape, fee preference, quiet thresholds, origin for credit). Anything else in a file is left out.
 */
export function hostedGenome(g) {
  if (typeof g === "string") return GENOME_ID.test(g) ? g : null;
  const { genome: n } = normalizeGenome(g);
  if (!n) return null;
  const out = { kind: n.kind, v: n.v, name: n.name, widths: n.widths, weights: n.weights };
  if (n.fee) out.fee = n.fee;
  if (n.sleep) out.sleep = n.sleep;
  if (n.origin && genomeId(n.origin)) out.origin = { pool: n.origin.pool, owner: n.origin.owner, ...(n.origin.generation != null ? { generation: n.origin.generation } : {}) };
  return out;
}

/** A short public summary of a hosted keeper's options (shown on the site; nothing secret). */
export function hostedSettingsSummary(s = {}) {
  const out = {};
  if (s.genome != null) {
    const g = hostedGenome(s.genome);
    if (typeof g === "string") out.genome = { id: g };
    else if (g) out.genome = { name: g.name, widths: g.widths, weights: g.weights, from: genomeId(g.origin) };
  }
  if (typeof s.router === "boolean") out.router = s.router;
  if (Array.isArray(s.routerPools) && s.routerPools.length && s.routerPools.every((x) => B58.test(x))) out.routerPools = s.routerPools.slice(0, ROUTER_MAX_POOLS);
  if (MIXES.includes(s.mix)) out.mix = s.mix;
  const d = s.deposit != null ? cleanDeposit(s.deposit) : null;
  if (d) out.deposit = d;
  if (typeof s.solBelow === "boolean") out.solBelow = s.solBelow;
  if (typeof s.volShape === "boolean") out.volShape = s.volShape;
  if (calmBins(s.calm) && s.solBelow === true) out.calm = s.calm;
  if (s.gradStart === true) out.gradStart = true;
  if (s.gradGo === true) out.gradGo = true;
  if (typeof s.sniper === "boolean") out.sniper = s.sniper;
  if (s.sniperWallet === true) out.sniperWallet = true;
  if (typeof s.dlmmPro === "string" && B58.test(s.dlmmPro)) out.dlmmPro = s.dlmmPro;
  const po = s.dlmmProOpen != null ? cleanProOpen(s.dlmmProOpen) : null;
  if (po) out.dlmmProOpen = po;
  if (s.dlmmProClose === true) out.dlmmProClose = true;
  return out;
}
