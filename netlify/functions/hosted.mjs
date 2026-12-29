// Hosted keepers: the site's side. Stores requests and the guardian's updates; never touches funds or keys.
//
// GET  /api/hosted?owner=<wallet>          this wallet's hosted keepers
// GET  /api/hosted?find=<coin>             the coin's biggest Meteora coin/SOL pool (to pick a pool)
// GET  /api/hosted?places=<pool>[&owner=<wallet>]   { full }: why no keeper can be started there right now, or null
// GET  /api/hosted?guardian=1              every hosted keeper (what the guardian works from; nothing secret in it)
// POST /api/hosted { action, owner, pool, at, sig, genome?, router?, mix?, deposit?, solBelow?, volShape?, gradStart? }   a request signed by the owner's wallet
//      genome / router (enroll and resume only): a Shape Genome to start from (Copy-Swarm id or genome file) and the
//      opt-in Multi-pool Router. mix / deposit: what goes into the pool ("sol" | "token" | "both") and what the owner
//      puts in ({ sol, coin, price, at }). solBelow: the opt-in SOL-only wall, true / false only (its settings are
//      fixed in lib/solwall.mjs). volShape: the opt-in volatility shape, true / false (lib/volswitch.mjs). A resume on a running keeper changes its settings. All are part of the signed
//      message; the guardian checks that signature itself.
//      gradStart (enroll only): the keeper wallet is made now, the keeper waits until its owner presses Start (gradGo, resume) after the coin graduates (lib/gradstart.mjs).
//      sniper / dlmmPro / dlmmProOpen / dlmmProClose (Phase 8, beta): the Sniper on or off, a DLMM Pro pool (enroll only:
//      it goes into the keeper wallet's Turnkey policy), and one-off DLMM Pro open / close requests. Taken only once
//      Morph Guardian's heartbeat says it runs 1.4.0 or later and reports that feature (lib/hosted.mjs atlasReady).
//      An enroll asking for the Sniper or DLMM Pro on a pool whose keeper is stopped with everything sent back makes a
//      new keeper wallet (lib/hosted.mjs renewsKeeper); the old record is kept in the new one's `old` list.
//      routerPools (enroll only, with router: true): the Multi-pool Router's other pool, written into the new keeper
//      wallet's Turnkey policy. find= offers it (routerPools); an enroll is checked on chain here (routerPoolRefusal)
//      and again by Morph Guardian. Taken only once its heartbeat says 1.4.2 or later and reports "router".
// POST /api/hosted { update: {...}, gsig }                   an update signed by the guardian key
import { getStore } from "@netlify/blobs";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from "@solana/spl-token";
import { coinRefusal, TOKEN } from "../lib/token22.mjs";
import { connection, handle, HttpError, loadPool, withPriority } from "../lib/dlmm.mjs";
import { GUARDIAN_PUBKEY } from "../lib/guardian.mjs";
import { proClient, proOpenRefusal } from "../lib/dlmmpro.mjs";
import { SOL_WALL_NEEDS_SOL, SOL_WALL_NOT_YET, guardianHasSolWall } from "../lib/solwall.mjs";
import { VOL_SHAPE_NOT_YET, guardianHasVolShape } from "../lib/volswitch.mjs";
import { hostedMessage, guardianMessage, cleanHostedOptions, hostedSettingsSummary, HOSTED_ACTIONS, HOSTED_OPEN, SIGN_WINDOW_MS, STATUSES,
  atlasReady, ATLAS_NOT_YET, SNIPER_NEEDS_NEW_WALLET, SNIPER_NOT_WITH_WALL, PRO_NEEDS_NEW_WALLET, renewsKeeper, versionAtLeast, NEW_WALLET_GUARDIAN,
  NEW_WALLET_NOT_YET, ROUTER_MAX_POOLS, ROUTER_NOT_YET, routerThin, routerPoolClosed, toUnits, hostedCaps, capRefusal, waitRefusal, waitsForGrad, READY_HOLDS_MS, startsAgain } from "../lib/hosted.mjs";
import { CALM_NEW_ONLY, CALM_NOT_YET, SOL_FIRST, guardianHasCalm } from "../lib/calmwall.mjs";
import { coinStage, guardianHasGrad, GRAD_NOT_YET, GRAD_PAIR } from "../lib/gradstart.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOL = "So11111111111111111111111111111111111111112";
const HOSTED_CLOSED = "Hosted keepers open soon: Morph Guardian is finishing its safety checks. The downloadable keeper works today.";
const FARMING_REFUSAL = "Pools with farming rewards aren't supported for hosted keepers yet.";
// the guardian refuses these too (guardian-src/hosted.mjs readPoolMints): checked here so nobody signs or sends for nothing
export const hasFarmingRewards = (lb) => (lb?.rewardInfos || []).some((r) => { const m = r?.mint?.toBase58?.(); return !!m && m !== PublicKey.default.toBase58(); });
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };
const key = (owner, pool) => `${owner}:${pool}`;
// whether Morph Guardian (its last signed heartbeat, functions/guardian.mjs) runs a version that knows the SOL-only wall
const solWallReady = async () => guardianHasSolWall((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version);
const volShapeReady = async () => guardianHasVolShape((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version);
const calmReady = async () => guardianHasCalm((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version);
const gradReady = async () => guardianHasGrad((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version);
// which Phase 8 options (Sniper, DLMM Pro) Morph Guardian can take for hosted keepers: { sniper, dlmmPro }
const atlasNow = async () => atlasReady(await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null));
const DLMM_PRO_PROGRAM = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
/** A pool's SOL reserve in SOL (dlmm: a loaded pool). */
const solIn = (dlmm) => Number((dlmm.tokenX.publicKey.toBase58() === SOL ? dlmm.tokenX : dlmm.tokenY).amount ?? 0) / 1e9;
/** Why `addr` can't be a Router pool next to `pool` (mints mintX / mintY, mainSol: its SOL reserve), read on chain; null
 * when it can. The guardian checks the same again (guardian-src/hosted.mjs routerChecks) before it writes the pool into a
 * keeper wallet's policy. */
async function routerPoolRefusal(conn, addr, { pool, mintX, mintY, binStep, mainSol }) {
  if (addr === pool) return "The Router's other pool must be another pool.";
  const info = await conn.getAccountInfo(new PublicKey(addr)).catch(() => null);
  if (!info || info.owner.toBase58() !== DLMM_PROGRAM) return "The Router's other pool isn't a Meteora DLMM pool.";
  const dlmm = await loadPool(addr).then((x) => x.dlmm, () => null);
  if (!dlmm) return "Couldn't read the Router's other pool. Try again.";
  // the same pair in the same order: the keeper's own coin and wrapped-SOL accounts are the same in both pools
  if (dlmm.tokenX.publicKey.toBase58() !== mintX || dlmm.tokenY.publicKey.toBase58() !== mintY) return "The Router's other pool must be the same coin/SOL pair.";
  if (hasFarmingRewards(dlmm.lbPair)) return FARMING_REFUSAL;
  // the keeper places the other pool's bands by the main pool's bin numbers (keeper-src/entry.mjs bpDeploy): same bin step only
  if (Number(dlmm.lbPair?.binStep) !== Number(binStep)) return "The Router's other pool must have the same bin step as this pool.";
  const closed = await routerPoolClosed(dlmm.lbPair, () => conn.getSlot());
  if (closed) return `The Router's other pool ${closed}.`;
  const thin = routerThin(solIn(dlmm), mainSol);
  if (thin) return `The Router's other pool ${thin}: too thin to move liquidity into.`;
  return null;
}
/** The Router's other pool for this pool (find=): the deepest other DLMM pool of the same pair that passes the checks
 * (the list comes sorted by TVL; 24h volume is easy to fake on a thin pool). */
async function routerPoolsFor(list, p, dlmm) {
  const mintX = dlmm.tokenX.publicKey.toBase58(), mintY = dlmm.tokenY.publicKey.toBase58(), binStep = dlmm.lbPair?.binStep, conn = await connection(), mainSol = solIn(dlmm);
  const cands = (list || []).filter((x) => B58.test(x?.address || "") && x.address !== p.address && x.token_x?.address === mintX && x.token_y?.address === mintY);
  for (const c of cands.slice(0, 3)) if (!(await routerPoolRefusal(conn, c.address, { pool: p.address, mintX, mintY, binStep, mainSol }).catch(() => "x"))) return [c.address].slice(0, ROUTER_MAX_POOLS);
  return [];
}
// ---- places on Morph's servers (lib/hosted.mjs hostedCaps) ----
// read without the usual cache delay, so requests a moment apart see each other
const strong = () => getStore({ name: "hosted", consistency: "strong" });
/** Every record but this one. */
async function others(k) {
  const st = strong(), { blobs } = await st.list();
  return (await Promise.all(blobs.filter((x) => x.key !== k).map((x) => st.get(x.key, { type: "json" })))).filter(Boolean);
}
/** waitRefusal with the wallets nobody funded looked up (they give their waiting spot back). Unreadable: all count. */
async function waitFull(recs, owner) {
  if (!waitRefusal(recs, owner)) return null;
  const w = [...new Set(recs.filter((r) => waitsForGrad(r) && r.keeper && Date.now() - Number(r.createdAt || 0) > READY_HOLDS_MS).map((r) => r.keeper))], empty = new Set();
  try {
    const conn = await connection();
    for (let i = 0; i < w.length; i += 100) (await conn.getMultipleAccountsInfo(w.slice(i, i + 100).map((x) => new PublicKey(x)))).forEach((a, j) => { if (!((a?.lamports || 0) > 0.1e9)) empty.add(w[i + j]); });
  } catch { empty.clear(); }
  return waitRefusal(recs, owner, empty);
}
/** Whether a keeper wallet holds anything (more than SOL dust, or any of the coin). Unreadable counts as yes: money is never locked out. */
async function holdsFunds(r) {
  try {
    const conn = await connection(), w = new PublicKey(r.keeper);
    if ((await conn.getBalance(w)) > 1_000_000) return true;
    const t = await conn.getParsedTokenAccountsByOwner(w, { mint: new PublicKey(r.mintX === SOL ? r.mintY : r.mintX) });
    return t.value.some((a) => Number(a.account.data.parsed?.info?.tokenAmount?.amount) > 0);
  } catch { return true; }
}
/** Why `owner` can't start a keeper now because the servers are full, or null. cur: its record for the pool. One that has its place is never refused; nor is a withdrawn one that holds something. */
async function fullRefusal(k, owner, cur) {
  if (cur?.keeper && cur.status !== "withdrawn") return null;
  const why = capRefusal(await others(k), owner, hostedCaps(process.env));
  return why && cur?.keeper && (await holdsFunds(cur)) ? null : why;
}
/** After rec is stored: two requests at the same moment can both pass fullRefusal, so look again counting only the ones
 * ahead of this one (running already, or stored earlier), and put back what was there (cur) if they fill the last place. */
async function keepPlace(k, rec, cur) {
  const at = (r) => (r.keeper && !startsAgain(r) ? "" : `${String(r.updatedAt).padStart(15, "0")}:${key(r.owner, r.pool)}`);
  const why = capRefusal((await others(k).catch(() => [])).filter((r) => at(r) < at(rec)), rec.owner, hostedCaps(process.env));
  if (!why) return;
  const now = await strong().get(k, { type: "json" }).catch(() => null);
  if (!now || now.signed?.sig !== rec.signed.sig || now.status !== rec.status) return; // Morph Guardian already took it, or a newer request is in
  if (cur) await strong().setJSON(k, cur); else await strong().delete(k);
  throw new HttpError(429, why);
}
// what anyone may see about a hosted keeper (the Turnkey sub-organization id is kept off the public list)
const pub = (r) => r && ({ owner: r.owner, pool: r.pool, mintX: r.mintX, mintY: r.mintY, status: r.status, keeper: r.keeper || null,
  createdAt: r.createdAt, updatedAt: r.updatedAt, note: r.note || "", request: r.request || null, settings: r.settings || null,
  // earlier keeper wallets of this pool (stopped, everything sent back), listed read-only on /run
  old: (r.old || []).filter((o) => o?.keeper && o.keeper !== r.keeper).map((o) => ({ keeper: o.keeper, createdAt: o.createdAt, updatedAt: o.updatedAt, status: o.status })) });

export default handle(async (req) => {
  const store = getStore({ name: "hosted" });
  const u = new URL(req.url);
  if (req.method === "GET") {
    const find = u.searchParams.get("find");
    if (find) {
      if (!B58.test(find)) throw new HttpError(400, "bad coin address");
      const isPair = (x) => (x?.token_x?.address === find && x?.token_y?.address === SOL) || (x?.token_y?.address === find && x?.token_x?.address === SOL);
      // &pool=<pool>: that pool (e.g. from a /app?ca=&pool= link), if it really is this coin's coin/SOL pool
      const want = u.searchParams.get("pool");
      let p = null, list = null, listFailed = false, poolNotSol = false;
      const listOf = async () => list || (list = (await (await fetch(`https://dlmm.datapi.meteora.ag/pools?query=${find}&sort_by=tvl:desc&page_size=10`)).json().catch(() => null))?.data || (listFailed = true, []));
      if (want && B58.test(want)) p = await (await fetch(`https://dlmm.datapi.meteora.ag/pools/${want}`)).json().catch(() => null);
      poolNotSol = !!p?.token_x && !isPair(p); // the pool asked for is real, but not this coin against SOL
      if (!isPair(p)) p = (await listOf()).find(isPair);
      if (!p && listFailed) throw new HttpError(502, "Meteora's pool list didn't answer. Try again in a moment.");
      if (!p) throw new HttpError(404, "No Meteora coin/SOL pool for this coin yet. Create one in the app first.");
      // today's price in SOL per coin, read from the pool itself (for the deposit the owner signs); left out if unreadable.
      // Also whether a hosted keeper can run this pool at all (the same checks enroll and the guardian make), so the
      // page can say so before anything is signed.
      let price = null, hosted = { ok: HOSTED_OPEN, why: HOSTED_OPEN ? null : HOSTED_CLOSED }, routerPools = [];
      const atlas = await atlasNow();
      try {
        const { dlmm } = await loadPool(p.address);
        const ppt = Number((await dlmm.getActiveBin()).pricePerToken); // Y per X
        if (ppt > 0) price = dlmm.tokenX.publicKey.toBase58() === find ? ppt : 1 / ppt;
        if (hosted.ok) {
          const coinTok = dlmm.tokenX.publicKey.toBase58() === SOL ? dlmm.tokenY : dlmm.tokenX;
          const why = hasFarmingRewards(dlmm.lbPair) ? FARMING_REFUSAL : coinRefusal(coinTok.owner?.toBase58?.() || TOKEN, coinTok.mint?.tlvData);
          if (why) hosted = { ok: false, why };
        }
        // the Router's other pool, only once Morph Guardian can write it into a new keeper wallet
        if (hosted.ok && atlas.router) routerPools = await routerPoolsFor(await listOf(), p, dlmm).catch(() => []);
      } catch {}
      const solTok = p.token_x?.address === SOL ? p.token_x : p.token_y;
      const num = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : null; };
      // what LPs keep: the pool's fees less the protocol's cut (the same as /api/discover)
      const lpFees = (f, pr) => (f != null && pr != null && pr > 0 && pr < f ? f - pr : f);
      return { pool: p.address, name: p.name, tvl: Number(p.tvl) || 0, binStep: p.pool_config?.bin_step, baseFeePct: p.pool_config?.base_fee_pct, symbol: (p.token_x?.address === find ? p.token_x : p.token_y)?.symbol || "", price,
        // pool activity for the profit estimate on /app (USD, from Meteora's data service; null when it doesn't say)
        volume24Usd: num(p.volume?.["24h"]), fees24Usd: lpFees(num(p.fees?.["24h"]), num(p.protocol_fees?.["24h"])), solUsd: num(solTok?.price),
        solWall: await solWallReady(), volShape: await volShapeReady(), calm: await calmReady(), atlas, hosted, routerPools, ...(poolNotSol ? { poolNotSol } : {}) };
    }
    // an unsigned deposit for the owner's wallet: SOL (and coin) from the owner to their own keeper wallet, nothing else
    if (u.searchParams.get("deposit")) {
      const owner = u.searchParams.get("owner"), pool = u.searchParams.get("pool");
      if (!B58.test(owner || "") || !B58.test(pool || "")) throw new HttpError(400, "bad wallet or pool");
      const rec = await store.get(key(owner, pool), { type: "json" });
      if (!rec?.keeper) throw new HttpError(404, "No keeper wallet for this pool yet.");
      // amounts are read digit by digit from the plain decimals in the URL, never through a rounded number
      const U64 = 2n ** 64n - 1n;
      const units = (name, dec, what) => {
        const v = toUnits(u.searchParams.get(name) || "0", dec);
        if (v == null) throw new HttpError(400, `${what} must be a plain number with at most ${dec} decimal places.`);
        if (v > U64) throw new HttpError(400, `That ${what} amount is too big.`);
        return v;
      };
      const lamports = units("sol", 9, "SOL"), coinQ = u.searchParams.get("coin") || "0", coin = !/^[0.]*$/.test(coinQ);
      if (!(lamports > 0n) && !coin) throw new HttpError(400, "Set an amount to send.");
      const conn = await connection(), o = new PublicKey(owner), k = new PublicKey(rec.keeper);
      const tx = new Transaction();
      if (lamports > 0n) tx.add(SystemProgram.transfer({ fromPubkey: o, toPubkey: k, lamports }));
      if (coin) {
        const mint = new PublicKey(rec.mintX === SOL ? rec.mintY : rec.mintX);
        const acc = (await conn.getParsedAccountInfo(mint)).value;
        const dec = acc?.data?.parsed?.info?.decimals;
        if (!Number.isInteger(dec)) throw new HttpError(500, "couldn't read the coin");
        const amount = units("coin", dec, "Token");
        const prog = acc.owner; // classic SPL or Token-2022: the coin's accounts live under its own token program
        const from = getAssociatedTokenAddressSync(mint, o, true, prog), to = getAssociatedTokenAddressSync(mint, k, true, prog);
        tx.add(createAssociatedTokenAccountIdempotentInstruction(o, to, k, mint, prog));
        tx.add(createTransferCheckedInstruction(from, mint, to, o, amount, dec, [], prog));
      }
      withPriority(tx, 200_000);
      const bh = await conn.getLatestBlockhash("confirmed");
      tx.recentBlockhash = bh.blockhash; tx.feePayer = o;
      return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), keeper: rec.keeper };
    }
    const owner = u.searchParams.get("owner");
    // &places=<pool>: whether this wallet could start a keeper in this pool now, asked before it signs anything
    const places = u.searchParams.get("places");
    if (places) {
      if (!B58.test(places) || (owner && !B58.test(owner))) throw new HttpError(400, "bad wallet or pool");
      const k = key(owner || "", places);
      // &grad=1: a keeper that waits for its coin's graduation takes no place, only a waiting spot
      if (u.searchParams.get("grad")) return { full: await waitFull(await others(k), owner || "") };
      return { full: await fullRefusal(k, owner || "", owner ? await strong().get(k, { type: "json" }) : null) };
    }
    if (owner) {
      if (!B58.test(owner)) throw new HttpError(400, "bad wallet");
      const { blobs } = await store.list({ prefix: `${owner}:` });
      return { keepers: (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean).map(pub), solWall: await solWallReady(), volShape: await volShapeReady(), calm: await calmReady(), grad: await gradReady(), atlas: await atlasNow() };
    }
    if (u.searchParams.get("guardian")) {
      const { blobs } = await store.list();
      // the owner's signed request rides along, so the guardian checks it itself instead of trusting this site
      return { keepers: (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean).map((r) => ({ ...pub(r), signed: r.signed || null })), caps: hostedCaps(process.env) };
    }
    throw new HttpError(400, "owner, find or guardian required");
  }
  if (req.method !== "POST") throw new HttpError(405, "GET or POST");
  const b = await req.json().catch(() => null);
  if (!b) throw new HttpError(400, "bad request");

  // ---- an update from the guardian ----
  if (b.update) {
    const up = b.update;
    if (!B58.test(up.owner || "") || !B58.test(up.pool || "") || !STATUSES.includes(up.status)) throw new HttpError(400, "bad update");
    if (!verify(guardianMessage(up), String(b.gsig || ""), GUARDIAN_PUBKEY)) throw new HttpError(401, "not signed by Morph Guardian");
    if (!(Math.abs(Date.now() - Number(up.at)) < SIGN_WINDOW_MS)) throw new HttpError(400, "stale update");
    // (read past Netlify's cache: an old copy written back would undo a withdraw asked for just now)
    const k = key(up.owner, up.pool), cur = await strong().get(k, { type: "json" });
    if (!cur) throw new HttpError(404, "no such hosted keeper");
    if (cur.keeper && up.keeper && cur.keeper !== up.keeper) throw new HttpError(409, "keeper wallet can't change");
    // each update must be newer than the last one taken, so an old signed update can't be replayed
    if (Number(up.at) <= Number(cur.guardianAt || 0)) throw new HttpError(409, "older than the last update");
    // a new keeper wallet the guardian didn't make (it reports about the old one instead): the old record comes back
    // whole and leaves `old`; the newest signed request and request stay, so an older one can't be replayed
    const prev = !cur.keeper && B58.test(up.keeper || "") && up.keeper === cur.old?.at(-1)?.keeper ? cur.old.at(-1) : null;
    const base = prev ? { ...prev, signed: cur.signed, request: cur.request, ...(cur.old.length > 1 ? { old: cur.old.slice(0, -1) } : {}) } : cur;
    // a refusal that left nothing in the old wallet (expired request, the new wallet's checks; guardian-src/hosted.mjs:
    // every refusal about something left says "Withdraw again first") keeps it "withdrawn", so the owner can just retry
    const keepWithdrawn = prev?.status === "withdrawn" && up.status === "failed" && !/Withdraw again first/.test(String(up.note || ""));
    const next = { ...base, status: keepWithdrawn ? "withdrawn" : up.status, keeper: base.keeper || (B58.test(up.keeper || "") ? up.keeper : null), subOrgId: base.subOrgId || (/^[0-9a-f-]{36}$/.test(up.subOrgId || "") ? up.subOrgId : null),
      note: String(up.note || "").slice(0, 200), guardianAt: Number(up.at), updatedAt: Date.now() };
    // a finished request is cleared
    if (["withdrawn", "running", "failed"].includes(up.status) && cur.request && Number(up.at) >= cur.request.at) next.request = null;
    await store.setJSON(k, next);
    return { ok: true };
  }

  // ---- a request from the owner ----
  const { action, owner, pool, sig } = b, at = Number(b.at);
  if (!HOSTED_ACTIONS.includes(action) || !B58.test(owner || "") || !B58.test(pool || "")) throw new HttpError(400, "bad request");
  if (!(Math.abs(Date.now() - at) < SIGN_WINDOW_MS)) throw new HttpError(400, "That request is too old. Try again.");
  // options only ride on a start (enroll / resume); a withdraw never carries any
  const { options, error } = action === "withdraw" ? { options: {}, error: null } : cleanHostedOptions(b);
  if (error) throw new HttpError(400, error);
  if (!verify(hostedMessage(action, { owner, pool, at, ...options }), String(sig || ""), owner)) throw new HttpError(401, "The signature doesn't match your wallet.");
  // the SOL-only wall switch (on or off) only once the guardian checks signatures with its line in them
  if (options.solBelow !== undefined && !(await solWallReady())) throw new HttpError(409, SOL_WALL_NOT_YET);
  if (options.volShape !== undefined && !(await volShapeReady())) throw new HttpError(409, VOL_SHAPE_NOT_YET);
  if (options.calm !== undefined && !(await calmReady())) throw new HttpError(409, CALM_NOT_YET);
  if (options.gradStart) {
    if (action !== "enroll") throw new HttpError(400, "That is chosen when the keeper wallet is made.");
    if (!(await gradReady())) throw new HttpError(409, GRAD_NOT_YET);
  }
  // Phase 8 options only once the guardian signs-checks them and its self-test for that policy passed
  const wantsSniper = options.sniper !== undefined, wantsPro = !!options.dlmmPro || !!options.dlmmProOpen || !!options.dlmmProClose;
  if (wantsSniper || wantsPro || options.routerPools) {
    const ready = await atlasNow();
    if ((wantsSniper && !ready.sniper) || (wantsPro && !ready.dlmmPro)) throw new HttpError(409, ATLAS_NOT_YET);
    if (options.routerPools && !ready.router) throw new HttpError(409, ROUTER_NOT_YET);
  }
  const k = key(owner, pool), cur = await store.get(k, { type: "json" });
  // an enroll that makes a new keeper wallet for this pool: checked against what the new wallet will run, not the old one
  const renew = action === "enroll" && renewsKeeper(cur, options), was = renew ? null : cur;
  // a start must be newer than the last request taken for this keeper: a signed request is public (the guardian list)
  // and good for 10 minutes, so without this anyone could post an older one again and undo a newer choice (e.g. turn
  // the SOL-only wall back on after its owner turned it off, or replace a withdraw with an old start). A withdraw is
  // always taken, as before: it only ever sends everything back to the owner.
  if (action !== "withdraw" && cur?.signed && at <= Number(cur.signed.at)) throw new HttpError(409, "A newer request for this keeper is already in. Nothing was changed.");
  // the SOL-only wall with what the keeper will run after this request: never on a tokens-only keeper (no SOL to build it)
  if ((options.solBelow ?? was?.settings?.solBelow) === true && (options.mix ?? was?.settings?.mix) === "token") throw new HttpError(400, SOL_WALL_NEEDS_SOL);
  // the Sniper never next to the SOL-only wall (with what the keeper will run after this request)
  if ((options.sniper ?? was?.settings?.sniper) === true && (options.solBelow ?? was?.settings?.solBelow) === true) throw new HttpError(400, SNIPER_NOT_WITH_WALL);
  if (action === "enroll" && (options.dlmmProOpen || options.dlmmProClose)) throw new HttpError(400, "Ask for a DLMM Pro open or close once your keeper wallet is made.");
  if (action === "resume") {
    if (options.routerPools) throw new HttpError(400, "The Router's pools are set when the keeper wallet is made; they can't be changed. Withdraw, then press Start with the Router ticked: you get a new keeper wallet.");
    if (options.dlmmPro) throw new HttpError(400, `The DLMM Pro pool is set when the keeper wallet is made; it can't be changed. ${PRO_NEEDS_NEW_WALLET}`);
    if (options.sniper === true && cur?.settings?.sniperWallet !== true) throw new HttpError(400, SNIPER_NEEDS_NEW_WALLET);
    if ((options.dlmmProOpen || options.dlmmProClose) && !cur?.settings?.dlmmPro) throw new HttpError(400, `This keeper wallet was made without DLMM Pro. ${PRO_NEEDS_NEW_WALLET}`);
  }
  if (options.gradGo) {
    if (action !== "resume" || cur?.settings?.gradStart !== true || !cur.keeper) throw new HttpError(400, "This keeper isn't waiting for a graduation.");
    if (!["ready", "running"].includes(cur.status)) throw new HttpError(409, "This keeper is stopped. Press Start again first.");
    const st = await coinStage(await connection(), cur.mintX).catch(() => null);
    if (!st) throw new HttpError(503, "Couldn't read the coin just now. Nothing was changed. Try again in a moment.");
    if (st.stage !== "graduated") throw new HttpError(409, "The coin hasn't graduated yet. Nothing was changed.");
  }
  const signed = { action, owner, pool, at, sig, ...options };
  // what the site shows about the chosen options (the guardian keeps its own copy from the signed request)
  const settings = Object.keys(options).length ? { ...(was?.settings || {}), ...hostedSettingsSummary(options) } : was?.settings ? { ...was.settings } : null;
  // (pressing Start counts for this run only: after a withdraw it has to be pressed again)
  if (settings?.gradGo && !options.gradGo && (action !== "resume" || cur?.status !== "ready")) delete settings.gradGo;
  // a one-off DLMM Pro request is shown with its own time (the guardian takes it once, by that time)
  if (settings && options.dlmmProOpen) { settings.dlmmProOpen = { ...options.dlmmProOpen, at }; delete settings.dlmmProClose; }
  if (settings && options.dlmmProClose) { settings.dlmmProClose = { at }; delete settings.dlmmProOpen; }
  // wall off: calm goes with it, so turning the wall on again never brings back what the owner didn't sign for
  if (settings && options.solBelow === false) delete settings.calm;
  // calm is for a keeper that starts from nothing: put on one with a shape of its own it would only be half there
  if (options.calm && (cur?.keeper || cur?.status === "creating") && !renew && cur.status !== "withdrawn" && !(cur.settings?.solBelow === true && cur.settings?.calm)) throw new HttpError(409, CALM_NEW_ONLY);
  if (action === "enroll") {
    // only a wallet that was never made can be asked for again; a keeper wallet that exists is never replaced, except
    // one stopped with everything sent back when this request asks for what it can't do (renewsKeeper)
    if (cur && !renew && (cur.status !== "failed" || cur.keeper)) return { ok: true, keeper: pub(cur) };
    // the guardian must know to archive its own record of the old wallet first (else the new one would wait forever)
    if (renew && !versionAtLeast((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version, NEW_WALLET_GUARDIAN)) throw new HttpError(409, NEW_WALLET_NOT_YET);
    // limits against floods of requests from throwaway wallets: a wallet with some SOL, and not too many waiting at once
    const conn0 = await connection();
    if ((await conn0.getBalance(new PublicKey(owner))) < 0.05e9) throw new HttpError(400, "Your wallet needs at least 0.05 SOL to make a keeper wallet.");
    {
      const recs = await others(k);
      const full = options.gradStart ? await waitFull(recs, owner) : capRefusal(recs, owner, hostedCaps(process.env));
      if (full) throw new HttpError(429, full);
      if (recs.filter((r) => r?.status === "creating" && Date.now() - Number(r.updatedAt || 0) < 30 * 60_000).length >= 20) throw new HttpError(429, "Lots of keeper wallets are being made right now. Try again in a few minutes.");
    }
    if (!HOSTED_OPEN) throw new HttpError(503, HOSTED_CLOSED);
    const { dlmm } = await loadPool(pool);
    const mintX = dlmm.tokenX.publicKey.toBase58(), mintY = dlmm.tokenY.publicKey.toBase58();
    if (mintX !== SOL && mintY !== SOL) throw new HttpError(400, "Hosted keepers run coin/SOL pools only.");
    if (mintX === SOL && !options.gradStart) throw new HttpError(400, SOL_FIRST);
    const coinTok = mintX === SOL ? dlmm.tokenY : dlmm.tokenX;
    const why = coinRefusal(coinTok.owner?.toBase58?.() || TOKEN, coinTok.mint?.tlvData);
    if (why) throw new HttpError(400, why);
    if (options.gradStart) {
      if (mintY !== SOL) throw new HttpError(400, GRAD_PAIR);
      const st = await coinStage(conn0, mintX).catch(() => null);
      if (!st) throw new HttpError(503, "Couldn't read the coin's launch curve just now. Nothing was changed. Try again in a moment.");
      if (st.why) throw new HttpError(400, st.why);
      if (st.stage !== "curve") throw new HttpError(400, "This coin has left its launch curve, so there's no graduation to wait for. Start the keeper the usual way.");
    }
    // the Sniper and DLMM Pro run only on coin (first token) / SOL (second token); the guardian checks the rest itself
    if ((options.sniper === true || options.dlmmPro) && mintY !== SOL) throw new HttpError(400, "The Sniper and DLMM Pro need a pool with the coin as its first token and SOL as its second.");
    const proNotes = [];
    if (options.dlmmPro) {
      if (options.dlmmPro === pool) throw new HttpError(400, "The DLMM Pro pool must be a DLMM Pro pool, not this pool.");
      const info = await conn0.getAccountInfo(new PublicKey(options.dlmmPro)).catch(() => null);
      if (!info || info.owner.toBase58() !== DLMM_PRO_PROGRAM) throw new HttpError(400, "That isn't a Meteora DLMM Pro pool.");
      // the keeper wallet isn't made yet, so it can't be the pool's whitelisted wallet. A pool that only isn't open yet
      // is taken with a note (the keeper's own open checks the time again, buildOpenPosition)
      const closed = await proOpenRefusal(proClient(conn0), info.data, null, proNotes).catch((e) => {
        if (e?.clock) throw new HttpError(503, "Couldn't read the network clock just now. Nothing was changed. Try again in a moment.");
        return "Couldn't read that DLMM Pro pool. Check the address and try again.";
      });
      if (closed) throw new HttpError(400, closed);
    }
    for (const rp of options.routerPools || []) {
      const no = await routerPoolRefusal(conn0, rp, { pool, mintX, mintY, binStep: dlmm.lbPair?.binStep, mainSol: solIn(dlmm) });
      if (no) throw new HttpError(400, no);
    }
    // what the new keeper wallet is made with (a retry after a failed one starts from this request alone)
    if (settings) {
      if (options.sniper === true) settings.sniperWallet = true; else { delete settings.sniperWallet; delete settings.sniper; }
      if (!options.dlmmPro) delete settings.dlmmPro;
      if (!options.routerPools) delete settings.routerPools;
      if (!options.gradStart) delete settings.gradStart;
      delete settings.dlmmProOpen; delete settings.dlmmProClose;
    }
    // the old keeper's record is never lost: kept whole in `old` (listed read-only, never run), also through a retry
    // after a failed new one. guardianAt stays, so an old guardian update can't be replayed onto the new record.
    const old = renew ? [...(cur.old || []), (({ old: _o, ...o }) => o)(cur)] : cur?.old;
    const rec = { owner, pool, mintX, mintY, status: "creating", createdAt: Date.now(), updatedAt: Date.now(), signed, request: { action, at }, settings,
      ...(old ? { old } : {}), ...(cur?.guardianAt ? { guardianAt: cur.guardianAt } : {}) };
    await store.setJSON(k, rec);
    // Never a renewal: the guardian may already be putting the old wallet's record aside for it
    if (!cur?.keeper && !cur?.old && !options.gradStart) await keepPlace(k, rec, cur);
    return { ok: true, keeper: pub(rec), ...(proNotes.length ? { note: proNotes[0] } : {}) };
  }
  if (!cur || !cur.keeper) throw new HttpError(404, "No keeper wallet for this pool yet.");
  // starting a withdrawn, empty keeper again takes a new place on the servers; any other resume keeps the one it has
  const again = action === "resume" && cur.status === "withdrawn", full = again ? await fullRefusal(k, owner, cur) : null;
  if (full) throw new HttpError(429, full);
  // a new withdraw is always taken (it replaces an older one that may have expired); the Guardian handles repeats safely
  const next = { ...cur, status: action === "withdraw" ? "withdrawing" : cur.status, signed, request: { action, at }, settings, updatedAt: Date.now() };
  await store.setJSON(k, next);
  if (again && !(await holdsFunds(cur))) await keepPlace(k, next, cur);
  return { ok: true, keeper: pub(next) };
});
export const config = { path: "/api/hosted" };
