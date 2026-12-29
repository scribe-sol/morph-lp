// One Deposit on Morph Guardian (roadmap phase 21): makes the owner's keeper wallet (a Turnkey policy with a basket of pools,
// guardian-src/policy.mjs), keeps up to three calm walls of SOL for it, and sends everything home when they ask. The rule is
// netlify/lib/onedeposit.mjs nextStep(); this file reads the chain, checks, and sends. It runs inside the Guardian process:
// one loop, wallets one after another, one step at a time, a time limit on every read.
//
// What keeps the money safe:
//  - the site is never trusted: the owner's signature, every pool and every transaction are checked here, and Turnkey's policy
//    has the last word. A bad or old ranking opens nothing.
//  - what is open is read from the chain at every look. The state file holds when and how much (losing it costs a day's wait) and
//    every position's address, saved before its open is sent: a node that leaves one out of its list stops everything for that
//    look. A crash at any point leaves a wall, a part of one (taken back at the next look) or plain SOL: never two walls.
//  - after a send that couldn't be confirmed, or a restart, nothing is sent for that wallet until it can't land any more.
//  - a withdraw comes first, works with everything else off, and is tried until it's done; one stuck pool never holds the rest. Done
//    is only what several reads some seconds apart agree on, the known positions read one by one: the last SOL goes home after that.
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, unpackMint } from "@solana/spl-token";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { BIG } from "../netlify/lib/bigcoins.mjs";
import { cleanPools, nextStep, oneMessage, oneUpdateMessage, wallLegs, wanted, DAY_MS, KEEP_SOL, MAX_SOL, MIN_SLOT, MIN_SOL, RANK_FRESH_MS, SIGN_WINDOW_MS, SLOTS, UP_BINS, WEEK_MS } from "../netlify/lib/onedeposit.mjs";
import { buildDeposit } from "../netlify/lib/deposit.mjs";
import { buildManage } from "../netlify/lib/manage.mjs";
import { routerPoolClosed } from "../netlify/lib/hosted.mjs";
import { coinRefusal } from "../netlify/lib/token22.mjs";
import { checkTx, DLMM_ALLOWED } from "../keeper-src/txguard.mjs";
import { SOL_MINT, P } from "./policy.mjs";
import { client, hex } from "./tk-sign.mjs";
import { createKeeperWallet, loadTurnkeyKey, mapUsers, signTx, tkKeyFile, verifyKeeperWallet } from "./turnkey.mjs";
import { onePassed } from "./selftest.mjs";
import { hostedEnabled, sendSolHome } from "./hosted.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg, { createProgram, decodeAccount, wrapPosition, IDL } = dlmmPkg;
const LB = new PublicKey(P.DLMM), POS_DISC = bs58.encode(Uint8Array.from(IDL.accounts.find((a) => a.name === "PositionV2").discriminator));
export const LEGS = 3; // positions a whole wall has (wallLegs)
/** Set aside for each wall not open yet: three positions' rent (0.0574 SOL each, comes back when they close) and the coin's and the
 * wrapped-SOL token account (0.002 each). KEEP_SOL stays on top, so closing everything can always be paid for. */
export const WALL_RENT = 0.18;
export const LOOK_MS = 5 * 60_000, SETTLE_MS = 90_000, TRIES = 3; // tries: opens, and failed closes, a day in one pool
export const OFF_PCT = 2, STEADY = Object.freeze({ keepMs: 10 * 60_000, readings: 4, spanMs: 150_000, freshMs: 90_000 });
/** A position noted less than this ago and not found: it may still land, or the node is behind. */
export const RECENT_MS = 4 * 60_000, LATE_MS = 30 * 60_000; // (late: how long a wallet that went home is watched for SOL)
/** Clean reads in a row before a withdraw is done: [how many, ms apart]; more of them when the state file with the addresses is gone. */
export const DONE = Object.freeze([4, 5000]), DONE_BLIND = Object.freeze([10, 10_000]);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nameOf = (mint) => BIG.find((c) => c.mint === mint)?.symbol ?? "?", short = (a) => `${String(a).slice(0, 4)}…`, r6 = (x) => Math.round(x * 1e6) / 1e6;
const verify = (msg, sig, pub) => { try { return ed25519.verify(bs58.decode(sig), new TextEncoder().encode(msg), bs58.decode(pub)); } catch { return false; } };
const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} took too long`)), ms); })]).finally(() => clearTimeout(t)); };
const getJson = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`${new URL(url).pathname} ${r.status}`); return r.json(); };
// notes are public on the site: short, no links or long ids from error messages
const clean = (s) => String(s || "").replace(/https?:\/\/\S+/g, "[link]").replace(/[0-9a-f-]{32,}/gi, "[id]").slice(0, 200);

/** One Deposit may make wallets and open walls: hosted keepers are on and the One Deposit self-test passed for today's policy. */
export const oneReady = (dir, cfg) => hostedEnabled(dir, cfg) && onePassed(dir);

/** SOL that may go into walls: what is left after KEEP_SOL and the rent of the walls still to come. */
export const freeSol = (sol, walls) => Math.max(0, sol - KEEP_SOL - WALL_RENT * Math.max(0, SLOTS - walls));

/** Why this pool (its decoded account) can't hold a wall of this coin, or null. slot: () → the current slot. */
export async function poolWhy(lb, mint, slot) {
  if (!BIG.some((c) => c.mint === mint)) return "isn't one of the big coins";
  if (lb.tokenXMint.toBase58() !== mint || lb.tokenYMint.toBase58() !== SOL_MINT) return "isn't that coin against SOL";
  // (farming rewards need an instruction the policy doesn't allow, and could keep a position from closing)
  if ((lb.rewardInfos || []).some((r) => r?.mint && !r.mint.equals(PublicKey.default))) return "has farming rewards";
  return routerPoolClosed(lb, slot);
}

const dlmmIxs = (tx) => tx.instructions.filter((i) => i.programId.equals(LB)).map((i) => ({ i, name: DLMM_ALLOWED[Buffer.from(i.data).subarray(0, 8).toString("hex")]?.name ?? "?" }));
/** Why an open isn't exactly one new position of this wallet's with this much SOL and no coin, or null. Bin arrays (0.07 SOL of
 * rent each that never comes back) aren't paid for: a big coin's pool has them wherever it traded. */
export function openWhy(tx, { keeper, pool, position, lamports }) {
  const bad = checkTx(tx, { me: keeper, pools: [pool] }); if (bad) return bad;
  const ix = dlmmIxs(tx), names = ix.map((x) => x.name).join(",");
  if (names.includes("initialize_bin_array")) return "the pool has no room there yet";
  if (names !== "initialize_position,add_liquidity_by_strategy2") return `unexpected instructions (${names})`;
  if (ix[0].i.keys[1]?.pubkey.toBase58() !== position || ix[1].i.keys[0]?.pubkey.toBase58() !== position) return "another position";
  const d = Buffer.from(ix[1].i.data); if (d.readBigUInt64LE(8) !== 0n || d.readBigUInt64LE(16) > BigInt(lamports)) return "another amount";
  const paid = tx.instructions.filter((i) => i.programId.equals(SystemProgram.programId)).reduce((t, i) => t + Buffer.from(i.data).readBigUInt64LE(4), 0n);
  return paid > BigInt(lamports) ? "more SOL than asked" : null;
}
/** A close without farming rewards: a pool's maker can add them later, and the policy would then refuse the whole close. The money
 * comes out all the same (Meteora leaves the emptied position open then). Leaves only token accounts of the pool's own two mints. */
export function plainClose(tx, mint) {
  const rewards = new Set(dlmmIxs(tx).filter((x) => /^claim_reward/.test(x.name)).map((x) => x.i));
  if (rewards.size) tx.instructions = tx.instructions.filter((i) => !rewards.has(i) && !(i.programId.toBase58() === P.ATA && ![mint, SOL_MINT].includes(i.keys[3].pubkey.toBase58())));
  return tx;
}

/** Everything that touches Solana and Turnkey, behind plain calls (the tests bring their own). rec: { keeper, owner, subOrgId, basket }. */
export function chainOf({ cfg, tk, say, conn = null, sign = signTx, wait = sleep, load = null }) {
  // its own connection: every read gives up after 20 s, so nothing here can hang on a slow node
  conn ||= new Connection(cfg.rpc, { commitment: "confirmed", fetch: (u, i) => globalThis.fetch(u, { ...i, signal: AbortSignal.timeout(20_000) }) });
  const program = createProgram(conn), pools = new Map(), sent = new Map(), ours = new Set(), pk = (s) => new PublicKey(s), slot = () => conn.getSlot("confirmed");
  const ata = (mint, who, prog) => getAssociatedTokenAddressSync(pk(mint), pk(who), true, pk(prog)), entry = (rec, pool) => rec.basket.find((b) => b.pool === pool);
  const coinsIn = (rec) => [...new Map(rec.basket.map((b) => [b.mint, b])).values()];
  load ||= async (pool) => { const d = pools.get(pool); if (d) { await d.refetchStates(); return d; } const n = await DLMM.create(conn, pk(pool)); pools.set(pool, n); return n; };
  const accounts = async (keys) => { const out = []; for (let i = 0; i < keys.length; i += 100) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + 100).map(pk), "confirmed"))); return out; };

  // Each transaction gets its own fresh blockhash right before signing, and only counts once it landed without an error. sent
  // stays set when that isn't known: the wallet then waits SETTLE_MS (longer than a blockhash lives) before anything else.
  async function send(rec, tx, key = null) {
    const bh = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = bh.blockhash; tx.lastValidBlockHeight = bh.lastValidBlockHeight; tx.feePayer = pk(rec.keeper);
    if (key) tx.partialSign(key);
    const raw = await within(sign({ key: tk, subOrgId: rec.subOrgId, keeper: rec.keeper, tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }) }), 40_000, "signing");
    const t0 = Date.now(); sent.set(rec.keeper, t0);
    const sig = await conn.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 5 });
    if (dlmmIxs(tx).length) ours.add(sig); // (deposits() needn't read those)
    while (Date.now() - t0 < SETTLE_MS) {
      await wait(1500);
      const s = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value?.[0];
      if (s?.err) { sent.delete(rec.keeper); throw new Error(`transaction ${sig} failed on-chain`); }
      if (["confirmed", "finalized"].includes(s?.confirmationStatus)) { sent.delete(rec.keeper); return sig; }
    }
    throw new Error(`couldn't confirm ${sig}`);
  }
  // one position, read by its own address (no list needed). solOnly: not when it holds any coin by now
  const closeTxs = async (rec, pool, id, { solOnly = false } = {}) => {
    const { mint } = entry(rec, pool), dlmm = await load(pool); if (!(await accounts([id]))[0]) return []; // (gone already)
    const p = await dlmm.getPosition(pk(id)); if (solOnly && Number(p.positionData.totalXAmount) > 0) throw Object.assign(new Error("the price came back into the wall"), { fell: true });
    const one = Object.create(dlmm, { getPositionsByUserAndLbPair: { value: async () => ({ userPositions: [p] }) } }), { txs } = await buildManage({ conn, dlmm: one, owner: pk(rec.keeper), action: "close" });
    for (const tx of txs) { const bad = checkTx(plainClose(tx, mint), { me: rec.keeper, pools: [pool] }); if (bad) throw new Error(`refusing to sign a close (${bad})`); }
    return txs;
  };
  const posOf = (pubkey, account) => {
    const w = wrapPosition(program, pubkey, account);
    return { w, id: pubkey.toBase58(), pool: w.lbPair().toBase58(), hi: w.upperBinId().toNumber(), rent: account.lamports, empty: w.liquidityShares().every((s) => s.isZero()) && w.feeInfos().every((f) => f.feeXPending.isZero() && f.feeYPending.isZero()) };
  };
  return {
    send, closeTxs, lastSent: (keeper) => sent.get(keeper) || 0,
    /** The signed list as the policy takes it: [{ pool, mint, program, decimals }], every pool and coin read here. Throws with a plain reason. */
    async basket(list, { check = true } = {}) {
      const infos = await accounts([...list.map((x) => x.pool), ...list.map((x) => x.mint)]), out = [];
      for (const [i, { pool, mint }] of list.entries()) {
        const lp = infos[i], m = infos[list.length + i], sym = nameOf(mint), name = `the ${sym} pool ${short(pool)}`;
        if (!m) throw new Error(`couldn't read ${sym}`);
        const info = unpackMint(pk(mint), m, m.owner), why = coinRefusal(m.owner.toBase58(), info.tlvData);
        if (check) {
          if (why) throw new Error(`${name}: ${why}`);
          if (!lp || !lp.owner.equals(LB)) throw new Error(`${name} isn't a Meteora DLMM pool`);
          const bad = await poolWhy(decodeAccount(program, "lbPair", lp.data), mint, slot); if (bad) throw new Error(`${name} ${bad}`);
        }
        out.push({ pool, mint, program: m.owner.toBase58(), decimals: info.decimals });
      }
      return out;
    },
    /** Pool → its active bin and bin step now. */
    async bins(list) {
      const out = new Map(); (await accounts(list)).forEach((a, i) => { if (a?.owner.equals(LB)) try { const lb = decodeAccount(program, "lbPair", a.data); out.set(list[i], { bin: lb.activeId, binStep: lb.binStep }); } catch { /* not readable: no price */ } });
      return out;
    },
    lamports: (keeper) => conn.getBalance(pk(keeper), "confirmed"),
    /** This wallet's positions in its pools: [{ id, pool, hi (top bin), rent (lamports), empty }]. One it can't have opened itself (an operator, another
     * fee owner or a lock is set) is left out: the keeper never makes those, and nobody may hold a wallet up with one. */
    async positions(rec) {
      const accts = await conn.getProgramAccounts(LB, { commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: POS_DISC } }, { memcmp: { offset: 40, bytes: rec.keeper } }] }), none = PublicKey.default;
      return accts.map(({ pubkey, account }) => posOf(pubkey, account)).filter(({ w, pool }) => w.owner().toBase58() === rec.keeper && entry(rec, pool) && w.operator().equals(none) && w.feeOwner().equals(none) && w.lockReleasePoint().isZero()).map(({ w: _w, ...p }) => p);
    },
    /** Which of these positions still exist, each read by its own address: the same as positions(). */
    async live(ids) { return (await accounts(ids)).map((a, i) => (a?.owner.equals(LB) ? posOf(pk(ids[i]), a) : null)).filter(Boolean).map(({ w: _w, ...p }) => p); },
    /** What these positions of one pool hold: { bin, binStep, lo, hi, x, y, fx, fy } (coins and SOL; f: fees not collected yet). */
    async wall(rec, pool, ids) {
      const { decimals } = entry(rec, pool), dlmm = await load(pool), r = await dlmm.getPositionsByUserAndLbPair(pk(rec.keeper)), mine = r.userPositions.filter((p) => ids.includes(p.publicKey.toBase58())).map((p) => p.positionData);
      if (mine.length !== ids.length || mine.some((d) => !d)) throw new Error("the walls changed while they were read");
      const sum = (k, d) => mine.reduce((t, x) => t + Number(x[k].toString()), 0) / 10 ** d;
      return { bin: r.activeBin.binId, binStep: dlmm.lbPair.binStep, lo: Math.min(...mine.map((d) => d.lowerBinId)), hi: Math.max(...mine.map((d) => d.upperBinId)), x: sum("totalXAmount", decimals), y: sum("totalYAmount", 9), fx: sum("feeX", decimals), fy: sum("feeY", 9) };
    },
    /** Coins lying in the keeper wallet (fees of closed walls): [{ mint, amount, raw }]. */
    async coins(rec) {
      const list = coinsIn(rec), infos = await accounts(list.map((b) => ata(b.mint, rec.keeper, b.program).toBase58()));
      return list.map((b, i) => ({ mint: b.mint, raw: infos[i] ? infos[i].data.readBigUInt64LE(64) : 0n })).filter((c) => c.raw > 0n).map((c) => ({ ...c, amount: Number(c.raw) / 10 ** list.find((b) => b.mint === c.mint).decimals }));
    },
    /** Whether a wrapped-SOL account is there (its SOL only comes loose when it closes). */
    wrapped: async (rec) => !!(await accounts([ata(SOL_MINT, rec.keeper, P.TOKEN).toBase58()]))[0],
    /** A wall's opens, built and checked, nothing sent: { bin (the active bin they were built around), txs: [{ tx, key, id (the position) }] }. */
    async openTxs(rec, pool, legs) {
      const { mint } = entry(rec, pool), dlmm = await load(pool), why = await poolWhy(dlmm.lbPair, mint, slot); if (why) throw new Error(`the ${nameOf(mint)} pool ${why}`);
      const keys = legs.map(() => Keypair.generate()), b = await buildDeposit({ conn, dlmm, user: pk(rec.keeper), legs, slippage: 1, keys: keys.map((k) => k.publicKey) });
      if (b.txs.length !== legs.length) throw new Error("the wall came out incomplete");
      b.txs.forEach((tx, i) => { const bad = openWhy(tx, { keeper: rec.keeper, pool, position: keys[i].publicKey.toBase58(), lamports: Math.round(legs[i].amountY * 1e9) }); if (bad) throw new Error(`refusing to sign an open (${bad})`); });
      return { bin: b.activeBinId, txs: b.txs.map((tx, i) => ({ tx, key: keys[i], id: keys[i].publicKey.toBase58() })) };
    },
    /** One coin, all of it, to the owner, and its token account closed. */
    async coinHome(rec, mint) {
      const { program: prog, decimals } = rec.basket.find((b) => b.mint === mint), from = ata(mint, rec.keeper, prog), to = ata(mint, rec.owner, prog), [a] = await accounts([from.toBase58()]);
      if (!a) return null;
      const raw = a.data.readBigUInt64LE(64), K = pk(rec.keeper), tx = new Transaction();
      if (raw > 0n) tx.add(createAssociatedTokenAccountIdempotentInstruction(K, to, pk(rec.owner), pk(mint), pk(prog)), createTransferCheckedInstruction(from, pk(mint), to, K, raw, decimals, [], pk(prog)));
      return send(rec, tx.add(createCloseAccountInstruction(from, K, K, [], pk(prog))));
    },
    async unwrap(rec) {
      const w = ata(SOL_MINT, rec.keeper, P.TOKEN), K = pk(rec.keeper);
      return (await accounts([w.toBase58()]))[0] ? send(rec, new Transaction().add(createCloseAccountInstruction(w, K, K))) : null;
    },
    someSolHome: (rec, lamports) => send(rec, new Transaction().add(SystemProgram.transfer({ fromPubkey: pk(rec.keeper), toPubkey: pk(rec.owner), lamports }))),
    solHome: (rec) => sendSolHome({ conn, keeper: pk(rec.keeper), owner: pk(rec.owner), send: (tx) => send(rec, tx), log: say, wait }),
    /** SOL sent to the keeper wallet since `cursor` (a signature), at most 10 transactions a call: { sol, cursor }. SOL sent home starts the count again. */
    async deposits(keeper, cursor, from = 0) {
      const all = await conn.getSignaturesForAddress(pk(keeper), { limit: 1000, ...(cursor ? { until: cursor } : {}) }, "confirmed"); let sol = from, read = 0;
      for (const s of all.reverse()) {
        if (!s.err && !ours.has(s.signature)) {
          if (++read > 10) break;
          const t = await conn.getParsedTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }); if (!t) break;
          for (const i of [...t.transaction.message.instructions, ...(t.meta?.innerInstructions || []).flatMap((x) => x.instructions)]) {
            const p = i.program === "system" && i.parsed?.type === "transfer" ? i.parsed.info : null; if (!p) continue;
            if (p.destination === keeper && p.source !== keeper) sol += p.lamports / 1e9; else if (p.source === keeper && !t.transaction.message.instructions.some((x) => x.programId?.equals?.(LB))) sol = 0;
          }
        }
        cursor = s.signature;
      }
      return { sol, cursor };
    },
    /** SOL per coin outside Meteora (Jupiter, as the keeper's own outside check): Map mint → price. */
    async market(mints) {
      const j = await getJson(`https://lite-api.jup.ag/price/v3?ids=${[...mints, SOL_MINT].join(",")}`), usd = (m) => Number(j?.[m]?.usdPrice), sol = usd(SOL_MINT);
      return new Map(mints.map((m) => [m, usd(m) / sol]).filter(([, p]) => p > 0 && Number.isFinite(p)));
    },
    make: (o) => createKeeperWallet({ key: tk, orgId: cfg.turnkeyOrgId, ...o }),
    /** The Turnkey ids that hold this keeper wallet's address (one). */
    async subOrgs(keeper) { return (await within(client(tk).getSubOrgIds({ organizationId: cfg.turnkeyOrgId, filterType: "WALLET_ACCOUNT_ADDRESS", filterValue: keeper }), 40_000, "Turnkey")).organizationIds || []; },
    /** A wallet this server lost its record of, read back from Turnkey: only when it is exactly the One Deposit wallet of this owner and these pools. */
    async adopt({ owner, keeper, subOrgId, basket }) {
      const who = await within(mapUsers(client(tk), subOrgId, hex(bs58.decode(owner)), tk.publicKey), 40_000, "Turnkey");
      await within(verifyKeeperWallet({ key: tk, subOrgId, keeper, ...who, owner, basket }), 40_000, "Turnkey");
      return { subOrgId, keeper, ...who };
    },
  };
}

/** Starts the loop. chain / api / now / wait / loop: the tests bring their own. */
export function startOne({ dir, cfg, me, say, chain = null, api = null, ready = () => oneReady(dir, cfg), now = Date.now, wait = sleep, loop = true }) {
  chain ||= chainOf({ cfg, tk: loadTurnkeyKey(tkKeyFile(dir)), say });
  api ||= {
    list: async () => (await getJson(`${cfg.site}/api/onedeposit?guardian=1`)).keepers, coins: async () => (await getJson(`${cfg.site}/api/bigcoins`)).coins,
    async post(body) { const r = await fetch(`${cfg.site}/api/onedeposit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status); },
  };
  const HDIR = join(dir, "hosted", "one"); mkdirSync(HDIR, { recursive: true, mode: 0o700 });
  const put = (f, x) => { writeFileSync(`${f}.new`, JSON.stringify(x, null, 2), { mode: 0o600 }); renameSync(`${f}.new`, f); }, get = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
  const recFile = (owner) => join(HDIR, `${owner}.json`), loadRec = (owner) => get(recFile(owner)), saveRec = (r) => { put(recFile(r.owner), r); return r; };
  const recs = () => readdirSync(HDIR).filter((f) => /^[1-9A-HJ-NP-Za-km-z]{32,44}\.json$/.test(f)).map((f) => get(join(HDIR, f))).filter((r) => r?.keeper);
  const stFile = (rec) => join(HDIR, rec.keeper, "state.json"), saveState = (rec, st) => { mkdirSync(join(HDIR, rec.keeper), { recursive: true, mode: 0o700 }); put(stFile(rec), st); };
  const loadState = (rec) => ({ putIn: null, cursor: null, pickedAt: 0, pickFrom: 0, left: 0, ids: {}, walls: {}, tries: {}, moves: [], ...(get(stFile(rec)) || { blind: true }) }); // (blind: the file was lost or can't be read, so the positions' addresses may be missing; kept until everything is home)
  const journal = (x) => appendFileSync(join(HDIR, "journal.jsonl"), JSON.stringify({ ...x, at: now() }) + "\n", { mode: 0o600 });
  // (a restart counts as a send: whatever the process before it sent has to land or expire first)
  const born = now(), settling = (rec) => now() - Math.max(born, chain.lastSent(rec.keeper)) < SETTLE_MS;
  const lookedAt = new Map(), retryAt = new Map(), madeAt = new Map(), samples = new Map();
  let lastAt = 0, market = { at: 0, map: new Map() }, listErr = "", sampledAt = 0;

  async function report(rec, status, note = "", view = null) {
    lastAt = Math.max(now(), lastAt + 1); // strictly increasing, the site refuses older updates
    const up = { owner: rec.owner, status, keeper: rec.keeper || "", subOrgId: rec.subOrgId || "", note: clean(note), view, at: lastAt };
    const gsig = bs58.encode(ed25519.sign(new TextEncoder().encode(oneUpdateMessage(up)), me.secretKey.slice(0, 32)));
    await api.post({ update: up, gsig }).catch((e) => say(`one: couldn't post the update for ${short(rec.owner)} (${clean(e.message)})`));
  }

  // The owner's request, checked here: signed by their wallet, for this, and each signature is acted on once (rec.done), never by whose
  // clock was ahead. A start is good for 30 minutes. So is a withdraw, whatever was handled before it; one that is newer than the last
  // request handled (give or take the 10 minutes a clock may be off) has no end: this server may have been away. An older one, sent
  // again later by someone, is not acted on; inside the 30 minutes it is: a withdraw only ever sends the money home, so that is the safe side.
  function signedAt(k, action) {
    const s = k.signed; if (!s || s.action !== action || s.owner !== k.owner) return 0;
    const at = Number(s.at), pools = action === "start" ? cleanPools(s.pools) : null;
    if (!(at > 0) || at > now() + SIGN_WINDOW_MS || (action === "start" && (!pools || now() - at > SIGN_WINDOW_MS * 3))) return 0;
    return verify(oneMessage(action, { owner: s.owner, at: s.at, pools }), s.sig, s.owner) ? at : 0;
  }
  const isDone = (rec, k) => (rec?.done || []).includes(k.signed.sig), took = (rec, k, at) => ({ handled: Math.max(rec?.handled || 0, Math.min(at, now())), done: [...(rec?.done || []), k.signed.sig].slice(-50) });

  // ---- prices ----
  // Every pool of every wallet is read once a minute, in one call. A pool's price is good to open at when it held still over the last
  // readings (someone would have to hold it at a false price for minutes, against every arbitrage bot) and the coin's price elsewhere agrees.
  async function sample() {
    const all = new Map(recs().filter((r) => !r.stopped).flatMap((r) => r.basket).map((b) => [b.pool, b])); if (!all.size) return;
    const mints = [...new Set([...all.values()].map((b) => b.mint))], t = now(); sampledAt = t;
    const [bins, mk] = await Promise.all([chain.bins([...all.keys()]), chain.market(mints).catch(() => null)]);
    if (mk) market = { at: t, map: mk };
    for (const [pool, { bin, binStep }] of bins) { const { mint, decimals } = all.get(pool); samples.set(pool, [...(samples.get(pool) || []).filter((s) => t - s.at < STEADY.keepMs), { at: t, price: priceAt(bin, binStep, decimals), mint }]); }
  }
  const priceAt = (bin, binStep, decimals) => (1 + binStep / 1e4) ** bin * 10 ** (decimals - 9), last = (pool) => { const s = samples.get(pool)?.at(-1); return s && now() - s.at <= STEADY.freshMs ? s : null; };
  const priceOf = (mint) => [...samples.keys()].map(last).find((s) => s?.mint === mint)?.price ?? null, off = (a, b) => Math.abs(a / b - 1) * 100 > OFF_PCT;
  /** Why nothing may go into this pool at `price` (its last reading when not given), or null. Outside price: Jupiter's; when that can't be
   * read, another listed pool of the same coin; neither: nothing opens. */
  function priceWhy(pool, price = null) {
    const s = samples.get(pool) || [], l = last(pool), p = price ?? l?.price;
    if (!l || s.length < STEADY.readings || l.at - s[0].at < STEADY.spanMs) return "Checking prices first (a few minutes).";
    if (off(Math.max(...s.map((x) => x.price)), Math.min(...s.map((x) => x.price)))) return `${nameOf(l.mint)}'s price is jumping. Waiting until it holds still.`;
    const out = now() - market.at <= 3 * 60_000 ? market.map.get(l.mint) : null, ref = out ?? [...samples.keys()].filter((x) => x !== pool).map(last).find((x) => x?.mint === l.mint)?.price;
    if (!ref) return `Couldn't check ${nameOf(l.mint)}'s price elsewhere. Waiting.`;
    return off(p, ref) || off(p, l.price) ? `The ${nameOf(l.mint)} pool's price is off from the market. Waiting.` : null;
  }

  // ---- one wallet ----
  // st.ids: every position's address → { pool, at (noted or last seen; 0: closed, confirmed) }
  const seen = (st, list) => { for (const p of list) st.ids[p.id] = { pool: p.pool, at: now() }; }, waits = (st, id) => now() - st.ids[id].at < RECENT_MS;
  async function read(rec, st) {
    const lamports = await chain.lamports(rec.keeper), pos = (await chain.positions(rec)), coins = await chain.coins(rec), walls = [];
    // one it knows that the list leaves out: gone, or a node that is behind or answered with nothing? Not sure means no step at all
    seen(st, pos); const out = Object.keys(st.ids).filter((id) => !pos.some((p) => p.id === id));
    if (out.length) { if (out.some((id) => waits(st, id)) || (await chain.live(out)).length) throw new Error("some positions are missing from the list"); for (const id of out) if (now() - st.ids[id].at > 3600_000) delete st.ids[id]; }
    for (const pool of new Set(pos.filter((p) => !p.empty).map((p) => p.pool))) {
      const ids = pos.filter((p) => p.pool === pool && !p.empty).sort((a, b) => b.hi - a.hi).map((p) => p.id), // (top first)
        { mint, decimals } = rec.basket.find((b) => b.pool === pool), w = await chain.wall(rec, pool, ids);
      const price = priceAt(w.bin, w.binStep, decimals), whole = ids.length === LEGS, up = w.bin - w.hi;
      // (what the file doesn't know, first seen now: the SOL it holds, and a day before it may move)
      const known = st.walls[pool] ||= { sol: w.y + w.x * price, bins: w.hi - w.lo + 1, at: now() };
      walls.push({ pool, mint, ids, whole, price, x: w.x + w.fx, y: w.y + w.fy, sol: whole ? known.sol : w.y + w.x * price, coin: w.x > 0, aboveBins: up, abovePct: ((1 + w.binStep / 1e4) ** up - 1) * 100, movedAt: known.at });
    }
    for (const pool of Object.keys(st.walls)) if (!walls.some((w) => w.pool === pool)) delete st.walls[pool];
    return { lamports, coins, walls, rent: pos.reduce((t, p) => t + p.rent, 0) / 1e9 };
  }
  const viewOf = (rec, st, s) => {
    const worth = s.walls.reduce((t, w) => t + w.y + w.x * w.price, 0) + s.coins.reduce((t, c) => t + c.amount * (priceOf(c.mint) ?? s.walls.find((w) => w.mint === c.mint)?.price ?? 0), 0);
    return { putIn: r6(st.putIn ?? s.lamports / 1e9 + s.rent + worth), total: r6(s.lamports / 1e9 + s.rent + worth), free: r6(s.lamports / 1e9), rent: r6(s.rent),
      walls: s.walls.map((w) => ({ pool: w.pool, mint: w.mint, symbol: nameOf(w.mint), sol: r6(w.y), coin: w.x, since: w.movedAt, holds: w.coin })), coins: s.coins.map((c) => ({ mint: c.mint, symbol: nameOf(c.mint), amount: c.amount })), moves: st.moves };
  };
  const tried = (st, pool) => (st.tries[pool] || []).filter((t) => now() - t < DAY_MS), tryOne = (st, pool) => { st.tries[pool] = [...tried(st, pool), now()]; }, stuck = (st, pool) => tried(st, pool).length >= TRIES, held = (st, pool) => stuck(st, `close ${pool}`);
  const moved = (rec, st, text, sig) => { st.moves = [{ at: now(), text, sig }, ...st.moves].slice(0, 10); saveState(rec, st); say(`one: ${short(rec.keeper)} ${text} ${sig}`); };

  // only ever a wall that is all SOL: some seconds after the look that said so (a node behind has caught up by then) each position is
  // read once more right before it closes, the top one first
  async function closeWall(rec, st, w, text) {
    let sig = null; await wait(12_000);
    try { for (const id of w.ids) { const txs = await chain.closeTxs(rec, w.pool, id, { solOnly: true }); for (const tx of txs) sig = await chain.send(rec, tx); if (txs.length) st.ids[id].at = 0; } }
    catch (e) { if (!e?.fell) tryOne(st, `close ${w.pool}`); saveState(rec, st); throw e; }
    delete st.walls[w.pool]; if (sig) moved(rec, st, text, sig); else saveState(rec, st);
  }
  async function openWall(rec, st, { pool, mint, sol, bins }, text) {
    tryOne(st, pool); saveState(rec, st); // counted before anything is sent, so a crash counts too
    const b = await chain.openTxs(rec, pool, wallLegs(bins, sol)), info = (await chain.bins([pool])).get(pool), { decimals } = rec.basket.find((x) => x.pool === pool);
    const why = info ? priceWhy(pool, priceAt(b.bin, info.binStep, decimals)) : "Couldn't read the pool just now."; if (why) { st.tries[pool].pop(); saveState(rec, st); return why; } // (nothing was sent; looked at again at the very bin the opens were built around)
    st.walls[pool] = { sol, bins, at: now() }; seen(st, b.txs.map((t) => ({ id: t.id, pool }))); saveState(rec, st); // (the addresses are on disk before anything is sent)
    let sig; for (const { tx, key } of b.txs) sig = await chain.send(rec, tx, key);
    moved(rec, st, text, sig); return "";
  }
  /** At most one step. Returns the line for the page. */
  async function act(rec, st, s) {
    if (now() - sampledAt > 30_000) await sample().catch(() => {});
    // a wall with legs missing (an open or a close that stopped halfway): taken back while it's all SOL. One that already holds coin is
    // left like any other wall until the price is back over it.
    const part = s.walls.find((w) => !w.whole && !w.coin && !held(st, w.pool));
    if (part) { await closeWall(rec, st, part, `Took back a half-made ${nameOf(part.mint)} wall`); return ""; }
    const list = await api.coins().catch(() => null), fresh = new Set((Array.isArray(list) ? list : []).filter((c) => now() - c?.at < RANK_FRESH_MS && c.at <= now() + 60_000 && (Number.isFinite(c.score) || c.pool === null)).map((c) => c.mint));
    // fresh: ranked in the last hours (a score, or no pool that fits), at least half of this wallet's coins. One nobody could rank is never closed for it.
    const mints = new Set(rec.basket.map((b) => b.mint)), rankOk = [...mints].filter((m) => fresh.has(m)).length * 2 >= mints.size, sol = s.lamports / 1e9;
    // a pick: once a week, and when new SOL came in since the last one (more loose SOL than it left; a wall that couldn't go back in
    // counts too). It stays open until nothing is left to close or open, so what had to wait is tried again, but a day at most: longer
    // would be picking every day.
    if (st.pickFrom && now() - st.pickFrom >= DAY_MS) { if (rankOk) Object.assign(st, { pickedAt: now(), left: sol }); st.pickFrom = 0; }
    st.left = Math.min(st.left, sol);
    if (rankOk && !st.pickFrom && (s.walls.length || freeSol(sol, 0) >= MIN_SLOT) && (now() - st.pickedAt >= WEEK_MS || sol >= st.left + MIN_SLOT)) st.pickFrom = now();
    const due = rankOk && !!st.pickFrom; saveState(rec, st);
    const walls = s.walls.map((w) => (stuck(st, w.pool) || held(st, w.pool) || (rankOk && due && !fresh.has(w.mint)) ? { ...w, aboveBins: 0 } : priceWhy(w.pool) ? { ...w, aboveBins: Math.min(w.aboveBins, 1) } : w)); // (0: not to be touched; 1: it may close, but not follow a price that isn't sure)
    const has = (mint) => s.walls.some((w) => w.mint === mint), top = (rankOk ? wanted(list, rec.basket, now()) : []).filter((b) => has(b.mint) || !stuck(st, b.pool)).slice(0, SLOTS);
    const best = [...top.filter((b) => !priceWhy(b.pool)), ...top.filter((b) => priceWhy(b.pool))]; // same three, the ones that can open now first
    const free = Math.max(0, Math.min(freeSol(sol, walls.length), MAX_SOL - walls.reduce((t, w) => t + w.sol, 0)));
    const ask = (free) => nextStep({ now: now(), free, walls, best, rankOk: due, pickedAt: due ? 0 : now(), depthOf: (pool) => st.walls[pool]?.bins ?? null });
    const doubt = s.walls.find((w) => w.aboveBins >= UP_BINS && priceWhy(w.pool)); let step = ask(free), note = doubt ? priceWhy(doubt.pool) : "";
    const unsure = step?.do === "open" && priceWhy(step.pool); if (unsure) { note = unsure; step = ask(0); } // (an open that has to wait holds nothing else up)
    if (step?.pick && !unsure) { Object.assign(st, { pickedAt: now(), pickFrom: 0, left: sol }); saveState(rec, st); }
    if (step?.do === "close") { const w = s.walls.find((x) => x.pool === step.pool); await closeWall(rec, st, w, `Took the ${nameOf(w.mint)} wall back`); return ""; }
    if (step?.do === "open") return openWall(rec, st, step, `Opened a ${nameOf(step.mint)} wall with ${step.sol.toFixed(2)} SOL`);
    if (step?.do === "move") {
      const w = s.walls.find((x) => x.pool === step.pool), sym = nameOf(w.mint), need = s.lamports + (w.y - 0.02) * 1e9;
      await closeWall(rec, st, w, `Took the ${sym} wall back to move it up`);
      // the SOL has to be back before it goes in again; if a node is slow to show it, it's new SOL at the next look
      let got = 0; for (let i = 0; i < 8 && got < need; i++) { if (i) await wait(2000); got = await chain.lamports(rec.keeper); }
      const put = Math.min(step.sol, freeSol(got / 1e9, walls.length - 1)); if (got < need || !(put > 0)) return "";
      return openWall(rec, st, { pool: step.pool, mint: w.mint, sol: put, bins: step.bins }, `Moved the ${sym} wall up, ${put.toFixed(2)} SOL`);
    }
    const tired = [...mints].find((m) => rec.basket.some((b) => b.mint === m && (stuck(st, b.pool) || held(st, b.pool))));
    return note || (tired ? `${nameOf(tired)} didn't work ${TRIES} times today. Trying again later.` : !s.walls.length && sol < MIN_SOL * 0.9 ? `Send at least ${MIN_SOL} SOL to your keeper wallet to start.`
      : free < MIN_SLOT ? "" : s.walls.length >= SLOTS ? "Your new SOL waits until a wall moves or frees up." : !rankOk ? "Waiting for fresh coin data before anything new is opened." : "The rest of your SOL waits: no other big coin's wall did well enough at the last weekly look.");
  }
  async function look(rec) {
    if (settling(rec)) return;
    lookedAt.set(rec.keeper, now());
    const st = loadState(rec); let note = "", s;
    try { s = await read(rec, st); } catch (e) { await report(rec, "running", "Couldn't read your walls just now. Nothing was moved. Trying again in a few minutes."); throw e; }
    await chain.deposits(rec.keeper, st.cursor, st.putIn ?? 0).then((d) => { if (d.cursor) { st.putIn = d.sol; st.cursor = d.cursor; } }).catch(() => {});
    saveState(rec, st);
    if (ready()) {
      const n = st.moves[0]?.at;
      try { note = await act(rec, st, s); }
      catch (e) { say(`one: ${short(rec.keeper)}: ${clean(e?.message)}`); note = e?.fell ? "The price just came back to a wall, so it stays where it is." : "A step didn't go through. Trying again in a few minutes."; }
      if (st.moves[0]?.at !== n) { // something was done: show it, and look again a minute from now (the next step may be due)
        lookedAt.set(rec.keeper, now() - LOOK_MS + 45_000); s = await read(rec, st).catch(() => s); saveState(rec, st);
      }
    } else note = "Paused on Morph's servers for a moment. Your walls stay as they are. You can take everything out any time.";
    const on = s.walls.length || s.lamports > 1e7; if (!on && now() - (rec.startedAt || rec.createdAt) < 3600_000) lookedAt.set(rec.keeper, now() - LOOK_MS + 45_000); // (just made: its deposit is seen within a minute)
    await report(rec, on ? "running" : "ready", note, viewOf(rec, st, s));
  }

  // ---- everything home ----
  // Each position, each coin and the SOL on their own: what can go, goes, also when the positions can't be listed. Until it's done
  // KEEP_SOL stays to pay for the rest, and it's tried again (a minute, then longer, at most an hour apart).
  async function bringHome(rec) {
    if (settling(rec) || now() < (retryAt.get(rec.keeper) || 0)) return;
    const st = loadState(rec), left = new Set(), mints = [...new Set(rec.basket.map((b) => b.mint))], nameIn = (p) => nameOf(rec.basket.find((b) => b.pool === p.pool).mint);
    const fail = (name, e) => { left.add(name); say(`one: withdraw ${short(rec.keeper)} ${name}: ${clean(e?.message)}`); };
    const later = async (text) => {
      const n = (rec.wTries || 0) + 1; saveRec({ ...rec, wTries: n }); retryAt.set(rec.keeper, now() + Math.min(3600_000, 60_000 * 2 ** Math.min(n - 1, 6))); saveState(rec, st);
      await report(rec, "withdrawing", text, await read(rec, st).then((s) => viewOf(rec, st, s), () => null));
    };
    // what one read still finds: [names]; a read that fails finds something too. shells: emptied positions Meteora won't close
    let shells = 0; const found = async () => {
      const pos = await chain.positions(rec), known = Object.keys(st.ids), live = known.length ? await chain.live(known) : [], all = [...new Map([...pos, ...live].map((p) => [p.id, p])).values()]; shells = all.filter((p) => p.empty).length;
      return [...all.filter((p) => !p.empty).map(nameIn), ...known.filter((id) => waits(st, id) && !all.some((p) => p.id === id)).map((id) => nameIn(st.ids[id])), ...(await chain.coins(rec)).map((c) => nameOf(c.mint)), ...((await chain.wrapped(rec)) ? ["wrapped SOL"] : [])];
    };
    try {
      const listed = await chain.positions(rec).catch((e) => { fail("your positions", e); return []; }); seen(st, listed); saveState(rec, st);
      const known = Object.keys(st.ids).filter((id) => !listed.some((p) => p.id === id)), live = known.length ? await chain.live(known).catch((e) => { fail("your positions", e); return []; }) : [];
      for (const p of [...listed, ...live]) try { for (const tx of await chain.closeTxs(rec, p.pool, p.id)) { const sig = await chain.send(rec, tx); st.ids[p.id].at = 0; moved(rec, st, `Closed ${nameIn(p)}`, sig); } } catch (e) { if (!p.empty) fail(nameIn(p), e); }
      for (const m of mints) try { const sig = await chain.coinHome(rec, m); if (sig) moved(rec, st, `Sent ${nameOf(m)} home`, sig); } catch (e) { fail(nameOf(m), e); }
      await chain.unwrap(rec).catch((e) => fail("wrapped SOL", e));
      // done: this many reads in a row find nothing (one alone can come from a node that is behind, or be empty by mistake)
      const [need, gap] = st.blind ? DONE_BLIND : DONE; let ok = 0;
      for (let i = 0; i < need + 3 && ok < need; i++) {
        if (i) await wait(gap); let names; try { names = await found(); } catch (e) { names = ["your positions"]; say(`one: withdraw ${short(rec.keeper)}: ${clean(e?.message)}`); }
        if (!names.length) { ok++; continue; }
        ok = 0; const failed = left.size; for (const n of names) left.add(n); if (failed) break; // (something didn't go through: no need to look longer)
      }
      if (ok < need) {
        const extra = (await chain.lamports(rec.keeper)) - KEEP_SOL * 1e9; if (extra > 0.02 * 1e9) moved(rec, st, "Sent SOL home", await chain.someSolHome(rec, Math.floor(extra)));
        return later(`Not everything is out yet: ${[...left].join(", ")}. What could go was sent to your wallet. Trying again by itself.`);
      }
      const sig = await chain.solHome(rec); if (sig) moved(rec, st, "Sent your SOL home", sig);
      if (sig) Object.assign(st, { cursor: sig }); saveState(rec, st); // (what comes in after this counts as put in, nothing before it)
      let bal = await chain.lamports(rec.keeper); for (let i = 0; i < 6 && bal > 5000; i++) { await wait(2000); bal = await chain.lamports(rec.keeper); }
      if (bal > 5000) throw new Error("some SOL is still in the keeper wallet");
    } catch (e) {
      say(`one: withdraw for ${short(rec.owner)} not finished yet: ${clean(e?.message)}`);
      return later("Withdraw didn't finish yet. Trying again by itself.");
    }
    rec = saveRec({ ...rec, wAt: 0, wTries: 0, withdrawn: true, homeAt: now() }); retryAt.delete(rec.keeper);
    saveState(rec, { cursor: st.cursor, putIn: 0, ids: st.ids }); // a fresh start next time, on the same history
    say(`one: everything sent home for ${short(rec.owner)}`);
    const held = shells ? ` ${shells} empty position${shells > 1 ? "s" : ""} couldn't be closed (${r6(shells * 0.0574)} SOL of rent): the pool added rewards. Morph can't release that; you can, as owner of the wallet in Turnkey.` : "";
    await report(rec, "withdrawn", held ? `Your coins and SOL are home.${held}` : "Everything was sent back to your wallet.", { putIn: r6(st.putIn ?? 0), total: 0, free: 0, walls: [], coins: [], moves: st.moves });
  }

  // ---- requests ----
  async function create(k, at, old = null) {
    // one try per signed request, whatever happens to its answer: each makes a wallet at Turnkey
    const before = madeAt.get(k.owner), no = (note) => { madeAt.set(k.owner, { at, note }); return report(old || { owner: k.owner }, old ? "withdrawn" : "failed", note); };
    if (before?.at === at) return no(before.note);
    madeAt.set(k.owner, { at, note: "Making your keeper wallet didn't finish. Press Start again." });
    if (!ready()) return no("One Deposit isn't open on Morph's servers yet. Nothing was made. Try again later.");
    try {
      if (old && ((await chain.lamports(old.keeper)) > 5000 || (await chain.positions(old)).some((p) => !p.empty) || (await chain.coins(old)).length)) return no("Your old keeper wallet still holds something. Take everything out first, then press Start again.");
      const basket = await chain.basket(cleanPools(k.signed.pools));
      say(`one: making a keeper wallet for ${short(k.owner)} (${basket.length} pools)`); journal({ step: "create", owner: k.owner });
      // (a time limit: Turnkey's client waits for ever by itself. One made after that stays in the journal, unused)
      const w = await within(chain.make({ owner: k.owner, basket, onSubOrg: (subOrgId, keeper) => journal({ step: "sub-org", owner: k.owner, subOrgId, keeper }) }), 120_000, "Turnkey");
      if (old) { copyFileSync(recFile(k.owner), join(HDIR, `${k.owner}.old-${now()}.json`)); journal({ step: "archive", owner: k.owner, keeper: old.keeper }); }
      const rec = saveRec({ owner: k.owner, ...w, basket, createdAt: now(), ...took(old, k, at), stopped: false, withdrawn: false }); saveState(rec, {}); // (a new wallet has no positions: its file isn't lost)
      await report(rec, "ready", "Send SOL to your keeper wallet to start.");
    } catch (e) { say(`one: couldn't make a wallet for ${short(k.owner)}: ${clean(e?.message)}`); await no(`Your keeper wallet couldn't be made: ${clean(e?.message)}`); }
  }
  // this server lost the record: the site only says which keeper wallet and pools. Its Turnkey id comes from the journal here, or from
  // Turnkey itself (by the wallet's address), and it counts only if Turnkey shows exactly this owner's wallet with these pools
  async function recover(k) {
    const pools = cleanPools(k.pools, { any: true }), key = `r${k.owner}`; if (!pools || !B58.test(String(k.keeper)) || now() < (retryAt.get(key) || 0)) return null;
    retryAt.set(key, now() + 10 * 60_000);
    let ids = []; try { ids = readFileSync(join(HDIR, "journal.jsonl"), "utf8").split("\n").filter((l) => l.includes(k.keeper)).map((l) => JSON.parse(l).subOrgId).filter(Boolean); } catch { /* none here */ }
    if (!ids.length) ids = await chain.subOrgs(k.keeper);
    const basket = await chain.basket(pools, { check: false }); let w = null, why = "none found";
    for (const subOrgId of new Set(ids)) try { w = await chain.adopt({ owner: k.owner, keeper: k.keeper, subOrgId, basket }); break; } catch (e) { why = e?.message; }
    if (!w) throw new Error(`no record of ${short(k.keeper)} here, and Turnkey shows no such wallet (${why})`);
    const out = ["withdrawn", "withdrawing"].includes(k.status);
    say(`one: ${short(k.keeper)}'s record was missing here; read back from Turnkey`);
    return saveRec({ owner: k.owner, ...w, basket, createdAt: now(), handled: 0, stopped: out, withdrawn: k.status === "withdrawn" });
  }
  async function handle(k) {
    if (!B58.test(String(k?.owner || ""))) return; // (it names a file here)
    let rec = loadRec(k.owner); const wAt = signedAt(k, "withdraw");
    if (!rec && k.keeper) try { rec = await recover(k); } catch (e) { if (wAt) await report({ owner: k.owner, keeper: k.keeper }, "withdrawing", "Morph's server can't find your keeper wallet's record. Trying again. Tell Morph if this stays."); throw e; }
    if (wAt && !rec && !k.keeper) return k.status === "withdrawn" ? undefined : report(k, "withdrawn", "Nothing was in it yet.");
    if (wAt && rec && !isDone(rec, k) && (wAt > (rec.handled || 0) - SIGN_WINDOW_MS || now() - wAt < SIGN_WINDOW_MS * 3)) { retryAt.delete(rec.keeper); return void saveRec({ ...rec, ...took(rec, k, wAt), stopped: true, withdrawn: false, wAt, wTries: 0 }); }
    if (k.status === "creating") {
      const at = signedAt(k, "start");
      if (rec?.wAt) return report(rec, "withdrawing", "Taking everything out first. Then press Start again.");
      if (!at) return report(rec || k, rec ? (rec.stopped ? "withdrawn" : "running") : "failed", "Your request expired before Morph Guardian got to it. Press Start again.");
      if (!rec) return k.keeper ? undefined : create(k, at); // (a keeper wallet whose record isn't found yet: recover() goes on, never a second one)
      if (!rec.stopped) { if (!isDone(rec, k)) saveRec({ ...rec, ...took(rec, k, at) }); lookedAt.delete(rec.keeper); return; } // it runs; the site missed that: said again by the next look
      if (isDone(rec, k)) return report(rec, "withdrawn", "Everything was sent back to your wallet.");
      const same = JSON.stringify(cleanPools(k.signed.pools)) === JSON.stringify(cleanPools(rec.basket));
      if (!same) return create(k, at, rec);
      if (!ready()) return report(rec, "withdrawn", "One Deposit isn't open on Morph's servers right now. Try again later.");
      rec = saveRec({ ...rec, ...took(rec, k, at), startedAt: now(), stopped: false, withdrawn: false }); lookedAt.set(rec.keeper, now());
      return report(rec, "ready", "Send SOL to your keeper wallet to start.");
    }
    if (rec?.withdrawn && !rec.wAt && k.status !== "withdrawn") return report(rec, "withdrawn", "Everything was sent back to your wallet."); // (an update that got lost)
  }

  let busy = false;
  async function tick() {
    if (busy) return; busy = true;
    try {
      let list = []; try { list = await api.list(); if (!Array.isArray(list)) throw new Error("no list"); listErr = ""; } catch (e) { list = []; const m = clean(e?.message); if (m !== listErr) say(`one: couldn't read the list: ${m}`); listErr = m; }
      // withdraws first: taken in and done before a wallet is made or a wall is looked at
      const out = (k) => k?.signed?.action === "withdraw", each = async (ks) => { for (const k of ks) try { await handle(k); } catch (e) { say(`one: ${short(k?.owner)}: ${clean(e?.message)}`); } };
      const guard = async (rec, fn) => { try { await fn(rec); } catch (e) { say(`one: ${short(rec.keeper)}: ${clean(e?.message)}`); } };
      await each(list.filter(out)); for (const rec of recs()) if (rec.wAt) await guard(rec, bringHome);
      await each(list.filter((k) => !out(k)));
      await sample().catch((e) => say(`one: couldn't read prices: ${clean(e?.message)}`));
      // then the wallets that waited longest. From the records here, so the site being down stops none of it
      for (const rec of recs().sort((a, b) => (lookedAt.get(a.keeper) || 0) - (lookedAt.get(b.keeper) || 0))) await guard(rec, async () => {
        if (!rec.wAt && !rec.stopped && now() - (lookedAt.get(rec.keeper) || 0) >= LOOK_MS) await look(rec);
        // SOL that was still on its way in when everything went home follows it
        if (rec.withdrawn && now() - rec.homeAt < LATE_MS && (await chain.lamports(rec.keeper)) > 1e6) saveRec({ ...rec, withdrawn: false, wAt: now() });
      });
    } finally { busy = false; }
  }
  if (loop) { say(`One Deposit: ${ready() ? "on" : "withdraws only (its Turnkey self-test hasn't passed here: node morph-guardian.mjs turnkey-selftest one)"}`); (async () => { for (;;) { await tick().catch((e) => say(`one: ${clean(e?.message)}`)); await wait(60_000); } })(); }
  return { tick };
}
