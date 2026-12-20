// Where a coin trades, and whether it has graduated (roadmap Phase 8 "Atlas": graduation side pools; Raydium CLMM, then
// Orca). Used by GET /api/venues (netlify/functions/venues.mjs), Discover (netlify/lib/discover.mjs) and the Pool Risk
// Score (netlify/lib/risk.mjs). Read-only: no wallet, no keys, nothing is built or signed here. Unit-tested with
// fixtures in test/venues.test.mjs.
//
// What it reads (all public):
//   1. DexScreener  GET https://api.dexscreener.com/tokens/v1/solana/<mint>  → every market the coin trades in (pump.fun
//      curve, PumpSwap, Raydium AMM / CPMM / CLMM / LaunchLab, Orca, Meteora DLMM / DAMM), with liquidity, volume and
//      when each market opened. Its dexId and labels only name a venue; the program that owns the pool account (read
//      on-chain, step 4) wins when it can be read.
//   2. Raydium API v3  GET https://api-v3.raydium.io/pools/info/list-v2?mint1=&mint2=  (the endpoint the pinned Raydium
//      SDK uses) → Raydium pools for coin/SOL: CLMM fee tier and tick spacing, 24h volume and fees, TVL, and which pool a
//      LaunchLab coin migrated into (launchMigratePool).
//   3. Orca API  GET https://api.orca.so/v2/solana/pools/search?query=<mint> → Orca Whirlpools for coin/SOL: fee tier,
//      tick spacing, TVL, 24h volume and fees.
//   4. Solana RPC getMultipleAccounts: the coin's pump.fun bonding curve (is it complete?), its Raydium LaunchLab pool
//      (status: 0 trading on the curve, 1 migrating, 2 migrated), its canonical PumpSwap pool, and the top Raydium CLMM
//      and Orca pools themselves (owner program, mints, price), so a pool is only called coin/SOL when Solana agrees.
// Every outside answer is data: strings are cleaned and cut short, numbers checked, addresses must be base58.
//
// Morph deploys only on Meteora DLMM today. Raydium CLMM and Orca pools are shown read-only (their numbers, and a fee
// estimate for 1 SOL from the same model as Discover), never as somewhere Morph's shapes already run.
import { PublicKey } from "@solana/web3.js";
import { estimateProfit, KEEPER_REMORPH_SOL } from "./profit.mjs";

export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const USD1 = "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB";
const DEFAULT_KEY = "11111111111111111111111111111111";
export const DEX_API = "https://api.dexscreener.com";
export const RAYDIUM_API = "https://api-v3.raydium.io";
export const ORCA_API = "https://api.orca.so/v2/solana";
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isB58 = (s) => typeof s === "string" && B58.test(s);
const num = (x) => { const n = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN; return Number.isFinite(n) ? n : null; };
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
export function clean(s, max = 40) {
  if (typeof s !== "string") return "";
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().slice(0, max);
}
const ms = (t) => { const n = num(t); return n > 0 ? (n < 1e12 ? n * 1000 : n) : null; };

// ---- venues ---------------------------------------------------------------------------------------------------------
// Program ids (checked against each project's docs / pinned SDKs): the account owner of a pool says which venue it is.
export const PROGRAMS = Object.freeze({
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "meteora-dlmm",
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "meteora-damm",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "meteora-damm",
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: "meteora-dbc",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "raydium-clmm",
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: "raydium-cpmm",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "raydium-amm",
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: "launchlab",
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "orca",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "pumpswap",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "pumpfun",
});
export const PROGRAM_OF = Object.freeze(Object.fromEntries(Object.entries(PROGRAMS).filter(([, v]) => v !== "meteora-damm").map(([k, v]) => [v, k])));
/** label: what the page shows. curve: a launchpad's bonding curve (not a pool anyone can LP). morph: Morph deploys there. */
export const VENUES = Object.freeze({
  "meteora-dlmm": { label: "Meteora DLMM", morph: true },
  "meteora-damm": { label: "Meteora DAMM" },
  "meteora-dbc": { label: "Meteora launch curve", curve: true },
  "raydium-clmm": { label: "Raydium CLMM", readOnly: true },
  "raydium-cpmm": { label: "Raydium CPMM" },
  "raydium-amm": { label: "Raydium AMM" },
  launchlab: { label: "Raydium LaunchLab curve", curve: true },
  orca: { label: "Orca Whirlpool", readOnly: true },
  pumpswap: { label: "PumpSwap" },
  pumpfun: { label: "pump.fun curve", curve: true },
  other: { label: "Other" },
});
export const venueLabel = (v) => VENUES[v]?.label || VENUES.other.label;

/** A DexScreener pair → a venue key from its dexId and labels (a name only; the pool's owner program wins when read). */
export function dexVenue(p) {
  const id = String(p?.dexId || "").toLowerCase();
  const labels = (Array.isArray(p?.labels) ? p.labels : []).map((l) => String(l).toLowerCase());
  const has = (re) => labels.some((l) => re.test(l));
  if (id === "pumpfun" || id === "pump.fun" || id === "pumpdotfun") return "pumpfun";
  if (id === "pumpswap") return "pumpswap";
  if (id === "launchlab" || (id === "raydium" && has(/launch/))) return "launchlab";
  if (id === "raydium") return has(/clmm|concentrated/) ? "raydium-clmm" : has(/cpmm/) ? "raydium-cpmm" : "raydium-amm";
  if (id === "orca") return "orca";
  if (id === "meteora") return has(/dlmm/) ? "meteora-dlmm" : has(/dbc|bonding/) ? "meteora-dbc" : "meteora-damm";
  if (id === "meteoradbc" || id === "meteora-dbc") return "meteora-dbc";
  return "other";
}

/** DexScreener's pairs → this coin's markets: { pool, venue, quote, liquidityUsd, volume24hUsd, createdMs, from }. */
export function marketsFromDex(mint, pairs) {
  const out = [], seen = new Set();
  for (const p of Array.isArray(pairs) ? pairs : Array.isArray(pairs?.pairs) ? pairs.pairs : []) {
    if (!p || p.chainId !== "solana" || !isB58(p.pairAddress) || seen.has(p.pairAddress)) continue;
    const base = p.baseToken?.address, quote = p.quoteToken?.address;
    if (base !== mint && quote !== mint) continue;
    seen.add(p.pairAddress);
    const other = base === mint ? p.quoteToken : p.baseToken;
    out.push({
      pool: p.pairAddress, venue: dexVenue(p), quote: other?.address === SOL ? "SOL" : other?.address === USDC ? "USDC" : clean(other?.symbol, 12) || "?",
      quoteMint: isB58(other?.address) ? other.address : null,
      liquidityUsd: Math.max(0, num(p.liquidity?.usd) ?? 0), volume24hUsd: Math.max(0, num(p.volume?.h24) ?? 0),
      createdMs: ms(p.pairCreatedAt), from: "dexscreener",
    });
  }
  return out;
}

// ---- Raydium API v3 -------------------------------------------------------------------------------------------------
/** The pinned SDK's search: pools of this coin against SOL (mints sorted, as the SDK sends them), deepest first. */
export function raydiumUrl(mint) {
  const [a, b] = mint < SOL ? [mint, SOL] : [SOL, mint];
  return `${RAYDIUM_API}/pools/info/list-v2?size=50&mint1=${a}&mint2=${b}&sortField=liquidity&sortType=desc`;
}
/** Fee as a fraction (0.0025 = 0.25%). Raydium's feeRate is a fraction; its config.tradeFeeRate is in millionths. */
const feeFrac = (fraction, millionths) => {
  const f = num(fraction); if (f != null && f > 0 && f < 0.5) return f;
  const m = num(millionths); return m != null && m > 0 && m < 500_000 ? m / 1e6 : null;
};
/**
 * Raydium's answer → coin/SOL pools: { pool, venue, feePct, tickSpacing, tvlUsd, volume24hUsd, fees24hUsd, priceSol,
 * migrated, createdMs, from }. A pool only counts when its programId is the venue's own program.
 */
export function raydiumPools(mint, answer) {
  const page = answer?.data && typeof answer.data === "object" && !Array.isArray(answer.data) ? answer.data : answer;
  const rows = Array.isArray(page?.data) ? page.data : Array.isArray(page) ? page : [];
  const out = [], seen = new Set();
  for (const p of rows) {
    if (!p || typeof p !== "object" || !isB58(p.id) || seen.has(p.id)) continue;
    const venue = PROGRAMS[p.programId];
    if (venue !== "raydium-clmm" && venue !== "raydium-cpmm" && venue !== "raydium-amm") continue;
    const a = p.mintA?.address, b = p.mintB?.address;
    const coinIsA = a === mint && b === SOL, coinIsB = b === mint && a === SOL;
    if (!coinIsA && !coinIsB) continue;
    seen.add(p.id);
    const price = num(p.price); // mintB per mintA
    const fee = feeFrac(p.feeRate, p.config?.tradeFeeRate);
    out.push({
      pool: p.id, venue, feePct: fee != null ? Math.round(fee * 1e6) / 1e4 : null, tickSpacing: venue === "raydium-clmm" ? num(p.config?.tickSpacing) : null,
      tvlUsd: Math.max(0, num(p.tvl) ?? 0), volume24hUsd: Math.max(0, num(p.day?.volume) ?? 0),
      fees24hUsd: num(p.day?.volumeFee) != null ? Math.max(0, num(p.day.volumeFee)) : null,
      priceSol: price > 0 ? (coinIsA ? price : 1 / price) : null,
      migrated: p.launchMigratePool === true, createdMs: ms(p.openTime), from: "raydium",
    });
  }
  return out.sort((x, y) => y.tvlUsd - x.tvlUsd);
}

// ---- Orca API -------------------------------------------------------------------------------------------------------
export const orcaUrl = (mint) => `${ORCA_API}/pools/search?query=${mint}`;
/** Orca's answer → coin/SOL Whirlpools: { pool, venue: "orca", feePct, tickSpacing, tvlUsd, volume24hUsd, fees24hUsd, priceSol }. */
export function orcaPools(mint, answer) {
  const rows = Array.isArray(answer?.data) ? answer.data : Array.isArray(answer) ? answer : [];
  const out = [], seen = new Set();
  for (const p of rows) {
    if (!p || typeof p !== "object" || !isB58(p.address) || seen.has(p.address)) continue;
    const a = p.tokenA?.address ?? p.tokenMintA, b = p.tokenB?.address ?? p.tokenMintB;
    const coinIsA = a === mint && b === SOL, coinIsB = b === mint && a === SOL;
    if (!coinIsA && !coinIsB) continue;
    seen.add(p.address);
    const price = num(p.price); // token B per token A
    const st = p.stats?.["24h"] || {};
    // feeRate: on-chain it's millionths (3000 = 0.3%); accept a plain fraction too
    const fr = num(p.feeRate), fee = fr == null ? null : fr > 0 && fr < 0.5 ? fr : fr >= 1 && fr < 500_000 ? fr / 1e6 : null;
    out.push({
      pool: p.address, venue: "orca", feePct: fee != null ? Math.round(fee * 1e6) / 1e4 : null, tickSpacing: num(p.tickSpacing),
      tvlUsd: Math.max(0, num(p.tvlUsdc) ?? num(p.tvl) ?? 0), volume24hUsd: Math.max(0, num(st.volume) ?? num(p.volume24hUsdc) ?? 0),
      fees24hUsd: num(st.fees) != null ? Math.max(0, num(st.fees)) : null,
      priceSol: price > 0 ? (coinIsA ? price : 1 / price) : null, createdMs: ms(p.poolCreatedAt ?? p.createdAt), from: "orca",
    });
  }
  return out.sort((x, y) => y.tvlUsd - x.tvlUsd);
}

// ---- on-chain decoders ----------------------------------------------------------------------------------------------
const DISC = Object.freeze({
  whirlpool: [63, 149, 209, 12, 225, 128, 99, 9],     // sha256("account:Whirlpool")[0..8], as in Orca's IDL
  poolState: [247, 237, 227, 245, 215, 195, 222, 70], // sha256("account:PoolState"): Raydium CLMM and LaunchLab
  bondingCurve: [23, 183, 248, 55, 96, 216, 172, 96], // sha256("account:BondingCurve"): pump.fun
});
const hasDisc = (buf, d) => buf.length >= 8 && d.every((b, i) => buf[i] === b);
const key = (buf, o) => new PublicKey(buf.subarray(o, o + 32)).toBase58();
const u128 = (buf, o) => buf.readBigUInt64LE(o) + (buf.readBigUInt64LE(o + 8) << 64n);
const asBuf = (d) => { try { if (Buffer.isBuffer(d)) return d; if (Array.isArray(d) && typeof d[0] === "string") return Buffer.from(d[0], d[1] || "base64"); return Buffer.from(d || []); } catch { return Buffer.alloc(0); } };
/** Q64.64 square-root price → token B per token A in UI units. */
export function sqrtX64ToPrice(sqrt, decA, decB) {
  if (typeof sqrt !== "bigint" || sqrt <= 0n || !Number.isInteger(decA) || !Number.isInteger(decB)) return null;
  const s = Number(sqrt) / 2 ** 64;
  const p = s * s * 10 ** (decA - decB);
  return Number.isFinite(p) && p > 0 ? p : null;
}
/** Raydium CLMM PoolState (layout as the pinned SDK's PoolInfoLayout) → its fields, or null. */
export function decodeClmmPool(data) {
  try {
    const b = asBuf(data);
    if (b.length < 273 || !hasDisc(b, DISC.poolState)) return null;
    const decA = b[233], decB = b[234], sqrt = u128(b, 253);
    return { venue: "raydium-clmm", ammConfig: key(b, 9), mintA: key(b, 73), mintB: key(b, 105), vaultA: key(b, 137), vaultB: key(b, 169),
      decimalsA: decA, decimalsB: decB, tickSpacing: b.readUInt16LE(235), liquidity: u128(b, 237), sqrtPriceX64: sqrt,
      tickCurrent: b.readInt32LE(269), price: sqrtX64ToPrice(sqrt, decA, decB) };
  } catch { return null; }
}
/** Orca Whirlpool account (fields in IDL order) → its fields, or null. Decimals aren't stored: pass them for a price. */
export function decodeWhirlpool(data, decA = null, decB = null) {
  try {
    const b = asBuf(data);
    if (b.length < 261 || !hasDisc(b, DISC.whirlpool)) return null;
    const sqrt = u128(b, 65);
    return { venue: "orca", config: key(b, 8), tickSpacing: b.readUInt16LE(41), feeRate: b.readUInt16LE(45), feePct: b.readUInt16LE(45) / 1e4,
      liquidity: u128(b, 49), sqrtPriceX64: sqrt, tickCurrent: b.readInt32LE(81), mintA: key(b, 101), vaultA: key(b, 133), mintB: key(b, 181), vaultB: key(b, 213),
      price: decA != null && decB != null ? sqrtX64ToPrice(sqrt, decA, decB) : null,
      // for the close side (venue-orca.mjs): fee growth, and the rewards that are set (mint not the default key), with their vaults
      feeGrowthGlobalA: u128(b, 165), feeGrowthGlobalB: u128(b, 245),
      rewardMints: b.length >= 653 ? [0, 1, 2].map((i) => key(b, 269 + i * 128)).filter((m) => m !== DEFAULT_KEY) : [],
      rewards: b.length >= 653 ? [0, 1, 2].map((i) => ({ index: i, mint: key(b, 269 + i * 128), vault: key(b, 301 + i * 128) })).filter((r) => r.mint !== DEFAULT_KEY) : [] };
  } catch { return null; }
}
/**
 * pump.fun bonding curve → { complete, realQuote (base units of the quote token still in the curve), creator, quoteMint }
 * or null. Layout (pinned pump SDK): 5 × u64 reserves, complete: bool (48), creator (49), is_mayhem_mode (81),
 * is_cashback_coin (82), quote_mint (83). An older, shorter account or an all-zero quote_mint means SOL.
 */
export function decodePumpCurve(data) {
  try {
    const b = asBuf(data);
    if (b.length < 49 || !hasDisc(b, DISC.bondingCurve)) return null;
    const q = b.length >= 115 ? key(b, 83) : null;
    return { complete: b[48] === 1, realQuote: b.readBigUInt64LE(32), ...(b.length >= 81 ? { creator: key(b, 49) } : {}), quoteMint: q && q !== DEFAULT_KEY ? q : SOL };
  } catch { return null; }
}
/**
 * Raydium LaunchLab pool (the pinned SDK's LaunchpadPool layout: u64 header, u64 epoch, u8 bump, u8 status, u8 × 2
 * decimals, u8 migrateType, 10 × u64, a 5 × u64 vesting schedule, then configId, platformId, mintA, mintB) → { status,
 * migrateType, mintA, mintB } or null. Status: 0 trading on the curve, then migrating, then migrated. The caller checks
 * the account's owner is the LaunchLab program and mintA is the coin.
 */
export function decodeLaunchLab(data) {
  try {
    const b = asBuf(data);
    const keys = 8 + 8 + 5 + 80 + 40; // = 141: configId, then platformId, mintA (205), mintB (237)
    if (b.length < keys + 128) return null;
    return { status: b[17], migrateType: b[20], mintA: key(b, keys + 64), mintB: key(b, keys + 96) };
  } catch { return null; }
}

// ---- addresses ------------------------------------------------------------------------------------------------------
const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
const TOKEN22_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", ATA_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/**
 * Mints of the Token-2022 NFTs (amount 1) the owner holds in their own associated token accounts: where Raydium CLMM
 * and Orca keep a position's NFT when Morph opens it (venue-raydium.mjs / venue-orca.mjs read the positions from these).
 * conn: anything with getTokenAccountsByOwner (a web3.js Connection, or a mock). NFTs held anywhere else are skipped.
 */
export async function ownerNftMints(conn, owner) {
  const r = await conn.getTokenAccountsByOwner(new PublicKey(owner), { programId: new PublicKey(TOKEN22_ID) }, "confirmed");
  const out = [];
  for (const { pubkey, account } of r?.value || []) {
    const b = asBuf(account?.data);
    if (b.length < 72 || b.readBigUInt64LE(64) !== 1n || key(b, 32) !== String(owner)) continue;
    const mint = key(b, 0);
    if ((pubkey?.toBase58 ? pubkey.toBase58() : String(pubkey)) !== pda([new PublicKey(owner).toBuffer(), new PublicKey(TOKEN22_ID).toBuffer(), new PublicKey(mint).toBuffer()], ATA_ID)) continue;
    if (!out.includes(mint)) out.push(mint);
  }
  return out;
}
export const pumpCurvePda = (mint) => pda([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], PROGRAM_OF.pumpfun);
export const launchLabPoolPda = (mint, quote = SOL) => pda([Buffer.from("pool"), new PublicKey(mint).toBuffer(), new PublicKey(quote).toBuffer()], PROGRAM_OF.launchlab);
/** The PumpSwap pool pump.fun migrates a coin into (index 0, owned by the coin's pool-authority PDA), as the pinned pump SDK derives it. */
export function pumpSwapPoolPda(mint, quote = SOL) {
  const authority = new PublicKey(pda([Buffer.from("pool-authority"), new PublicKey(mint).toBuffer()], PROGRAM_OF.pumpfun));
  return pda([Buffer.from("pool"), Buffer.from([0, 0]), authority.toBuffer(), new PublicKey(mint).toBuffer(), new PublicKey(quote).toBuffer()], PROGRAM_OF.pumpswap);
}

// ---- graduation -----------------------------------------------------------------------------------------------------
/**
 * Has the coin left its launch curve, and for which pool?
 * chain: { pumpCurve: decodePumpCurve(..)|null, launchLab: decodeLaunchLab(..)|null, pumpSwapPool: bool (the account
 * exists, owned by PumpSwap), read: bool (the RPC answered) }. markets: every market found (any source).
 * → { launchpad: "pump.fun"|"Raydium LaunchLab"|"Meteora launch curve"|null, stage: "curve"|"graduating"|"graduated"|"none",
 *     pool: {pool, venue}|null, atMs, hoursAgo, from: "chain"|"dexscreener" }
 */
export function graduationOf({ mint, chain = {}, markets = [], now = Date.now() } = {}) {
  // the pool pump.fun migrates into is paired with the curve's own quote token (SOL unless the curve says otherwise)
  const pumpPool = isB58(mint) ? safe(() => pumpSwapPoolPda(mint, isB58(chain.pumpCurve?.quoteMint) ? chain.pumpCurve.quoteMint : SOL)) : null;
  // the post-curve pool can be quoted in any token (SOL, USDC, USD1…)
  const byVenue = (v) => markets.filter((m) => m.venue === v).sort((a, b) => (b.liquidityUsd ?? b.tvlUsd ?? 0) - (a.liquidityUsd ?? a.tvlUsd ?? 0));
  const result = (launchpad, stage, poolRow, from) => {
    const atMs = poolRow?.createdMs ?? null;
    return { launchpad, stage, pool: poolRow ? { pool: poolRow.pool, venue: poolRow.venue } : null, atMs,
      hoursAgo: atMs ? Math.max(0, Math.round(((now - atMs) / 3_600_000) * 10) / 10) : null, from };
  };
  // pump.fun: the curve account says it all; the new pool is the canonical PumpSwap pool
  if (chain.pumpCurve) {
    if (!chain.pumpCurve.complete) return result("pump.fun", "curve", null, "chain");
    // (coins that graduated before PumpSwap existed went to a Raydium AMM pool)
    const row = markets.find((m) => m.pool === pumpPool) || byVenue("pumpswap")[0] || (chain.pumpSwapPool ? { pool: pumpPool, venue: "pumpswap" } : null) || byVenue("raydium-amm")[0];
    return result("pump.fun", row ? "graduated" : "graduating", row, "chain");
  }
  if (chain.launchLab) {
    if (chain.launchLab.status === 0) return result("Raydium LaunchLab", "curve", null, "chain");
    const row = markets.find((m) => m.migrated) || byVenue("raydium-cpmm")[0] || byVenue("raydium-amm")[0];
    return result("Raydium LaunchLab", chain.launchLab.status >= 2 || row ? "graduated" : "graduating", row || null, "chain");
  }
  // Solana couldn't be read (or the coin isn't from these launchpads): DexScreener's markets as a hint
  const curve = markets.find((m) => VENUES[m.venue]?.curve);
  const pad = curve ? { pumpfun: "pump.fun", launchlab: "Raydium LaunchLab", "meteora-dbc": "Meteora launch curve" }[curve.venue] : null;
  if (pad) {
    const next = curve.venue === "pumpfun" ? byVenue("pumpswap")[0]
      : curve.venue === "launchlab" ? (markets.find((m) => m.migrated) || byVenue("raydium-cpmm")[0] || byVenue("raydium-amm")[0]) : byVenue("meteora-damm")[0];
    return result(pad, next ? "graduated" : "curve", next || null, "dexscreener");
  }
  if (!chain.read && isB58(mint) && mint.endsWith("pump")) {
    const ps = byVenue("pumpswap")[0];
    if (ps) return result("pump.fun", "graduated", ps, "dexscreener");
  }
  return result(null, "none", null, chain.read ? "chain" : "dexscreener");
}
function safe(f) { try { return f(); } catch { return null; } }

// ---- the whole picture ----------------------------------------------------------------------------------------------
/**
 * Merge every source into one list per pool (venue APIs beat DexScreener for numbers; the owner program read on-chain
 * beats both for the venue), pick the main market (most liquidity), check the coin's graduation and say what Morph can
 * offer. Pure.
 * inputs: { mint, dex: marketsFromDex(..), raydium: raydiumPools(..), orca: orcaPools(..), meteora: livefind solPoolsOf(..),
 *   owners: Map(pool → owner program) (on-chain), verified: Map(pool → decoded pool state) (CLMM / Whirlpool), chain (for
 *   graduationOf), morphPools: [{ pool }] (Morph pools on the coins list), solUsd, now }
 */
export function summarizeVenues({ mint, dex = [], raydium = [], orca = [], meteora = [], owners = new Map(), verified = new Map(), chain = {}, morphPools = [], solUsd = null, now = Date.now(), depositSol = 1, requireVerified = false } = {}) {
  const rows = new Map();
  const put = (r) => {
    const prev = rows.get(r.pool) || {};
    // numbers: the venue's own API first, then Meteora's, then DexScreener's
    const keep = (k) => (prev[k] != null && prev.from !== "dexscreener" ? prev[k] : r[k] != null ? r[k] : prev[k] ?? null);
    rows.set(r.pool, { ...prev, ...r, ...Object.fromEntries(["tvlUsd", "volume24hUsd", "fees24hUsd", "feePct", "tickSpacing", "priceSol", "createdMs"].map((k) => [k, keep(k)])),
      from: prev.from && prev.from !== "dexscreener" ? prev.from : r.from, migrated: !!(prev.migrated || r.migrated) });
  };
  for (const m of dex) put({ ...m, tvlUsd: m.liquidityUsd });
  for (const m of meteora) put({ pool: m.pool, venue: "meteora-dlmm", quote: "SOL", quoteMint: SOL, tvlUsd: m.tvlUsdc ?? m.tvlUsd ?? null, binStep: m.binStep ?? null, from: "meteora" });
  for (const m of raydium) put({ ...m, quote: "SOL", quoteMint: SOL });
  for (const m of orca) put({ ...m, quote: "SOL", quoteMint: SOL });
  const list = [];
  for (const r of rows.values()) {
    const owner = owners.get(r.pool);
    const venue = owner ? PROGRAMS[owner] || "other" : r.venue || "other";
    const v = verified.get(r.pool);
    // a CLMM / Whirlpool row that Solana read: it must really be coin/SOL, or it's dropped
    if (v && !((v.mintA === mint && v.mintB === SOL) || (v.mintA === SOL && v.mintB === mint))) continue;
    // requireVerified (/api/venues): a Raydium CLMM or Orca pool is only listed once Solana has vouched for it
    if (requireVerified && VENUES[venue]?.readOnly && !v) continue;
    const chainPrice = v?.price > 0 ? (v.mintA === mint ? v.price : 1 / v.price) : null;
    list.push({
      pool: r.pool, venue, label: venueLabel(venue), quote: r.quote || "?", quoteMint: r.quoteMint ?? null, curve: !!VENUES[venue]?.curve,
      tvlUsd: r2(r.tvlUsd ?? r.liquidityUsd ?? null), volume24hUsd: r2(r.volume24hUsd ?? null), fees24hUsd: r2(r.fees24hUsd ?? null),
      feePct: r.feePct ?? (v?.feePct ?? null), tickSpacing: r.tickSpacing ?? v?.tickSpacing ?? null, binStep: r.binStep ?? null,
      priceSol: chainPrice ?? r.priceSol ?? null, createdMs: r.createdMs ?? null, migrated: !!r.migrated,
      checked: owner ? "chain" : v ? "chain" : r.from, morph: morphPools.some((p) => p?.pool === r.pool),
      readOnly: !!VENUES[venue]?.readOnly,
    });
  }
  list.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
  const tradeable = list.filter((r) => !r.curve && r.tvlUsd > 0);
  const main = tradeable[0] || list.find((r) => r.curve) || null;
  const total = tradeable.reduce((t, r) => t + (r.tvlUsd || 0), 0);
  for (const r of list) r.sharePct = total > 0 && !r.curve && r.tvlUsd != null ? Math.round((r.tvlUsd / total) * 1000) / 10 : null;
  // the 1 SOL fee estimate for Raydium CLMM and Orca pools: Discover's model, numbers only (Morph doesn't deploy there yet)
  for (const r of list) {
    if (!r.readOnly) continue;
    r.profit = solUsd > 0 && r.tvlUsd > 0
      ? estimateProfit({ fees24hSol: r.fees24hUsd != null ? r.fees24hUsd / solUsd : null, volume24hSol: (r.volume24hUsd || 0) / solUsd, tvlSol: r.tvlUsd / solUsd, depositSol, baseFeePct: r.feePct, remorphCostSol: KEEPER_REMORPH_SOL })
      : estimateProfit({ depositSol, remorphCostSol: KEEPER_REMORPH_SOL });
  }
  const grad = graduationOf({ mint, chain, markets: list.map((r) => ({ ...r, liquidityUsd: r.tvlUsd })), now });
  const dlmm = list.filter((r) => r.venue === "meteora-dlmm" && r.quote === "SOL");
  const offer = offerFor({ mint, grad, dlmm, main, morph: list.filter((r) => r.morph), morphPools });
  return { mint, main: main ? pick(main) : null, venues: list.slice(0, 12), graduation: grad, offer, totalTvlUsd: r2(total) };
}
const pick = (r) => ({ pool: r.pool, venue: r.venue, label: r.label, tvlUsd: r.tvlUsd, sharePct: r.sharePct, curve: r.curve });

/**
 * What Morph can do for this coin now. Every action goes through /app, where the wallet approves each step (a new
 * pool is created by /api/create-pool, unsigned, only after the owner confirms it). Nothing here builds anything.
 * kinds: running (a Morph pool is on the coins list) · use (a Meteora coin/SOL pool exists) · create (none yet, but the
 * coin trades) · curve (still on its launch curve) · none (no market found).
 */
export function offerFor({ mint, grad, dlmm = [], main = null, morph = [], morphPools = [] }) {
  const after = grad?.stage === "graduated" && grad.pool ? ` beside its ${venueLabel(grad.pool.venue)} pool` : main && main.venue !== "meteora-dlmm" && !main.curve ? ` beside its ${main.label} pool` : "";
  const mp = morph[0]?.pool || morphPools.find((p) => isB58(p?.pool))?.pool;
  if (mp) return { kind: "running", pool: mp, link: `/live?coin=${mint}&pool=${mp}`, text: "Morph liquidity already runs on this coin." };
  if (grad?.stage === "curve") return { kind: "curve", pool: null, link: null,
    text: `Still on the ${grad.launchpad} launch curve. When it graduates, Morph can put a shaped Meteora pool beside its new pool.` };
  if (dlmm.length) {
    const p = dlmm[0];
    return { kind: "use", pool: p.pool, link: `/app?ca=${mint}&pool=${p.pool}`, text: `This coin has a Meteora coin/SOL pool. Morph can shape liquidity there${after}.` };
  }
  if (main || grad?.stage === "graduated" || grad?.stage === "graduating") return { kind: "create", pool: null, link: `/app?ca=${mint}`,
    text: `No Meteora coin/SOL pool yet. Morph can create one${after} at today's price and shape it. Your wallet approves each step; creating a pool costs a little SOL in rent.` };
  return { kind: "none", pool: null, link: null, text: "No market found for this coin yet." };
}

/** Discover's per-coin markets line from DexScreener's pairs (no extra requests): main market, other venues, graduation hint. */
export function marketsLine(mint, pairs, now = Date.now()) {
  const m = marketsFromDex(mint, pairs);
  if (!m.length) return null;
  const s = summarizeVenues({ mint, dex: m, now });
  const g = s.graduation;
  return {
    main: s.main ? { pool: s.main.pool, venue: s.main.venue, label: s.main.label, tvlUsd: s.main.tvlUsd, sharePct: s.main.sharePct } : null,
    venues: [...new Set(s.venues.filter((v) => !v.curve).map((v) => v.label))].slice(0, 5),
    graduated: g.stage === "graduated" && g.launchpad ? { from: g.launchpad, to: g.pool ? venueLabel(g.pool.venue) : null, hoursAgo: g.hoursAgo } : null,
  };
}
