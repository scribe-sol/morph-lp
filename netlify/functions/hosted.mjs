// Hosted keepers: the site's side. Stores requests and the guardian's updates; never touches funds or keys.
//
// GET  /api/hosted?owner=<wallet>          this wallet's hosted keepers
// GET  /api/hosted?find=<coin>             the coin's biggest Meteora coin/SOL pool (to pick a pool)
// GET  /api/hosted?guardian=1              every hosted keeper (what the guardian works from; nothing secret in it)
// POST /api/hosted { action, owner, pool, at, sig, genome?, router?, mix?, deposit?, solBelow? }   a request signed by the owner's wallet
//      genome / router (enroll and resume only): a Shape Genome to start from (Copy-Swarm id or genome file) and the
//      opt-in Multi-pool Router. mix / deposit: what goes into the pool ("sol" | "token" | "both") and what the owner
//      puts in ({ sol, coin, price, at }). solBelow: the opt-in SOL-only wall, true / false only (its settings are
//      fixed in lib/solwall.mjs). A resume on a running keeper changes its settings. All are part of the signed
//      message; the guardian checks that signature itself.
//      sniper / dlmmPro / dlmmProOpen / dlmmProClose (Phase 8, beta): the Sniper on or off, a DLMM Pro pool (enroll only:
//      it goes into the keeper wallet's Turnkey policy), and one-off DLMM Pro open / close requests. Taken only once
//      Morph Guardian's heartbeat says it runs 1.4.0 or later and reports that feature (lib/hosted.mjs atlasReady).
//      An enroll asking for the Sniper or DLMM Pro on a pool whose keeper is stopped with everything sent back makes a
//      new keeper wallet (lib/hosted.mjs renewsKeeper); the old record is kept in the new one's `old` list.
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
import { hostedMessage, guardianMessage, cleanHostedOptions, hostedSettingsSummary, HOSTED_ACTIONS, HOSTED_OPEN, SIGN_WINDOW_MS, STATUSES,
  atlasReady, ATLAS_NOT_YET, SNIPER_NEEDS_NEW_WALLET, SNIPER_NOT_WITH_WALL, PRO_NEEDS_NEW_WALLET, renewsKeeper, versionAtLeast, NEW_WALLET_GUARDIAN,
  NEW_WALLET_NOT_YET } from "../lib/hosted.mjs";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOL = "So11111111111111111111111111111111111111112";
const HOSTED_CLOSED = "Hosted keepers open soon: Morph Guardian is finishing its safety checks. The downloadable keeper works today.";
const FARMING_REFUSAL = "Pools with farming rewards aren't supported for hosted keepers yet.";
// the guardian refuses these too (guardian-src/hosted.mjs readPoolMints): checked here so nobody signs or sends for nothing
const hasFarmingRewards = (lb) => (lb?.rewardInfos || []).some((r) => { const m = r?.mint?.toBase58?.(); return !!m && m !== PublicKey.default.toBase58(); });
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };
const key = (owner, pool) => `${owner}:${pool}`;
// whether Morph Guardian (its last signed heartbeat, functions/guardian.mjs) runs a version that knows the SOL-only wall
const solWallReady = async () => guardianHasSolWall((await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null))?.version);
// which Phase 8 options (Sniper, DLMM Pro) Morph Guardian can take for hosted keepers: { sniper, dlmmPro }
const atlasNow = async () => atlasReady(await getStore({ name: "guardian" }).get("beat", { type: "json" }).catch(() => null));
const DLMM_PRO_PROGRAM = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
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
      let p = null;
      if (want && B58.test(want)) p = await (await fetch(`https://dlmm.datapi.meteora.ag/pools/${want}`)).json().catch(() => null);
      if (!isPair(p)) {
        const j = await (await fetch(`https://dlmm.datapi.meteora.ag/pools?query=${find}&sort_by=tvl:desc&page_size=10`)).json().catch(() => null);
        p = (j?.data || []).find(isPair);
      }
      if (!p) throw new HttpError(404, "No Meteora coin/SOL pool for this coin yet. Create one in the app first.");
      // today's price in SOL per coin, read from the pool itself (for the deposit the owner signs); left out if unreadable.
      // Also whether a hosted keeper can run this pool at all (the same checks enroll and the guardian make), so the
      // page can say so before anything is signed.
      let price = null, hosted = { ok: HOSTED_OPEN, why: HOSTED_OPEN ? null : HOSTED_CLOSED };
      try {
        const { dlmm } = await loadPool(p.address);
        const ppt = Number((await dlmm.getActiveBin()).pricePerToken); // Y per X
        if (ppt > 0) price = dlmm.tokenX.publicKey.toBase58() === find ? ppt : 1 / ppt;
        if (hosted.ok) {
          const coinTok = dlmm.tokenX.publicKey.toBase58() === SOL ? dlmm.tokenY : dlmm.tokenX;
          const why = hasFarmingRewards(dlmm.lbPair) ? FARMING_REFUSAL : coinRefusal(coinTok.owner?.toBase58?.() || TOKEN, coinTok.mint?.tlvData);
          if (why) hosted = { ok: false, why };
        }
      } catch {}
      const solTok = p.token_x?.address === SOL ? p.token_x : p.token_y;
      const num = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : null; };
      // what LPs keep: the pool's fees less the protocol's cut (the same as /api/discover)
      const lpFees = (f, pr) => (f != null && pr != null && pr > 0 && pr < f ? f - pr : f);
      return { pool: p.address, name: p.name, tvl: Number(p.tvl) || 0, binStep: p.pool_config?.bin_step, baseFeePct: p.pool_config?.base_fee_pct, symbol: (p.token_x?.address === find ? p.token_x : p.token_y)?.symbol || "", price,
        // pool activity for the profit estimate on /app (USD, from Meteora's data service; null when it doesn't say)
        volume24Usd: num(p.volume?.["24h"]), fees24Usd: lpFees(num(p.fees?.["24h"]), num(p.protocol_fees?.["24h"])), solUsd: num(solTok?.price),
        solWall: await solWallReady(), atlas: await atlasNow(), hosted };
    }
    // an unsigned deposit for the owner's wallet: SOL (and coin) from the owner to their own keeper wallet, nothing else
    if (u.searchParams.get("deposit")) {
      const owner = u.searchParams.get("owner"), pool = u.searchParams.get("pool");
      if (!B58.test(owner || "") || !B58.test(pool || "")) throw new HttpError(400, "bad wallet or pool");
      const rec = await store.get(key(owner, pool), { type: "json" });
      if (!rec?.keeper) throw new HttpError(404, "No keeper wallet for this pool yet.");
      const sol = Math.max(0, Number(u.searchParams.get("sol")) || 0), coin = Math.max(0, Number(u.searchParams.get("coin")) || 0);
      if (!(sol > 0) && !(coin > 0)) throw new HttpError(400, "Set an amount to send.");
      const conn = await connection(), o = new PublicKey(owner), k = new PublicKey(rec.keeper);
      const tx = new Transaction();
      if (sol > 0) tx.add(SystemProgram.transfer({ fromPubkey: o, toPubkey: k, lamports: BigInt(Math.round(sol * 1e9)) }));
      if (coin > 0) {
        const mint = new PublicKey(rec.mintX === SOL ? rec.mintY : rec.mintX);
        const acc = (await conn.getParsedAccountInfo(mint)).value;
        const dec = acc?.data?.parsed?.info?.decimals;
        if (!Number.isInteger(dec)) throw new HttpError(500, "couldn't read the coin");
        const prog = acc.owner; // classic SPL or Token-2022: the coin's accounts live under its own token program
        const from = getAssociatedTokenAddressSync(mint, o, true, prog), to = getAssociatedTokenAddressSync(mint, k, true, prog);
        tx.add(createAssociatedTokenAccountIdempotentInstruction(o, to, k, mint, prog));
        tx.add(createTransferCheckedInstruction(from, mint, to, o, BigInt(Math.round(coin * 10 ** dec)), dec, [], prog));
      }
      withPriority(tx, 200_000);
      const bh = await conn.getLatestBlockhash("confirmed");
      tx.recentBlockhash = bh.blockhash; tx.feePayer = o;
      return { tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), keeper: rec.keeper };
    }
    const owner = u.searchParams.get("owner");
    if (owner) {
      if (!B58.test(owner)) throw new HttpError(400, "bad wallet");
      const { blobs } = await store.list({ prefix: `${owner}:` });
      return { keepers: (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean).map(pub), solWall: await solWallReady(), atlas: await atlasNow() };
    }
    if (u.searchParams.get("guardian")) {
      const { blobs } = await store.list();
      // the owner's signed request rides along, so the guardian checks it itself instead of trusting this site
      return { keepers: (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean).map((r) => ({ ...pub(r), signed: r.signed || null })) };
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
    const k = key(up.owner, up.pool), cur = await store.get(k, { type: "json" });
    if (!cur) throw new HttpError(404, "no such hosted keeper");
    if (cur.keeper && up.keeper && cur.keeper !== up.keeper) throw new HttpError(409, "keeper wallet can't change");
    // each update must be newer than the last one taken, so an old signed update can't be replayed
    if (Number(up.at) <= Number(cur.guardianAt || 0)) throw new HttpError(409, "older than the last update");
    // a new keeper wallet the guardian didn't make (it reports about the old one instead): the old record comes back
    // whole and leaves `old`; the newest signed request and request stay, so an older one can't be replayed
    const prev = !cur.keeper && B58.test(up.keeper || "") && up.keeper === cur.old?.at(-1)?.keeper ? cur.old.at(-1) : null;
    const base = prev ? { ...prev, signed: cur.signed, request: cur.request, ...(cur.old.length > 1 ? { old: cur.old.slice(0, -1) } : {}) } : cur;
    const next = { ...base, status: up.status, keeper: base.keeper || (B58.test(up.keeper || "") ? up.keeper : null), subOrgId: base.subOrgId || (/^[0-9a-f-]{36}$/.test(up.subOrgId || "") ? up.subOrgId : null),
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
  // Phase 8 options only once the guardian signs-checks them and its self-test for that policy passed
  const wantsSniper = options.sniper !== undefined, wantsPro = !!options.dlmmPro || !!options.dlmmProOpen || !!options.dlmmProClose;
  if (wantsSniper || wantsPro) {
    const ready = await atlasNow();
    if ((wantsSniper && !ready.sniper) || (wantsPro && !ready.dlmmPro)) throw new HttpError(409, ATLAS_NOT_YET);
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
    if (options.dlmmPro) throw new HttpError(400, `The DLMM Pro pool is set when the keeper wallet is made; it can't be changed. ${PRO_NEEDS_NEW_WALLET}`);
    if (options.sniper === true && cur?.settings?.sniperWallet !== true) throw new HttpError(400, SNIPER_NEEDS_NEW_WALLET);
    if ((options.dlmmProOpen || options.dlmmProClose) && !cur?.settings?.dlmmPro) throw new HttpError(400, `This keeper wallet was made without DLMM Pro. ${PRO_NEEDS_NEW_WALLET}`);
  }
  const signed = { action, owner, pool, at, sig, ...options };
  // what the site shows about the chosen options (the guardian keeps its own copy from the signed request)
  const settings = Object.keys(options).length ? { ...(was?.settings || {}), ...hostedSettingsSummary(options) } : was?.settings || null;
  // a one-off DLMM Pro request is shown with its own time (the guardian takes it once, by that time)
  if (settings && options.dlmmProOpen) { settings.dlmmProOpen = { ...options.dlmmProOpen, at }; delete settings.dlmmProClose; }
  if (settings && options.dlmmProClose) { settings.dlmmProClose = { at }; delete settings.dlmmProOpen; }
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
      const { blobs } = await store.list();
      const recs = await Promise.all(blobs.map((x) => store.get(x.key, { type: "json" })));
      if (recs.filter((r) => r?.status === "creating" && Date.now() - Number(r.updatedAt || 0) < 30 * 60_000).length >= 20) throw new HttpError(429, "Lots of keeper wallets are being made right now. Try again in a few minutes.");
    }
    if (!HOSTED_OPEN) throw new HttpError(503, HOSTED_CLOSED);
    const { dlmm } = await loadPool(pool);
    const mintX = dlmm.tokenX.publicKey.toBase58(), mintY = dlmm.tokenY.publicKey.toBase58();
    if (mintX !== SOL && mintY !== SOL) throw new HttpError(400, "Hosted keepers run coin/SOL pools only.");
    const coinTok = mintX === SOL ? dlmm.tokenY : dlmm.tokenX;
    const why = coinRefusal(coinTok.owner?.toBase58?.() || TOKEN, coinTok.mint?.tlvData);
    if (why) throw new HttpError(400, why);
    // the Sniper and DLMM Pro run only on coin (first token) / SOL (second token); the guardian checks the rest itself
    if ((options.sniper === true || options.dlmmPro) && mintY !== SOL) throw new HttpError(400, "The Sniper and DLMM Pro need a pool with the coin as its first token and SOL as its second.");
    if (options.dlmmPro) {
      if (options.dlmmPro === pool) throw new HttpError(400, "The DLMM Pro pool must be a DLMM Pro pool, not this pool.");
      const info = await conn0.getAccountInfo(new PublicKey(options.dlmmPro)).catch(() => null);
      if (!info || info.owner.toBase58() !== DLMM_PRO_PROGRAM) throw new HttpError(400, "That isn't a Meteora DLMM Pro pool.");
      // the keeper wallet isn't made yet, so it can't be the pool's whitelisted wallet
      const closed = await proOpenRefusal(proClient(conn0), info.data).catch(() => "Couldn't read that DLMM Pro pool. Check the address and try again.");
      if (closed) throw new HttpError(400, closed);
    }
    // what the new keeper wallet is made with (a retry after a failed one starts from this request alone)
    if (settings) {
      if (options.sniper === true) settings.sniperWallet = true; else { delete settings.sniperWallet; delete settings.sniper; }
      if (!options.dlmmPro) delete settings.dlmmPro;
      delete settings.dlmmProOpen; delete settings.dlmmProClose;
    }
    // the old keeper's record is never lost: kept whole in `old` (listed read-only, never run), also through a retry
    // after a failed new one. guardianAt stays, so an old guardian update can't be replayed onto the new record.
    const old = renew ? [...(cur.old || []), (({ old: _o, ...o }) => o)(cur)] : cur?.old;
    const rec = { owner, pool, mintX, mintY, status: "creating", createdAt: Date.now(), updatedAt: Date.now(), signed, request: { action, at }, settings,
      ...(old ? { old } : {}), ...(cur?.guardianAt ? { guardianAt: cur.guardianAt } : {}) };
    await store.setJSON(k, rec);
    return { ok: true, keeper: pub(rec) };
  }
  if (!cur || !cur.keeper) throw new HttpError(404, "No keeper wallet for this pool yet.");
  // a new withdraw is always taken (it replaces an older one that may have expired); the Guardian handles repeats safely
  const next = { ...cur, status: action === "withdraw" ? "withdrawing" : cur.status, signed, request: { action, at }, settings, updatedAt: Date.now() };
  await store.setJSON(k, next);
  return { ok: true, keeper: pub(next) };
});
export const config = { path: "/api/hosted" };
