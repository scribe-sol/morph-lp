// GET /api/radar?pool=<Meteora DLMM pool>[&mint=<coin>]
// Rug Radar: reads every liquidity position in a coin's pool straight from Solana and flags what an LP should
// know before putting money next to it:
//   - how much of the pool's liquidity one wallet holds (and whether that wallet launched the coin)
//   - how much of it is locked, and until when (Meteora position locks; Morph Bonds once they exist)
//   - slow partial withdrawals: the biggest wallets' liquidity is snapshotted once a day, and a steady drop shows up
//   - whether the coin's mint or freeze authority is still live
// Read-only. Everything it says can be checked on-chain; the position addresses are returned.
import { getStore } from "@netlify/blobs";
import { PublicKey } from "@solana/web3.js";
import dlmmPkg from "../lib/dlmm-sdk.cjs";
import { creatorOf } from "../lib/creator.mjs";
import { handleCached, HttpError, loadPool, pubkey } from "../lib/dlmm.mjs";
import { LOCK_PROGRAMS, decodeLock } from "../lib/lock.mjs";

const { wrapPosition, createProgram, LBCLMM_PROGRAM_IDS } = dlmmPkg;
const LB = new PublicKey(LBCLMM_PROGRAM_IDS["mainnet-beta"]);
const POS_DISC = "LgkNAEYaVX3"; // base58 of the positionV2 account discriminator [117,176,212,199,245,180,133,182]
const SOL = "So11111111111111111111111111111111111111112";
const DAY = 86_400_000;
// Morph Liquidity Bond program (bond/ in this repo). Unset until it passes an outside audit and is on mainnet;
// until then no wallet is read as bonded.
const BOND_PROGRAM = process.env.MORPH_BOND_PROGRAM || "J1wYTPe4CkK2QDzFS9wRWaviXW2bpyTotMx8NpuAkyz8"; // Liquidity Bond, immutable on mainnet
const BOND_DISC = [224, 128, 48, 251, 182, 246, 111, 196]; // sha256("account:Bond")[0..8]
const num = (v) => Number(v?.toString?.() ?? v ?? 0);
const r4 = (v) => Math.round(v * 1e4) / 1e4;

export default handleCached(300, async (req) => {
  const u = new URL(req.url);
  const pool = pubkey(u.searchParams.get("pool"), "pool").toBase58();
  const { conn, dlmm } = await loadPool(pool);
  const mx = dlmm.tokenX.publicKey.toBase58(), my = dlmm.tokenY.publicKey.toBase58();
  if (mx !== SOL && my !== SOL) throw new HttpError(400, "Rug Radar reads SOL pools");
  const coin = mx === SOL ? my : mx, coinIsX = coin === mx;
  const decX = dlmm.tokenX.mint.decimals, decY = dlmm.tokenY.mint.decimals;
  const active = dlmm.lbPair.activeId, binStep = dlmm.lbPair.binStep;
  const priceYperX = Math.pow(1 + binStep / 10_000, active) * Math.pow(10, decX - decY);
  const toSol = (x, y) => (coinIsX ? x * priceYperX + y : x + (priceYperX > 0 ? y / priceYperX : 0)); // human amounts

  // 1) every position in this pool (discriminator + pool address at offset 8)
  const accts = await conn.getProgramAccounts(LB, { filters: [{ memcmp: { offset: 0, bytes: POS_DISC } }, { memcmp: { offset: 8, bytes: pool } }] });
  const program = createProgram(conn);
  const now = Math.floor(Date.now() / 1000);
  const slot = await conn.getSlot().catch(() => 0);
  const raw = [];
  for (const { pubkey: key, account } of accts) {
    try {
      const w = wrapPosition(program, key, account);
      const lock = num(w.lockReleasePoint());
      raw.push({ address: key.toBase58(), owner: w.owner().toBase58(), lower: num(w.lowerBinId()), upper: num(w.upperBinId()), shares: w.liquidityShares().map(num), lock });
    } catch { /* not readable */ }
  }

  // 2) value each position from its share of each bin (bins read once for the whole range, capped)
  let positions = [];
  if (raw.length) {
    const lo = Math.max(Math.min(...raw.map((p) => p.lower)), active - 1500), hi = Math.min(Math.max(...raw.map((p) => p.upper)), active + 1500);
    const { bins } = await dlmm.getBinsBetweenLowerAndUpperBound(lo, hi);
    const byId = new Map(bins.map((b) => [b.binId, b]));
    // a lock point is a slot or a unix time, depending on the pool's activation type (0 = slots, 1 = time)
    const byTime = Number(dlmm.lbPair.activationType) === 1;
    const isLocked = (p) => p.lock > 0 && (byTime ? p.lock > now : p.lock > slot);
    const unlockAt = (p) => (byTime ? p.lock * 1000 : Date.now() + (p.lock - slot) * 400); // slots ≈ 0.4 s
    positions = raw.map((p) => {
      let x = 0, y = 0;
      p.shares.forEach((s, i) => {
        const b = byId.get(p.lower + i);
        if (!b || !s) return;
        const sup = num(b.supply);
        if (!(sup > 0)) return;
        const f = s / sup;
        x += (f * num(b.xAmount)) / 10 ** decX; y += (f * num(b.yAmount)) / 10 ** decY;
      });
      const locked = isLocked(p);
      return { address: p.address, owner: p.owner, valueSol: toSol(x, y), locked, unlock: locked ? unlockAt(p) : null };
    }).filter((p) => p.valueSol > 1e-9);
  }
  // 2b) positions owned by a Morph Liquidity Bond or an Evolving Lock are locked until its unlock date, whatever the position says
  const bonds = await readBonds(conn, [...new Set(positions.map((p) => p.owner))], pool);
  for (const p of positions) {
    const b = bonds.get(p.owner);
    if (b && b.unlockAt > Date.now()) { p.locked = true; p.unlock = b.unlockAt === Infinity ? p.unlock : Math.min(p.unlock || Infinity, b.unlockAt); p.bond = true; }
  }
  const total = positions.reduce((t, p) => t + p.valueSol, 0);
  const owners = new Map();
  for (const p of positions) { const o = owners.get(p.owner) || { owner: p.owner, valueSol: 0, lockedSol: 0, positions: 0 }; o.valueSol += p.valueSol; if (p.locked) o.lockedSol += p.valueSol; o.positions++; owners.set(p.owner, o); }
  const ranked = [...owners.values()].sort((a, b) => b.valueSol - a.valueSol);
  const lockedSol = positions.filter((p) => p.locked).reduce((t, p) => t + p.valueSol, 0);
  const nextUnlock = positions.filter((p) => p.locked && p.unlock).map((p) => p.unlock).sort((a, b) => a - b)[0] || null;

  // 3) who launched the coin, and its authorities
  const [dev, mintInfo] = await Promise.all([
    creatorOf(conn, new PublicKey(coin)).then((r) => r?.creator || null).catch(() => null),
    conn.getParsedAccountInfo(new PublicKey(coin)).then((r) => r.value?.data?.parsed?.info || null).catch(() => null),
  ]);
  const mintLive = !!mintInfo?.mintAuthority, freezeLive = !!mintInfo?.freezeAuthority;

  // 4) daily snapshots of the biggest wallets, to catch slow partial withdrawals. Liquidity is revalued at today's
  // price both times, so a price move alone doesn't look like a withdrawal (trading inside the range still can).
  const store = (() => { try { return getStore({ name: "radar" }); } catch { return null; } })();
  let history = [];
  if (store) {
    history = (await store.get(pool, { type: "json" }).catch(() => null)) || [];
    const today = new Date().toISOString().slice(0, 10);
    const top = ranked.slice(0, 10).map((o) => [o.owner, r4(o.valueSol)]);
    if (!history.length || history.at(-1).day !== today) {
      history.push({ day: today, at: Date.now(), totalSol: r4(total), price: priceYperX, top });
      history = history.slice(-30);
      await store.setJSON(pool, history).catch(() => {});
    }
  }
  const drains = [];
  const weekAgo = history.find((h) => Date.now() - h.at <= 8 * DAY && Date.now() - h.at >= 2 * DAY);
  if (weekAgo) {
    for (const [owner, then] of weekAgo.top) {
      const nowV = owners.get(owner)?.valueSol || 0;
      if (then >= Math.max(0.5, total * 0.05) && nowV < then * 0.7) drains.push({ owner, fromSol: then, toSol: r4(nowV), since: weekAgo.day, dev: owner === dev });
    }
  }

  // 5) the flags, in plain words
  const share = (v) => (total > 0 ? Math.round((v / total) * 100) : 0);
  const big = ranked.find((o) => !(o.lockedSol >= o.valueSol * 0.999)); // the biggest holder that could pull: a lock can't
  const flags = [], notes = [];
  if (big && total > 0) {
    const pct = share(big.valueSol), who = big.owner === dev ? "the wallet that launched the coin" : "one wallet";
    if (pct >= 80) flags.push(`${pct}% of this pool's liquidity is held by ${who}`);
    else if (pct >= 50) notes.push(`${pct}% of this pool's liquidity is held by ${who}`);
  }
  if (total > 0) {
    const lp = share(lockedSol);
    if (lp === 0) notes.push("none of the pool's liquidity is locked: it can be pulled at any time");
    else notes.push(`${lp}% of the liquidity is locked${nextUnlock ? `, first unlock ${new Date(nextUnlock).toISOString().slice(0, 10)}` : ""}`);
  } else flags.push("this pool has almost no liquidity in it");
  for (const d of drains) flags.push(`${d.dev ? "the wallet that launched the coin" : "a top liquidity wallet"} cut its liquidity from ${d.fromSol} to ${d.toSol} SOL (at today's price) since ${d.since}`);
  if (mintLive) flags.push("the mint authority is live: more of this coin can be made");
  if (freezeLive) flags.push("the freeze authority is live: holders' coins can be frozen");

  return {
    pool, coin, dev, at: Date.now(),
    totalSol: r4(total), positions: positions.length, wallets: ranked.length,
    top: ranked.slice(0, 5).map((o) => ({ owner: o.owner, valueSol: r4(o.valueSol), sharePct: share(o.valueSol), lockedSol: r4(o.lockedSol), positions: o.positions, dev: o.owner === dev })),
    lockedSol: r4(lockedSol), lockedPct: share(lockedSol), nextUnlock,
    mintAuthority: mintLive, freezeAuthority: freezeLive,
    bonds: [...bonds.values()].filter((b) => !b.evolving && b.unlockAt > Date.now()).map((b) => ({
      ...b, valueSol: r4(positions.filter((p) => p.owner === b.bond).reduce((t, p) => t + p.valueSol, 0)),
    })),
    drains, watchingSince: history[0]?.day || null,
    flags, notes,
  };
});

// A bond account (simple lock): 8-byte discriminator, then dev, lb_pair, mint_x, mint_y, vault_x, vault_y (32 each),
// id u64, lock_days u16, created_at i64, unlock_at i64, sealed bool (see bond/programs/morph-bond/src/lib.rs).
// Liquidity in a bond's positions can't be removed before unlock_at, sealed or not; sealed means its shape is final.
export async function readBonds(conn, owners, pool) {
  const out = new Map();
  if (!BOND_PROGRAM || !owners.length) return out;
  for (let i = 0; i < owners.length; i += 100) {
    const keys = owners.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(keys.map((k) => new PublicKey(k))).catch(() => []);
    infos.forEach((a, j) => {
      if (a?.owner.toBase58() === LOCK_PROGRAMS["mainnet-beta"]) { // an Evolving Lock: a keeper may reshape it, nobody can take it out early
        const l = decodeLock(a.data);
        if (l && l.lbPair.toBase58() === pool) out.set(keys[j], { evolving: true, unlockAt: l.permanent ? Infinity : l.unlockAt * 1000 });
        return;
      }
      if (!a || a.owner.toBase58() !== BOND_PROGRAM || a.data.length < 244) return;
      const d = a.data;
      if (BOND_DISC.some((v, k) => d[k] !== v)) return;
      if (new PublicKey(d.subarray(40, 72)).toBase58() !== pool) return;
      out.set(keys[j], {
        bond: keys[j],
        dev: new PublicKey(d.subarray(8, 40)).toBase58(),
        lockDays: d.readUInt16LE(208),
        lockedAt: Number(d.readBigInt64LE(210)) * 1000,
        unlockAt: Number(d.readBigInt64LE(218)) * 1000,
        sealed: d[226] === 1 || Date.now() >= Number(d.readBigInt64LE(210)) * 1000 + 3_600_000, // placement closes 1h after creation
      });
    });
  }
  return out;
}

export const config = { path: "/api/radar" };
