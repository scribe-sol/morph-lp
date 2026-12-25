// Graduation bot: takes every launchpad coin whose curve has filled through morph-grad (bond/programs/morph-grad):
// register -> 12 price readings over an hour -> an empty lock -> the 90% into it -> fees and re-morphs, or
// lock_in_place 7 days after the migration when a coin couldn't get its lock.
//
//   node keeper-src/gradbot.mjs <folder>      a folder of its own, and one copy only. The first run makes the bot its own
//   wallet there (keeper-key.txt) and says its address and how much SOL to send. That address is what morph-grad is built
//   with as KEEPER. It is never the dev wallet, whose key the bot never reads. gradbot.json:
//   { "rpc": "https://...",      // your own; or "rpcFile": "C:/path/settings.json", a JSON file with an "rpc" in it
//     "program": "<morph-grad>", "treasury": "<TREASURY in morph-grad>",
//     "live": false,             // false: only says (and simulates) what it would send
//     "maxSolPerDay": 3,         // fees, rent and deposits together, per UTC day; coins over it wait, the oldest go first
//     "maxAttempts": 3,          // locks opened per coin in a row; then one a day, until the 7-day fallback
//     "seedSol": 0.05,           // SOL it offers for coins in a coin's empty lock pool, 1% to 5% over the market, so somebody
//                                // makes the first trade; what's left is taken back. It never trades there itself. 0: off
//     "maxOffers": 3, "maxOfferSolPerDay": 0.5, // offers a day per coin, and for all of them: a budget of their own
//     "claimHours": 24, "minClaimSol": 0.02, "reshape": {}, "site": "...",
//     "coins": ["<mint>"] }      // coins to take whatever they earn, also with a raise under the site's smallest (test coins).
//                                // Every other coin has to be on the site: a stranger's in morph-grad is left alone
//
// What to do next is read from the chain every round, so it can stop anywhere and carry on. gradbot-state.json only holds
// what the chain doesn't know: coins seen, attempts, SOL spent today, the lookup table. No key or RPC URL is ever printed.
// It leaves with 2 when somebody has to do something first, 3 when another copy runs here, 1 when it should be restarted.
import "../netlify/lib/shim.mjs";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AddressLookupTableProgram, ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { DAMM_V2_MIGRATION_FEE_ADDRESS, deriveDammV2PoolAddress } from "@meteora-ag/dynamic-bonding-curve-sdk";
import BN from "bn.js";
import bs58 from "bs58";
import { createProgram, DLMM, livePriority, StrategyType } from "../netlify/lib/dlmm.mjs";
import { binArraysFor, DLMM_ID, eventAuthority, ixDisc, MEMO_ID, TOKEN22_ID, TOKEN_ID, vaultPda } from "../netlify/lib/bond.mjs";
import { claimFeesIx, closePositionIx, decodeLock, LOCK_ACCOUNT_SIZE, LOCK_PROGRAMS, lockPda, priceBandBins } from "../netlify/lib/lock.mjs";
import { cleanErrorText } from "../netlify/lib/errtext.mjs";
import { client, lockPoolOf, lockStateOf, readAcc, SOL_MINT } from "../netlify/lib/morphpad.mjs";
import { checkConfig, curveIncome, LOCK_POOL, paysLock, readTerms } from "../netlify/lib/morphterms.mjs";
import { sendRaw } from "../netlify/functions/send.mjs";
import { elockOpts, elockRound } from "./elock.mjs";
import { elockChain } from "./elockchain.mjs";
import { decodeText, readKey } from "./keyfile.mjs";
import { takeLock } from "./lock.mjs";

const pk = (x) => new PublicKey(x), pda = (seeds, id) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : s.toBuffer())), id)[0];
const ata = (owner, mint) => getAssociatedTokenAddressSync(pk(mint), pk(owner), true);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), sol = (l) => +(Number(l) / 1e9).toFixed(4), num = (x) => Number(x.toString());
const DAMM = pk("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"), DAMM_AUTH = pk("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
const DBC_ID = pk("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN"), DBC_AUTH = pk("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const LOCK = pk(LOCK_PROGRAMS["mainnet-beta"]), DAY = 86_400, WINDOW = 3_600;
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; }, u128 = (v) => Buffer.concat([u64(v & (2n ** 64n - 1n)), u64(v >> 64n)]);
const r128 = (d, o) => d.readBigUInt64LE(o) + (d.readBigUInt64LE(o + 8) << 64n);
export const DEFAULTS = { live: false, maxSolPerDay: 3, maxAttempts: 3, seedSol: 0.05, maxOffers: 3, maxOfferSolPerDay: 0.5, claimHours: 24, minClaimSol: 0.02, migrateAfterMin: 10, reshape: {}, site: "https://morphliquidity.fun", coins: [], everySec: 60 };
const START_SOL = 1.2; // a coin costs about 0.15 to 0.3 SOL, mostly rent
const stop = (exit, m) => Object.assign(new Error(m), { exit });

const secrets = new Set(), BUSY = /(^|: )429\b|-32429|too many requests|rate.?limit(?!er)/i;
/** The RPC's address, and each part of it that could be a key, never gets past plain(), however an error quotes it. */
export function hideRpc(url) { for (const x of [url, ...url.split(/[/?&=@:#]+/).filter((x) => x.length >= 8)]) for (const y of [x, x.toLowerCase(), encodeURIComponent(x), (() => { try { return decodeURIComponent(x); } catch { return x; } })()]) secrets.add(y); }
/** A line for the log: no part of the RPC's address, and no raw answer of a server ("429 Too Many Requests: {...}"). */
export const plain = (m) => [...secrets].sort((a, b) => b.length - a.length).reduce((t, x) => t.replaceAll(x, "(hidden)"), String(m)).replace(/(?<![.\w])([45]\d\d)\b[\w ]*:\s*[{<[].*/s, (_, n) => (n === "429" ? "the RPC is busy (too many requests)" : `the RPC had a problem (${n})`));
const errorText = (e, max) => { const m = String(e?.message ?? e); return BUSY.test(m) ? "the RPC is busy (too many requests)" : cleanErrorText(plain(m), max); };

/** A coin's record in morph-grad (its Grad account). */
export function decodeGrad(d) {
  const at = (o) => new PublicKey(d.subarray(o, o + 32));
  return { pool: at(8), position: at(40), mint: at(72), start: Number(r128(d, 104)), prices: Array.from({ length: 12 }, (_, i) => Number(r128(d, 120 + 16 * i))),
    lastAt: Number(d.readBigInt64LE(312)), count: d[320], lock: at(321), openedAt: Number(d.readBigInt64LE(353)), solTop: d.readInt32LE(361), coinBottom: d.readInt32LE(365) };
}
export const apart = (pair, price, bin = pair.activeId) => Math.abs((1 + pair.binStep / 1e4) ** bin * 2 ** 64 / price - 1); // the lock pool's price from DAMM's
export const traded = (pair) => num(pair.vParameters.lastUpdateTimestamp) > 0;
/** The bin the lock pool has to be at for the lock: near DAMM's price, and near where its last trades began. The one it's at if that
 *  will do; null when only a trade can help. Anybody can move the pool over empty bins, so the bot puts it back in the same transaction. */
export function rightBin(pair, price) {
  const ref = pair.vParameters.indexReference, band = priceBandBins(pair.binStep), bins = Array.from({ length: 2 * band + 1 }, (_, i) => ref - band + i).filter((b) => apart(pair, price, b) <= 0.05);
  return bins.includes(pair.activeId) ? pair.activeId : bins.sort((a, b) => apart(pair, price, a) - apart(pair, price, b))[0] ?? null;
}
/** Why the lock can't be opened or filled right now, or "". The program checks all of this too: this only saves fees. */
export function notNow({ grad: g, now, price, pair }) {
  if (g.count < 12 || now - g.lastAt > 900) return `${now - g.lastAt > 900 ? 0 : g.count} of 12 price readings`;
  const lo = Math.min(...g.prices), hi = Math.max(...g.prices);
  if (hi > 2 * lo || price < lo * 0.95 || price > hi * 1.05) return "the price is moving too much";
  if (lo > g.start * 2.5) return "the price is over 2.5x the graduation price";
  if (!traded(pair)) return "nobody has traded in the lock pool yet";
  return rightBin(pair, price) === null ? "the lock pool needs a trade near the coin's price, after a quiet spell" : "";
}
/** What is left of today's limit, in lamports. */
export const room = (state, cap, day) => cap * 1e9 - (state.day === day ? state.spent : 0);
/** Count a payment against today's limit, less what is held for others; false (and nothing counted) when it's over. */
export function spend(state, lamports, cap, day, held = 0) {
  if (lamports > room(state, cap, day) - held) return false;
  if (state.day !== day) { state.day = day; state.spent = 0; }
  state.spent += lamports; return true;
}
/** SOL that came back, or was never paid. */
export function credit(state, lamports, day) { if (state.day === day) state.spent = Math.max(0, state.spent - lamports); }
const today = () => new Date().toISOString().slice(0, 10);

export async function gradbot({ dir, cfg, key, say, once = false, lost = () => false }) {
  hideRpc(cfg.rpc);
  const o = { ...DEFAULTS, ...cfg }, me = key.publicKey, conn = new Connection(o.rpc, "confirmed"), GRAD = pk(o.program), preset = pk(o.preset || LOCK_POOL.preset);
  const treasury = pk(o.treasury), US = pda(["authority"], GRAD), dbc = client(conn), dlmmProgram = createProgram(conn), dammEvent = pda(["__event_authority"], DAMM);
  const file = join(dir, "gradbot-state.json"), state = (() => { for (const f of [file, `${file}.new`]) try { return JSON.parse(readFileSync(f, "utf8")); } catch { /* the other copy, or a new one */ } return {}; })();
  const save = () => { writeFileSync(`${file}.new`, JSON.stringify(state, null, 1)); renameSync(`${file}.new`, file); };
  state.coins ??= {}; state.offers ??= {};
  let byte = 0, ahead = 0; // rent per byte, read in the first round; SOL held this round for coins that go first
  const rent = (...sizes) => sizes.reduce((n, x) => n + byte * (x + 128), 0); // what accounts cost now
  const get = (k) => conn.getAccountInfo(pk(k)), gradIx = (name, keys, ...data) => new TransactionInstruction({ programId: GRAD, keys, data: Buffer.concat([ixDisc(name), ...data]) });
  const r = (k) => ({ pubkey: pk(k), isWritable: false, isSigner: false }), w = (k) => ({ ...r(k), isWritable: true }), s = (k, isWritable = false) => ({ ...r(k), isWritable, isSigner: true });
  const mkAta = (owner, mint) => createAssociatedTokenAccountIdempotentInstruction(me, ata(owner, mint), pk(owner), pk(mint));
  const said = new Map(), sayNew = (k, m) => { if (said.get(k) !== m) { said.set(k, m); say(m); } }; // the same news once

  /** Simulate, check the budget, sign, send, wait. Returns the signature, or null in a dry run. offer: paid from the offers' own budget. */
  async function send(what, ixs, { signers = [], table = null, offer = false } = {}) {
    const purse = offer ? state.offers : state, cap = offer ? o.maxOfferSolPerDay : o.maxSolPerDay, day = today();
    const alone = () => { if (lost()) throw stop(3, "another copy was started in this folder, so this one stops"); };
    alone();
    ixs = ixs.filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const make = (units, price) => new VersionedTransaction(new TransactionMessage({ payerKey: me, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }), ...ixs] }).compileToV0Message(table ? [table] : []));
    const before = await conn.getBalance(me), sim = (await conn.simulateTransaction(make(1_400_000, 0), { sigVerify: false, accounts: { encoding: "base64", addresses: [me.toBase58()] } })).value;
    if (sim.err) throw new Error(`${what} would fail: ${JSON.stringify(sim.err)} ${(sim.logs || []).filter((l) => /Error|failed/.test(l)).slice(-2).join(" ")}`);
    const units = Math.min(1_400_000, Math.ceil((sim.unitsConsumed || 1_300_000) * 1.15) + 5_000), price = await livePriority(conn, ixs.flatMap((i) => i.keys.filter((k) => k.isWritable).map((k) => k.pubkey)).slice(0, 60));
    const fee = Math.ceil((units * price) / 1e6) + 5_000 * (1 + signers.length), cost = before - (sim.accounts?.[0]?.lamports ?? before) + fee; // under 0: SOL comes back
    if (!o.live) { say(`DRY RUN, not sent: ${what} (${sol(cost)} SOL)`); return null; }
    const paid = Math.max(0, cost);
    if (!spend(purse, paid, cap, day, offer ? 0 : ahead)) throw new Error(`${what} needs ${sol(cost)} SOL, over what's left of today's ${cap} SOL limit${offer ? " for offers" : ""}; it waits for tomorrow`);
    save(); // counted before it goes out, so a crash can't forget it
    const tx = make(units, price); tx.sign([key, ...signers]);
    let sig;
    try { alone(); sig = await sendRaw(conn, Buffer.from(tx.serialize())); } catch (e) { if (e.exit || /simulation failed/i.test(e?.message)) { credit(purse, paid, day); save(); } throw e; } // refused before it went out
    for (const late = Date.now() + 180_000;;) {
      let st, height = 0; // one failed answer says nothing: ask again
      try { height = await conn.getBlockHeight("confirmed"); st = (await conn.getSignatureStatuses([sig])).value[0]; } catch { height = 0; }
      if (st?.err) { credit(purse, paid - fee, day); save(); throw new Error(`${what} failed on chain: ${JSON.stringify(st.err)} ${sig}`); }
      if (st && st.confirmationStatus !== "processed") break;
      if (!st && height > lastValidBlockHeight) { credit(purse, paid, day); save(); throw new Error(`${what} never landed: ${sig}`); }
      if (Date.now() > late) throw new Error(`${what}: no answer about ${sig}`);
      await sleep(1_000);
    }
    if (cost < 0) { credit(purse, -cost, day); save(); }
    say(`${what} (${cost < 0 ? `${sol(-cost)} SOL back` : `${sol(cost)} SOL`}) ${sig}`);
    return sig;
  }

  /** The accounts every move shares, in one lookup table, made once and reused for every coin. */
  const FIXED = [US, DAMM_AUTH, dammEvent, DAMM, eventAuthority(), DLMM_ID, SOL_MINT, LOCK, MEMO_ID, TOKEN_ID];
  async function table() {
    if (state.table) {
      const t = (await conn.getAddressLookupTable(pk(state.table))).value, has = new Set(t?.state.addresses.map(String));
      if (t && FIXED.every((k) => has.has(String(k)))) return t;
    }
    const [make, address] = AddressLookupTableProgram.createLookupTable({ authority: me, payer: me, recentSlot: await conn.getSlot("finalized") });
    if (o.live) { state.table = address.toBase58(); save(); } // before it's sent, so a crash can't make a second one
    await send("make the lookup table", [make, AddressLookupTableProgram.extendLookupTable({ payer: me, authority: me, lookupTable: address, addresses: FIXED })]);
    return null; // usable from the next round on
  }

  const liquidity = (d) => r128(d, 152) + r128(d, 184), dammVault = (x, mint) => pda(["token_vault", pk(mint), x.damm.key], DAMM);
  async function read(mint) {
    const c = state.coins[mint], v = readAcc(await get(c.vpool), "virtualPool", conn)?.poolState;
    if (!v || String(v.baseMint) !== mint) return null;
    const terms = readAcc(await get(v.config), "poolConfig", conn), pairKey = lockPoolOf(mint, preset), [clock, pairAcc] = await Promise.all([get(SYSVAR_CLOCK_PUBKEY), get(pairKey)]);
    // a listed coin may raise less than the site allows; whether morph-grad takes it, morph-grad says
    const x = { mint: pk(mint), name: mint.slice(0, 8), c, v, terms, bad: terms ? checkConfig(terms, String(US), o.coins.includes(mint) ? 0 : undefined) : "no config", vpool: pk(c.vpool), now: Number(clock.data.readBigInt64LE(32)), dev: pda(["dev", pk(mint)], GRAD), pairKey, pairState: lockStateOf(pairAcc, mint) };
    if (x.pairState !== "missing") x.pair = dlmmProgram.coder.accounts.decode("lbPair", pairAcc.data);
    if (!v.isMigrated) return x;
    // whoever migrated it chose which of Meteora's settings accounts to use, and with it the pool's address
    const pools = DAMM_V2_MIGRATION_FEE_ADDRESS.map((config) => ({ config, key: deriveDammV2PoolAddress(config, pk(mint), SOL_MINT) }));
    const infos = await conn.getMultipleAccountsInfo(pools.map((p) => p.key)), i = infos.findIndex((a) => a?.owner.equals(DAMM));
    if (i < 0) return x;
    x.damm = { ...pools[i], price: Number(r128(infos[i].data, 456)) ** 2 / 2 ** 64, at: Number(infos[i].data.readBigUInt64LE(472)) };
    c.at = x.damm.at;
    // our position in it: the biggest one, since anyone can give our address a small one
    if (!c.position) {
      const nfts = (await conn.getTokenAccountsByOwner(US, { programId: TOKEN22_ID })).value.map((a) => new PublicKey(a.account.data.subarray(0, 32))), keys = nfts.map((n) => pda(["position", n], DAMM)), all = [];
      for (let j = 0; j < keys.length; j += 100) all.push(...(await conn.getMultipleAccountsInfo(keys.slice(j, j + 100))));
      const best = all.map((a, j) => ({ key: keys[j], nft: pda(["position_nft_account", nfts[j]], DAMM), a })).filter((p) => p.a && new PublicKey(p.a.data.subarray(8, 40)).equals(x.damm.key))
        .reduce((m, p) => (!m || liquidity(p.a.data) > liquidity(m.a.data) ? p : m), null);
      if (!best) return x;
      c.position = String(best.key); c.nft = String(best.nft); save();
    }
    x.position = pk(c.position); x.nft = pk(c.nft); x.left = r128((await get(x.position)).data, 152); x.record = pda(["grad", x.position], GRAD);
    const g = await get(x.record); x.grad = g && decodeGrad(g.data);
    return x;
  }

  // ---------------------------------------------------------------- a coin's next step

  async function step(mint) {
    const x = await read(mint);
    if (!x) return;
    const { c, v, now, name } = x, news = (m) => sayNew(mint, `${name}: ${m}`);
    if (x.bad) return news(`not on Morph's launch terms (${x.bad}); left alone`);
    if (!v.isMigrated) {
      if (v.quoteReserve.lt(x.terms.migrationQuoteThreshold)) return;
      // Meteora's own service normally does this
      if (now - num(v.finishCurveTimestamp) < o.migrateAfterMin * 60) return news("the curve is full; waiting for Meteora to migrate it");
      const m = await dbc.migration.migrateToDammV2({ payer: me, pool: x.vpool, dammConfig: DAMM_V2_MIGRATION_FEE_ADDRESS[6] });
      return void await send(`${name}: migrate it (nobody has)`, m.transaction.instructions, { signers: [m.firstPositionNftKeypair, m.secondPositionNftKeypair] });
    }
    if (!x.position) return news("migrated, but no position of ours was found");
    if (x.left === 0n) return after(x);
    const observe = () => send(`${name}: price reading ${now - g.lastAt > 900 ? 1 : Math.min(12, g.count + 1)} of 12`, [gradIx("observe", [s(me), w(x.record), r(x.damm.key)])]);
    const g = x.grad, open = g && now < g.openedAt + WINDOW, old = now - x.damm.at; // the program waits an open lock out too
    // a coin that only waits for tomorrow's limit gets a second week
    if (old >= 7 * DAY && !open && !(now - (c.cappedAt || 0) < 2 * DAY && old < 14 * DAY)) return void await send(`${name}: 7 days are over, lock what's left in Meteora's pool`, [gradIx("lock_in_place", [r(x.record), r(US), w(x.damm.key), w(x.position), r(x.nft), r(dammEvent), r(DAMM)])]);
    if (open && now < g.openedAt + WINDOW - 90) {
      if (!c.hold?.open) c.hold = { until: g.openedAt + WINDOW, lamports: 2 * rent(10136) + 0.02e9, open: true }; // the state file was lost
      if (now - g.lastAt < 330) return fill(x);
      return void (await observe() && await fill(await read(mint))); // the move needs a fresh reading for as long as the lock is open
    }

    const fallback = "it gets locked in Meteora's pool 7 days after the migration", terms = readTerms(x.terms);
    if (!paysLock(terms) && !o.coins.includes(mint)) return news(`its curve earns Morph ${curveIncome(terms).toFixed(2)} SOL, too little for a lock; ${fallback}`);
    if (x.pairState !== "ready") return news(`its lock pool is ${x.pairState === "wrong" ? "the wrong way round" : "missing"}; ${fallback}`);
    if ((c.attempts || 0) >= o.maxAttempts && g && now - g.openedAt < DAY) return news(`${c.attempts} locks opened and not filled; it tries again a day after the last one, or ${fallback}`);
    // today's limit must cover the whole way, or an opened lock could go unfilled
    const missing = (await conn.getMultipleAccountsInfo(binArraysFor(x.pairKey, x.pair.activeId - 75, x.pair.activeId + 75))).filter((a) => !a).length;
    const cost = (g ? 0 : rent(370, 165, 165)) + rent(LOCK_ACCOUNT_SIZE, 165, 165, 8120, 8120) + missing * rent(10136) + 0.02e9;
    const why = g ? notNow({ grad: g, now, price: x.damm.price, pair: x.pair }) : "not registered yet";
    if (old >= 5 * DAY) c.hold = why ? undefined : { until: now + 3600, lamports: cost }; // close to its 7 days, and its lock could open now: newer coins leave it this much
    if (o.live) {
      const left = room(state, o.maxSolPerDay, today()) - ahead, has = (await conn.getBalance(me)) - 0.01e9 - ahead;
      if (cost > left) { c.cappedAt = now; waiting++; return news(`needs about ${sol(cost)} SOL, over what's left of today's ${o.maxSolPerDay} SOL limit; it carries on when there is room`); }
      if (cost > has) { c.cappedAt = now; return news(`needs about ${sol(cost)} SOL and the wallet has ${sol(Math.max(0, has))} for it; send some to ${me.toBase58()}`); }
      x.spare = has - cost;
    }

    if (!g) return void await send(`${name}: register it`, [
      gradIx("register", [s(me, true), w(x.record), r(x.vpool), r(v.config), r(x.damm.config), r(x.damm.key), r(x.position), r(x.nft), r(US), r(SystemProgram.programId)]),
      mkAta(x.dev, x.mint), mkAta(x.dev, SOL_MINT)]);
    if (now - g.lastAt >= 330) return void await observe();
    if (await seed(x)) return;
    if (why) return news(`waiting: ${why}`);
    const t = await table(), back = await jump(x, rightBin(x.pair, x.damm.price));
    if (!t) return;
    const id = BigInt(now), lock = lockPda(LOCK, x.pairKey, x.dev, id);
    const before = c.hold;
    if (o.live) { c.attempts = (c.attempts || 0) + 1; c.hold = { until: now + WINDOW, lamports: missing * rent(10136) + 0.02e9, open: true }; save(); } // the rest of its cost is kept for it
    try {
      await clear(x, `${name}: open lock ${lock.toBase58()}`, [...back, gradIx("open_lock", [s(me, true), w(x.record), r(x.damm.key), r(x.pairKey), w(x.dev), w(lock), r(x.mint), r(SOL_MINT), w(vaultPda(LOCK, lock, x.mint)), w(vaultPda(LOCK, lock, SOL_MINT)),
        w(ata(x.dev, x.mint)), w(ata(x.dev, SOL_MINT)), w(pda(["sol", lock], GRAD)), w(pda(["coin", lock], GRAD)), r(eventAuthority()), r(DLMM_ID), r(LOCK), r(TOKEN_ID), r(SystemProgram.programId), r(SYSVAR_RENT_PUBKEY)], u64(id))], t);
    } catch (e) { if (o.live && !(await get(lock))) { c.attempts--; c.hold = /somebody's liquidity/.test(e.message) ? undefined : before; save(); } throw e; } // it didn't open: not an attempt
  }

  /** Moves the lock pool over empty bins to `bin`: free, open to anyone, not a trade. No instruction when it's there. */
  async function jump({ pair, pairKey }, bin) {
    if (bin === pair.activeId) return [];
    const [from, to] = await Promise.all([pair.activeId, bin].map(async (b) => { const k = binArraysFor(pairKey, b, b)[0]; return (await get(k)) ? k : null; }));
    return [await dlmmProgram.methods.goToABin(bin).accountsPartial({ lbPair: pairKey, binArrayBitmapExtension: null, fromBinArray: from, toBinArray: to }).instruction()];
  }
  /** send() for steps that start with a jump: liquidity in between stops it. Our own offer is taken back; for anybody else's only trades help. */
  async function clear(x, what, ixs, table) {
    try { return await send(what, ixs, { table }); } catch (e) {
      if (!/BinRangeIsNotEmpty/.test(e.message)) throw e;
      const pool = await DLMM.create(conn, x.pairKey), mine = (await pool.getPositionsByUserAndLbPair(me)).userPositions[0];
      if (mine) await unseed(x, pool, mine);
      throw new Error(mine ? "took its offer back, to move the lock pool to the coin's price" : "somebody's liquidity keeps the lock pool from the coin's price; only trades can move it");
    }
  }

  /** Everything still in DAMM into the open lock. */
  async function fill(x) {
    const { grad: g, pairKey, pair, name } = x, bin = rightBin(pair, x.damm.price), bins = binArraysFor(pairKey, g.solTop - 69, g.coinBottom + 69), t = await table();
    if (!t) return;
    const have = await conn.getMultipleAccountsInfo(bins), first = Math.floor((g.solTop - 69) / 70);
    for (let i = 0; i < bins.length; i++) if (!have[i]) await send(`${name}: make a bin array`, [await dlmmProgram.methods.initializeBinArray(new BN(first + i)).accountsPartial({ lbPair: pairKey, binArray: bins[i], funder: me }).instruction()]);
    if (bin === null) { if (!await seed(x)) sayNew(String(x.mint), `${name}: its lock is open, but the lock pool needs a trade near the coin's price`); return; }
    const back = await jump(x, bin), move = (part) => clear(x, `${name}: move the liquidity into its lock`, [...back, gradIx("move_liquidity", [s(me), r(x.record), r(US), w(x.damm.key), w(x.position), r(x.nft), w(dammVault(x, x.mint)), w(dammVault(x, SOL_MINT)), r(DAMM_AUTH), r(dammEvent), r(DAMM),
      w(pairKey), w(pair.reserveX), w(pair.reserveY), r(eventAuthority()), r(DLMM_ID), r(x.dev), w(g.lock), w(vaultPda(LOCK, g.lock, x.mint)), w(vaultPda(LOCK, g.lock, SOL_MINT)), w(pda(["sol", g.lock], GRAD)), w(pda(["coin", g.lock], GRAD)),
      r(x.mint), r(SOL_MINT), r(LOCK), r(MEMO_ID), r(TOKEN_ID), ...bins.map(w)], u128(part), Buffer.from([bins.length]))], t);
    try { await move(x.left); } catch (e) { if (!/exceeded|ComputationalBudget/i.test(e.message)) throw e; await move(x.left / 2n); }
  }

  /** The lock needs somebody else's trade in the lock pool, near DAMM's price. So: put the empty pool just over that price
   *  (free over empty bins, not a trade) and offer to buy a little coin for 1% to 5% more than DAMM pays, which gives
   *  somebody a reason to sell there. True when it did something this round. */
  async function seed(x) {
    const { c, now, pair, pairKey, damm, name, grad: g } = x, step = 1 + pair.binStep / 1e4, over = (bin) => step ** bin / (damm.price / 2 ** 64) - 1, day = today();
    if (!(o.seedSol > 0) || g.count < 9 || (traded(pair) && rightBin(pair, damm.price) !== null)) return false;
    const top = Math.ceil(Math.log((damm.price / 2 ** 64) * 1.009) / Math.log(step)), pool = await DLMM.create(conn, pairKey), mine = (await pool.getPositionsByUserAndLbPair(me)).userPositions[0];
    // a few a day, a while apart, so moving the price can't make the bot chase it for ever
    const made = c.offer?.day === day ? c.offer.n : 0, may = made < o.maxOffers && now - (c.offer?.at || 0) >= 900;
    if (mine) {
      const at = mine.positionData.upperBinId, gap = over(at);
      if (gap >= 0 && gap <= 0.05 && (pair.activeId === at || pair.activeId === at + 1)) return false; // waiting for a taker
      if (gap <= 0.05 && !may) return false; // pays less than the market now: it can wait
      await unseed(x, pool, mine); return true;
    }
    if (!may) return false;
    const need = o.seedSol * 1e9 + rent(8120, 10136) + 0.002e9, spare = x.spare ?? (await conn.getBalance(me)) - 0.05e9 - ahead;
    if (o.live && (need > spare || need > room(state.offers, o.maxOfferSolPerDay, day))) { sayNew(`${name}?`, `${name}: no offer in its lock pool now, ${need > spare ? "the wallet's SOL is kept for the locks" : `today's ${o.maxOfferSolPerDay} SOL for offers is used up`}`); return false; }
    const go = await jump(x, top + 1);
    if (go.length) try { await send(`${name}: bring its empty lock pool to the coin's price`, go, { offer: true }); return true; } catch (e) { if (!/BinRangeIsNotEmpty/.test(e.message)) throw e; return false; } // liquidity in between: only trades can move it
    const position = Keypair.generate(), was = c.offer; // nothing to remember: it's found again by its owner
    const tx = await pool.initializePositionAndAddLiquidityByStrategy({ positionPubKey: position.publicKey, user: me, totalXAmount: new BN(0), totalYAmount: new BN(Math.round(o.seedSol * 1e9)),
      strategy: { minBinId: top - 2, maxBinId: top, strategyType: StrategyType.Spot }, slippage: 5 });
    if (o.live) c.offer = { day, n: made + 1, at: now };
    try { await send(`${name}: offer ${o.seedSol} SOL for coins in its lock pool`, [tx].flat().flatMap((t) => t.instructions), { signers: [position], offer: true }); } catch (e) { c.offer = was; throw e; }
    return true;
  }
  async function unseed(x, pool, mine) {
    const txs = await pool.removeLiquidity({ user: me, position: mine.publicKey, fromBinId: mine.positionData.lowerBinId, toBinId: mine.positionData.upperBinId, bps: new BN(10_000), shouldClaimAndClose: true });
    for (const t of [txs].flat()) await send(`${x.name}: take the offer back`, t.instructions, { offer: true });
  }

  // ---------------------------------------------------------------- after graduation

  const locks = new Map(); // each coin's locks, read again every claimHours
  async function after(x) {
    const { c, mint, dev, now, name } = x, claimDue = now - (c.claimedAt || 0) >= o.claimHours * 3600;
    delete c.hold;
    sayNew(mint.toBase58(), `${name}: graduated, nothing left to move`);
    if (!locks.has(name) || claimDue) locks.set(name, (await conn.getProgramAccounts(LOCK, { filters: [{ dataSize: LOCK_ACCOUNT_SIZE }, { memcmp: { offset: 8, bytes: dev.toBase58() } }] })).map((a) => ({ address: a.pubkey, program: LOCK, ...decodeLock(a.account.data) })));
    const mine = locks.get(name);
    if (!c.unseeded && x.pairState === "ready") {
      const pool = await DLMM.create(conn, x.pairKey), left = (await pool.getPositionsByUserAndLbPair(me)).userPositions[0];
      if (left) return unseed(x, pool, left);
      if (o.live) { c.unseeded = true; save(); }
    }
    if (claimDue) await claim(x, mine);
    if (o.live && o.reshape !== false && now - (c.shapedAt || 0) >= 300) {
      c.shapedAt = now; c.elock ??= {};
      for (const l of mine) {
        const opt = elockOpts({ rpc: o.rpc, lock: { ...o.reshape, address: l.address.toBase58(), enabled: true } });
        l.chain ??= elockChain({ rpc: o.rpc, o: opt, me: me.toBase58() });
        await elockRound({ o: opt, me: me.toBase58(), chain: l.chain, signer: key, say: (m) => say(`${name}: ${m}`), send: (tx) => send(`${name}: re-morph`, tx.instructions),
          get: () => ({ elock: c.elock[opt.address] }), put: (p) => { c.elock[opt.address] = p.elock; save(); } });
      }
    }
  }

  /** Curve fees to Morph; pool and lock fees half to the creator, half to Morph. Small amounts wait. */
  async function claim(x, mine) {
    const { c, v, mint, dev, name } = x, min = o.minClaimSol * 1e9;
    if (num(v.partnerQuoteFee) >= min) await send(`${name}: claim Morph's curve fees, ${sol(num(v.partnerQuoteFee))} SOL`, [mkAta(treasury, mint), mkAta(treasury, SOL_MINT),
      gradIx("claim_curve_fees", [r(US), w(ata(treasury, mint)), w(ata(treasury, SOL_MINT)), r(mint), r(SOL_MINT), r(v.config), w(x.vpool), w(v.baseVault), w(v.quoteVault), r(DBC_AUTH), r(pda(["__event_authority"], DBC_ID)), r(DBC_ID), r(TOKEN_ID)])]);
    const [a, b] = await conn.getMultipleAccountsInfo([ata(dev, mint), ata(dev, SOL_MINT)]);
    if (!a || !b) { await send(`${name}: make its fee accounts`, [mkAta(dev, mint), mkAta(dev, SOL_MINT)]); if (!o.live) return; }
    for (const l of mine) for (const p of (await (await DLMM.create(conn, l.lbPair)).getPositionsByUserAndLbPair(l.address)).userPositions) {
      const d = p.positionData;
      if (num(d.feeX) || num(d.feeY)) await send(`${name}: claim its lock's fees`, [claimFeesIx({ b: l, pair: x.pair, position: p.publicKey, lo: d.lowerBinId, hi: d.upperBinId, devX: ata(dev, mint), devY: ata(dev, SOL_MINT) })]);
    }
    // locks that were opened and never filled: their positions' rent goes back to Morph
    for (const l of mine.filter((l) => !l.sealedFlag && !l.depositedX && !l.depositedY && x.now > l.createdAt + WINDOW)) {
      const at = ["sol", "coin"].map((k) => pda([k, l.address], GRAD)), have = await conn.getMultipleAccountsInfo(at), shut = at.filter((_, i) => have[i]);
      if (shut.length) await send(`${name}: close an unfilled lock's empty positions`, [...shut.map((position) => closePositionIx({ b: l, operator: me, dev, position })), gradIx("sweep_rent", [r(mint), w(dev), w(treasury), r(SystemProgram.programId)])]);
    }
    const split = async () => {
      for (const m of [SOL_MINT, mint]) {
        const amount = num((await conn.getTokenAccountBalance(ata(dev, m))).value.amount), isSol = m === SOL_MINT;
        if (amount * (isSol ? 1 : x.damm.price / 2 ** 64) >= min) await send(`${name}: split ${isSol ? `${sol(amount)} SOL` : `${Math.floor(amount / 1e6)} coins`} of fees with the creator`, [mkAta(v.creator, m), mkAta(treasury, m),
          gradIx("split_fees", [r(x.vpool), r(m), w(ata(dev, m)), r(dev), w(ata(v.creator, m)), w(ata(treasury, m)), r(TOKEN_ID)])]);
      }
    };
    await split();
    if (o.live) { c.claimedAt = x.now; save(); } // now: everything above is skipped when there's nothing in it, the next one never is
    await send(`${name}: claim its pool fees`, [gradIx("claim_pool_fees", [r(US), r(dev), w(ata(dev, mint)), w(ata(dev, SOL_MINT)), r(mint), r(SOL_MINT), w(x.damm.key), w(x.position), r(x.nft), w(dammVault(x, mint)), w(dammVault(x, SOL_MINT)), r(DAMM_AUTH), r(dammEvent), r(DAMM), r(TOKEN_ID)])]);
    await split();
  }

  /** Coins launched on the site from a moment on, oldest first: { coins: [{ mint, pool, at }], next }. Anything but a clear answer is an error. */
  async function site(since) {
    const r = await fetch(`${o.site}/api/morph-coins?since=${since}`, { signal: AbortSignal.timeout(20_000) }), j = await r.json().catch(() => null);
    if (!r.ok || !Array.isArray(j?.coins)) throw new Error(r.status === 404 ? "the launchpad is closed" : `the site answered ${r.status}`);
    if (j.next === undefined) throw new Error("the site is older than this bot: it needs its update first");
    return j;
  }

  const errors = new Map(); let busy = 0, limited = false, waiting = 0; // coins that failed: { n, until }; rounds in a row the RPC was too busy; coins over today's limit this round
  async function round() {
    if (!byte) {
      if (!(await get(GRAD))?.executable) throw new Error("morph-grad isn't at the address in gradbot.json");
      byte = (await conn.getMinimumBalanceForRentExemption(0)) / 128;
    }
    const has = await conn.getBalance(me); if (has < 0.2e9) sayNew("low", `Low on SOL: ${sol(has)} left. Send some to ${me.toBase58()}.`); else said.delete("low");
    for (const mint of o.coins) state.coins[mint] ??= {};
    if (o.site) try {
      // everything new since the last look, 10 minutes of overlap included; a new or lost state file starts at the very first coin.
      // Only coins launched through the site are in there, so strangers' coins with a record in morph-grad are left alone
      for (let next = Math.max(0, (state.since ?? 0) - 600_000); next !== null;) {
        const j = await site(next);
        for (const c of j.coins) { (state.coins[c.mint] ??= {}).vpool = c.pool; // (an address whose first launch never landed can come again: the newest is the one)
          state.since = Math.max(state.since ?? 0, c.at); }
        next = j.next;
      }
      state.known = true; said.delete("site");
    } catch (e) { sayNew("site", `The site's coins can't be looked up (${errorText(e)}). Until they can, it only takes care of the coins ${state.known ? "it already knows" : "named in \"coins\" in gradbot.json: this folder has no record of earlier ones"}.`); }
    // open locks first, then the coin closest to its 7 days
    const now = Number((await get(SYSVAR_CLOCK_PUBKEY)).data.readBigInt64LE(32)), held = (c) => (c.hold?.until > now ? c.hold : null);
    const known = Object.entries(state.coins).sort(([, a], [, b]) => !!held(b)?.open - !!held(a)?.open || (a.at ?? Infinity) - (b.at ?? Infinity) || 0), infos = [];
    // coins still on their curve cost one shared read a round
    for (let i = 0; i < known.length; i += 100) infos.push(...(await conn.getMultipleAccountsInfo(known.slice(i, i + 100).map(([, c]) => (c.vpool ? pk(c.vpool) : SOL_MINT)))));
    ahead = waiting = 0;
    for (const [i, [mint, c]] of known.entries()) {
      try {
        if (Date.now() < (errors.get(mint)?.until ?? 0) && !held(c)?.open) continue;
        if (c.vpool && !num(readAcc(infos[i], "virtualPool", conn)?.poolState.finishCurveTimestamp ?? 0)) continue;
        if (!c.vpool) { const all = await conn.getProgramAccounts(DBC_ID, { filters: [{ dataSize: 424 }, { memcmp: { offset: 136, bytes: mint } }] }); if (!all.length) continue; c.vpool = all[0].pubkey.toBase58(); }
        await step(mint); errors.delete(mint);
      } catch (e) {
        if (e?.exit) throw e;
        const n = (errors.get(mint)?.n ?? 0) + 1; errors.set(mint, { n, until: Date.now() + Math.min(300, o.everySec * 2 ** (n - 1)) * 1000 - 1000 });
        sayNew(`${mint}!`, `${mint.slice(0, 8)}: ${errorText(e).replace(`${mint.slice(0, 8)}: `, "")}`); limited ||= BUSY.test(e?.message);
      } finally { ahead += held(c)?.lamports ?? 0; }
    }
    ahead = 0;
    if (waiting > 1) sayNew("queue", `${waiting} coins are waiting for today's limit. After 7 days anybody can lock them in Meteora's pool instead: think about a higher "maxSolPerDay".`); else said.delete("queue");
    save();
  }
  say(`Graduation bot: ${o.live ? `live, up to ${o.maxSolPerDay} SOL a day, and ${o.maxOfferSolPerDay} for offers` : "dry run (set \"live\": true to send)"}. Wallet ${me.toBase58()}.`);
  let beat = Date.now(); // a request that never answers would hold everything up: leave, and get restarted
  setInterval(() => { if (Date.now() - beat > 20 * 60_000) { say("Stuck for 20 minutes: starting again."); process.exit(1); } }, 60_000).unref();
  for (let fails = 0;;) {
    if (lost()) throw stop(3, "another copy was started in this folder, so this one stops");
    beat = Date.now();
    limited = false;
    try { await round(); fails = 0; said.delete("round"); } catch (e) { if (e?.exit) throw e; fails++; sayNew("round", `This round failed, trying again: ${errorText(e)}`); }
    busy = limited ? busy + 1 : 0;
    if (once) return;
    await sleep(Math.min(300, o.everySec * 2 ** Math.max(fails, busy)) * 1000);
  }
}

/** The settings, checked. Its errors never quote the files: they can hold an RPC URL with a key in it. */
export function readCfg(dir) {
  const read = (f, name) => {
    let text; try { text = decodeText(readFileSync(f)); } catch { throw stop(2, `${name} can't be opened.`); }
    try { const j = JSON.parse(text); if (j && typeof j === "object") return j; } catch { /* below */ }
    throw stop(2, `${name} can't be read: look for a missing comma or quote, and write folders with / instead of \\.`);
  };
  const cfg = existsSync(join(dir, "gradbot.json")) ? read(join(dir, "gradbot.json"), "gradbot.json") : {};
  if (!cfg.rpc && cfg.rpcFile) cfg.rpc = read(cfg.rpcFile, "The file named by \"rpcFile\"").rpc;
  for (const k of ["program", "treasury", "preset"]) if (cfg[k]) try { pk(cfg[k]); } catch { throw stop(2, `"${k}" in gradbot.json isn't an address.`); }
  if (cfg.rpc && !/^https?:\/\//.test(cfg.rpc)) throw stop(2, "The RPC address has to start with https://.");
  return { cfg, missing: ["rpc", "program", "treasury"].filter((k) => !cfg[k]) };
}

/** The bot's own wallet: made on the first run, in its own folder. Only its address is ever shown. */
export function ownKey(dir, say) {
  const file = join(dir, "keeper-key.txt");
  if (existsSync(file)) return readKey(readFileSync(file), { file: "keeper-key.txt", how: "Put your copy of that file back. If there is none, delete it: the bot makes a new wallet, and morph-grad has to be upgraded to its address." });
  const k = Keypair.generate();
  writeFileSync(file, bs58.encode(k.secretKey) + "\n", { flag: "wx", mode: 0o600 });
  say(`Made this bot its own wallet: ${k.publicKey.toBase58()}. Its key is in keeper-key.txt in this folder: keep a copy somewhere safe, and never use it for anything else.`);
  return k;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] || ".", say = (m) => { const line = `${new Date().toLocaleString()}  ${plain(m)}`; console.log(line); try { appendFileSync(join(dir, "gradbot-log.txt"), line + "\n"); } catch { /* the screen has it */ } };
  process.on("unhandledRejection", (e) => say(`Something failed in the background: ${errorText(e)}`));
  process.on("uncaughtException", (e) => { say(`Stopped: ${errorText(e)}`); process.exit(1); });
  // libraries write here too, raw: web3.js a line for each of its own retries when the RPC is busy
  console.error = console.warn = (...a) => { const m = a.map((x) => x?.message ?? x).join(" "); if (!/^Server responded with 429/.test(m)) say(errorText(m)); };
  try {
    const held = await takeLock(join(dir, "gradbot.lock"), { say });
    if (!held) throw stop(3, "another copy is already running in this folder");
    const key = (() => { try { return ownKey(dir, say); } catch (e) { throw stop(2, e.message); } })(), { cfg, missing } = readCfg(dir);
    if (missing.length) throw stop(2, `gradbot.json still needs ${missing.map((k) => (k === "rpc" ? '"rpc" (or "rpcFile")' : `"${k}"`)).join(", ")}. This bot's wallet is ${key.publicKey.toBase58()}: morph-grad has to be built with it as the keeper. Send ${START_SOL} SOL to it to start with, enough for the first few coins.`);
    await gradbot({ dir, cfg, key, say, once: process.argv.includes("--once"), lost: held.lost });
    process.exit(0);
  } catch (e) { say(`Stopped: ${errorText(e, 600)}`); process.exit(e?.exit ?? 1); }
}
