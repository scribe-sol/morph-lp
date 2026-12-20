// POST /api/venue-build  { venue: "raydium"|"orca", pool, owner, legs, binStep, mint?, slippagePct?, nftMints?, simulate? }
// → { venue, pool, mintA, mintB, tickSpacing, tickCurrent, positions, txs, legIndex, notes }: one transaction per
// position, opening a Morph shape on a Raydium CLMM pool (roadmap Phase 8 "Atlas"), for the owner to sign in their own
// wallet. Nothing here can move funds without the owner signing; every transaction passes the deploy guard in
// netlify/lib/venue-raydium.mjs (allow-listed programs, owner's own accounts only) before it's handed out.
// legs: [{ fromOffset, toOffset, sol, coin }] (whole tokens) or [{ fromOffset, toOffset, solLamports, coinRaw }] (base
// units), offsets in Meteora bins of `binStep` from today's price, read in the coin's price (see venue-raydium.mjs).
// mint: the coin; the pool must be that coin against SOL. nftMints (optional, one per leg): position NFT mint addresses
// made in the browser, so nothing is signed here (the wallet signs first, then the page adds those keys' signatures).
// Without them, a fresh key per position signs here. simulate: true (testing only) adds simulation per transaction.
// "orca" is built by netlify/lib/venue-orca.mjs (buildOrcaDeploy, same arguments and answer; its own guard checkOrcaTx);
// without that file it answers 501. /live offers it (beta) on verified coin/SOL rows since the owner's small real test.
// POST { action: "close", venue, pool, owner, mint? } → { venue, pool, owner, coin, mintA, mintB, solIsA, decimals,
// positions: [{ nftMint, tickLower, tickUpper, lowPct, highPct, liquidity, expected, fees, min, ctx }], txs, notes }: the
// owner's own positions in that pool (Token-2022 position NFTs, as Atlas opens them) and one unsigned transaction per
// position that closes it back to the owner (buildRaydiumClose / buildOrcaClose), each passed by the venue's close guard
// before it's handed out. At most MAX_CLOSE (8) positions per request (a note says how many more). No positions:
// positions and txs are empty. In a pool with rewards, each close also collects what the position earned of them to the
// owner's own account for each reward mint (rewardMints lists them); a close too big for one transaction comes as two
// entries in a row for the same position (step "withdraw", then "close"). Reward tokens Morph can't handle (Token-2022
// with a transfer fee or hook) are refused by the builders with a plain reason.
import { Transaction } from "@solana/web3.js";
import { connection, handle, HttpError, pubkey, livePriority } from "../lib/dlmm.mjs";
import { buildRaydiumDeploy, COMPUTE_CAP, readRaydiumPositions, buildRaydiumClose, coinRangePct } from "../lib/venue-raydium.mjs";
import { fitCompute } from "../lib/rebalance.mjs";
import { simulateAll } from "../lib/pdapos.mjs";

/** The request, checked. Throws HttpError(400) on anything malformed (legs are checked in full by the builder). */
export function readBody(body) {
  if (!body || typeof body !== "object") throw new HttpError(400, "bad json");
  const venue = body.venue;
  if (venue !== "raydium" && venue !== "orca") throw new HttpError(400, "venue must be raydium or orca");
  const pool = pubkey(body.pool, "pool address").toBase58();
  const owner = pubkey(body.owner, "wallet").toBase58();
  const mint = body.mint != null ? pubkey(body.mint, "coin address").toBase58() : null;
  if (body.action === "close") {
    if (owner === pool) throw new HttpError(400, "invalid wallet");
    return { action: "close", venue, pool, owner, mint };
  }
  if (body.action != null) throw new HttpError(400, "unknown action");
  const legs = Array.isArray(body.legs) ? body.legs : [];
  if (!legs.length || legs.length > 8) throw new HttpError(400, "1–8 legs required");
  if (!(Number.isInteger(body.binStep) && body.binStep >= 1 && body.binStep <= 1000)) throw new HttpError(400, "invalid bin step");
  let nftMints = null;
  if (body.nftMints != null) {
    if (!Array.isArray(body.nftMints) || body.nftMints.length > legs.length) throw new HttpError(400, "invalid position NFT keys");
    nftMints = body.nftMints.map((k) => pubkey(k, "position NFT key").toBase58());
    if (new Set(nftMints).size !== nftMints.length || nftMints.some((k) => k === owner || k === pool)) throw new HttpError(400, "invalid position NFT keys");
  }
  const slippagePct = Math.min(10, Math.max(0.5, Number(body.slippagePct) || 2.5));
  return { venue, pool, owner, mint, legs, binStep: body.binStep, nftMints, slippagePct, simulate: body.simulate === true };
}

// Orca's builder is another file (netlify/lib/venue-orca.mjs). The import's path has a variable part, so the bundler
// puts whichever venue-*.mjs files exist at build time into this function and runs one only when it's asked for; a
// venue whose file wasn't there at build time fails to import here and answers 501.
const loadVenue = (name) => import(`../lib/venue-${name}.mjs`);

/** Builds for a checked request. deps: { connect } (the server's RPC, only once the venue's builder is there), or
 *  for tests { conn, load, raydium, priority }. */
export async function venueBuild(req, deps = {}) {
  const { load = loadVenue, raydium = buildRaydiumDeploy, priority = livePriority, connect = connection } = deps;
  let build = raydium;
  if (req.venue === "orca") {
    const mod = await Promise.resolve().then(() => load("orca")).catch(() => null);
    if (typeof mod?.buildOrcaDeploy !== "function") throw new HttpError(501, "Orca deploys aren't available yet");
    build = mod.buildOrcaDeploy;
  }
  const conn = deps.conn ?? await connect();
  const priorityMicroLamports = await priority(conn, [req.pool]);
  try {
    return await build({
      conn, pool: req.pool, owner: req.owner, legs: req.legs, binStep: req.binStep, coin: req.mint, slippagePct: req.slippagePct,
      nftMints: req.nftMints, priorityMicroLamports, fit: (c, tx) => fitCompute(c, tx, COMPUTE_CAP),
    });
  } catch (e) {
    if (e?.refusal) throw new HttpError(e.status || 400, e.message);
    throw e;
  }
}

export const MAX_CLOSE = 8; // positions closed per request, as a deploy's 8 legs (one transaction each)
const plain = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));

/** The owner's positions in one pool and a guarded close transaction for each, for a checked close request.
 *  deps: as venueBuild's, with for tests { conn, load, priority }. */
export async function venueClose(req, deps = {}) {
  const { load = loadVenue, priority = livePriority, connect = connection } = deps;
  let read = readRaydiumPositions, build = buildRaydiumClose, rangePct = coinRangePct;
  if (req.venue === "orca") {
    const mod = await Promise.resolve().then(() => load("orca")).catch(() => null);
    if (typeof mod?.buildOrcaClose !== "function") throw new HttpError(501, "Orca closes aren't available yet");
    ({ readOrcaPositions: read, buildOrcaClose: build, coinRangePct: rangePct } = mod);
  }
  const conn = deps.conn ?? await connect();
  try {
    const r = await read({ conn, pool: req.pool, owner: req.owner });
    if (req.mint && r.coin !== req.mint) throw new HttpError(400, "this pool isn't for that coin");
    // shortcut: positions with a classic (non-Token-2022) NFT aren't listed; add them if someone opened Morph positions that way
    const notes = ["Only positions held as Token-2022 position NFTs (how Morph's Atlas opens them) are listed; others in this pool aren't."];
    const more = r.positions.length - MAX_CLOSE;
    if (more > 0) notes.push(`${more} more position${more === 1 ? "" : "s"} in this pool: close these first, then press again.`);
    const base = { venue: req.venue, pool: r.pool, owner: req.owner, coin: r.coin, decimals: { sol: 9, coin: r.coinDecimals }, notes };
    if (!r.positions.length) return { ...base, positions: [], txs: [] };
    const priorityMicroLamports = await priority(conn, [req.pool]);
    const out = await build({ conn, pool: req.pool, owner: req.owner, read: r, only: r.positions.slice(0, MAX_CLOSE).map((x) => x.nftMint), priorityMicroLamports });
    const tick = (r.w ?? r.p).tickCurrent;
    const positions = out.positions.map((p) => ({ ...p, ...rangePct(p, tick, r.solIsA), ctx: plain(p.ctx) }));
    return { ...base, mintA: out.mintA, mintB: out.mintB, solIsA: out.solIsA, ...(out.rewardMints ? { rewardMints: out.rewardMints } : {}), positions, txs: out.txs };
  } catch (e) {
    if (e?.refusal) throw new HttpError(e.status || 400, e.message);
    throw e;
  }
}

export default handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "POST only");
  const r = readBody(await req.json().catch(() => null));
  if (r.action === "close") return venueClose(r);
  const out = await venueBuild(r);
  // simulate: true (testing only) test-runs each transaction unsigned; nothing is changed
  if (r.simulate) return { ...out, simulation: await simulateAll(await connection(), out.txs.map((b) => Transaction.from(Buffer.from(b, "base64")))) };
  return out;
});

export const config = { path: "/api/venue-build" };
