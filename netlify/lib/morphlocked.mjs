// Where a graduated Morph Liquidity coin's liquidity is, read from chain: its Evolving Lock, the part locked in Meteora's
// DAMM v2 pool, or what the lock is still waiting for. Reads only. The rules for the lock are morph-grad's, as the graduation
// bot (keeper-src/gradbot.mjs) follows them; test/morphpad-graduated.test.mjs compares the two.
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { DAMM_V2_MIGRATION_FEE_ADDRESS, deriveDammV2PoolAddress } from "@meteora-ag/dynamic-bonding-curve-sdk";
import { createProgram, DLMM } from "./dlmm.mjs";
import { binArraysFor, TOKEN22_ID } from "./bond.mjs";
import { decodeLock, LOCK_ACCOUNT_SIZE, LOCK_PROGRAMS, priceBandBins } from "./lock.mjs";
import { lockPoolOf, lockStateOf, priceOf, SOL_MINT } from "./morphpad.mjs";
import { FALLBACK_DAYS, GRAD_PROGRAM, LOCK_POOL, MAX_RISE, SUPPLY } from "./morphterms.mjs";

const DAMM = new PublicKey("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"), LOCK = new PublicKey(LOCK_PROGRAMS["mainnet-beta"]);
const pda = (seeds, id) => PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : new PublicKey(s).toBuffer())), new PublicKey(id))[0];
const r128 = (d, o) => d.readBigUInt64LE(o) + (d.readBigUInt64LE(o + 8) << 64n);
const READINGS = 12, MAX_GAP = 900, WINDOW = 3600, Q64 = 2 ** 64;

/** The Meteora pool each graduated coin moved to: mint → { key, sqrt, priceSol, at }. Whoever migrated it chose which of
 *  Meteora's settings accounts to use, and with it the pool's address; only Meteora's curve program can make one there. */
export async function dammPools(conn, mints) {
  const all = mints.flatMap((mint) => DAMM_V2_MIGRATION_FEE_ADDRESS.map((c) => ({ mint, key: deriveDammV2PoolAddress(c, new PublicKey(mint), SOL_MINT) }))), out = new Map();
  for (let i = 0; i < all.length; i += 100) (await conn.getMultipleAccountsInfo(all.slice(i, i + 100).map((p) => p.key))).forEach((a, j) => {
    const { mint, key } = all[i + j]; if (!a?.owner.equals(DAMM)) return;
    const sqrt = r128(a.data, 456); out.set(mint, { key, sqrt, priceSol: priceOf(sqrt), at: Number(a.data.readBigUInt64LE(472)) });
  });
  return out;
}
const REAL = 0.001; // of everything in the lock pool. The lock spreads over about 140 bins, so an ordinary one holds 0.5% to 1%
/** Each graduated coin's live price: mint → { ...its Meteora pool, priceSol }. Once its Evolving Lock is sealed most of its liquidity is
 *  in the lock pool, so the price is that pool's. But anyone can move a pool over empty bins for free, and leave some dust there: the
 *  price only counts where the bin holds a real part of the pool, and before the seal it never does. Then it's Meteora's pool's. */
export async function livePools(conn, mints, { program = GRAD_PROGRAM, preset = LOCK_POOL.preset } = {}) {
  const pools = await dammPools(conn, mints), many = async (keys) => { const out = []; for (let i = 0; i < keys.length; i += 100) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + 100)))); return out; };
  try {
    const recs = (await conn.getProgramAccounts(new PublicKey(program), { filters: [{ dataSize: 370 }, ...(mints.length === 1 ? [{ memcmp: { offset: 72, bytes: mints[0] } }] : [])] }))
      .map((a) => ({ mint: new PublicKey(a.account.data.subarray(72, 104)).toBase58(), lock: new PublicKey(a.account.data.subarray(321, 353)) })).filter((g) => pools.has(g.mint) && !g.lock.equals(PublicKey.default));
    const locks = await many(recs.map((g) => g.lock)), done = [...new Set(recs.filter((_, i) => locks[i]?.owner.equals(LOCK) && decodeLock(locks[i].data)?.sealedFlag).map((g) => g.mint))];
    const coder = done.length ? createProgram(conn).coder.accounts : null, keys = done.map((m) => lockPoolOf(m, preset)), pairs = (await many(keys)).map((a, i) => (lockStateOf(a, done[i]) === "ready" ? coder.decode("lbPair", a.data) : null));
    const got = await many(pairs.flatMap((p, i) => (p ? [binArraysFor(keys[i], p.activeId, p.activeId)[0], p.reserveX, p.reserveY] : [keys[i], keys[i], keys[i]])));
    done.forEach((m, i) => {
      const p = pairs[i], id = p?.activeId, [array, x, y] = got.slice(3 * i, 3 * i + 3), bin = p && array && x && y && coder.decode("binArray", array.data).bins[((id % 70) + 70) % 70];
      const worth = (coins, sol) => Number(coins) * pools.get(m).priceSol * 1e3 + Number(sol), all = bin ? worth(x.data.readBigUInt64LE(64), y.data.readBigUInt64LE(64)) : 0; // in lamports, coins at Meteora's pool's price: not at the one in question
      if (all > 0 && worth(bin.amountX, bin.amountY) >= REAL * all) pools.set(m, { ...pools.get(m), priceSol: (1 + p.binStep / 1e4) ** id / 1e3 }); // (lamports per millionth of a coin)
    });
  } catch { /* Meteora's pool has a price too */ }
  return pools;
}
/** A graduated coin's price and market cap; null when they couldn't be read, never the old curve's. */
export const atMarket = (coin, live) => ({ ...coin, priceSol: live?.priceSol ?? null, capSol: live ? live.priceSol * SUPPLY : null });

/** What morph-grad recorded about a coin (its Grad account). */
export function readRecord(d) {
  return { position: new PublicKey(d.subarray(40, 72)), start: Number(r128(d, 104)), prices: Array.from({ length: READINGS }, (_, i) => Number(r128(d, 120 + 16 * i))), lastAt: Number(d.readBigInt64LE(312)), count: d[320], openedAt: Number(d.readBigInt64LE(353)) };
}
/** What the lock is waiting for, in one line. price: the pool's, as the program counts it (Q64). */
export function waitingFor({ record: g, now, price, pair }) {
  const n = g && now - g.lastAt <= MAX_GAP ? g.count : 0;
  if (n < READINGS) return `Waiting for price readings: ${n} of ${READINGS} so far, one about every 6 minutes.`;
  const lo = Math.min(...g.prices), hi = Math.max(...g.prices), band = priceBandBins(pair.binStep), ref = pair.vParameters.indexReference;
  if (hi > 2 * lo || price < lo * 0.95 || price > hi * 1.05) return "Waiting for the price to settle: it is moving too much.";
  if (lo > g.start * MAX_RISE) return `Waiting for the price: it is over ${MAX_RISE} times the graduation price.`;
  if (!(Number(pair.vParameters.lastUpdateTimestamp) > 0)) return "Waiting for the first trade in its lock pool. Anyone can make it.";
  for (let b = ref - band; b <= ref + band; b++) if (Math.abs(((1 + pair.binStep / 1e4) ** b * Q64) / price - 1) <= 0.05) return "";
  return "Waiting for a trade in its lock pool near the coin's price.";
}

const found = new Map(); // mint → its position in Meteora's pool, which never changes
/** The position the graduated liquidity came in: the biggest of ours in that pool, since anyone can give our address a small one. */
async function positionOf(conn, mint, damm, program, records) {
  const key = `${program}:${mint}`; if (found.has(key)) return found.get(key);
  let keys = records.map((g) => g.position);
  if (!keys.length) keys = (await conn.getTokenAccountsByOwner(pda(["authority"], program), { programId: TOKEN22_ID })).value.map((a) => pda(["position", a.account.data.subarray(0, 32)], DAMM));
  let best = null;
  for (let i = 0; i < keys.length; i += 100) (await conn.getMultipleAccountsInfo(keys.slice(i, i + 100))).forEach((a, j) => {
    if (!a?.owner.equals(DAMM) || !new PublicKey(a.data.subarray(8, 40)).equals(damm.key)) return;
    const size = r128(a.data, 152) + r128(a.data, 184); if (!best || size > best.size) best = { key: keys[i + j], size };
  });
  if (best) found.set(key, best.key);
  return best?.key ?? null;
}
/** { state, sol, coins, locks, pool, meteora: { pool, sol, coins }, waiting, fallbackAt }
 *  state: "locked" (all of it, and an Evolving Lock holds some), "meteora" (all locked in Meteora's pool), "making" (part of it can
 *  still move, only into a lock; waiting says why it hasn't; noLock: it isn't getting one, and goes to Meteora's permanent lock). sol, coins: what the locks hold now, null when that couldn't be read. */
export async function whereIsIt(conn, { mint, lock }, damm, { program = GRAD_PROGRAM, preset = LOCK_POOL.preset } = {}) {
  const dev = pda(["dev", new PublicKey(mint)], program), pairKey = lockPoolOf(mint, preset);
  const [recs, held] = await Promise.all([
    conn.getProgramAccounts(new PublicKey(program), { filters: [{ dataSize: 370 }, { memcmp: { offset: 72, bytes: mint } }] }),
    conn.getProgramAccounts(LOCK, { filters: [{ dataSize: LOCK_ACCOUNT_SIZE }, { memcmp: { offset: 8, bytes: dev.toBase58() } }] }),
  ]);
  const records = recs.map((a) => readRecord(a.account.data)), at = await positionOf(conn, mint, damm, program, records);
  if (!at) throw new Error("its position wasn't found");
  const [pos, clock, pairAcc] = await conn.getMultipleAccountsInfo([at, SYSVAR_CLOCK_PUBKEY, pairKey]), now = Number(clock.data.readBigInt64LE(32));
  const free = r128(pos.data, 152), kept = r128(pos.data, 184), sqrt = Number(damm.sqrt), g = records.find((x) => x.position.equals(at));
  // opened locks that were never filled hold nothing. What they hold is read from their positions: morph-grad's moves don't
  // show in a lock's own deposit numbers. Unreadable: only a sealed lock is known to be filled, and without one nothing is claimed
  const locks = held.map((a) => ({ key: a.pubkey, ...decodeLock(a.account.data) })).filter((l) => l.permanent && l.lbPair.equals(pairKey));
  const got = locks.length ? await inLocks(conn, pairKey, locks).catch(() => null) : [], mine = locks.filter((l, i) => l.sealedFlag || (got && got[i].filled));
  if (!got && !mine.length && free === 0n) throw new Error("its locks couldn't be read");
  const sum = (k) => (got ? locks.reduce((n, l, i) => n + (mine.includes(l) ? got[i][k] : 0), 0) : null);
  const out = { state: free > 0n ? "making" : mine.length ? "locked" : "meteora", locks: mine.map((l) => String(l.key)), pool: String(pairKey), fallbackAt: (damm.at + FALLBACK_DAYS * 86_400) * 1000,
    meteora: { pool: String(damm.key), sol: (Number(kept) * (sqrt / Q64)) / Q64 / 1e9, coins: Number(kept) / sqrt / 1e6 } };
  if (mine.length) Object.assign(out, { sol: sum("sol"), coins: sum("coins") });
  if (free > 0n) Object.assign(out, waiting(lockStateOf(pairAcc, mint)));
  return out;

  function waiting(poolState) {
    const open = g && now < g.openedAt + WINDOW, last = `${FALLBACK_DAYS} days after it graduated anyone can lock all of it for good in Meteora's pool instead.`;
    if (!open && now >= damm.at + FALLBACK_DAYS * 86_400) return { noLock: true, waiting: `${FALLBACK_DAYS} days are over: anyone can now lock all of it for good in Meteora's pool.` };
    if (lock === "low" && !g) return { noLock: true, waiting: `Its trading fees are too small to pay for an Evolving Lock. ${last}` };
    if (poolState !== "ready") return { noLock: true, waiting: `Its lock pool ${poolState === "wrong" ? "was opened the wrong way round" : "isn't open"}, so it can't get an Evolving Lock. ${last}` };
    const why = waitingFor({ record: g, now, price: (sqrt / Q64) * sqrt, pair: createProgram(conn).coder.accounts.decode("lbPair", pairAcc.data) });
    return { waiting: why || (open ? "Its lock is open and the liquidity is moving in now." : "Everything is ready. The lock is made next.") };
  }
}
/** What each lock holds: in its positions, and between two moves in its vaults. The coin is the pool's first token (lockStateOf). */
async function inLocks(conn, pairKey, locks) {
  const [pool, vaults] = await Promise.all([DLMM.create(conn, pairKey), conn.getMultipleAccountsInfo(locks.flatMap((l) => [l.vaultX, l.vaultY]))]), idle = vaults.map((a) => (a ? Number(a.data.readBigUInt64LE(64)) : 0));
  return Promise.all(locks.map(async (l, i) => {
    const all = (await pool.getPositionsByUserAndLbPair(l.key)).userPositions.map((p) => p.positionData), x = all.reduce((n, p) => n + Number(p.totalXAmount), 0), y = all.reduce((n, p) => n + Number(p.totalYAmount), 0);
    return { filled: x + y > 0, coins: (x + idle[2 * i]) / 1e6, sol: (y + idle[2 * i + 1]) / 1e9 };
  }));
}
const settled = new Map(); // the answer for a coin that has nothing left to move, for 30 seconds
export async function afterGraduation(conn, coin) {
  const damm = (await livePools(conn, [coin.mint]).catch(() => new Map())).get(coin.mint), old = settled.get(coin.mint);
  let where = old && Date.now() - old.t < 30_000 ? old.v : null;
  if (!where && damm) { where = await whereIsIt(conn, coin, damm).catch(() => null); if (settled.size > 500) settled.clear(); if (where && where.state !== "making" && where.sol !== null) settled.set(coin.mint, { t: Date.now(), v: where }); }
  return { ...atMarket(coin, damm), where };
}
