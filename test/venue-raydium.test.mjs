// Raydium CLMM deploys (roadmap Phase 8 "Atlas"): netlify/lib/venue-raydium.mjs, POST /api/venue-build and the Atlas
// beta on /live. Fully offline: the pool is encoded with the Raydium SDK's own layout and read through a mock
// connection; nothing here touches a network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  MintLayout, MINT_SIZE, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, getAssociatedTokenAddressSync,
  createCloseAccountInstruction, createTransferInstruction, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";
import BN from "bn.js";
import {
  PoolInfoLayout, TickUtil, LiquidityMathUtil, TickArrayUtil, ClmmInstrument, getATAAddress, getPdaTickArrayAddress, getPdaExBitmapAccount,
  getPdaPersonalPositionAddress, getPdaProtocolPositionAddress,
} from "@raydium-io/raydium-sdk-v2";
import {
  buildRaydiumDeploy, checkDeployTx, legsToRanges, readLegs, liquidityFor, ALLOWED_PROGRAMS, PROGRAMS, RAYDIUM_CLMM, OPEN_TOKEN22_NFT,
  TICK_ARRAY_RENT_LAMPORTS, TX_MAX_BYTES, VenueRefusal, POSITION_RENT_LAMPORTS,
} from "../netlify/lib/venue-raydium.mjs";
import { shapeToTicks } from "../netlify/lib/clmm-shape.mjs";
import { SOL, USDC } from "../netlify/lib/venues.mjs";
import { venuesPanelHtml, atlasEligible } from "../site/venues-view.mjs";
import { atlasLegs, atlasBinStep, atlasPreviewHtml, atlasCheckAll, atlasTxCtx } from "../site/atlas-view.mjs";
import { makeRaydiumGuard } from "../netlify/lib/venue-raydium-guard.mjs";
import { existsSync } from "node:fs";

const pk = (n) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const COIN = pk(7), POOL = pk(50), VAULT_A = pk(51), VAULT_B = pk(52), THIRD = pk(66), BLOCKHASH = pk(200);
const OWNER = Keypair.generate().publicKey.toBase58();
const CLMM = new PublicKey(RAYDIUM_CLMM);
const ata = (owner, mint, prog = TOKEN_PROGRAM_ID) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, prog).toBase58();
const WSOL_ATA = ata(OWNER, SOL);

// ---- fixtures ----
function mintData(decimals, ext = null) {
  const base = Buffer.alloc(MINT_SIZE);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 1_000_000_000n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, base);
  if (!ext) return base;
  // Token-2022: the mint padded to 165 bytes, the account type (1 = mint), then TLV entries
  const tlv = Buffer.concat(ext.map(([type, len]) => { const h = Buffer.alloc(4 + len); h.writeUInt16LE(type, 0); h.writeUInt16LE(len, 2); return h; }));
  return Buffer.concat([base, Buffer.alloc(165 - MINT_SIZE), Buffer.from([1]), tlv]);
}
function poolData({ mintA, mintB, decA, decB, tickSpacing, tickCurrent, status = 0, disc = [247, 237, 227, 245, 215, 195, 222, 70] }) {
  const o = PoolInfoLayout.decode(Buffer.alloc(PoolInfoLayout.span));
  const lo = TickUtil.getSqrtPriceAtTick(tickCurrent), hi = TickUtil.getSqrtPriceAtTick(tickCurrent + 1);
  Object.assign(o, {
    bump: 255, mintA: new PublicKey(mintA), mintB: new PublicKey(mintB), vaultA: new PublicKey(VAULT_A), vaultB: new PublicKey(VAULT_B),
    mintDecimalsA: decA, mintDecimalsB: decB, tickSpacing, tickCurrent, liquidity: new BN(10).pow(new BN(12)),
    sqrtPriceX64: lo.add(hi.sub(lo).muln(3).divn(10)), status,
  });
  const b = Buffer.alloc(PoolInfoLayout.span);
  PoolInfoLayout.encode(o, b);
  Buffer.from(disc).copy(b, 0);
  return b;
}
const account = (owner, data) => ({ owner: new PublicKey(owner), data, lamports: 1_000_000, executable: false });
/** A coin/SOL pool at about 0.000001 SOL per coin (coin 6 decimals). solIsA: SOL is the pool's token A. */
function setup({ solIsA = false, tickSpacing = 60, arrays = "all", coinAta = true, coinExt = null, status = 0, exBitmap = true, quote = SOL, owner = RAYDIUM_CLMM, disc } = {}) {
  const tickCurrent = solIsA ? 69_081 : -69_081;
  const [mintA, mintB] = solIsA ? [quote, COIN] : [COIN, quote];
  const [decA, decB] = solIsA ? [quote === SOL ? 9 : 6, 6] : [6, quote === SOL ? 9 : 6];
  const accounts = new Map([
    [POOL, account(owner, poolData({ mintA, mintB, decA, decB, tickSpacing, tickCurrent, status, disc }))],
    [SOL, account(TOKEN_PROGRAM_ID, mintData(9))],
    [USDC, account(TOKEN_PROGRAM_ID, mintData(6))],
    [COIN, account(coinExt ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID, mintData(6, coinExt))],
  ]);
  if (exBitmap) accounts.set(getPdaExBitmapAccount(CLMM, new PublicKey(POOL)).publicKey.toBase58(), account(RAYDIUM_CLMM, Buffer.alloc(1832)));
  if (coinAta) accounts.set(ata(OWNER, COIN, coinExt ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID), account(TOKEN_PROGRAM_ID, Buffer.alloc(165)));
  const arrayKey = (start) => getPdaTickArrayAddress(CLMM, new PublicKey(POOL), start).publicKey.toBase58();
  const conn = {
    reads: [],
    async getMultipleAccountsInfo(keys) {
      this.reads.push(keys.map((k) => k.toBase58()));
      return keys.map((k) => accounts.get(k.toBase58()) ?? null); // tick arrays are there only once addArrays() put them
    },
    async getLatestBlockhash() { return { blockhash: BLOCKHASH, lastValidBlockHeight: 1 }; },
  };
  const addArrays = (starts) => { for (const s of starts) accounts.set(arrayKey(s), account(RAYDIUM_CLMM, Buffer.alloc(10240))); };
  return { conn, accounts, tickCurrent, tickSpacing, mintA, mintB, solIsA, addArrays, arrayKey, ctx: { owner: OWNER, pool: POOL, mintA, mintB, vaultA: VAULT_A, vaultB: VAULT_B, programA: (mintA === COIN && coinExt ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(), programB: (mintB === COIN && coinExt ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58() } };
}
/** Every tick array these ranges can touch, so setup({ arrays: "all" }) can add them up front. */
function allArrays(env, legs, binStep = 100) {
  const ranges = legsToRanges(readLegs(legs, { coinDecimals: 6 }), { binStep, tickSpacing: env.tickSpacing, tickCurrent: env.tickCurrent, solIsA: env.solIsA });
  return [...new Set(ranges.flatMap((r) => [r.tickLower, r.tickUpper].map((t) => TickArrayUtil.getTickArrayStartIndex(t, env.tickSpacing))))];
}
const LEGS = atlasLegs({ sol: 1, coin: 1_000_000 }); // Morph's default shape: 1 SOL and 1,000,000 coins
const deploy = (env, over = {}) => buildRaydiumDeploy({ conn: env.conn, pool: POOL, owner: OWNER, legs: LEGS, binStep: 100, coin: COIN, ...over });
async function built(opts = {}, over = {}) {
  const env = setup(opts);
  if ((opts.arrays ?? "all") === "all") env.addArrays(allArrays(env, over.legs || LEGS, over.binStep || 100));
  else if (Array.isArray(opts.arrays)) env.addArrays(opts.arrays);
  const r = await deploy(env, over);
  return { env, r, txs: r.txs.map((b) => Transaction.from(Buffer.from(b, "base64"))) };
}
const clmmIx = (tx) => tx.instructions.find((ix) => ix.programId.toBase58() === RAYDIUM_CLMM);
/** The guard's context for position k, as the builder passes it. */
function ctxFor(env, r, k) {
  const p = r.positions[k], sol = BigInt(p.solLamports), coin = BigInt(p.coinRaw);
  return { ...env.ctx, tickSpacing: r.tickSpacing, tickLower: p.tickLower, tickUpper: p.tickUpper, solMax: sol, maxA: r.solIsA ? sol : coin, maxB: r.solIsA ? coin : sol, liquidity: BigInt(p.liquidity) };
}
const sqrtOf = (env) => new BN(PoolInfoLayout.decode(env.accounts.get(POOL).data).sqrtPriceX64.toString());

// ---- ranges ----
test("tick ranges: legs map through shapeToTicks, mirrored when SOL is token A, one-sided legs stay on their side", async () => {
  for (const solIsA of [false, true]) {
    const { env, r } = await built({ solIsA });
    assert.equal(r.venue, "raydium"); assert.equal(r.solIsA, solIsA); assert.equal(r.tickSpacing, 60); assert.equal(r.tickCurrent, env.tickCurrent);
    assert.equal(r.positions.length, LEGS.length);
    r.positions.forEach((p, k) => {
      const l = LEGS[r.legIndex[k]];
      assert.ok(p.tickLower % 60 === 0 && p.tickUpper % 60 === 0, "on the tick grid"); assert.ok(p.tickLower < p.tickUpper);
      const pl = solIsA ? { fromOffset: -l.toOffset, toOffset: -l.fromOffset } : l;
      const [want] = shapeToTicks([pl], { binStep: 100, tickSpacing: 60, tickCurrent: env.tickCurrent });
      if (p.side === "both") { assert.equal(p.tickLower, want.tickLower); assert.equal(p.tickUpper, want.tickUpper); assert.ok(p.tickLower <= env.tickCurrent && env.tickCurrent < p.tickUpper); }
      // the coin is token A unless SOL is: token A sits above the price, token B below
      const above = (p.side === "coin") !== solIsA;
      if (p.side !== "both") assert.ok(above ? p.tickLower > env.tickCurrent : p.tickUpper <= env.tickCurrent, `${p.side} leg stays on its side`);
      // in the coin's price, coin legs sit above today's price and SOL legs below, whichever token is A
      if (p.side === "coin") assert.ok(p.lowPct >= 0 && p.highPct > p.lowPct);
      if (p.side === "sol") assert.ok(p.highPct <= 0 && p.lowPct < p.highPct);
    });
  }
  // both orientations cover about the same coin prices
  const a = (await built({ solIsA: false })).r.positions, b = (await built({ solIsA: true })).r.positions;
  a.forEach((p, i) => { assert.ok(Math.abs(p.lowPct - b[i].lowPct) < 1.5); assert.ok(Math.abs(p.highPct - b[i].highPct) < 1.5); });
});

test("liquidity: never more than given of either token; one-sided legs use their own side only", async () => {
  for (const solIsA of [false, true]) {
    const { env, r, txs } = await built({ solIsA });
    const sqrt = sqrtOf(env);
    r.positions.forEach((p, k) => {
      const l = LEGS[r.legIndex[k]];
      const sol = BigInt(Math.floor(l.sol * 1e9)), coin = BigInt(Math.floor(l.coin * 1e6));
      assert.equal(p.solLamports, String(p.side === "coin" ? 0n : sol));
      assert.equal(p.coinRaw, String(p.side === "sol" ? 0n : coin));
      const maxA = new BN(solIsA ? p.solLamports : p.coinRaw), maxB = new BN(solIsA ? p.coinRaw : p.solLamports);
      const L = new BN(p.liquidity);
      assert.ok(L.gtn(0));
      const need = LiquidityMathUtil.getAmountsForLiquidity(sqrt, TickUtil.getSqrtPriceAtTick(p.tickLower), TickUtil.getSqrtPriceAtTick(p.tickUpper), L, true);
      assert.ok(need.amountA.lte(maxA) && need.amountB.lte(maxB), "Raydium's rounded-up amounts fit inside the caps");
      // the instruction carries the same liquidity and caps
      const d = Buffer.from(clmmIx(txs[k]).data);
      assert.equal(new BN(d.subarray(24, 40), "le").toString(), p.liquidity);
      assert.equal(d.readBigUInt64LE(40).toString(), maxA.toString());
      assert.equal(d.readBigUInt64LE(48).toString(), maxB.toString());
      const used = (a, m) => (m.isZero() ? 1 : Number(a.muln(1_000_000).div(m).toString()) / 1_000_000);
      if (p.side !== "both") assert.ok(Math.max(used(need.amountA, maxA), used(need.amountB, maxB)) > 0.9999, "a one-sided leg uses (almost) all of its side");
      else assert.ok(Math.max(used(need.amountA, maxA), used(need.amountB, maxB)) > 0.5, "a leg across price still uses most of its binding side");
    });
  }
  // the slippage room: a leg across price still fits under its caps if the price is 2.5% higher or lower when it lands
  // (checked with the SDK's own amount-from-liquidity maths), for a wide leg, the default shape and a narrow one
  const scale = (sq, f) => sq.mul(new BN(Math.round(Math.sqrt(f) * 1e12))).div(new BN(1e12));
  for (const [legs, binStep] of [[LEGS, 100], [[{ fromOffset: -2, toOffset: 2, sol: 0.5, coin: 400_000 }], 25], [[{ fromOffset: -6, toOffset: 6, sol: 0.5, coin: 600_000 }], 20], [[{ fromOffset: -34, toOffset: 34, sol: 2, coin: 30_000 }], 50]]) {
    for (const solIsA of [false, true]) {
      const { env, r } = await built({ solIsA }, { legs, binStep });
      const sqrt = sqrtOf(env);
      const spanning = r.positions.filter((p) => p.side === "both");
      assert.ok(spanning.length >= 1);
      for (const p of spanning) {
        const sa = TickUtil.getSqrtPriceAtTick(p.tickLower), sb = TickUtil.getSqrtPriceAtTick(p.tickUpper), L = new BN(p.liquidity);
        const maxA = new BN(solIsA ? p.solLamports : p.coinRaw), maxB = new BN(solIsA ? p.coinRaw : p.solLamports);
        for (const f of [1, 1.025, 0.975, 1.01, 0.99]) {
          const at = LiquidityMathUtil.getAmountsForLiquidity(scale(sqrt, f), sa, sb, L, true);
          assert.ok(at.amountA.lte(maxA) && at.amountB.lte(maxB), `fits at ${f} × today's price (binStep ${binStep}, width ${p.tickUpper - p.tickLower} ticks)`);
        }
      }
    }
  }
  // the helper on its own: zero for a cap of nothing on the needed side
  const s = TickUtil.getSqrtPriceAtTick(0);
  assert.ok(liquidityFor({ sqrtPriceX64: s, tickLower: -600, tickUpper: 600, maxA: new BN(1000), maxB: new BN(0) }).liquidity.isZero());
});

// ---- transactions ----
test("wrapped SOL: made if needed, filled with exactly the leg's SOL, synced, closed back to the owner at the end", async () => {
  for (const solIsA of [false, true]) {
    const { r, txs } = await built({ solIsA });
    txs.forEach((tx, k) => {
      const p = r.positions[k], progs = tx.instructions.map((ix) => ix.programId.toBase58());
      assert.equal(tx.feePayer.toBase58(), OWNER); assert.equal(tx.recentBlockhash, BLOCKHASH);
      assert.deepEqual(progs.slice(0, 2), [PROGRAMS.CB, PROGRAMS.CB]);
      const create = tx.instructions[2];
      assert.equal(create.programId.toBase58(), PROGRAMS.ATA); assert.deepEqual([...create.data], [1]);
      assert.equal(create.keys[1].pubkey.toBase58(), WSOL_ATA); assert.equal(create.keys[3].pubkey.toBase58(), NATIVE_MINT.toBase58());
      const transfers = tx.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId));
      if (p.solLamports === "0") assert.equal(transfers.length, 0, "a coin-only position moves no SOL");
      else {
        assert.equal(transfers.length, 1);
        const t = transfers[0], at = tx.instructions.indexOf(t);
        assert.equal(Buffer.from(t.data).readBigUInt64LE(4).toString(), p.solLamports);
        assert.equal(t.keys[0].pubkey.toBase58(), OWNER); assert.equal(t.keys[1].pubkey.toBase58(), WSOL_ATA);
        assert.deepEqual([...tx.instructions[at + 1].data], [17], "sync after the transfer");
      }
      const close = tx.instructions.at(-1);
      assert.equal(close.programId.toBase58(), PROGRAMS.TOKEN); assert.deepEqual([...close.data], [9]);
      assert.deepEqual(close.keys.map((k) => k.pubkey.toBase58()), [WSOL_ATA, OWNER, OWNER]);
      assert.ok(tx.instructions.indexOf(clmmIx(tx)) < tx.instructions.length - 1, "the close comes after the open");
    });
  }
});

test("tick arrays and the coin account: nothing extra is created unless it's missing", async () => {
  // every tick array already there: no rent, no extra instruction
  const all = await built({ arrays: "all" });
  assert.ok(all.r.positions.every((p) => p.newTickArrays === 0)); assert.equal(all.r.tickArrayRentLamports, "0");
  assert.ok(!all.r.notes.some((n) => /tick array/.test(n)));
  // none there: each array counted once (a shared one isn't counted twice), and its rent is in the notes
  const none = await built({ arrays: [] });
  const env = setup(), starts = allArrays(env, LEGS);
  const total = none.r.positions.reduce((t, p) => t + p.newTickArrays, 0);
  assert.equal(total, starts.length); assert.equal(none.r.tickArrayRentLamports, String(starts.length * TICK_ARRAY_RENT_LAMPORTS));
  assert.ok(none.r.notes.some((n) => /tick arrays/.test(n) && /kept by the pool/.test(n)));
  // some there: only the missing ones count
  const some = await built({ arrays: starts.slice(0, 2) });
  assert.equal(some.r.positions.reduce((t, p) => t + p.newTickArrays, 0), starts.length - 2);
  // Raydium's open creates a missing array itself: the transactions are the same shape either way (one open, no init)
  for (const { txs } of [all, none, some]) for (const tx of txs) assert.equal(tx.instructions.filter((ix) => ix.programId.toBase58() === RAYDIUM_CLMM).length, 1);
  assert.deepEqual(all.txs.map((t) => t.instructions.length), none.txs.map((t) => t.instructions.length));
  // the coin account: created (idempotently, in every transaction) only when the owner doesn't have one
  const coinCreates = (txs) => txs.map((tx) => tx.instructions.filter((ix) => ix.programId.toBase58() === PROGRAMS.ATA && ix.keys[3].pubkey.toBase58() === COIN).length);
  assert.ok(coinCreates(all.txs).every((n) => n === 0));
  const noAta = await built({ coinAta: false });
  assert.ok(coinCreates(noAta.txs).every((n) => n === 1));
  // reads: the pool, then one batch for everything else
  assert.equal(noAta.env.conn.reads.length, 2); assert.deepEqual(noAta.env.conn.reads[0], [POOL]);
});

test("safety: allow-listed programs only, owner's own accounts only, position NFTs to the owner", async () => {
  for (const opts of [{}, { solIsA: true }, { coinAta: false, arrays: [] }, { coinExt: [[18, 64]] }]) {
    const { env, r, txs } = await built(opts);
    txs.forEach((tx, k) => {
      assert.deepEqual(checkDeployTx(tx, ctxFor(env, r, k)), [], "passes the deploy guard");
      for (const ix of tx.instructions) assert.ok(ALLOWED_PROGRAMS.has(ix.programId.toBase58()));
      const ix = clmmIx(tx), nft = r.positions[k].nftMint;
      assert.equal(ix.keys[0].pubkey.toBase58(), OWNER); assert.equal(ix.keys[1].pubkey.toBase58(), OWNER, "NFT owner");
      assert.equal(ix.keys[2].pubkey.toBase58(), nft); assert.equal(ix.keys[3].pubkey.toBase58(), ata(OWNER, nft, TOKEN_2022_PROGRAM_ID));
      const m = tx.compileMessage();
      assert.deepEqual(m.accountKeys.slice(0, m.header.numRequiredSignatures).map((x) => x.toBase58()).sort(), [OWNER, nft].sort(), "signers: the owner and the NFT mint");
      // no instruction names a third-party wallet: every non-program, non-PDA account is the owner's or this pool's
      const known = new Set([OWNER, WSOL_ATA, ata(OWNER, COIN, opts.coinExt ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID), POOL, VAULT_A, VAULT_B, nft, ata(OWNER, nft, TOKEN_2022_PROGRAM_ID), SOL, COIN]);
      for (const i of tx.instructions) for (const a of i.keys) if (a.isWritable) assert.ok(known.has(a.pubkey.toBase58()) || !PublicKey.isOnCurve(a.pubkey.toBytes()), `writable ${a.pubkey.toBase58()} is the owner's, the pool's or a program address`);
      assert.ok(tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= TX_MAX_BYTES);
    });
  }
  // the guard catches what a bad build could slip in
  const { env, r, txs } = await built();
  const k0 = r.positions.findIndex((p) => p.solLamports !== "0" && p.side === "both"), ctx0 = ctxFor(env, r, k0);
  const copy = () => Transaction.from(txs[k0].serialize({ requireAllSignatures: false, verifySignatures: false }));
  const tamper = (f) => { const t = copy(); f(t); return checkDeployTx(t, ctx0).join("; "); };
  const third = new PublicKey(THIRD), owner = new PublicKey(OWNER), wsol = new PublicKey(WSOL_ATA);
  const data = (t, f) => { const ix = clmmIx(t), d = Buffer.from(ix.data); f(d); ix.data = d; };
  const beforeClose = (t, ix) => t.instructions.splice(t.instructions.length - 1, 0, ix);
  assert.equal(tamper(() => {}), "", "the untouched copy passes");
  assert.match(tamper((t) => t.add(SystemProgram.transfer({ fromPubkey: owner, toPubkey: third, lamports: 1 }))), /somewhere other than the owner/);
  assert.match(tamper((t) => beforeClose(t, SystemProgram.transfer({ fromPubkey: owner, toPubkey: wsol, lamports: 100_000_000_000 }))), /more than this position may take/);
  assert.match(tamper((t) => t.add(createCloseAccountInstruction(wsol, third, owner))), /someone other than the owner/);
  assert.match(tamper((t) => t.add(createTransferInstruction(new PublicKey(ata(OWNER, COIN)), new PublicKey(ata(THIRD, COIN)), owner, 1))), /not allowed/);
  assert.match(tamper((t) => t.add(createAssociatedTokenAccountIdempotentInstruction(owner, new PublicKey(ata(THIRD, COIN)), third, new PublicKey(COIN)))), /someone other than the owner/);
  const evilProg = new PublicKey(pk(98));
  assert.match(tamper((t) => t.add(createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(new PublicKey(COIN), owner, true, evilProg), owner, new PublicKey(COIN), evilProg))), /another mint or token program/);
  const junk = new PublicKey(pk(97));
  assert.match(tamper((t) => t.add(createAssociatedTokenAccountIdempotentInstruction(owner, new PublicKey(ata(OWNER, junk)), owner, junk))), /another mint or token program/);
  assert.match(tamper((t) => { const c = createAssociatedTokenAccountIdempotentInstruction(owner, wsol, owner, NATIVE_MINT); c.keys[4] = { pubkey: third, isSigner: false, isWritable: false }; t.add(c); }), /unexpected system program/);
  assert.match(tamper((t) => t.instructions.splice(1, 0, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }))), /second compute-budget/);
  assert.match(tamper((t) => t.instructions.splice(1, 0, ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 }))), /second compute-budget/);
  assert.match(tamper((t) => { t.instructions[0] = ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }); }), /compute limit too high/);
  assert.match(tamper((t) => { t.instructions[1] = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000_000 }); }), /priority fee too high/);
  assert.match(tamper((t) => beforeClose(t, clmmIx(copy()))), /exactly one Raydium instruction \(has 2\)/);
  assert.match(tamper((t) => data(t, (d) => { d.writeBigUInt64LE((1n << 64n) - 1n, 40); d.writeBigUInt64LE((1n << 64n) - 1n, 48); })), /amount caps above/);
  assert.match(tamper((t) => data(t, (d) => { const L = (d.readBigUInt64LE(24) + (d.readBigUInt64LE(32) << 64n)) * 1000n; d.writeBigUInt64LE(L & ((1n << 64n) - 1n), 24); d.writeBigUInt64LE(L >> 64n, 32); })), /more liquidity/);
  assert.match(tamper((t) => data(t, (d) => { d.writeInt32LE(d.readInt32LE(8) - 60, 8); })), /ticks other than/);
  assert.match(tamper((t) => data(t, (d) => { d.writeInt32LE(d.readInt32LE(16) - 3600, 16); })), /tick arrays that don't match/);
  assert.match(tamper((t) => data(t, (d) => { d[57] = 1; d[58] = 1; })), /base-token flags/);
  assert.match(tamper((t) => data(t, (d) => { d[56] = 0; })), /metadata/);
  assert.match(tamper((t) => { const ix = clmmIx(t); ix.data = Buffer.concat([Buffer.from(ix.data), Buffer.from([0])]); }), /data length/);
  assert.match(tamper((t) => { const ix = clmmIx(t), d = Buffer.from(ix.data); Buffer.from("4db84ad67056f1c7", "hex").copy(d, 0); ix.data = d; }), /other than opening a position/);
  assert.match(tamper((t) => { t.instructions.pop(); }), /isn't closed back to the owner at the end/);
  assert.match(tamper((t) => { const c = t.instructions.pop(); t.instructions.splice(t.instructions.length - 1, 0, c); }), /isn't closed back to the owner at the end/);
  assert.match(tamper((t) => t.add(new TransactionInstruction({ programId: TOKEN_2022_PROGRAM_ID, keys: [{ pubkey: wsol, isSigner: false, isWritable: true }], data: Buffer.from([17]) }))), /token instruction not allowed/);
  assert.match(tamper((t) => t.add(new TransactionInstruction({ programId: new PublicKey(pk(99)), keys: [], data: Buffer.alloc(0) }))), /isn't allowed/);
  assert.match(tamper((t) => { clmmIx(t).keys[1] = { pubkey: third, isSigner: false, isWritable: false }; }), /NFT goes to someone other/);
  assert.match(tamper((t) => { clmmIx(t).keys[4] = { pubkey: third, isSigner: false, isWritable: true }; }), /another pool/);
  assert.match(tamper((t) => { clmmIx(t).keys[6] = { pubkey: third, isSigner: false, isWritable: true }; }), /tick array address/);
  assert.match(tamper((t) => { clmmIx(t).keys[8] = { pubkey: third, isSigner: false, isWritable: true }; }), /position record/);
  assert.match(tamper((t) => { clmmIx(t).keys[11] = { pubkey: third, isSigner: false, isWritable: true }; }), /aren't this pool's vaults/);
  assert.match(tamper((t) => { clmmIx(t).keys[9] = { pubkey: new PublicKey(ata(THIRD, COIN)), isSigner: false, isWritable: true }; }), /aren't the owner's own/);
  assert.match(tamper((t) => { clmmIx(t).keys[15] = { pubkey: evilProg, isSigner: false, isWritable: false }; }), /unexpected program accounts/);
  assert.match(tamper((t) => beforeClose(t, SystemProgram.transfer({ fromPubkey: third, toPubkey: wsol, lamports: 1 }))), /unexpected signer/);
  assert.match(tamper((t) => { t.feePayer = third; }), /fee payer/);
});

test("refusals: wrong program, wrong account, wrong coin, non-SOL quote, bad legs, zero amounts, paused pool, risky Token-2022", async () => {
  const no = (opts, over, re) => assert.rejects(async () => { const env = setup(opts); await deploy(env, over); }, (e) => e instanceof VenueRefusal && re.test(e.message), String(re));
  await no({ owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo" }, {}, /not a Raydium CLMM pool/);
  await no({ disc: [1, 2, 3, 4, 5, 6, 7, 8] }, {}, /not a Raydium CLMM pool account/);
  await no({}, { coin: pk(8) }, /isn't for that coin/);
  await no({ quote: USDC }, {}, /coin\/SOL.*stablecoin/);
  await no({}, { legs: Array.from({ length: 9 }, (_, i) => ({ fromOffset: i, toOffset: i, sol: 0.1 })) }, /1–8 legs/);
  await no({}, { legs: [{ fromOffset: -5, toOffset: 5, sol: 0, coin: 0 }] }, /every leg is zero/);
  await no({}, { legs: [{ fromOffset: -70, toOffset: 0, sol: 1 }] }, /invalid leg/);
  await no({}, { legs: [{ fromOffset: 0, toOffset: 3, sol: 1, solLamports: "5" }] }, /not both/);
  await no({}, { legs: [{ fromOffset: 0, toOffset: 3, solLamports: "-5" }] }, /invalid leg amount/);
  await no({}, { legs: [{ fromOffset: -3, toOffset: 3, solLamports: "1" }] }, /too small/);
  await no({}, { binStep: 0 }, /bin step/);
  await no({ status: 1 }, {}, /turned off/);
  await no({ coinExt: [[1, 108]] }, {}, /extensions.*TransferFeeConfig/);
  await no({ tickSpacing: 1, exBitmap: false }, {}, /can't hold positions at yet/);
  await assert.rejects(deploy({ ...setup(), conn: { async getMultipleAccountsInfo() { return [null]; }, async getLatestBlockhash() { return { blockhash: BLOCKHASH }; } } }), (e) => e.status === 404);
  // metadata-only Token-2022 coins are fine (pump.fun style); their coin account is under Token-2022
  const ok = await built({ coinExt: [[18, 64], [19, 100]] });
  assert.equal(clmmIx(ok.txs[0]).keys[9].pubkey.toBase58(), ata(OWNER, COIN, TOKEN_2022_PROGRAM_ID));
  // a pool past the default bitmap range builds when its extension account exists, and names it
  const wide = await built({ tickSpacing: 1, coinAta: false }); // the largest transaction: extension account and a new coin account
  const ex = getPdaExBitmapAccount(CLMM, new PublicKey(POOL)).publicKey.toBase58();
  assert.ok(wide.txs.every((t) => clmmIx(t).keys.at(-1).pubkey.toBase58() === ex));
  assert.ok(wide.r.txs.every((b) => Buffer.from(b, "base64").length <= TX_MAX_BYTES), "fits one legacy transaction");
});

test("encoding is Raydium's: the open instruction equals what the SDK's own builder makes for the same inputs", async () => {
  const disc = createHash("sha256").update("global:open_position_with_token22_nft").digest().subarray(0, 8).toString("hex");
  assert.equal(OPEN_TOKEN22_NFT, disc);
  for (const solIsA of [false, true]) {
    const { env, r, txs } = await built({ solIsA });
    txs.forEach((tx, k) => {
      const p = r.positions[k], ix = clmmIx(tx), nft = new PublicKey(p.nftMint), pool = new PublicKey(POOL), owner = new PublicKey(OWNER);
      assert.equal(Buffer.from(ix.data).subarray(0, 8).toString("hex"), disc);
      const sLo = TickArrayUtil.getTickArrayStartIndex(p.tickLower, 60), sHi = TickArrayUtil.getTickArrayStartIndex(p.tickUpper, 60);
      const wsol = new PublicKey(WSOL_ATA), coinAcc = new PublicKey(ata(OWNER, COIN));
      const want = ClmmInstrument.openPositionWithToken22NftInstruction(
        CLMM, owner, pool, owner, nft, getATAAddress(owner, nft, TOKEN_2022_PROGRAM_ID).publicKey,
        getPdaProtocolPositionAddress(CLMM, pool, p.tickLower, p.tickUpper).publicKey,
        getPdaTickArrayAddress(CLMM, pool, sLo).publicKey, getPdaTickArrayAddress(CLMM, pool, sHi).publicKey,
        getPdaPersonalPositionAddress(CLMM, nft).publicKey, solIsA ? wsol : coinAcc, solIsA ? coinAcc : wsol,
        new PublicKey(VAULT_A), new PublicKey(VAULT_B), new PublicKey(env.mintA), new PublicKey(env.mintB),
        p.tickLower, p.tickUpper, sLo, sHi, new BN(p.liquidity),
        new BN(solIsA ? p.solLamports : p.coinRaw), new BN(solIsA ? p.coinRaw : p.solLamports), true, null,
      );
      assert.equal(ix.programId.toBase58(), want.programId.toBase58());
      assert.deepEqual(Buffer.from(ix.data).toString("hex"), Buffer.from(want.data).toString("hex"));
      assert.deepEqual(ix.keys.map((a) => a.pubkey.toBase58()), want.keys.map((a) => a.pubkey.toBase58()));
      // a transaction read back from bytes carries each account's flags for the whole message, so a flag can only be added
      // (the owner is both payer and NFT owner); none of the SDK's signer or writable flags is lost
      want.keys.forEach((a, i) => { if (a.isSigner) assert.ok(ix.keys[i].isSigner); if (a.isWritable) assert.ok(ix.keys[i].isWritable); });
    });
  }
});

test("position NFT keys: signed here by default, or made in the browser so the wallet signs first", async () => {
  const { r, txs } = await built();
  txs.forEach((tx, k) => {
    const sig = (key) => tx.signatures.find((s) => s.publicKey.toBase58() === key)?.signature;
    assert.equal(sig(OWNER), null, "the owner hasn't signed: that's the wallet's job");
    assert.ok(sig(r.positions[k].nftMint), "the fresh NFT key signed here"); assert.ok(r.positions[k].signedHere);
    assert.ok(tx.verifySignatures(false));
  });
  const keys = LEGS.map(() => Keypair.generate().publicKey.toBase58());
  const b = await built({}, { nftMints: keys });
  b.txs.forEach((tx, k) => {
    assert.equal(b.r.positions[k].nftMint, keys[b.r.legIndex[k]]); assert.equal(b.r.positions[k].signedHere, false);
    assert.ok(tx.signatures.every((s) => s.signature === null), "nothing signed here");
  });
});

// ---- the API ----
test("/api/venue-build: checks the request, refusals are 400s, Orca answers 501 until its builder exists", async () => {
  const { readBody, venueBuild } = await import("../netlify/functions/venue-build.mjs");
  const body = { venue: "raydium", pool: POOL, owner: OWNER, mint: COIN, legs: LEGS, binStep: 100 };
  const st = (f) => { try { f(); return 0; } catch (e) { return e.status; } };
  assert.equal(st(() => readBody(null)), 400);
  assert.equal(st(() => readBody({ ...body, venue: "meteora" })), 400);
  assert.equal(st(() => readBody({ ...body, owner: "nope" })), 400);
  assert.equal(st(() => readBody({ ...body, legs: [] })), 400);
  assert.equal(st(() => readBody({ ...body, binStep: 1.5 })), 400);
  assert.equal(st(() => readBody({ ...body, nftMints: [OWNER] })), 400);
  assert.equal(st(() => readBody({ ...body, nftMints: [pk(9), pk(9)] })), 400);
  const req = readBody(body);
  assert.equal(req.slippagePct, 2.5); assert.equal(req.nftMints, null);
  const priority = async () => 77_000;
  await assert.rejects(venueBuild({ ...req, venue: "orca" }, { conn: {}, priority, load: async () => { throw new Error("missing"); } }), (e) => e.status === 501 && /Orca deploys aren't available yet/.test(e.message));
  let got = null;
  const orca = await venueBuild({ ...req, venue: "orca" }, { conn: { c: 1 }, priority, load: async (n) => (n === "orca" ? { buildOrcaDeploy: async (a) => { got = a; return { venue: "orca" }; } } : null) });
  assert.equal(orca.venue, "orca"); assert.equal(got.pool, POOL); assert.equal(got.owner, OWNER); assert.equal(got.binStep, 100); assert.equal(got.priorityMicroLamports, 77_000); assert.deepEqual(got.conn, { c: 1 });
  // the real Raydium builder on the offline pool
  const env = setup(); env.addArrays(allArrays(env, LEGS));
  const out = await venueBuild(req, { conn: env.conn, priority });
  assert.equal(out.positions.length, LEGS.length);
  const cu = Transaction.from(Buffer.from(out.txs[0], "base64")).instructions[1];
  assert.equal(Buffer.from(cu.data).readBigUInt64LE(1), 50_000n, "priority fee snapped down onto the listed values");
  await assert.rejects(venueBuild({ ...req, mint: pk(8) }, { conn: env.conn, priority }), (e) => e.status === 400 && /isn't for that coin/.test(e.message));
  const src = readFileSync(new URL("../netlify/functions/venue-build.mjs", import.meta.url), "utf8");
  assert.ok(!/console\.|SOLANA_RPC_URL/.test(src), "never logs or names the RPC URL");
});

// ---- the page ----
test("/live: verified coin/SOL CLMM and Orca rows get the Atlas action; a panel without one is exactly as before and loads nothing of Atlas", () => {
  const v = {
    mint: pk(7), main: { pool: pk(101), venue: "meteora-dlmm", label: "Meteora DLMM", tvlUsd: 52000, sharePct: 61.2, curve: false },
    graduation: { launchpad: "pump.fun", stage: "graduated", pool: { label: "PumpSwap" }, hoursAgo: 30 },
    offer: { kind: "use", text: "This coin has a Meteora coin/SOL pool. Morph can shape liquidity there.", link: `/app?ca=${pk(7)}&pool=${pk(101)}` },
    venues: [
      { pool: pk(101), venue: "meteora-dlmm", label: "Meteora DLMM", quote: "SOL", tvlUsd: 52000, volume24hUsd: 81000, feePct: 1, binStep: 100, checked: "chain", morph: true, readOnly: false },
      { pool: pk(102), venue: "raydium-clmm", label: "Raydium CLMM", quote: "SOL", tvlUsd: 21000, volume24hUsd: 40000, feePct: 0.25, tickSpacing: 60, checked: "chain", readOnly: true, profit: { feesPerDaySol: 0.000123, verdict: "thin" } },
      { pool: pk(103), venue: "orca", label: "Orca Whirlpool", quote: "SOL", tvlUsd: 9000, volume24hUsd: 3000, feePct: 0.3, tickSpacing: 64, checked: "chain", readOnly: true, profit: { feesPerDaySol: 0.0021, verdict: "good" } },
      { pool: pk(104), venue: "raydium-clmm", label: "Raydium CLMM", quote: "USDC", tvlUsd: 5000, volume24hUsd: 100, feePct: 0.25, tickSpacing: 60, checked: "raydium", readOnly: true },
      { pool: pk(105), venue: "pumpswap", label: "PumpSwap", quote: "SOL", tvlUsd: 3000, volume24hUsd: 900, checked: "chain", readOnly: false },
    ],
    notes: ["Orca's pool list didn't answer just now."],
  };
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  // without a verified coin/SOL Raydium CLMM or Orca row: byte-identical to before Atlas (sha256 at HEAD 1ae1b6e, flag off)
  const plain = { ...v, venues: v.venues.filter((r) => !atlasEligible(r)) };
  assert.equal(plain.venues.length, 3);
  const before = ["46e86cd3c7700fcd2ae42d9f6dcd8efb2764421cbacf8400edddb53e4c94cf38", "032b8d130f114dc2a407f8c84d48c7dba18c3ab8d06972c6b057e66a28002070", "40e8d1e1f0ac32789c5615d293fbe61f7d65816fab87c322b048eb02e10ddf69"];
  const cases = [[plain, { currentPool: pk(101) }], [plain, undefined], [{ ...v, venues: [] }, undefined]];
  cases.forEach(([x, o], i) => {
    const html = venuesPanelHtml(x, o);
    assert.equal(sha(html), before[i], `case ${i} unchanged`);
    assert.ok(!html.includes("data-atlas") && !html.includes("Deploy Morph shape"), "no Atlas button, so /live never loads /atlas.js");
  });
  assert.ok(venuesPanelHtml(plain).includes("read-only: Morph doesn&#39;t deploy here yet"), "an unverified / USDC row stays read-only");
  // launched: no ?atlas=1 needed
  const on = venuesPanelHtml(v, { currentPool: pk(101) });
  assert.equal(on, venuesPanelHtml(v, { currentPool: pk(101), atlas: false }), "the old flag does nothing");
  assert.equal((on.match(/Deploy Morph shape here \(beta\)/g) || []).length, 2);
  assert.ok(on.includes(`data-atlas-pool="${pk(102)}" data-atlas-venue="raydium"`)); assert.ok(on.includes(`data-atlas-pool="${pk(103)}" data-atlas-venue="orca"`));
  assert.ok(!on.includes(`data-atlas-pool="${pk(104)}"`) && !on.includes(`data-atlas-pool="${pk(101)}"`) && !on.includes(`data-atlas-pool="${pk(105)}"`));
  assert.equal((on.match(/Morph can open its shape here from your wallet; its keeper doesn&#39;t manage these positions yet/g) || []).length, 2);
  assert.equal((on.match(/read-only: Morph doesn&#39;t deploy here yet/g) || []).length, 1, "only the USDC row");
  assert.ok(on.includes("from your own wallet (beta). Morph's keeper doesn't manage those positions yet."));
  assert.ok(!on.includes("shown read-only"));
  assert.ok(!atlasEligible({ ...v.venues[1], checked: "raydium" }) && !atlasEligible({ ...v.venues[1], pool: "x<y" }));
  // the page wiring: no flag; /atlas.js loads only once an Atlas button is on the page; live.html is untouched
  const live = readFileSync(new URL("../site/live.ts", import.meta.url), "utf8");
  assert.ok(!live.includes('q.get("atlas")') && !live.includes("ATLAS"));
  assert.ok(/if \(!atlasMounted && box\.querySelector\("button\[data-atlas-pool\]"\)\) \{[\s\S]*?s\.src = "\/atlas\.js"/.test(live));
  assert.equal((live.match(/"\/atlas\.js"/g) || []).length, 1, "the only place /atlas.js is loaded");
  // the beta's code is its own bundle: nothing from it is imported into live.ts
  assert.ok(!/from "\.\/atlas|import\("\.\/atlas/.test(live));
  assert.ok(readFileSync(new URL("../site/build.ts", import.meta.url), "utf8").includes('"arena", "atlas"]'));
  assert.ok(readFileSync(new URL("../site/atlas.ts", import.meta.url), "utf8").includes('import { mountAtlas } from "./atlas-deploy"'));
  assert.ok(!readFileSync(new URL("../site/live.html", import.meta.url), "utf8").includes("atlas"));
  const ui = readFileSync(new URL("../site/atlas-deploy.ts", import.meta.url), "utf8");
  assert.ok(ui.includes("signEachInOrder(") && ui.includes("/api/venue-build") && ui.includes("nftMints"));
  // the panel copy: beta, the keeper line, no "not tested on chain"
  assert.ok(ui.includes("Deploy Morph shape here (beta)") && ui.includes("Morph's keeper doesn't manage these positions yet"));
  assert.ok(!/tested on chain/i.test(ui));

  // the shape and its amounts
  assert.equal(atlasBinStep(v, pk(101)), 100); assert.equal(atlasBinStep({ venues: [{ venue: "meteora-dlmm", binStep: 80, pool: pk(1) }] }, pk(101)), 80); assert.equal(atlasBinStep(null), 100);
  const legs = atlasLegs({ sol: 1.5, coin: 2000 });
  assert.ok(legs.length >= 3 && legs.length <= 8);
  assert.ok(legs.reduce((t, l) => t + l.sol, 0) <= 1.5 && legs.reduce((t, l) => t + l.sol, 0) > 1.4999);
  assert.ok(Math.abs(legs.reduce((t, l) => t + l.coin, 0) - 2000) < 1e-6);
  for (const l of legs) {
    assert.ok(l.toOffset - l.fromOffset < 70 && Math.abs(l.fromOffset) <= 200 && Math.abs(l.toOffset) <= 200);
    if (l.fromOffset > 0) assert.equal(l.sol, 0); if (l.toOffset < 0) assert.equal(l.coin, 0);
  }
  assert.deepEqual(atlasLegs({ sol: 0, coin: 0 }), []);
  // SOL only: the leg across price becomes a SOL leg just below it, so none of the SOL is left out
  const solOnly = atlasLegs({ sol: 2 });
  assert.ok(solOnly.every((l) => l.toOffset < 0 && l.coin === 0));
  assert.ok(Math.abs(solOnly.reduce((t, l) => t + l.sol, 0) - 2) < 1e-6);
  const coinOnly = atlasLegs({ coin: 500 });
  assert.ok(coinOnly.every((l) => l.fromOffset > 0 && l.sol === 0));
  assert.ok(Math.abs(coinOnly.reduce((t, l) => t + l.coin, 0) - 500) < 1e-6);
});

test("preview: plain numbers, escaped text, every position and note listed", async () => {
  const { r } = await built({}, { legs: atlasLegs({ sol: 0.0004, coin: 12 }) });
  const html = atlasPreviewHtml({ ...r, notes: [...r.notes, "<img src=x>"] }, { sym: "<b>X</b>" });
  assert.ok(!html.includes("<img") && !html.includes("<b>X</b>"));
  assert.ok(!/\de-\d/.test(html), "no scientific notation");
  assert.equal((html.match(/<tr><td>\d+<\/td>/g) || []).length, r.positions.length);
  assert.ok(html.includes("Beta: start with a small amount.") && !/tested on chain/i.test(html));
  assert.match(html, /At today&#39;s price|At today's price/);
  assert.match(atlasPreviewHtml(null), /Nothing to open/);
  // rent in the headline: tick arrays (kept by the pool) and the positions' own accounts
  const none = await built({ arrays: [] });
  const head = atlasPreviewHtml(none.r).split("</p>")[0];
  assert.match(head, /SOL<\/b> for new tick arrays \(kept by the pool, not returned\)/);
  assert.match(head, /for the positions&#39; own accounts|for the positions' own accounts/);
  assert.equal(none.r.rentLamports.positions, String(none.r.positions.length * POSITION_RENT_LAMPORTS));
});

test("the page re-checks every transaction with the same guard before the wallet is asked", async () => {
  const guard = makeRaydiumGuard(PublicKey);
  const legs = atlasLegs({ sol: 0.3, coin: 50_000 });
  const keys = legs.map(() => Keypair.generate().publicKey.toBase58());
  const { r, txs } = await built({}, { legs, nftMints: keys });
  const at = { owner: OWNER, pool: POOL, coin: COIN, legs, venue: "raydium" };
  assert.deepEqual(atlasCheckAll(r, txs, at, guard), []);
  // caps come from what the page sent: an answer claiming bigger amounts than were asked for is refused
  const greedy = { ...r, positions: r.positions.map((p) => ({ ...p, solLamports: "999999999999", coinRaw: "999999999999999" })) };
  assert.ok(atlasTxCtx(greedy, 0, at).solMax <= BigInt(Math.floor(legs[r.legIndex[0]].sol * 1e9)));
  const lessSent = legs.map((l) => ({ ...l, sol: l.sol / 2, coin: l.coin / 2 }));
  assert.ok(atlasCheckAll(r, txs, { ...at, legs: lessSent }, guard).some((x) => /more than this position may take|amount caps above/.test(x)));
  assert.match(atlasCheckAll(r, txs, { ...at, pool: pk(51) }, guard).join(), /another pool/);
  assert.match(atlasCheckAll(r, txs, { ...at, coin: pk(8) }, guard).join(), /isn't this coin and SOL/);
  assert.match(atlasCheckAll(r, txs.slice(1), at, guard).join(), /doesn't match/);
  const ui = readFileSync(new URL("../site/atlas-deploy.ts", import.meta.url), "utf8");
  assert.ok(ui.includes("atlasCheckAll(") && ui.includes("makeRaydiumGuard(web3.PublicKey)"));
  assert.ok(ui.includes("Continue with the rest") && !ui.includes("Raydium position NFTs"));
  // the guard module has no imports, so it can run in the page
  assert.ok(!/^import /m.test(readFileSync(new URL("../netlify/lib/venue-raydium-guard.mjs", import.meta.url), "utf8")));
});

const ORCA = new URL("../netlify/lib/venue-orca.mjs", import.meta.url);
test("/api/venue-build orca: the Orca builder end to end on a mocked connection, re-checked by the page", { skip: !existsSync(ORCA) && "netlify/lib/venue-orca.mjs isn't in this tree yet" }, async () => {
  const { venueBuild, readBody } = await import("../netlify/functions/venue-build.mjs");
  const orca = await import(ORCA.href);
  const WHIRL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
  const tickCurrent = -69_081;
  const w = Buffer.alloc(653);
  Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(w, 0);
  w.writeUInt16LE(64, 41); w.writeUInt16LE(3000, 45);
  const sqrt = orca.tickToSqrtPriceX64(tickCurrent) + 12345n;
  w.writeBigUInt64LE(sqrt & ((1n << 64n) - 1n), 65); w.writeBigUInt64LE(sqrt >> 64n, 73); w.writeInt32LE(tickCurrent, 81);
  new PublicKey(COIN).toBuffer().copy(w, 101); new PublicKey(VAULT_A).toBuffer().copy(w, 133);
  new PublicKey(SOL).toBuffer().copy(w, 181); new PublicKey(VAULT_B).toBuffer().copy(w, 213);
  const accounts = new Map([[POOL, account(WHIRL, w)], [SOL, account(TOKEN_PROGRAM_ID, mintData(9))], [COIN, account(TOKEN_PROGRAM_ID, mintData(6))]]);
  const conn = { async getMultipleAccountsInfo(keys) { return keys.map((k) => accounts.get(new PublicKey(k).toBase58()) ?? null); }, async getLatestBlockhash() { return { blockhash: BLOCKHASH, lastValidBlockHeight: 1 }; } };
  const legs = atlasLegs({ sol: 0.4, coin: 80_000 });
  const keys = legs.map(() => Keypair.generate().publicKey.toBase58());
  const req = readBody({ venue: "orca", pool: POOL, owner: OWNER, mint: COIN, legs, binStep: 100, nftMints: keys });
  const out = await venueBuild(req, { conn, priority: async () => 50_000 });
  assert.equal(out.venue, "orca"); assert.equal(out.pool, POOL); assert.equal(out.positions.length, out.txs.length); assert.ok(out.positions.length >= 3);
  const txs = out.txs.map((b) => Transaction.from(Buffer.from(b, "base64")));
  txs.forEach((tx, k) => {
    assert.equal(out.positions[k].nftMint, keys[out.legIndex[k]]);
    assert.ok(tx.signatures.every((x) => x.signature === null), "browser-made NFT keys: nothing signed on the server");
    const p = out.positions[k], sol = BigInt(p.solLamports), coin = BigInt(p.coinRaw);
    assert.equal(orca.checkOrcaTx(tx, { owner: OWNER, pool: POOL, mintA: COIN, mintB: SOL, vaultA: VAULT_A, vaultB: VAULT_B, programA: TOKEN_PROGRAM_ID, programB: TOKEN_PROGRAM_ID, tickSpacing: 64, maxA: coin, maxB: sol }), null);
  });
  // the page's check (the shared part of the guard) passes too, and refuses an answer that asks for more than was sent
  const guard = makeRaydiumGuard(PublicKey), at = { owner: OWNER, pool: POOL, coin: COIN, legs, venue: "orca" };
  assert.deepEqual(atlasCheckAll(out, txs, at, guard), []);
  assert.ok(atlasCheckAll(out, txs, { ...at, legs: legs.map((l) => ({ ...l, sol: l.sol / 2 })) }, guard).some((x) => /more than this position may take/.test(x)));
  // refusals come back as 400s with the builder's reason
  await assert.rejects(venueBuild({ ...req, mint: pk(8) }, { conn, priority: async () => 50_000 }), (e) => e.status === 400 && /isn't for that coin/.test(e.message));
});
