// Hosted keepers ("Run it here"): Morph Guardian runs the keeper for you, from a keeper wallet that lives in Turnkey.
// Shared by the site's API (functions/hosted.mjs), the page (site/run.ts) and the guardian (guardian-src/hosted.mjs).
//
// Every request a user makes is a message signed by their own wallet (costs nothing, moves nothing). Every update the
// guardian makes is signed by the guardian key. Both sides check both signatures, so neither the site nor anyone
// in between can make the guardian create, start or empty a keeper wallet that its owner didn't ask for.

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
 * @param {{ owner: string, pool: string, at: number | string, genome?: any, router?: boolean, mix?: string, deposit?: { sol: number, coin: number, price: number, at: number }, solBelow?: boolean }} p
 */
export function hostedMessage(action, { owner, pool, at, genome, router, mix, deposit, solBelow, sniper, dlmmPro, dlmmProOpen, dlmmProClose }) {
  const what = {
    enroll: "Create my Morph keeper wallet for this pool. Morph Guardian may run the keeper in it: Meteora moves in this pool only, money out only to my wallet.",
    withdraw: "Stop my hosted Morph keeper and send everything in its keeper wallet back to my wallet.",
    resume: "Start my hosted Morph keeper again.",
  }[action];
  if (!what) throw new Error("unknown action");
  const opts = (genome != null && genome !== "" ? `genome: ${genomeLine(genome)}\n` : "")
    + (typeof router === "boolean" ? `multi-pool router: ${router ? "on (moves liquidity between this coin's pools)" : "off"}\n` : "")
    + (MIXES.includes(mix) ? `deposit mix: ${MIX_NAMES[mix]}\n` : "")
    + (deposit && typeof deposit === "object" ? `deposit: ${plainNumber(deposit.sol)} SOL + ${plainNumber(deposit.coin)} coins at ${plainNumber(deposit.price)} SOL per coin, time ${plainNumber(deposit.at)}\n` : "")
    + (typeof solBelow === "boolean" ? `SOL-only wall: ${solBelow ? "on (SOL below price only; coin I already hold is never put above price)" : "off"}\n` : "")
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
  // the wall is built from SOL: a tokens-only deposit has none to build it with
  if (options.solBelow === true && options.mix === "token") return { options: {}, error: SOL_WALL_NEEDS_SOL };
  // the keeper runs one of them at a time (both would spend the same wallet SOL and coin), and the wall already buys dips
  if (options.sniper === true && options.dlmmPro) return { options: {}, error: ATLAS_ONE_ONLY };
  if (options.sniper === true && options.solBelow === true) return { options: {}, error: SNIPER_NOT_WITH_WALL };
  if (options.dlmmProOpen && options.dlmmProClose) return { options: {}, error: "ask for a DLMM Pro open or a close, not both at once" };
  return { options, error: null };
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const ATLAS_ONE_ONLY = "Pick the Sniper or DLMM Pro, not both: they would spend the same SOL and coin in your keeper wallet.";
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
export const ATLAS_FEATURES = ["sniper", "dlmmPro"];
/**
 * Which Phase 8 options a hosted keeper can be offered, from Morph Guardian's last signed heartbeat: its version must
 * know them (ATLAS_GUARDIAN or later) AND it must report the feature (its Turnkey self-test for that policy passed).
 * Returns { sniper: boolean, dlmmPro: boolean }; anything missing or unreadable: both false (options hidden).
 */
export function atlasReady(beat) {
  const ok = versionAtLeast(beat?.version, ATLAS_GUARDIAN);
  const f = Array.isArray(beat?.features) ? beat.features : [];
  return { sniper: ok && f.includes("sniper"), dlmmPro: ok && f.includes("dlmmPro") };
}
export const ATLAS_NOT_YET = "That option isn't available for hosted keepers yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";
export const SNIPER_NEEDS_NEW_WALLET = "This keeper wallet was made without the Sniper's limit-order rules, so it can't run the Sniper. Withdraw, then press Start with the Sniper ticked: you get a new keeper wallet.";
export const PRO_NEEDS_NEW_WALLET = "Withdraw, then press Start with DLMM Pro ticked: you get a new keeper wallet.";

// ---- A new keeper wallet for a pool that already has one ----
/** The first Morph Guardian version that archives a stopped keeper's record and makes the new wallet (guardian-src/hosted.mjs). */
export const NEW_WALLET_GUARDIAN = "1.4.1";
export const NEW_WALLET_NOT_YET = "A new keeper wallet for this pool isn't available yet: Morph Guardian is being updated for it. Nothing was changed. Try again later.";
/**
 * Whether an enroll for a pool that already has a keeper wallet makes a new one. Only for a keeper that is stopped
 * with everything sent back (status "withdrawn", no request of the last 30 minutes still waiting), and only when the
 * request asks for what that wallet's Turnkey policy can't do: the Sniper on a wallet made without it, or DLMM Pro
 * (a wallet made before Meteora's DLMM Pro upgrade can't run it, and the site can't tell which ones are). Any other
 * enroll leaves the existing wallet alone, as before: a pump.fun fee recipient set to it would keep paying it.
 */
export function renewsKeeper(cur, options = {}, now = Date.now()) {
  if (!cur?.keeper || cur.status !== "withdrawn") return false;
  if (cur.request && now - Number(cur.request.at) < SIGN_WINDOW_MS * 3) return false;
  return !!options.dlmmPro || (options.sniper === true && cur.settings?.sniperWallet !== true);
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
  if (MIXES.includes(s.mix)) out.mix = s.mix;
  const d = s.deposit != null ? cleanDeposit(s.deposit) : null;
  if (d) out.deposit = d;
  if (typeof s.solBelow === "boolean") out.solBelow = s.solBelow;
  if (typeof s.sniper === "boolean") out.sniper = s.sniper;
  if (s.sniperWallet === true) out.sniperWallet = true;
  if (typeof s.dlmmPro === "string" && B58.test(s.dlmmPro)) out.dlmmPro = s.dlmmPro;
  const po = s.dlmmProOpen != null ? cleanProOpen(s.dlmmProOpen) : null;
  if (po) out.dlmmProOpen = po;
  if (s.dlmmProClose === true) out.dlmmProClose = true;
  return out;
}
