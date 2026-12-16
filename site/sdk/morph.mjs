// Morph JS client: a tiny ESM wrapper around morphliquidity.fun's public API. No dependencies.
//   import { getGenomes } from "https://morphliquidity.fun/sdk/morph.mjs";
// Works in Node 18+ and browsers. From a browser on another site, /api/genomes and /api/webhooks allow cross-origin
// requests; the other endpoints are same-origin only, so call them from a server (Node) instead.

let BASE = "https://morphliquidity.fun";

/**
 * Point the client at another deployment (for example a local `netlify dev`).
 * @param {string} url base URL without a trailing slash, e.g. "http://localhost:8888"
 */
export function setBase(url) { BASE = String(url).replace(/\/+$/, ""); }

async function call(path, init) {
  const r = await fetch(BASE + path, init);
  const d = await r.json().catch(() => ({}));
  if (r.status === 404 && d && d.none) return null;
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, String(v)])).toString();

/**
 * The latest signed Swarm report a keeper published for a pool: agents, history, armor (Truth Card), instinct,
 * genome, seededFrom. Resolves to { none: true } when that pool and wallet have no report.
 * @param {string} pool Meteora DLMM pool address
 * @param {string} owner the keeper's wallet (the coin's dev wallet, or a hosted keeper wallet)
 * @returns {Promise<object>}
 */
export function getSwarm(pool, owner) { return call(`/api/swarm?${qs({ pool, owner })}`); }

/**
 * The Copy-Swarm board: live genomes, best first (at most 100).
 * Each entry: { id, name, genome, pool, owner, mint, results: { feesPerSolDay, netPerSolDay, vsHoldPct, generations, days },
 * score, copies, parentId, updatedAt }.
 * @returns {Promise<{ genomes: object[], at: number }>}
 */
export function getGenomes() { return call("/api/genomes"); }

/**
 * One genome by id ("<pool>:<owner>"), ready to seed a Swarm from. Resolves to null if there is none.
 * @param {string} id
 * @returns {Promise<{ genome: object, entry: object } | null>}
 */
export function getGenome(id) { return call(`/api/genomes?${qs({ id })}`); }

/**
 * Genomes that worked on pools like yours (what a keeper takes newborn widths from): similarity of at least 0.3,
 * best similarity × score first, at most 30. Missing traits count as half alike.
 * @param {{ turnover?: number, hourlyVolPct?: number, binStep?: number }} traits turnover = a day's volume / liquidity
 * @param {string} [exclude] a genome id to leave out (usually your own)
 * @returns {Promise<{ genomes: { id: string, name: string, genome: object, score: number, similarity: number }[] }>}
 */
export function getLibrary(traits = {}, exclude) {
  return call(`/api/genomes?${qs({ library: 1, turnover: traits.turnover, hourlyVolPct: traits.hourlyVolPct, binStep: traits.binStep, exclude })}`);
}

/**
 * A wallet's Meteora DLMM positions. With a pool: that pool's positions, centre and drift (/api/positions).
 * Without: every pool the wallet has positions in, grouped by pool (/api/mine).
 * @param {string} owner wallet address
 * @param {string} [pool] Meteora DLMM pool address
 * @returns {Promise<object>}
 */
export function getPositions(owner, pool) {
  return pool ? call(`/api/positions?${qs({ pool, owner })}`) : call(`/api/mine?${qs({ owner })}`);
}

// each signed webhook request is taken once, and only if its at is later than the wallet's last one: never reuse a time
let lastAt = 0;
const nextAt = () => (lastAt = Math.max(Date.now(), lastAt + 1));

/**
 * Register (or replace, same url) a webhook. The request is a JSON string signed by the owner wallet; kind and at are
 * set here ({ kind: "morph-webhook-add", owner, url, events, pool?, at }). A signed body works once, within 10 minutes.
 * @param {(body: string) => Promise<string> | string} signer signs the exact body string with the owner wallet
 *   (ed25519, e.g. wallet.signMessage(new TextEncoder().encode(body))) and returns the signature in base58
 * @param {{ owner: string, url: string, events: string[], pool?: string }} hook url must be https and public;
 *   events: any of "generation", "death", "rollback", "sleep", "wake", "out-of-range", "genome-copied";
 *   pool limits it to one pool (default: every pool of the wallet). At most 5 hooks per wallet.
 * @returns {Promise<{ ok: true, count: number, hook: object }>}
 */
export async function addWebhook(signer, { owner, url, events, pool } = {}) {
  const body = JSON.stringify({ kind: "morph-webhook-add", owner, url, events, ...(pool ? { pool } : {}), at: nextAt() });
  const sig = await signer(body);
  return call("/api/webhooks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body, sig }) });
}

/**
 * Remove a webhook by its url, signed the same way as addWebhook ({ kind: "morph-webhook-remove", owner, url, at }).
 * @param {(body: string) => Promise<string> | string} signer
 * @param {{ owner: string, url: string }} hook
 * @returns {Promise<{ ok: true, removed: number, count: number }>}
 */
export async function removeWebhook(signer, { owner, url } = {}) {
  const body = JSON.stringify({ kind: "morph-webhook-remove", owner, url, at: nextAt() });
  const sig = await signer(body);
  return call("/api/webhooks", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ body, sig }) });
}

/**
 * A wallet's webhooks (each url cut down to its host).
 * @param {string} owner
 * @returns {Promise<{ owner: string, hooks: { url: string, events: string[], pool: string | null, at: number }[] }>}
 */
export function listWebhooks(owner) { return call(`/api/webhooks?${qs({ owner })}`); }
