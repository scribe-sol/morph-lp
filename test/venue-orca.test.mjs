// Orca Whirlpool deploy builder (roadmap Phase 8 "Atlas"): netlify/lib/venue-orca.mjs. Offline: the pool, mints and
// tick arrays are fixtures behind a fake connection; nothing is sent.
// REF below was generated from Orca's own legacy SDK (@orca-so/whirlpools-sdk 0.22.0, IDL 0.9.0, with
// @coral-xyz/anchor 0.32.1) in a throwaway directory outside the repo, so these tests prove byte-equality with Orca's SDK
// without depending on it: instruction data and account order, PDAs, tick-array starts, tick -> sqrt price, liquidity
// for amounts and the amounts the program takes for it, and the Whirlpool account layout.
// The owner's small real-money deploy (Dec 19, 2026) opened Orca positions as expected; /live offers it as a beta.
// Run: node --test test/venue-orca.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createTransferInstruction, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction } from "@solana/spl-token";
import {
  P, DISC, ALLOWED_PROGRAMS, METADATA_UPDATE_AUTH, tickToSqrtPriceX64, maxLiquidity, depositFor, amountDeltaA, amountDeltaB, tickArrayStart,
  positionPda, tickArrayPda, ataOf, openPositionIx, initTickArrayIx, increaseLiquidityIx, checkOrcaTx, mintExtensions, buildOrcaDeploy,
} from "../netlify/lib/venue-orca.mjs";
import { decodeWhirlpool, SOL } from "../netlify/lib/venues.mjs";

const REF = {
  owner: "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",
  positionMint: "9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu",
  pool: "cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",
  coin: "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx",
  vaultA: "3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz",
  vaultB: "3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh",
  positionPda: "5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",
  tickArrays: [[-443636,1,-443696,"7f58WKS4buP6svkQeqaw4hFM3Dq6pDgMQGthvUh1A8VG"],[-1,64,-5632,"3qPRoSP6HKoLvo4dG5P4e8AXZJAHJHKq2EbX9UFdmnj9"],[0,64,0,"AmvKZt3TznkzNik47fV9prCTWTdBc3EY1bJFQeByE5aC"],[5631,64,0,"AmvKZt3TznkzNik47fV9prCTWTdBc3EY1bJFQeByE5aC"],[-5633,64,-11264,"99zqGw6DxPXhcbxQsPXcAXGcuTdTBtXWMkX8K5ZfKpYr"],[-28160,8,-28160,"GwSKKNgmcMf73SFP9ekkzGS2cFpX57Besm1FRtGmQ8mB"],[123456,128,112640,"EpabyNg61PYNiCQi1vUNeWxJ4UdXFSsCpCAsjLngMcw3"],[-123457,1,-123464,"Em6UVqdwNEaVxyPTGT3kmQZNgjS2Jwwu5bP3guVij2WS"]],
  positionAta: "2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",
  sqrt: [[-443636,"4295048016"],[-200000,"837899702510258"],[-65537,"696422831576501423"],[-1,"18445821805675392311"],[0,"18446744073709551616"],[1,"18447666387855959850"],[2,"18448588748116922571"],[3,"18449511154494745446"],[1000,"19392480388906836277"],[64000,"452472909395949951887"],[131071,"12940409664010732588185"],[262143,"9078164368957539035107395"],[443636,"79226673515401279992447579055"],[-300001,"5646852963751"],[77777,"901034414169494826510"]],
  liquidity: [["918547070906372597",-61440,-58880,"1000000000000","5000000000","914362229268","1000000000000","3162792710"],["918547070906360252",-59904,-54976,"250000000000000","0","57278502465663","250000000000000","0"],["918547070906360252",-70016,-60032,"0","3000000000","153559382859","0","3000000000"],["18455969290605291426",-128,256,"777777","888888888","63658569","777777","437930"],["79228162514264337593543950336",23000,24000,"5","7","43","0","7"]],
  open: {"data":"d42f5f5c726683fa0010ffff001affff00","keys":[["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,1],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",0,0],["5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",0,1],["9hSR6S7WPtxmTojgo6GG3k4yDPecgJY292j7xrsUGWBu",1,1],["2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",0,1],["cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",0,0],["TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",0,0],["11111111111111111111111111111111",0,0],["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",0,0],["3axbTs2z5GBy6usVbNVoqEgZMng3vZvMnAoX29BFfwhr",0,0]],"program":"whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"},
  init: {"start":-61952,"data":"2921a5c878e78e32000effff01","keys":[["cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",0,0],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,1],["AX5nALygnWGNfY59njJugcbX3AHH1k6ULoEKWKAQbdjA",0,1],["11111111111111111111111111111111",0,0]]},
  increase: {"data":"851d59df45eeb00affffffffffffffffffffffffffffffffffffffffffffffff00f2052a0100000000","keys":[["cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN",0,1],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",0,0],["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",0,0],["AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9",1,0],["5hn5RJk7oAGhRAeCi1mTPFPQKNvkenNXiHpQJT3dQDjn",0,1],["2meyc5EGZPx66Kzdtmz41zWPRYa9tRqf8pdBGQMowdfT",0,0],["US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx",0,0],["So11111111111111111111111111111111111111112",0,0],["4rmkjv3AhxparyZcPGWH4PwqWTkJqwjMSCtjtHt2jNen",0,1],["7azMPufyz8EfKAif9WajHfBbFj5ic8C8rLfaTBfKdN1A",0,1],["3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz",0,1],["3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh",0,1],["AX5nALygnWGNfY59njJugcbX3AHH1k6ULoEKWKAQbdjA",0,1],["AX5nALygnWGNfY59njJugcbX3AHH1k6ULoEKWKAQbdjA",0,1]]},
  whirlpoolAccount: {"b64":"P5XRDOGAYwkoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKP5AAEAAuAsUBU7zMKZLm7YBAAAAAAAAAAD1kdm+sVW/DAAAAAAAAAAAoBX//wAAAAAAAAAAAAAAAAAAAAAHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBykpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpAAAAAAAAAAAAAAAAAAAAAAabiFf+q4GE+2h/Y0YYwDXaxDncGus7VZig8AAAAAABKioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKioAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","len":653,"tickSpacing":64,"tickCurrent":-60000,"sqrtPrice":"918547070906372597","liquidity":"123456789012345678","mintA":"US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx","mintB":"So11111111111111111111111111111111111111112","vaultA":"3mg7sM6RFEBHiiFotFNfvteH1WdFcc9cujKuPaqZdfDz","vaultB":"3qbR1eZRqXUWroWKKYhbDmR3FfqTHfqSU8zZSxtANzYh","feeRate":3000},
  sdkVersion: "0.22.0",
  idlVersion: "0.9.0",
};
// hashed sweeps from the same SDK (see sweepCases below for the inputs)
const SWEEP = {
  sqrt: "c663b551ec866eb04aaaf2f2759b18ae18f6d42b0ea5d909a488ccb6651dc3fb",
  liquidity: "beb98edc845ebc2553f512dff642893625f9a9dadfe7e6bdf39a9bda3d903a2c",
  starts: "56a5823a06c43d1320d5967e3066a1914824b495bd41ad627ad869efd3f43f2e",
};
// discriminators as listed in Orca's IDL
const IDL_DISC = { open: [212, 47, 95, 92, 114, 102, 131, 250], init: [41, 33, 165, 200, 120, 231, 142, 50], increase: [133, 29, 89, 223, 69, 238, 176, 10] };

const sha = (s) => createHash("sha256").update(s).digest("hex");
const metas = (ix) => ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner ? 1 : 0, k.isWritable ? 1 : 0]);
const kp = (n) => Keypair.fromSeed(Buffer.alloc(32, n));
const key = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const OWNER = kp(1).publicKey.toBase58(), STRANGER = kp(66).publicKey.toBase58();
const POOL = REF.pool, COIN = REF.coin, BH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

// ---- reference vectors (Orca's SDK) -----------------------------------------------------------------------------------
test("orca ref: anchor discriminators equal the IDL's", () => {
  assert.deepEqual([...DISC.openPositionWithTokenExtensions], IDL_DISC.open);
  assert.deepEqual([...DISC.initializeDynamicTickArray], IDL_DISC.init);
  assert.deepEqual([...DISC.increaseLiquidityV2], IDL_DISC.increase);
});

test("orca ref: tick -> sqrt price is bit-exact with the SDK (spot values and a sweep of every 997th tick)", () => {
  for (const [t, v] of REF.sqrt) assert.equal(tickToSqrtPriceX64(t).toString(), v, `tick ${t}`);
  const ticks = []; for (let t = -443636; t <= 443636; t += 997) ticks.push(t);
  assert.equal(sha(ticks.map((t) => tickToSqrtPriceX64(t).toString()).join(",")), SWEEP.sqrt);
  assert.throws(() => tickToSqrtPriceX64(443637));
});

test("orca ref: PDAs (position, tick arrays, position NFT account) and tick-array starts equal the SDK's", () => {
  assert.equal(positionPda(REF.positionMint).toBase58(), REF.positionPda);
  assert.equal(ataOf(REF.owner, REF.positionMint, P.TOKEN22).toBase58(), REF.positionAta);
  for (const [t, s, start, addr] of REF.tickArrays) {
    assert.equal(tickArrayStart(t, s), start, `start of ${t} @ ${s}`);
    assert.equal(tickArrayPda(POOL, start).toBase58(), addr);
  }
  assert.equal(Object.is(tickArrayStart(-0, 64), -0), false);
});

/** The same deterministic cases the SDK sweep used (an LCG in plain JS numbers: same arithmetic both sides). */
function sweepCases() {
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out = [];
  for (let i = 0; i < 400; i++) {
    const sp = [1, 8, 64, 128][i % 4];
    const cur = Math.round((rnd() - 0.5) * 300000);
    const lo = Math.floor((cur + Math.round((rnd() - 0.6) * 20000)) / sp) * sp, hi = lo + sp * (1 + Math.floor(rnd() * 200));
    const a = BigInt(Math.floor(rnd() * 1e12)) * BigInt(1 + (i % 7)), b = BigInt(Math.floor(rnd() * 1e10));
    const sqrt = tickToSqrtPriceX64(cur) + BigInt(Math.floor(rnd() * 1000));
    out.push({ sp, cur, lo, hi, a, b, sqrt });
  }
  return out;
}

test("orca ref: liquidity for amounts, and what the program then takes, equal the SDK (spot cases and 400 swept)", () => {
  const curOf = [-60000, -60000, -60000, 10, 443635]; // the last sqrt price (2^96) sits near the top tick, above its range
  for (const [i, [sp, lo, hi, a, b, L, da, db]] of REF.liquidity.entries()) {
    const liq = maxLiquidity(BigInt(sp), lo, hi, BigInt(a), BigInt(b));
    assert.equal(liq.toString(), L, `case ${i}`);
    const dep = depositFor(liq, { tickCurrent: curOf[i], sqrtPrice: BigInt(sp), tickLower: lo, tickUpper: hi });
    assert.equal(dep.a.toString(), da); assert.equal(dep.b.toString(), db);
    assert.ok(dep.a <= BigInt(a) && dep.b <= BigInt(b), "never more than given");
  }
  const rows = [], starts = [];
  for (const c of sweepCases()) {
    const L = maxLiquidity(c.sqrt, c.lo, c.hi, c.a, c.b);
    const dep = L === 0n ? { a: 0n, b: 0n } : depositFor(L, { tickCurrent: c.cur, sqrtPrice: c.sqrt, tickLower: c.lo, tickUpper: c.hi });
    assert.ok(dep.a <= c.a && dep.b <= c.b, "never more than given");
    rows.push([c.cur, c.sqrt, c.lo, c.hi, c.a, c.b, L, dep.a, dep.b].join(":"));
    starts.push(tickArrayStart(c.cur, c.sp), tickArrayStart(c.lo, c.sp), tickArrayStart(c.hi, c.sp));
  }
  assert.equal(sha(rows.join("\n")), SWEEP.liquidity);
  assert.equal(sha(starts.join(",")), SWEEP.starts);
  assert.equal(amountDeltaB(5n, 5n, 10n, true), 0n);
  assert.equal(amountDeltaA(1n << 64n, 2n << 64n, 0n, true), 0n);
});

test("orca ref: instruction data and account metas equal the SDK's builders byte for byte", () => {
  const open = openPositionIx({ owner: REF.owner, pool: POOL, positionMint: REF.positionMint, tickLower: -61440, tickUpper: -58880 });
  assert.equal(open.programId.toBase58(), P.WHIRLPOOL);
  assert.equal(Buffer.from(open.data).toString("hex"), REF.open.data);
  assert.deepEqual(metas(open), REF.open.keys);
  const init = initTickArrayIx({ owner: REF.owner, pool: POOL, start: REF.init.start });
  assert.equal(Buffer.from(init.data).toString("hex"), REF.init.data);
  assert.deepEqual(metas(init), REF.init.keys);
  const w = { mintA: COIN, mintB: SOL, vaultA: REF.vaultA, vaultB: REF.vaultB, tickSpacing: 64 };
  const inc = increaseLiquidityIx({ owner: REF.owner, pool: POOL, positionMint: REF.positionMint, w, programA: P.TOKEN, programB: P.TOKEN,
    liquidity: (1n << 128n) - 1n, maxA: (1n << 64n) - 1n, maxB: 5_000_000_000n, tickLower: -61440, tickUpper: -58880 });
  assert.equal(Buffer.from(inc.data).toString("hex"), REF.increase.data);
  assert.deepEqual(metas(inc), REF.increase.keys);
});

test("orca ref: the Whirlpool account the SDK encodes decodes to the same fields", () => {
  const b = Buffer.from(REF.whirlpoolAccount.b64, "base64"), r = REF.whirlpoolAccount;
  assert.equal(b.length, r.len);
  const w = decodeWhirlpool(b);
  assert.equal(w.tickSpacing, r.tickSpacing); assert.equal(w.tickCurrent, r.tickCurrent); assert.equal(w.feeRate, r.feeRate);
  assert.equal(w.sqrtPriceX64.toString(), r.sqrtPrice); assert.equal(w.liquidity.toString(), r.liquidity);
  assert.equal(w.mintA, r.mintA); assert.equal(w.mintB, r.mintB); assert.equal(w.vaultA, r.vaultA); assert.equal(w.vaultB, r.vaultB);
});

// ---- fixtures: a fake chain ------------------------------------------------------------------------------------------
const putKey = (b, o, k) => new PublicKey(k).toBuffer().copy(b, o);
const putU128 = (b, o, v) => { b.writeBigUInt64LE(v & ((1n << 64n) - 1n), o); b.writeBigUInt64LE(v >> 64n, o + 8); };
/** The SDK-encoded Whirlpool account, with fields changed (offsets from the IDL layout). */
function whirl({ mintA = COIN, mintB = SOL, tickSpacing = 64, tickCurrent = -60000, sqrt = null } = {}) {
  const b = Buffer.from(REF.whirlpoolAccount.b64, "base64");
  b.writeUInt16LE(tickSpacing, 41); putU128(b, 65, sqrt ?? tickToSqrtPriceX64(tickCurrent) + 12345n); b.writeInt32LE(tickCurrent, 81);
  putKey(b, 101, mintA); putKey(b, 181, mintB);
  return b;
}
function splMint(decimals = 6) { const b = Buffer.alloc(82); b[44] = decimals; b[45] = 1; return b; }
function t22Mint(exts = []) {
  const parts = exts.map((t) => { const h = Buffer.alloc(4 + 8); h.writeUInt16LE(t, 0); h.writeUInt16LE(8, 2); return h; });
  const base = Buffer.alloc(166); base[44] = 6; base[45] = 1; base[165] = 1;
  return Buffer.concat([base, ...parts]);
}
/** accounts: { [address]: { owner, data } }. Records the reads. */
function fakeConn(accounts) {
  const reads = [];
  return {
    reads,
    async getMultipleAccountsInfo(keys) { reads.push(keys.map((k) => k.toBase58())); return keys.map((k) => { const a = accounts[k.toBase58()]; return a ? { owner: new PublicKey(a.owner), data: a.data, lamports: 1, executable: false } : null; }); },
    async getLatestBlockhash() { return { blockhash: BH, lastValidBlockHeight: 1 }; },
  };
}
function chain({ pool = {}, coinMint = { owner: P.TOKEN, data: splMint() }, poolOwner = P.WHIRLPOOL, arrays = [] } = {}) {
  const acc = { [POOL]: { owner: poolOwner, data: whirl(pool) }, [SOL]: { owner: P.TOKEN, data: splMint(9) }, [COIN]: coinMint };
  for (const s of arrays) acc[tickArrayPda(POOL, s).toBase58()] = { owner: P.WHIRLPOOL, data: Buffer.alloc(8) };
  return fakeConn(acc);
}
let mintSeed = 100;
const mints = () => kp(mintSeed++);
// a SOL wall below price, a straddling leg, and a coin leg above price (Morph offsets: negative = below the coin's price)
const LEGS = [
  { fromOffset: -12, toOffset: -2, solLamports: 1_000_000_000, coinRaw: 0 },
  { fromOffset: -2, toOffset: 2, solLamports: "500000000", coinRaw: 2_000_000_000n },
  { fromOffset: 2, toOffset: 12, solLamports: 0, coinRaw: "3000000000000" },
];
const build = (o = {}) => buildOrcaDeploy({ conn: o.conn ?? chain(o.chain), pool: POOL, owner: OWNER, legs: o.legs ?? LEGS, binStep: o.binStep ?? 100,
  priorityMicroLamports: 50_000, newMint: mints, ...(o.extra || {}) });
const decode = (b64) => Transaction.from(Buffer.from(b64, "base64"));
const ctxFor = (r) => ({ owner: OWNER, pool: POOL, mintA: r.mintA, mintB: r.mintB, vaultA: REF.vaultA, vaultB: REF.vaultB, programA: P.TOKEN, programB: P.TOKEN, tickSpacing: r.tickSpacing });
const wsolAta = ataOf(OWNER, SOL, P.TOKEN).toBase58();
const whirlIxs = (tx, d) => tx.instructions.filter((ix) => ix.programId.toBase58() === P.WHIRLPOOL && Buffer.from(ix.data).subarray(0, 8).equals(d));

// ---- the builder ------------------------------------------------------------------------------------------------------
test("orca build: one transaction per leg, ranges on the spacing grid, each leg on its own side of the price", async () => {
  const r = await build();
  assert.equal(r.venue, "orca"); assert.equal(r.pool, POOL); assert.equal(r.mintA, COIN); assert.equal(r.mintB, SOL);
  assert.equal(r.tickSpacing, 64); assert.equal(r.tickCurrent, -60000);
  assert.equal(r.txs.length, 3); assert.equal(r.positions.length, 3);
  for (const p of r.positions) { assert.ok(p.tickLower % 64 === 0 && p.tickUpper % 64 === 0); assert.ok(p.tickLower < p.tickUpper); assert.ok(BigInt(p.liquidity) > 0n); }
  const [wall, mid, top] = r.positions;
  // coin is token A, SOL token B: below price holds only B (SOL), above only A (coin)
  assert.ok(wall.tickUpper <= r.tickCurrent, "the SOL leg stays at or below the price");
  assert.ok(mid.tickLower <= r.tickCurrent && mid.tickUpper > r.tickCurrent);
  assert.ok(top.tickLower > r.tickCurrent, "the coin leg stays above the price");
  assert.deepEqual(r.positions.map((p) => p.side), ["sol", "both", "coin"]);
  // solLamports / coinRaw: the most each may take (as the Raydium builder); expected: what it takes at today's price
  assert.deepEqual(r.positions.map((p) => [p.solLamports, p.coinRaw]), [["1000000000", "0"], ["500000000", "2000000000"], ["0", "3000000000000"]]);
  for (const p of r.positions) {
    assert.ok(BigInt(p.expected.solLamports) <= BigInt(p.solLamports) && BigInt(p.expected.coinRaw) <= BigInt(p.coinRaw));
    assert.equal(p.signedHere, true); assert.equal(p.position, positionPda(p.nftMint).toBase58());
    assert.ok(Number.isFinite(p.lowPct) && Number.isFinite(p.highPct) && p.lowPct < p.highPct);
  }
  assert.ok(wall.highPct <= 0 && top.lowPct > 0 && mid.lowPct < 0 && mid.highPct > 0);
  assert.equal(BigInt(mid.expected.solLamports) > 0n && BigInt(mid.expected.coinRaw) > 0n, true);
  assert.deepEqual(r.legIndex, [0, 1, 2]);
  assert.equal(r.coin, COIN); assert.equal(r.solIsA, false); assert.deepEqual(r.decimals, { sol: 9, coin: 6 });
});

test("orca build: liquidity matches the amounts (one-sided exactly as the SDK, in range within the slippage band)", async () => {
  const r = await build({ extra: { slippagePct: 0 } });
  const sqrt = tickToSqrtPriceX64(-60000) + 12345n;
  const given = [[0n, 1_000_000_000n], [2_000_000_000n, 500_000_000n], [3_000_000_000_000n, 0n]]; // [A = coin, B = SOL]
  for (const [i, p] of r.positions.entries()) {
    const L = maxLiquidity(sqrt, p.tickLower, p.tickUpper, ...given[i]);
    assert.equal(p.liquidity, L.toString(), `leg ${i}`);
    const dep = depositFor(L, { tickCurrent: -60000, sqrtPrice: sqrt, tickLower: p.tickLower, tickUpper: p.tickUpper });
    assert.equal(p.expected.coinRaw, dep.a.toString()); assert.equal(p.expected.solLamports, dep.b.toString());
    // increase_liquidity_v2 carries that liquidity and never more than given of either token
    const inc = whirlIxs(decode(r.txs[i]), DISC.increaseLiquidityV2)[0], d = Buffer.from(inc.data);
    assert.equal((d.readBigUInt64LE(8) + (d.readBigUInt64LE(16) << 64n)).toString(), p.liquidity);
    assert.ok(d.readBigUInt64LE(24) <= given[i][0] && d.readBigUInt64LE(32) <= given[i][1]);
  }
  // one-sided legs: the other token's max is 0; the in-range leg's max is exactly what was given
  const maxes = r.txs.map((t) => { const d = Buffer.from(whirlIxs(decode(t), DISC.increaseLiquidityV2)[0].data); return [d.readBigUInt64LE(24), d.readBigUInt64LE(32)]; });
  assert.deepEqual(maxes, [[0n, 1_000_000_000n], [2_000_000_000n, 500_000_000n], [3_000_000_000_000n, 0n]]);
  // with the default 2.5% band the in-range leg takes a little less, and still fits after a 2.5% move either way
  const r2 = await build();
  assert.ok(BigInt(r2.positions[1].liquidity) < BigInt(r.positions[1].liquidity));
  assert.equal(r2.positions[0].liquidity, r.positions[0].liquidity);
  // independent check of the band: at the price 247 ticks (about 2.5%) either side of today's, the same liquidity still
  // needs no more than given (Orca's own rounding, ticks compared as on chain)
  const p = r2.positions[1], L = BigInt(p.liquidity);
  for (const t of [-60000 - 247, -60000 + 247]) {
    const dep = depositFor(L, { tickCurrent: t, sqrtPrice: tickToSqrtPriceX64(t), tickLower: p.tickLower, tickUpper: p.tickUpper });
    assert.ok(dep.a <= 2_000_000_000n && dep.b <= 500_000_000n, `tick ${t}`);
  }
});

test("orca build: transactions are legacy, paid by the owner, blockhash set, position mint signed here and only the owner's signature missing", async () => {
  const r = await build();
  for (const [i, b64] of r.txs.entries()) {
    const raw = Buffer.from(b64, "base64");
    assert.ok(raw.length <= 1232, `tx ${i} is ${raw.length} bytes`);
    const tx = decode(b64);
    assert.equal(tx.feePayer.toBase58(), OWNER); assert.equal(tx.recentBlockhash, BH);
    const sigs = Object.fromEntries(tx.signatures.map((s) => [s.publicKey.toBase58(), s.signature]));
    assert.deepEqual(Object.keys(sigs).sort(), [OWNER, r.positions[i].nftMint].sort());
    assert.equal(sigs[OWNER], null); assert.ok(sigs[r.positions[i].nftMint]);
    assert.equal(tx.verifySignatures(false), true); // the mint's signature is valid for this exact message
    assert.equal(tx.verifySignatures(true), false);
    // compute budget on the listed values (hosted policy): limit 400k, price 50,000
    const cb = tx.instructions.filter((ix) => ix.programId.toBase58() === P.CB).map((ix) => Buffer.from(ix.data));
    assert.equal(cb.length, 2); assert.equal(cb.find((d) => d[0] === 2).readUInt32LE(1), 400_000); assert.equal(Number(cb.find((d) => d[0] === 3).readBigUInt64LE(1)), 50_000);
  }
});

test("orca build: with nftMints (made in the browser) nothing is signed here", async () => {
  const keys = LEGS.map((_, i) => kp(200 + i).publicKey.toBase58());
  const r = await build({ extra: { nftMints: keys } });
  assert.deepEqual(r.positions.map((p) => p.nftMint), keys);
  for (const [i, b64] of r.txs.entries()) {
    const tx = decode(b64);
    assert.ok(tx.signatures.every((s) => s.signature === null), "no signatures at all");
    assert.ok(tx.signatures.some((s) => s.publicKey.toBase58() === keys[i]));
    assert.equal(r.positions[i].signedHere, false);
  }
  await assert.rejects(build({ extra: { nftMints: [OWNER] } }), /invalid position NFT key/);
});

test("orca build: whole-token legs (sol / coin) read with the mints' decimals, rounded down", async () => {
  const r = await build({ legs: [{ fromOffset: -12, toOffset: -2, sol: 1.5 }, { fromOffset: 2, toOffset: 12, coin: 2.0000019 }] });
  assert.deepEqual(r.positions.map((p) => [p.solLamports, p.coinRaw]), [["1500000000", "0"], ["0", "2000001"]]);
  await assert.rejects(build({ legs: [{ fromOffset: -2, toOffset: 2, sol: 1, solLamports: 5 }] }), /not both/);
  await assert.rejects(build({ legs: [{ fromOffset: -2, toOffset: 2, sol: 1e12 }] }), /too large/);
});

test("orca build: WSOL wrapped from the owner into the owner's own account, then closed back to the owner", async () => {
  const r = await build();
  for (const [i, b64] of r.txs.entries()) {
    const tx = decode(b64), ixs = tx.instructions, pid = (ix) => ix.programId.toBase58();
    const transfers = ixs.filter((ix) => pid(ix) === P.SYSTEM);
    const expect = [1_000_000_000n, 500_000_000n, 0n][i];
    if (expect === 0n) assert.equal(transfers.length, 0, "no SOL wrapped for a coin-only leg");
    else {
      assert.equal(transfers.length, 1);
      const d = Buffer.from(transfers[0].data);
      assert.equal(d.readUInt32LE(0), 2); assert.equal(d.readBigUInt64LE(4), expect);
      assert.equal(transfers[0].keys[0].pubkey.toBase58(), OWNER); assert.equal(transfers[0].keys[1].pubkey.toBase58(), wsolAta);
      const at = ixs.indexOf(transfers[0]);
      assert.equal(pid(ixs[at + 1]), P.TOKEN); assert.equal(ixs[at + 1].data[0], 17); // SyncNative right after
    }
    const last = ixs[ixs.length - 1];
    assert.equal(pid(last), P.TOKEN); assert.equal(last.data[0], 9);
    assert.deepEqual(last.keys.map((k) => k.pubkey.toBase58()), [wsolAta, OWNER, OWNER]);
    // both token accounts exist before the deposit (created idempotently, paid by and owned by the owner)
    const atas = ixs.filter((ix) => pid(ix) === P.ATA);
    assert.equal(atas.length, 2);
    for (const a of atas) { assert.equal(a.keys[0].pubkey.toBase58(), OWNER); assert.equal(a.keys[2].pubkey.toBase58(), OWNER); assert.equal(a.data[0], 1); }
    // order: ... open, increase, close
    const kinds = ixs.map((ix) => pid(ix) === P.WHIRLPOOL ? Buffer.from(ix.data).subarray(0, 8).toString("hex") : pid(ix));
    const o = kinds.indexOf(DISC.openPositionWithTokenExtensions.toString("hex")), inc = kinds.indexOf(DISC.increaseLiquidityV2.toString("hex"));
    assert.ok(o > 0 && inc === o + 1 && inc === kinds.length - 2);
  }
});

test("orca build: SOL as token A mirrors the shape, so a SOL leg still sits below the coin's price", async () => {
  const conn = chain({ pool: { mintA: SOL, mintB: COIN, tickCurrent: 60000 } });
  const r = await build({ conn });
  assert.equal(r.mintA, SOL); assert.equal(r.mintB, COIN);
  const [wall, mid, top] = r.positions;
  // Whirlpool price is coin per SOL now: the SOL leg is above the current tick (holds only A = SOL)
  assert.ok(wall.tickLower > r.tickCurrent); assert.equal(wall.expected.coinRaw, "0"); assert.ok(BigInt(wall.expected.solLamports) > 0n);
  assert.ok(mid.tickLower <= r.tickCurrent && mid.tickUpper > r.tickCurrent);
  assert.ok(top.tickUpper <= r.tickCurrent); assert.equal(top.expected.solLamports, "0"); assert.ok(BigInt(top.expected.coinRaw) > 0n);
  assert.equal(r.solIsA, true); assert.ok(wall.highPct <= 0 && top.lowPct > 0, "ranges still read in the coin's price");
  for (const b64 of r.txs) assert.equal(checkOrcaTx(decode(b64), ctxFor(r)), null);
  const inc = Buffer.from(whirlIxs(decode(r.txs[0]), DISC.increaseLiquidityV2)[0].data);
  assert.equal(inc.readBigUInt64LE(24), 1_000_000_000n); assert.equal(inc.readBigUInt64LE(32), 0n); // A = SOL max, B = coin max 0
});

test("orca build: one-sided legs stay on their side of the price; the other token isn't used; empty legs are left out", async () => {
  const legs = [
    { fromOffset: -3, toOffset: -1, solLamports: 1_000_000, coinRaw: 7 },  // below price: SOL only (the 7 coin units stay)
    { fromOffset: 1, toOffset: 3, solLamports: 9, coinRaw: 5_000_000 },    // above price: coin only
    { fromOffset: -1, toOffset: 1, solLamports: 1_000_000, coinRaw: 0 },   // across the price with one token: nothing to put in
    { fromOffset: 1, toOffset: 2, solLamports: 0, coinRaw: 0 },            // nothing
  ];
  const r = await build({ legs, binStep: 25 });
  assert.deepEqual(r.legIndex, [0, 1]);
  assert.ok(r.positions[0].tickUpper <= r.tickCurrent); assert.ok(r.positions[1].tickLower > r.tickCurrent);
  assert.deepEqual(r.positions.map((p) => [p.solLamports, p.coinRaw]), [["1000000", "0"], ["0", "5000000"]]);
  assert.ok(r.notes.some((n) => /other side of those legs stays in your wallet/.test(n)));
  assert.ok(r.notes.some((n) => /Leg 3 is too small \(or one-sided/.test(n)));
});

test("orca build: tick arrays are initialized only when missing (idempotent), and the reads are batched", async () => {
  const r = await build();
  const starts = new Set(r.positions.flatMap((p) => [tickArrayStart(p.tickLower, 64), tickArrayStart(p.tickUpper, 64)]));
  const initStarts = (b64) => whirlIxs(decode(b64), DISC.initializeDynamicTickArray).map((ix) => { const d = Buffer.from(ix.data); assert.equal(d[12], 1, "idempotent"); return d.readInt32LE(8); });
  // none exist: every transaction initializes its own (lower, and upper when it's another array)
  for (const [i, p] of r.positions.entries()) {
    const want = [...new Set([tickArrayStart(p.tickLower, 64), tickArrayStart(p.tickUpper, 64)])];
    assert.deepEqual(initStarts(r.txs[i]), want);
  }
  assert.ok(r.notes.some((n) => /tick arrays? (is|are) created/.test(n)));
  assert.equal(r.tickArrayRentLamports, String(starts.size * 1_920_960));
  assert.equal(r.positions.reduce((t, p) => t + p.newTickArrays, 0), starts.size);
  // all exist: no init at all, no rent note
  const conn = chain({ arrays: [...starts] });
  const r2 = await build({ conn });
  for (const b64 of r2.txs) assert.deepEqual(initStarts(b64), []);
  assert.ok(!r2.notes.some((n) => /tick arrays? (is|are) created/.test(n))); assert.equal(r2.tickArrayRentLamports, "0");
  assert.equal(conn.reads.length, 2, "pool, then mints + tick arrays in one read");
  // some exist: only the missing ones
  const [first, ...rest] = [...starts].sort((a, b) => a - b);
  const r3 = await build({ conn: chain({ arrays: rest }) });
  const all = r3.txs.flatMap(initStarts);
  assert.ok(all.length > 0 && all.every((s) => s === first));
  // an account at the address owned by another program doesn't count as an existing tick array
  const squat = { [POOL]: { owner: P.WHIRLPOOL, data: whirl() }, [SOL]: { owner: P.TOKEN, data: splMint(9) }, [COIN]: { owner: P.TOKEN, data: splMint() } };
  for (const s of starts) squat[tickArrayPda(POOL, s).toBase58()] = { owner: P.SYSTEM, data: Buffer.alloc(0) };
  const r4 = await build({ conn: fakeConn(squat) });
  assert.deepEqual(r4.txs.flatMap(initStarts).sort(), r.txs.flatMap(initStarts).sort());
});

test("orca build: the safety invariant holds for every built transaction: allowlisted programs, owner-only money paths", async () => {
  const pools = [
    [chain(), P.TOKEN, P.TOKEN],
    [chain({ pool: { mintA: SOL, mintB: COIN, tickCurrent: 60000 } }), P.TOKEN, P.TOKEN],
    [chain({ coinMint: { owner: P.TOKEN22, data: t22Mint([18, 19]) } }), P.TOKEN22, P.TOKEN], // a Token-2022 coin (metadata extensions)
  ];
  for (const [conn, programA, programB] of pools) {
    const r = await build({ conn });
    const ctx = { ...ctxFor(r), programA, programB };
    for (const b64 of r.txs) {
      const tx = decode(b64);
      for (const ix of tx.instructions) assert.ok(ALLOWED_PROGRAMS.includes(ix.programId.toBase58()), ix.programId.toBase58());
      // the coin's token program comes from its mint, and the owner's coin account is under that program
      const inc = whirlIxs(tx, DISC.increaseLiquidityV2)[0];
      assert.equal(inc.keys[1].pubkey.toBase58(), programA); assert.equal(inc.keys[2].pubkey.toBase58(), programB);
      assert.equal(checkOrcaTx(tx, ctx), null);
      // the NFT goes to the owner's own Token-2022 account; the position belongs to the owner
      const open = whirlIxs(tx, DISC.openPositionWithTokenExtensions)[0], k = open.keys.map((x) => x.pubkey.toBase58());
      assert.equal(k[1], OWNER); assert.equal(k[4], ataOf(OWNER, k[3], P.TOKEN22).toBase58()); assert.equal(k[9], METADATA_UPDATE_AUTH);
      assert.equal(Buffer.from(open.data)[16], 0, "no token metadata (no outside metadata authority)");
      // every signer is the owner or this transaction's position mint
      const signers = new Set(tx.instructions.flatMap((ix) => ix.keys.filter((m) => m.isSigner).map((m) => m.pubkey.toBase58())));
      assert.deepEqual([...signers].sort(), [OWNER, k[3]].sort());
    }
  }
});

test("orca invariant: tampered transactions are refused", async () => {
  const r = await build();
  const ctx = { ...ctxFor(r), maxA: 2_000_000_000n, maxB: 500_000_000n }; // leg 2's caps (coin = A, SOL = B)
  const fresh = () => decode(r.txs[1]);
  const S = new PublicKey(STRANGER), O = new PublicKey(OWNER);
  const cases = {
    "SOL to a stranger": (tx) => tx.add(SystemProgram.transfer({ fromPubkey: O, toPubkey: S, lamports: 1 })),
    "WSOL closed to a stranger": (tx) => { tx.instructions[tx.instructions.length - 1] = createCloseAccountInstruction(new PublicKey(wsolAta), S, O); },
    "token transfer": (tx) => tx.add(createTransferInstruction(new PublicKey(wsolAta), ataOf(STRANGER, SOL, P.TOKEN), O, 1)),
    "token account for a stranger": (tx) => tx.add(createAssociatedTokenAccountIdempotentInstruction(O, ataOf(STRANGER, COIN, P.TOKEN), S, new PublicKey(COIN))),
    "unknown program": (tx) => tx.add(new TransactionInstruction({ programId: new PublicKey(key(77)), keys: [], data: Buffer.alloc(0) })),
    "memo program call": (tx) => tx.add(new TransactionInstruction({ programId: new PublicKey(P.MEMO), keys: [], data: Buffer.from("hi") })),
    "position NFT to a stranger": (tx) => { const ix = whirlIxs(tx, DISC.openPositionWithTokenExtensions)[0]; ix.keys[1].pubkey = S; ix.keys[4].pubkey = ataOf(STRANGER, ix.keys[3].pubkey, P.TOKEN22); },
    "token metadata turned on": (tx) => { const ix = whirlIxs(tx, DISC.openPositionWithTokenExtensions)[0]; ix.data = Buffer.from(ix.data); ix.data[16] = 1; },
    "liquidity from a stranger's account": (tx) => { whirlIxs(tx, DISC.increaseLiquidityV2)[0].keys[9].pubkey = ataOf(STRANGER, COIN, P.TOKEN); },
    "liquidity into another vault": (tx) => { whirlIxs(tx, DISC.increaseLiquidityV2)[0].keys[12].pubkey = S; },
    "another Whirlpool": (tx) => { whirlIxs(tx, DISC.increaseLiquidityV2)[0].keys[0].pubkey = new PublicKey(key(88)); },
    "liquidity for someone else's position": (tx) => { whirlIxs(tx, DISC.increaseLiquidityV2)[0].keys[5].pubkey = positionPda(key(90)); },
    "extra signer": (tx) => { tx.instructions[2].keys.push({ pubkey: S, isSigner: true, isWritable: false }); },
    "paid by a stranger": (tx) => { tx.feePayer = S; },
    "other Whirlpool instruction": (tx) => tx.add(new TransactionInstruction({ programId: new PublicKey(P.WHIRLPOOL), keys: [{ pubkey: new PublicKey(POOL), isSigner: false, isWritable: true }], data: Buffer.alloc(8, 1) })),
    "unexpected compute-budget instruction": (tx) => tx.add(new TransactionInstruction({ programId: new PublicKey(P.CB), keys: [], data: Buffer.from([1, 0, 0, 0, 0]) })),
    "huge priority fee": (tx) => { tx.instructions = tx.instructions.filter((ix) => ix.programId.toBase58() !== P.CB); tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1e15 })); },
    "priority fee just over the cap": (tx) => { const ix = tx.instructions.find((x) => x.programId.toBase58() === P.CB && x.data[0] === 3); ix.data = Buffer.from(ix.data); ix.data.writeBigUInt64LE(1_000_001n, 1); },
    "compute limit over the cap": (tx) => { const ix = tx.instructions.find((x) => x.programId.toBase58() === P.CB && x.data[0] === 2); ix.data = Buffer.from(ix.data); ix.data.writeUInt32LE(1_400_000, 1); },
    "a second priority fee": (tx) => { tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000 })); },
    "eight extra tick arrays": (tx) => { for (let j = 1; j <= 8; j++) tx.instructions.splice(4, 0, initTickArrayIx({ owner: OWNER, pool: POOL, start: j * 5632 * 10 })); },
    "the same tick array twice": (tx) => { const ix = whirlIxs(tx, DISC.initializeDynamicTickArray)[0]; tx.instructions.splice(tx.instructions.indexOf(ix), 0, ix); },
    "a second increase with u64-max token caps": (tx) => {
      const inc = whirlIxs(tx, DISC.increaseLiquidityV2)[0], d = Buffer.from(inc.data);
      d.writeBigUInt64LE((1n << 64n) - 1n, 24); d.writeBigUInt64LE((1n << 64n) - 1n, 32);
      tx.instructions.splice(tx.instructions.indexOf(inc) + 1, 0, new TransactionInstruction({ programId: inc.programId, keys: inc.keys, data: d }));
    },
    "token caps above what the leg gave": (tx) => { const inc = whirlIxs(tx, DISC.increaseLiquidityV2)[0]; inc.data = Buffer.from(inc.data); inc.data.writeBigUInt64LE(2_000_000_001n, 24); },
    "a second position": (tx) => { tx.add(openPositionIx({ owner: OWNER, pool: POOL, positionMint: kp(91).publicKey, tickLower: -60032, tickUpper: -59968 })); },
  };
  assert.equal(checkOrcaTx(fresh(), ctx), null);
  for (const [name, tamper] of Object.entries(cases)) {
    const tx = fresh(); tamper(tx);
    assert.ok(checkOrcaTx(tx, ctx), `refused: ${name}`);
  }
});

test("orca build: refusals with a plain reason (VenueRefusal: status 400 unless said, refusal: true)", async () => {
  const no = async (o, re, status = 400) => { await assert.rejects(build(o), (e) => { assert.equal(e.status, status, e.message); assert.equal(e.refusal, true); assert.match(e.message, re); return true; }); };
  await no({ chain: { poolOwner: key(5) } }, /not an Orca Whirlpool/);
  await no({ conn: fakeConn({}) }, /pool not found/, 404);
  await no({ conn: fakeConn({ [POOL]: { owner: P.WHIRLPOOL, data: Buffer.alloc(300) } }) }, /not an Orca Whirlpool account/);
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  await no({ chain: { pool: { mintB: USDC } } }, /only deploys on coin\/SOL Orca pools/);
  await no({ extra: { coin: key(12) } }, /isn't for that coin/);
  await no({ extra: { coin: new PublicKey(key(12)) } }, /isn't for that coin/);
  await no({ chain: { pool: { tickSpacing: 32896 } } }, /full-range-only/);
  await no({ legs: Array.from({ length: 9 }, () => LEGS[0]) }, /1–8 legs/);
  await no({ legs: [] }, /1–8 legs/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, solLamports: 0, coinRaw: "0" }] }, /nothing to deposit: every leg is zero/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, solLamports: -1, coinRaw: 0 }] }, /invalid leg amount/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, solLamports: 1.5, coinRaw: 0 }] }, /invalid leg amount/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, solLamports: "18446744073709551616", coinRaw: 0 }] }, /invalid leg amount/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, solLamports: "99999999999999999999", coinRaw: 0 }] }, /invalid leg amount/);
  await no({ legs: [{ fromOffset: -2, toOffset: 2, sol: -1 }] }, /invalid leg amount/);
  await no({ legs: [{ fromOffset: 3, toOffset: 1, solLamports: 5, coinRaw: 0 }] }, /invalid leg/);
  await no({ legs: [{ fromOffset: -100, toOffset: 0, solLamports: 5, coinRaw: 0 }] }, /invalid leg/);  // 70 bins or wider
  await no({ legs: [{ fromOffset: -250, toOffset: -240, solLamports: 5, coinRaw: 0 }] }, /invalid leg/); // beyond ±200
  await no({ binStep: 0 }, /bad bin step/);
  await no({ legs: [{ fromOffset: -1, toOffset: 1, solLamports: 1_000_000, coinRaw: 0 }] }, /every leg is too small/);
  await no({ chain: { coinMint: { owner: P.TOKEN22, data: t22Mint([1]) } } }, /transfer fee/);
  await no({ chain: { coinMint: { owner: P.TOKEN22, data: t22Mint([14]) } } }, /transfer hook/);
  await no({ chain: { coinMint: { owner: key(3), data: splMint() } } }, /isn't an SPL token/);
  await assert.rejects(buildOrcaDeploy({ conn: chain(), pool: "nope", owner: OWNER, legs: LEGS, binStep: 100 }), (e) => e.refusal && /invalid pool, wallet or coin/.test(e.message));
});

test("orca: Token-2022 extension list is read from the mint's TLV", () => {
  assert.deepEqual(mintExtensions(t22Mint([18, 1, 14])), [18, 1, 14]);
  assert.deepEqual(mintExtensions(splMint()), []);
});
