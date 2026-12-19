// Where a coin trades and whether it graduated (roadmap Phase 8 "Atlas"): netlify/lib/venues.mjs (pure),
// netlify/lib/venues-read.mjs (the reads, on fixtures), the Discover and risk hooks, and site/venues-view.mjs.
// Offline: every API answer and Solana account here is a fixture.
// Run: node --test test/venues.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import {
  SOL, USDC, USD1, PROGRAMS, PROGRAM_OF, dexVenue, marketsFromDex, raydiumUrl, raydiumPools, orcaPools, decodeClmmPool, decodeWhirlpool,
  decodePumpCurve, decodeLaunchLab, sqrtX64ToPrice, pumpCurvePda, launchLabPoolPda, pumpSwapPoolPda, graduationOf,
  summarizeVenues, offerFor, marketsLine,
} from "../netlify/lib/venues.mjs";
import { readVenues, solUsdFrom } from "../netlify/lib/venues-read.mjs";
import { summarizeDex, rank } from "../netlify/lib/discover.mjs";
import { marketsContext } from "../netlify/lib/risk.mjs";
import { venuesPanelHtml, marketsLineHtml, graduationText } from "../site/venues-view.mjs";

const pk = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const COIN = pk(7), OTHER = pk(8);
const NOW = Date.UTC(2026, 11, 18, 12);
const H = 3_600_000;

// ---- account fixtures (layouts as in the pinned SDKs / Orca's IDL) ----
const disc = { whirlpool: [63, 149, 209, 12, 225, 128, 99, 9], poolState: [247, 237, 227, 245, 215, 195, 222, 70], bondingCurve: [23, 183, 248, 55, 96, 216, 172, 96] };
const putKey = (b, o, k) => new PublicKey(k).toBuffer().copy(b, o);
const putU128 = (b, o, v) => { b.writeBigUInt64LE(v & ((1n << 64n) - 1n), o); b.writeBigUInt64LE(v >> 64n, o + 8); };
/** sqrt(price) in Q64.64 for a UI price (token B per A) and decimals. */
const sqrtFor = (price, decA, decB) => BigInt(Math.round(Math.sqrt(price / 10 ** (decA - decB)) * 2 ** 32)) << 32n;
function clmmAcc({ mintA, mintB, decA = 6, decB = 9, price = 0.00002, tickSpacing = 60 }) {
  const b = Buffer.alloc(1544); Buffer.from(disc.poolState).copy(b, 0);
  putKey(b, 9, pk(30)); putKey(b, 73, mintA); putKey(b, 105, mintB); putKey(b, 137, pk(31)); putKey(b, 169, pk(32));
  b[233] = decA; b[234] = decB; b.writeUInt16LE(tickSpacing, 235); putU128(b, 237, 123456789n); putU128(b, 253, sqrtFor(price, decA, decB)); b.writeInt32LE(-100, 269);
  return b;
}
function whirlAcc({ mintA, mintB, price = 50000, decA = 9, decB = 6, feeRate = 3000, tickSpacing = 64 }) {
  const b = Buffer.alloc(653); Buffer.from(disc.whirlpool).copy(b, 0);
  putKey(b, 8, pk(40)); b.writeUInt16LE(tickSpacing, 41); b.writeUInt16LE(feeRate, 45); putU128(b, 49, 99n); putU128(b, 65, sqrtFor(price, decA, decB));
  b.writeInt32LE(5, 81); putKey(b, 101, mintA); putKey(b, 133, pk(41)); putKey(b, 181, mintB); putKey(b, 213, pk(42));
  return b;
}
function curveAcc(complete, quote = null) { const b = Buffer.alloc(151); Buffer.from(disc.bondingCurve).copy(b, 0); b.writeBigUInt64LE(85_000_000_000n, 32); b[48] = complete ? 1 : 0; putKey(b, 49, pk(50)); if (quote) putKey(b, 83, quote); return b; }
function labAcc({ status, mintA = COIN, mintB = SOL }) { const b = Buffer.alloc(429); b[17] = status; b[20] = 1; putKey(b, 141, pk(60)); putKey(b, 205, mintA); putKey(b, 237, mintB); return b; }
function mintAcc(decimals) { const b = Buffer.alloc(82); b[44] = decimals; return b; }
const acc = (owner, data) => ({ owner, lamports: 1, executable: false, data: [Buffer.from(data).toString("base64"), "base64"] });

// ---- API fixtures ----
const pair = (o) => ({ chainId: "solana", dexId: "pumpswap", labels: [], pairAddress: pk(100), baseToken: { address: COIN, symbol: "TEST" }, quoteToken: { address: SOL, symbol: "SOL" },
  priceUsd: "0.002", priceNative: "0.00001", liquidity: { usd: 100000 }, volume: { h24: 500000 }, pairCreatedAt: NOW - 5 * H, ...o });

test("venues: DexScreener dexId and labels name a venue", () => {
  assert.equal(dexVenue({ dexId: "pumpfun" }), "pumpfun");
  assert.equal(dexVenue({ dexId: "pumpswap" }), "pumpswap");
  assert.equal(dexVenue({ dexId: "raydium", labels: ["CLMM"] }), "raydium-clmm");
  assert.equal(dexVenue({ dexId: "raydium", labels: ["CPMM"] }), "raydium-cpmm");
  assert.equal(dexVenue({ dexId: "raydium" }), "raydium-amm");
  assert.equal(dexVenue({ dexId: "launchlab" }), "launchlab");
  assert.equal(dexVenue({ dexId: "orca", labels: ["wp"] }), "orca");
  assert.equal(dexVenue({ dexId: "meteora", labels: ["DLMM"] }), "meteora-dlmm");
  assert.equal(dexVenue({ dexId: "meteora", labels: ["DYN2"] }), "meteora-damm");
  assert.equal(dexVenue({ dexId: "somethingnew" }), "other");
  assert.equal(dexVenue(null), "other");
  // every venue's program id maps back
  for (const v of ["meteora-dlmm", "raydium-clmm", "raydium-cpmm", "raydium-amm", "launchlab", "orca", "pumpswap", "pumpfun"]) assert.equal(PROGRAMS[PROGRAM_OF[v]], v);
});

test("venues: marketsFromDex keeps this coin's Solana pairs once, cleaned", () => {
  const m = marketsFromDex(COIN, [pair({}), pair({}), pair({ chainId: "base", pairAddress: pk(101) }), pair({ pairAddress: "bad" }),
    pair({ pairAddress: pk(102), baseToken: { address: OTHER }, quoteToken: { address: SOL } }),
    pair({ pairAddress: pk(103), dexId: "raydium", labels: ["CLMM"], baseToken: { address: SOL }, quoteToken: { address: COIN }, liquidity: { usd: "2500.5" }, pairCreatedAt: Math.floor((NOW - 2 * H) / 1000) }),
    pair({ pairAddress: pk(104), quoteToken: { address: pk(105), symbol: "<b>X\u202e</b>" } })]);
  assert.deepEqual(m.map((x) => x.pool), [pk(100), pk(103), pk(104)]);
  assert.equal(m[1].venue, "raydium-clmm"); assert.equal(m[1].quote, "SOL"); assert.equal(m[1].liquidityUsd, 2500.5);
  assert.equal(m[1].createdMs, NOW - 2 * H, "seconds become milliseconds");
  assert.ok(!m[2].quote.includes("\u202e"));
  assert.deepEqual(marketsFromDex(COIN, null), []);
});

test("venues: Raydium's answer → coin/SOL pools from Raydium's own programs only", () => {
  assert.ok(raydiumUrl(COIN).startsWith("https://api-v3.raydium.io/pools/info/list-v2?size=50&mint1="));
  const row = (o) => ({ id: pk(110), programId: PROGRAM_OF["raydium-clmm"], type: "Concentrated", mintA: { address: SOL }, mintB: { address: COIN }, price: 50000, feeRate: 0.0025,
    config: { tickSpacing: 60, tradeFeeRate: 2500 }, tvl: 40000, day: { volume: 90000, volumeFee: 225 }, openTime: String(Math.floor((NOW - 30 * H) / 1000)), ...o });
  const answer = { id: "x", success: true, data: { count: 4, data: [
    row({}),
    row({ id: pk(111), programId: PROGRAM_OF["raydium-cpmm"], type: "Standard", mintA: { address: COIN }, mintB: { address: SOL }, price: 0.00002, feeRate: 0.0025, config: {}, tvl: 90000, launchMigratePool: true }),
    row({ id: pk(112), programId: pk(9) }), // not a Raydium program
    row({ id: pk(113), mintB: { address: OTHER } }), // not this coin
  ] } };
  const p = raydiumPools(COIN, answer);
  assert.deepEqual(p.map((x) => x.pool), [pk(111), pk(110)], "deepest first, strangers dropped");
  const clmm = p[1];
  assert.equal(clmm.venue, "raydium-clmm"); assert.equal(clmm.feePct, 0.25); assert.equal(clmm.tickSpacing, 60);
  assert.equal(clmm.priceSol, 1 / 50000); assert.equal(clmm.fees24hUsd, 225); assert.equal(clmm.createdMs, NOW - 30 * H);
  assert.equal(p[0].migrated, true); assert.equal(p[0].tickSpacing, null); assert.equal(p[0].priceSol, 0.00002);
  assert.deepEqual(raydiumPools(COIN, null), []);
});

test("venues: Orca's answer → coin/SOL Whirlpools (fee in millionths or a fraction)", () => {
  const row = (o) => ({ address: pk(120), tokenA: { address: COIN }, tokenB: { address: SOL }, price: "0.00002", feeRate: 3000, tickSpacing: 64, tvlUsdc: "12000.5", stats: { "24h": { volume: "30000", fees: "90" } }, ...o });
  const p = orcaPools(COIN, { data: [row({}), row({ address: pk(121), feeRate: 0.01, tvlUsdc: 500, tokenA: { address: SOL }, tokenB: { address: COIN }, price: 50000 }), row({ address: pk(122), tokenB: { address: OTHER } })] });
  assert.deepEqual(p.map((x) => x.pool), [pk(120), pk(121)]);
  assert.equal(p[0].feePct, 0.3); assert.equal(p[0].tvlUsd, 12000.5); assert.equal(p[0].fees24hUsd, 90); assert.equal(p[0].priceSol, 0.00002);
  assert.equal(p[1].feePct, 1); assert.equal(p[1].priceSol, 1 / 50000);
});

test("venues: on-chain decoders read Raydium CLMM, Orca Whirlpool, pump.fun and LaunchLab accounts", () => {
  const c = decodeClmmPool(clmmAcc({ mintA: COIN, mintB: SOL, decA: 6, decB: 9, price: 0.00002 }));
  assert.equal(c.mintA, COIN); assert.equal(c.mintB, SOL); assert.equal(c.tickSpacing, 60); assert.equal(c.tickCurrent, -100); assert.equal(c.vaultA, pk(31));
  assert.ok(Math.abs(c.price / 0.00002 - 1) < 1e-6, `price ${c.price}`);
  assert.equal(decodeClmmPool(Buffer.alloc(1544)), null, "wrong discriminator");
  assert.equal(decodeClmmPool(Buffer.alloc(10)), null);
  const w = decodeWhirlpool(whirlAcc({ mintA: SOL, mintB: COIN, price: 50000, decA: 9, decB: 6 }), 9, 6);
  assert.equal(w.mintA, SOL); assert.equal(w.mintB, COIN); assert.equal(w.tickSpacing, 64); assert.equal(w.feePct, 0.3); assert.equal(w.vaultB, pk(42));
  assert.ok(Math.abs(w.price / 50000 - 1) < 1e-6);
  assert.equal(decodeWhirlpool(whirlAcc({ mintA: SOL, mintB: COIN })).price, null, "no decimals, no price");
  assert.equal(decodeWhirlpool(clmmAcc({ mintA: COIN, mintB: SOL })), null);
  assert.equal(decodePumpCurve(curveAcc(true)).complete, true);
  assert.equal(decodePumpCurve(curveAcc(false)).complete, false);
  assert.equal(decodePumpCurve(curveAcc(true)).creator, pk(50));
  assert.equal(decodePumpCurve(curveAcc(true)).quoteMint, SOL, "an all-zero quote_mint means SOL");
  assert.equal(decodePumpCurve(curveAcc(true, USDC)).quoteMint, USDC, "quote_mint at offset 83");
  assert.equal(decodePumpCurve(curveAcc(true, USDC).subarray(0, 100)).quoteMint, SOL, "an older, shorter account is SOL");
  assert.equal(decodePumpCurve(Buffer.alloc(151)), null);
  const l = decodeLaunchLab(labAcc({ status: 2 }));
  assert.deepEqual([l.status, l.migrateType, l.mintA, l.mintB], [2, 1, COIN, SOL]);
  assert.equal(decodeLaunchLab(Buffer.alloc(100)), null);
  // base64 [data, "base64"] as the RPC sends it
  assert.equal(decodePumpCurve([curveAcc(true).toString("base64"), "base64"]).complete, true);
  assert.equal(sqrtX64ToPrice(0n, 9, 6), null);
  assert.equal(sqrtX64ToPrice(1n << 64n, 6, 6), 1);
});

test("venues: launchpad addresses use the pinned SDKs' seeds and programs", () => {
  const mint = new PublicKey(COIN), wsol = new PublicKey(SOL);
  const pump = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), amm = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
  const find = (seeds, prog) => PublicKey.findProgramAddressSync(seeds, prog)[0].toBase58();
  assert.equal(pumpCurvePda(COIN), find([Buffer.from("bonding-curve"), mint.toBuffer()], pump));
  const authority = new PublicKey(find([Buffer.from("pool-authority"), mint.toBuffer()], pump));
  assert.equal(pumpSwapPoolPda(COIN), find([Buffer.from("pool"), Buffer.from([0, 0]), authority.toBuffer(), mint.toBuffer(), wsol.toBuffer()], amm));
  assert.equal(launchLabPoolPda(COIN), find([Buffer.from("pool"), mint.toBuffer(), wsol.toBuffer()], new PublicKey("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj")));
  assert.notEqual(pumpCurvePda(COIN), pumpCurvePda(OTHER));
  // the same seeds and program ids are in the pinned pump SDK (canonical pool: index 0, pool-authority PDA as owner)
  const sdk = readFileSync(new URL("../node_modules/@pump-fun/pump-sdk/dist/esm/index.js", import.meta.url), "utf8");
  for (const s of ['"bonding-curve"', '"pool-authority"', "CANONICAL_POOL_INDEX = 0", PROGRAM_OF.pumpfun, PROGRAM_OF.pumpswap]) assert.ok(sdk.includes(s), s);
  const ray = readFileSync(new URL("../node_modules/@raydium-io/raydium-sdk-v2/src/common/programId.ts", import.meta.url), "utf8");
  for (const v of ["launchlab", "raydium-clmm", "raydium-cpmm", "raydium-amm"]) assert.ok(ray.includes(PROGRAM_OF[v]), v);
});

test("venues: decoder offsets match the pinned Raydium SDK's layouts", async () => {
  const { PoolInfoLayout, LaunchpadPool } = await import("@raydium-io/raydium-sdk-v2");
  assert.deepEqual([PoolInfoLayout.offsetOf("mintA"), PoolInfoLayout.offsetOf("mintB"), PoolInfoLayout.offsetOf("vaultA"), PoolInfoLayout.offsetOf("mintDecimalsA"),
    PoolInfoLayout.offsetOf("tickSpacing"), PoolInfoLayout.offsetOf("liquidity"), PoolInfoLayout.offsetOf("sqrtPriceX64"), PoolInfoLayout.offsetOf("tickCurrent")], [73, 105, 137, 233, 235, 237, 253, 269]);
  assert.deepEqual([LaunchpadPool.offsetOf("status"), LaunchpadPool.offsetOf("migrateType"), LaunchpadPool.offsetOf("mintA"), LaunchpadPool.offsetOf("mintB")], [17, 20, 205, 237]);
  const d = PoolInfoLayout.decode(clmmAcc({ mintA: COIN, mintB: SOL }));
  const mine = decodeClmmPool(clmmAcc({ mintA: COIN, mintB: SOL }));
  assert.deepEqual([d.mintA.toBase58(), d.mintB.toBase58(), d.tickSpacing, d.tickCurrent, BigInt(d.sqrtPriceX64.toString())], [mine.mintA, mine.mintB, mine.tickSpacing, mine.tickCurrent, mine.sqrtPriceX64]);
  const l = LaunchpadPool.decode(labAcc({ status: 1 }));
  assert.deepEqual([l.status, l.mintA.toBase58(), l.mintB.toBase58()], [1, COIN, SOL]);
});

test("graduation: pump.fun curve states, LaunchLab states, and DexScreener as a fallback", () => {
  const ps = { pool: pumpSwapPoolPda(COIN), venue: "pumpswap", quote: "SOL", liquidityUsd: 80000, createdMs: NOW - 5 * H };
  assert.equal(graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: false } }, markets: [ps], now: NOW }).stage, "curve");
  const g = graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true } }, markets: [ps], now: NOW });
  assert.deepEqual([g.launchpad, g.stage, g.pool.pool, g.hoursAgo, g.from], ["pump.fun", "graduated", ps.pool, 5, "chain"]);
  // curve complete, the pool exists on-chain but no market row yet
  const g2 = graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true }, pumpSwapPool: true }, markets: [], now: NOW });
  assert.deepEqual([g2.stage, g2.pool.pool, g2.hoursAgo], ["graduated", ps.pool, null]);
  assert.equal(graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true } }, markets: [], now: NOW }).stage, "graduating");
  // an older pump coin that went to Raydium AMM
  const amm = { pool: pk(130), venue: "raydium-amm", quote: "SOL", liquidityUsd: 9000, createdMs: NOW - 400 * H };
  assert.equal(graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true } }, markets: [amm], now: NOW }).pool.venue, "raydium-amm");
  // LaunchLab
  const cpmm = { pool: pk(131), venue: "raydium-cpmm", quote: "SOL", liquidityUsd: 50000, migrated: true, createdMs: NOW - 2 * H };
  assert.equal(graduationOf({ mint: COIN, chain: { read: true, launchLab: { status: 0 } }, markets: [cpmm], now: NOW }).stage, "curve");
  assert.equal(graduationOf({ mint: COIN, chain: { read: true, launchLab: { status: 1 } }, markets: [], now: NOW }).stage, "graduating");
  const gl = graduationOf({ mint: COIN, chain: { read: true, launchLab: { status: 2 } }, markets: [cpmm], now: NOW });
  assert.deepEqual([gl.launchpad, gl.stage, gl.pool.pool, gl.hoursAgo], ["Raydium LaunchLab", "graduated", pk(131), 2]);
  // no Solana: DexScreener's curve + new pool
  const curve = { pool: pk(132), venue: "pumpfun", quote: "SOL", liquidityUsd: 0 };
  assert.equal(graduationOf({ mint: COIN, markets: [curve], now: NOW }).stage, "curve");
  const gd = graduationOf({ mint: COIN, markets: [curve, ps], now: NOW });
  assert.deepEqual([gd.stage, gd.from], ["graduated", "dexscreener"]);
  // a plain coin
  assert.deepEqual([graduationOf({ mint: COIN, chain: { read: true }, markets: [], now: NOW }).stage, graduationOf({}).stage], ["none", "none"]);
});

test("offer: running, curve, use, create, none — every action goes through /app", () => {
  assert.equal(offerFor({ mint: COIN, morphPools: [{ pool: pk(140) }] }).kind, "running");
  assert.equal(offerFor({ mint: COIN, grad: { stage: "curve", launchpad: "pump.fun" } }).link, null);
  const use = offerFor({ mint: COIN, grad: { stage: "graduated", pool: { pool: pk(100), venue: "pumpswap" } }, dlmm: [{ pool: pk(141) }] });
  assert.deepEqual([use.kind, use.link], ["use", `/app?ca=${COIN}&pool=${pk(141)}`]);
  assert.match(use.text, /beside its PumpSwap pool/);
  const create = offerFor({ mint: COIN, grad: { stage: "graduated", pool: { pool: pk(100), venue: "pumpswap" } }, main: { label: "PumpSwap", venue: "pumpswap" } });
  assert.deepEqual([create.kind, create.link], ["create", `/app?ca=${COIN}`]);
  assert.match(create.text, /wallet approves each step/);
  assert.equal(offerFor({ mint: COIN, grad: { stage: "none" } }).kind, "none");
});

test("summarizeVenues: merges sources, trusts the owner program, drops a pool Solana says isn't coin/SOL", () => {
  const clmm = pk(110), orca = pk(120), dlmm = pk(150), ps = pumpSwapPoolPda(COIN), fake = pk(151);
  const dex = marketsFromDex(COIN, [
    pair({ pairAddress: ps, liquidityUsd: undefined, liquidity: { usd: 100000 } }),
    pair({ pairAddress: clmm, dexId: "raydium", labels: [], liquidity: { usd: 30000 } }), // DexScreener calls it AMM: the owner program wins
    pair({ pairAddress: dlmm, dexId: "meteora", labels: ["DLMM"], liquidity: { usd: 10000 } }),
    pair({ pairAddress: fake, dexId: "orca", liquidity: { usd: 5000 } }),
  ]);
  const raydium = [{ pool: clmm, venue: "raydium-clmm", feePct: 0.25, tickSpacing: 60, tvlUsd: 40000, volume24hUsd: 90000, fees24hUsd: 225, priceSol: 0.00002, from: "raydium" }];
  const orcaRows = [{ pool: orca, venue: "orca", feePct: 0.3, tickSpacing: 64, tvlUsd: 12000, volume24hUsd: 30000, fees24hUsd: 90, priceSol: 0.00002, from: "orca" }];
  const owners = new Map([[ps, PROGRAM_OF.pumpswap], [clmm, PROGRAM_OF["raydium-clmm"]], [orca, PROGRAM_OF.orca], [fake, PROGRAM_OF.orca], [dlmm, PROGRAM_OF["meteora-dlmm"]]]);
  const verified = new Map([[clmm, { mintA: COIN, mintB: SOL, price: 0.000021 }], [orca, { mintA: SOL, mintB: COIN, price: 50000 }], [fake, { mintA: OTHER, mintB: SOL, price: 1 }]]);
  const s = summarizeVenues({ mint: COIN, dex, raydium, orca: orcaRows, meteora: [{ pool: dlmm, tvlUsd: 11000, binStep: 100 }], owners, verified,
    chain: { read: true, pumpCurve: { complete: true } }, solUsd: 200, now: NOW });
  const by = Object.fromEntries(s.venues.map((v) => [v.pool, v]));
  assert.ok(!by[fake], "a pool whose mints aren't coin/SOL on-chain is dropped");
  assert.equal(by[clmm].venue, "raydium-clmm"); assert.equal(by[clmm].tvlUsd, 40000, "Raydium's own numbers beat DexScreener's");
  assert.equal(by[clmm].priceSol, 0.000021, "the on-chain price wins"); assert.equal(by[clmm].readOnly, true);
  assert.equal(by[orca].priceSol, 1 / 50000);
  assert.equal(by[dlmm].tvlUsd, 11000); assert.equal(by[dlmm].binStep, 100); assert.equal(by[dlmm].readOnly, false);
  assert.deepEqual([s.main.pool, s.main.venue], [ps, "pumpswap"]);
  assert.equal(Math.round(s.venues.reduce((t, v) => t + (v.sharePct || 0), 0)), 100);
  assert.equal(s.graduation.stage, "graduated"); assert.equal(s.graduation.pool.pool, ps);
  assert.deepEqual([s.offer.kind, s.offer.pool], ["use", dlmm]);
  // read-only venues get Discover's 1 SOL estimate; Meteora and PumpSwap rows don't
  assert.ok(by[clmm].profit && by[clmm].profit.feesPerDaySol > 0);
  assert.equal(by[dlmm].profit, undefined); assert.equal(by[ps].profit, undefined);
  // no Meteora pool: the offer is to create one, through /app
  const s2 = summarizeVenues({ mint: COIN, dex: dex.filter((d) => d.pool !== dlmm), owners, chain: { read: true, pumpCurve: { complete: true } }, now: NOW });
  assert.deepEqual([s2.offer.kind, s2.offer.link], ["create", `/app?ca=${COIN}`]);
  // a Morph pool on the coins list
  const s3 = summarizeVenues({ mint: COIN, dex, morphPools: [{ pool: dlmm }], owners, now: NOW });
  assert.equal(s3.offer.kind, "running"); assert.equal(s3.venues.find((v) => v.pool === dlmm).morph, true);
});

test("readVenues: the whole read on fixtures (APIs + one Solana batch), and when sources fail", async () => {
  const clmm = pk(110), orca = pk(120), ps = pumpSwapPoolPda(COIN), dlmm = pk(150), spoof = pk(160);
  const urls = [];
  const answers = {
    "api.dexscreener.com": [pair({ pairAddress: ps }), pair({ pairAddress: clmm, dexId: "raydium", labels: ["CLMM"], liquidity: { usd: 30000 } }), pair({ pairAddress: dlmm, dexId: "meteora", labels: ["DLMM"], liquidity: { usd: 9000 } })],
    "api-v3.raydium.io": { success: true, data: { data: [
      { id: clmm, programId: PROGRAM_OF["raydium-clmm"], mintA: { address: COIN }, mintB: { address: SOL }, price: 0.00002, feeRate: 0.0025, config: { tickSpacing: 60 }, tvl: 40000, day: { volume: 90000, volumeFee: 225 } },
      { id: spoof, programId: PROGRAM_OF["raydium-clmm"], mintA: { address: COIN }, mintB: { address: SOL }, price: 0.00002, feeRate: 0.0025, config: { tickSpacing: 1 }, tvl: 9e9, day: { volume: 1, volumeFee: 1 } },
    ] } },
    "api.orca.so": { data: [{ address: orca, tokenA: { address: SOL }, tokenB: { address: COIN }, price: 50000, feeRate: 3000, tickSpacing: 64, tvlUsdc: 12000, stats: { "24h": { volume: 30000, fees: 90 } } }] },
    "dlmm.datapi.meteora.ag": { data: [{ address: dlmm, token_x: { address: COIN, symbol: "TEST" }, token_y: { address: SOL }, tvl: 11000, pool_config: { bin_step: 100 } }] },
  };
  const fetchFn = async (u) => { urls.push(u); const host = new URL(u).host; return { ok: true, json: async () => answers[host] }; };
  const accounts = new Map([
    [COIN, acc("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", mintAcc(6))],
    [pumpCurvePda(COIN), acc(PROGRAM_OF.pumpfun, curveAcc(true))],
    [ps, acc(PROGRAM_OF.pumpswap, Buffer.alloc(300))],
    [clmm, acc(PROGRAM_OF["raydium-clmm"], clmmAcc({ mintA: COIN, mintB: SOL, decA: 6, decB: 9, price: 0.00002 }))],
    [orca, acc(PROGRAM_OF.orca, whirlAcc({ mintA: SOL, mintB: COIN, price: 50000, decA: 9, decB: 6 }))],
    [dlmm, acc(PROGRAM_OF["meteora-dlmm"], Buffer.alloc(100))],
    // spoof: not on-chain at all (null)
  ]);
  let rpcCalls = 0;
  const rpc = async (calls) => { rpcCalls++; return calls.map((c) => ({ value: c.params[0].map((k) => accounts.get(k) || null) })); };
  const v = await readVenues({ mint: COIN, fetchFn, rpc, registry: async () => [{ mint: OTHER, pool: pk(170) }], now: NOW });
  assert.equal(rpcCalls, 2, "two batched Solana reads: launchpad accounts (alongside the APIs), then the pools");
  assert.equal(urls.length, 4);
  assert.ok(!v.venues.some((r) => r.pool === spoof), "an API pool that isn't on-chain is dropped");
  // more Orca pools than are read on-chain: the unread ones aren't listed
  const many = { ...answers["api.orca.so"], data: [...answers["api.orca.so"].data, ...[1, 2, 3, 4].map((i) => ({ ...answers["api.orca.so"].data[0], address: pk(180 + i), tvlUsdc: 100 + i }))] };
  const v2 = await readVenues({ mint: COIN, fetchFn: async (u) => ({ ok: true, json: async () => (new URL(u).host === "api.orca.so" ? many : answers[new URL(u).host]) }), rpc, now: NOW });
  assert.equal(v2.venues.filter((r) => r.venue === "orca").length, 1, "only Orca pools Solana vouched for (one real one here)");
  const o = v.venues.find((r) => r.pool === orca);
  assert.ok(o && Math.abs(o.priceSol / 0.00002 - 1) < 1e-6, "Whirlpool priced with the coin's decimals from its mint");
  assert.equal(v.graduation.stage, "graduated"); assert.equal(v.graduation.launchpad, "pump.fun");
  assert.equal(v.main.venue, "pumpswap"); assert.equal(v.offer.kind, "use"); assert.equal(v.offer.pool, dlmm);
  assert.deepEqual(v.notes, []);
  // everything fails: no throw, notes say so, DexScreener-less and Solana-less
  const dead = await readVenues({ mint: COIN, fetchFn: async () => { throw new Error("down"); }, rpc: async () => { throw new Error("down"); }, now: NOW, ms: 50 });
  assert.deepEqual([dead.venues.length, dead.offer.kind, dead.graduation.stage], [0, "none", "none"]);
  assert.ok(dead.notes.length >= 3);
  await assert.rejects(readVenues({ mint: "nope" }), /invalid coin/);
  assert.equal(solUsdFrom([pair({ priceUsd: "0.002", priceNative: "0.00001" })]), 200);
});

test("Discover: each coin's markets come from the DexScreener pairs it already reads", () => {
  const pairs = [pair({}), pair({ pairAddress: pk(101), dexId: "pumpfun", liquidity: { usd: 0 } }), pair({ pairAddress: pk(102), dexId: "meteora", labels: ["DLMM"], liquidity: { usd: 25000 } })];
  const d = summarizeDex(pairs, [COIN], NOW);
  const m = d.byMint.get(COIN).markets;
  assert.deepEqual([m.main.label, m.main.pool, m.graduated.from, m.graduated.to, m.graduated.hoursAgo], ["PumpSwap", pk(100), "pump.fun", "PumpSwap", 5]);
  assert.deepEqual(m.venues, ["PumpSwap", "Meteora DLMM"]);
  assert.deepEqual(marketsLine(COIN, [], NOW), null);
  // rank passes it through, and it survives the snapshot's JSON round trip
  const raw = { mode: "volume", solUsd: 200, candidates: [{ mint: COIN, pool: pk(102), symbol: "TEST", tvlUsd: 25000, volume24hUsd: 1e5, fees24hUsd: 300, reserves: [] }],
    dex: new Map(JSON.parse(JSON.stringify([...d.byMint]))), chain: new Map() };
  assert.equal(rank(raw, undefined, { now: NOW })[0].markets.main.label, "PumpSwap");
});

test("risk: markets are context only (a note when this pool isn't the main market), never points", () => {
  const m = { main: { pool: pk(100), label: "PumpSwap", sharePct: 80 }, venues: ["PumpSwap", "Meteora DLMM"], graduated: { from: "pump.fun", to: "PumpSwap", hoursAgo: 5 } };
  const c = marketsContext(m, pk(102));
  assert.equal(c.lines.length, 2);
  assert.match(c.lines[0], /PumpSwap pool \(about 80%\)/);
  assert.match(c.lines[1], /graduated from the pump\.fun curve to PumpSwap about 5 hours ago/);
  assert.equal(marketsContext(m, pk(100)).lines.length, 1, "this pool is the main market: no note about it");
  assert.equal(marketsContext(null, pk(1)), null);
  const src = readFileSync(new URL("../netlify/lib/risk.mjs", import.meta.url), "utf8");
  assert.ok(!/riskScore\(\{[^}]*markets/.test(src), "markets never reach riskScore");
});

test("site: the venues panel and Discover's line escape everything and link only to /app or /live", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const v = { venues: [
    { pool: pk(110), label: "Raydium CLMM", tvlUsd: 40000, volume24hUsd: 90000, feePct: 0.25, tickSpacing: 60, readOnly: true, profit: { feesPerDaySol: 0.0001234, verdict: "thin" } },
    { pool: pk(100), label: evil, tvlUsd: 100000, curve: false },
    { pool: "not-an-address", label: "x" },
  ], main: { pool: pk(100), label: evil, tvlUsd: 100000, sharePct: 66.6 },
  graduation: { launchpad: "pump.fun", stage: "graduated", pool: { label: "PumpSwap" }, hoursAgo: 5 },
  offer: { kind: "create", text: evil, link: `/app?ca=${COIN}` }, notes: [evil] };
  const html = venuesPanelHtml(v, { currentPool: pk(102) });
  assert.ok(!html.includes("<img"), "no markup from the API survives");
  assert.ok(html.includes(`href="/app?ca=${COIN}"`));
  assert.ok(html.includes("read-only: Morph doesn&#39;t deploy here yet"));
  assert.ok(html.includes("0.000123 SOL/day"), "plain decimals, no scientific notation");
  assert.ok(!html.includes("not-an-address"));
  assert.ok(html.includes("follows its price through arbitrage"));
  // a link that isn't /app or /live is never drawn
  assert.ok(!venuesPanelHtml({ ...v, offer: { kind: "create", text: "x", link: "https://evil.example/" } }).includes("evil.example"));
  assert.ok(!venuesPanelHtml({ ...v, offer: { kind: "create", text: "x", link: "javascript:alert(1)" } }).includes("javascript:"));
  assert.match(venuesPanelHtml(null), /Couldn't read/);
  assert.equal(graduationText({ launchpad: "Raydium LaunchLab", stage: "curve" }), "Still on the Raydium LaunchLab launch curve.");
  assert.equal(graduationText({ stage: "none" }), "");
  assert.ok(!marketsLineHtml({ main: { label: "PumpSwap" }, venues: [], graduated: { from: "pump.fun", to: "PumpSwap", hoursAgo: 100 } }).includes("Graduated"), "no tag after 72 hours");
  const line = marketsLineHtml({ main: { label: evil, sharePct: 80 }, venues: [evil, "Orca Whirlpool"], graduated: { from: "pump.fun", to: "PumpSwap", hoursAgo: 5 } });
  assert.ok(!line.includes("<img")); assert.ok(line.includes("Graduated 5 hours ago")); assert.ok(line.includes("pill-warn"));
  assert.equal(marketsLineHtml(null), "");
});

test("site wiring: /live and Discover use the shared view, and nothing in this feature builds or signs", () => {
  const live = readFileSync(new URL("../site/live.ts", import.meta.url), "utf8");
  assert.ok(live.includes("/api/venues?mint=${COIN}") && live.includes("venuesPanelHtml("));
  assert.ok(readFileSync(new URL("../site/live.html", import.meta.url), "utf8").includes('id="venues"'));
  const disc = readFileSync(new URL("../site/discover.ts", import.meta.url), "utf8");
  assert.ok(disc.includes("marketsLineHtml(c.markets, esc)"));
  for (const f of ["../netlify/lib/venues.mjs", "../netlify/lib/venues-read.mjs", "../netlify/functions/venues.mjs", "../site/venues-view.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.ok(!/Keypair|sendTransaction|sendRawTransaction|signTransaction|\.sign\(|secretKey/.test(src), `${f} must stay read-only`);
  }
});

test("clmm-shape: a Morph shape maps onto tick ranges covering the same prices, snapped outward", async () => {
  const { shapeToTicks, ticksPerBin, floorTo, rangePct, MAX_TICK, MIN_TICK } = await import("../netlify/lib/clmm-shape.mjs");
  assert.ok(Math.abs(ticksPerBin(100) - 99.5) < 0.1, "a 1% bin is about 99.5 ticks");
  assert.equal(floorTo(-61, 60), -120); assert.equal(floorTo(61, 60), 60);
  const legs = [{ fromOffset: -34, toOffset: -1, amountX: 0, amountY: 1 }, { fromOffset: 0, toOffset: 0, amountX: 1, amountY: 1 }, { fromOffset: 1, toOffset: 20, amountX: 1, amountY: 0 }];
  const r = shapeToTicks(legs, { binStep: 100, tickSpacing: 60, tickCurrent: -1234 });
  for (const [i, x] of r.entries()) {
    assert.equal(Math.abs(x.tickLower % 60), 0); assert.equal(Math.abs(x.tickUpper % 60), 0); assert.ok(x.tickUpper > x.tickLower);
    const k = ticksPerBin(100);
    assert.ok(x.tickLower <= -1234 + (legs[i].fromOffset - 0.5) * k + 1e-9, "never narrower below");
    assert.ok(x.tickUpper >= -1234 + (legs[i].toOffset + 0.5) * k - 1e-9, "never narrower above");
    assert.equal(x.amountX, legs[i].amountX, "the leg's other fields ride along");
  }
  assert.ok(r[1].tickLower <= -1234 && r[1].tickUpper > -1234, "the middle leg straddles the price");
  const p = rangePct(r[0], -1234);
  assert.ok(p.lowPct < -28 && p.lowPct > -32 && p.highPct <= 0.6, JSON.stringify(p)); // 34 bins of 1% ≈ -29%
  // edges of the tick range are respected
  const edge = shapeToTicks([{ fromOffset: 0, toOffset: 2000 }], { binStep: 1000, tickSpacing: 64, tickCurrent: MAX_TICK - 10 });
  assert.ok(edge[0].tickUpper <= MAX_TICK && edge[0].tickLower < edge[0].tickUpper);
  const low = shapeToTicks([{ fromOffset: -2000, toOffset: 0 }], { binStep: 1000, tickSpacing: 64, tickCurrent: MIN_TICK + 10 });
  assert.ok(low[0].tickLower >= MIN_TICK && low[0].tickLower < low[0].tickUpper);
  for (const bad of [[[], { binStep: 100, tickSpacing: 60, tickCurrent: 0 }], [legs, { binStep: 0, tickSpacing: 60, tickCurrent: 0 }], [legs, { binStep: 100, tickSpacing: 0, tickCurrent: 0 }],
    [[{ fromOffset: 2, toOffset: 1 }], { binStep: 100, tickSpacing: 60, tickCurrent: 0 }], [Array(9).fill({ fromOffset: 0, toOffset: 1 }), { binStep: 100, tickSpacing: 60, tickCurrent: 0 }]]) {
    assert.throws(() => shapeToTicks(...bad));
  }
  const src = readFileSync(new URL("../netlify/lib/clmm-shape.mjs", import.meta.url), "utf8");
  assert.ok(!/import /.test(src), "pure maths: no imports, nothing that could build a transaction");
});

test("graduation: post-curve pools quoted in USDC or USD1 count (chain paths and DexScreener)", async () => {
  // pump coin whose curve is quoted in USDC: complete → graduated into the USDC PumpSwap pool
  const psUsdc = pumpSwapPoolPda(COIN, USDC);
  assert.notEqual(psUsdc, pumpSwapPoolPda(COIN));
  const row = { pool: psUsdc, venue: "pumpswap", quote: "USDC", quoteMint: USDC, liquidityUsd: 50000, createdMs: NOW - 3 * H };
  const g = graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true, quoteMint: USDC } }, markets: [row], now: NOW });
  assert.deepEqual([g.stage, g.pool.pool, g.hoursAgo], ["graduated", psUsdc, 3]);
  const g0 = graduationOf({ mint: COIN, chain: { read: true, pumpCurve: { complete: true, quoteMint: USDC }, pumpSwapPool: true }, markets: [], now: NOW });
  assert.deepEqual([g0.stage, g0.pool.pool], ["graduated", psUsdc], "the pool address uses the curve's quote");
  // USD1 LaunchLab coin, migrated into a USD1 CPMM pool
  const cpmm = { pool: pk(190), venue: "raydium-cpmm", quote: "USD1", quoteMint: USD1, liquidityUsd: 20000, createdMs: NOW - H };
  const gl = graduationOf({ mint: COIN, chain: { read: true, launchLab: { status: 2, mintA: COIN, mintB: USD1 } }, markets: [cpmm], now: NOW });
  assert.notEqual(gl.stage, "curve"); assert.equal(gl.pool.pool, pk(190));
  // DexScreener only: a pump.fun curve pair and a USDC PumpSwap pair
  const gd = graduationOf({ mint: COIN, markets: [{ pool: pk(191), venue: "pumpfun", quote: "USDC" }, row], now: NOW });
  assert.deepEqual([gd.stage, gd.pool.pool], ["graduated", psUsdc]);
  // the whole read: a USD1 LaunchLab pool (status 2) and a USDC pump curve are found in the launchpad batch
  const labUsd1 = launchLabPoolPda(COIN, USD1);
  const accounts = new Map([[labUsd1, acc(PROGRAM_OF.launchlab, labAcc({ status: 2, mintB: USD1 }))]]);
  const rpc = async (calls) => calls.map((c) => ({ value: c.params[0].map((k) => accounts.get(k) || null) }));
  const answers = { "api.dexscreener.com": [pair({ pairAddress: pk(190), dexId: "raydium", labels: ["CPMM"], quoteToken: { address: USD1, symbol: "USD1" } })] };
  const fetchFn = async (u) => ({ ok: true, json: async () => answers[new URL(u).host] ?? null });
  const v = await readVenues({ mint: COIN, fetchFn, rpc, now: NOW });
  assert.deepEqual([v.graduation.launchpad, v.graduation.stage, v.graduation.pool?.pool], ["Raydium LaunchLab", "graduated", pk(190)]);
  accounts.clear(); accounts.set(pumpCurvePda(COIN), acc(PROGRAM_OF.pumpfun, curveAcc(true, USDC))); accounts.set(psUsdc, acc(PROGRAM_OF.pumpswap, Buffer.alloc(300)));
  const v2 = await readVenues({ mint: COIN, fetchFn: async () => ({ ok: true, json: async () => null }), rpc, now: NOW });
  assert.deepEqual([v2.graduation.launchpad, v2.graduation.stage, v2.graduation.pool?.pool], ["pump.fun", "graduated", psUsdc]);
});

test("/api/venues: Morph's own coin (SEED) is always on the coins list it reads", async () => {
  const { withSeed, registry } = await import("../netlify/functions/venues.mjs");
  const { SEED } = await import("../netlify/lib/share.mjs");
  assert.deepEqual(withSeed([{ mint: OTHER, pool: pk(1) }]).slice(0, SEED.length), SEED);
  assert.equal(withSeed(null).length, SEED.length);
  const list = await registry(async () => [{ mint: OTHER, pool: pk(1) }]);
  assert.ok(list.some((r) => r.mint === SEED[0].mint && r.pool === SEED[0].pool));
  // so the offer for Morph's own coin says it's running
  const s = summarizeVenues({ mint: SEED[0].mint, morphPools: list.filter((r) => r.mint === SEED[0].mint).map((r) => ({ pool: r.pool })), now: NOW });
  assert.equal(s.offer.kind, "running");
});

test("readVenues: with no Solana read, Raydium CLMM and Orca pools aren't listed at all", async () => {
  const answers = {
    "api-v3.raydium.io": { data: { data: [{ id: pk(110), programId: PROGRAM_OF["raydium-clmm"], mintA: { address: COIN }, mintB: { address: SOL }, price: 0.00002, feeRate: 0.0025, config: { tickSpacing: 60 }, tvl: 40000, day: { volume: 1, volumeFee: 1 } }] } },
    "api.orca.so": { data: [{ address: pk(120), tokenA: { address: COIN }, tokenB: { address: SOL }, price: 0.00002, feeRate: 3000, tvlUsdc: 1000 }] },
    "api.dexscreener.com": [pair({ pairAddress: pk(121), dexId: "orca", liquidity: { usd: 5000 } })],
  };
  const v = await readVenues({ mint: COIN, fetchFn: async (u) => ({ ok: true, json: async () => answers[new URL(u).host] ?? null }), rpc: async () => { throw new Error("down"); }, now: NOW, ms: 50 });
  assert.ok(!v.venues.some((r) => r.venue === "raydium-clmm" || r.venue === "orca"));
  assert.ok(v.notes.some((n) => /aren't listed/.test(n)));
});
