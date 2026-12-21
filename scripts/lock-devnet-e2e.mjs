// End-to-end test of the Evolving Lock on Solana DEVNET, with the same client the site and keeper use
// (netlify/lib/lock.mjs, bond.mjs's buildShape, keeper-src/elock.mjs's planner) against the deployed devnet
// program (bond/lock-devnet.json) and Meteora's real DLMM program on devnet.
//
//   1. a test coin and a real DLMM coin/SOL pool (with outside liquidity so it can trade)
//   2. the dev locks coin + SOL for 1 day, naming a separate keeper; places the shape and seals
//   3. a buy moves the price; the keeper lifts the lowest locked coin above the ladder (the keeper's own planner)
//   4. the keeper moves the top of the SOL wall lower (allowed)
//   5. what must fail does: SOL up, coin down, into the active bin, a stranger reshaping, dev or keeper withdrawing
//      before unlock, the keeper pulling liquidity to its own wallet
//
// Keys here are throwaway devnet keys made for this run. Run by .github/workflows/lock-e2e.yml.
import { readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, setAuthority, AuthorityType, createSyncNativeInstruction, NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import * as B from "../netlify/lib/bond.mjs";
import * as L from "../netlify/lib/lock.mjs";
import { planRoll, binsFor } from "../keeper-src/elock.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
// E2E_RPC / LOCK_PROGRAM_ID / E2E_OUT: run the same test on a local validator (lock-e2e.yml, target localnet) that runs
// the exact deploy build, with Meteora's DLMM program cloned from mainnet. Its test SOL comes from the local airdrop.
const conn = new Connection(process.env.E2E_RPC || process.env.DEVNET_RPC || "https://api.devnet.solana.com", "confirmed");
const PROGRAM = new PublicKey(process.env.LOCK_PROGRAM_ID || JSON.parse(readFileSync("bond/lock-devnet.json", "utf8")).programId);
const OUT = process.env.E2E_OUT || "bond/lock-devnet-e2e.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`); if (!ok) process.exitCode = 1; };
const cu = (n) => ComputeBudgetProgram.setComputeUnitLimit({ units: n });

async function send(tx, signers, label) {
  tx.feePayer = tx.feePayer ?? signers[0].publicKey;
  for (let a = 0; a < 3; a++) {
    try {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      if (!tx.signatures.some((s) => s.signature)) { tx.recentBlockhash = blockhash; tx.lastValidBlockHeight = lastValidBlockHeight; }
      tx.partialSign(...signers);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
      const r = await conn.confirmTransaction({ signature: sig, blockhash: tx.recentBlockhash, lastValidBlockHeight: tx.lastValidBlockHeight ?? lastValidBlockHeight }, "confirmed");
      if (r.value.err) throw new Error(JSON.stringify(r.value.err));
      return sig;
    } catch (e) {
      if (a === 2 || !/blockhash|expired|429|timed out/i.test(String(e?.message ?? e))) throw new Error(`${label}: ${e?.message ?? e}${e?.logs ? "\n" + e.logs.slice(-8).join("\n") : ""}`);
      await sleep(2000);
    }
  }
}
async function mustFail(tx, signers, label, want) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const sim = await conn.simulateTransaction(tx);
  const logs = (sim.value.logs || []).join("\n");
  const failed = !!sim.value.err;
  step(label, failed && (!want || want.test(logs + JSON.stringify(sim.value.err))), failed ? (logs.match(/Error Message: [^\n]+/)?.[0] || JSON.stringify(sim.value.err)) : "it went through");
}
const bins = (positions) => positions.map((p) => ({
  key: p.publicKey.toBase58(), lo: p.positionData.lowerBinId, hi: p.positionData.upperBinId,
  bins: p.positionData.positionBinData.map((x) => ({ binId: x.binId, x: BigInt(x.positionXAmount), y: BigInt(x.positionYAmount) })),
}));
const total = (ps, side) => ps.reduce((s, p) => s + p.bins.reduce((t, x) => t + x[side], 0n), 0n);

async function main() {
  const dev = Keypair.generate(), keeper = Keypair.generate(), trader = Keypair.generate(), stranger = Keypair.generate();
  console.log(`DEVNET TEST WALLET: ${dev.publicKey.toBase58()}   NEEDS: 2 devnet SOL`);
  console.log(`::notice title=Send devnet SOL here::${dev.publicKey.toBase58()} needs 2 devnet SOL`);
  const waitMin = Number(process.env.FUNDER_WAIT_MIN || 60);
  for (let i = 0; ; i++) {
    const bal = await conn.getBalance(dev.publicKey).catch(() => 0);
    if (bal >= 1.8 * LAMPORTS_PER_SOL) break;
    if (i % 20 === 0) await conn.requestAirdrop(dev.publicKey, 2 * LAMPORTS_PER_SOL).catch(() => {});
    if (i * 0.5 > waitMin) throw new Error("not funded in time");
    if (i % 4 === 0) console.log(`waiting for funds: ${bal / LAMPORTS_PER_SOL} SOL`);
    await sleep(30_000);
  }
  step("test wallet funded", true);
  await send(new Transaction().add(
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: keeper.publicKey, lamports: 0.3 * LAMPORTS_PER_SOL }),
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: trader.publicKey, lamports: 0.25 * LAMPORTS_PER_SOL }),
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: stranger.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL }),
  ), [dev], "fund keeper, trader, stranger");

  // 1) test coin and a DLMM pool with outside liquidity (0.000001 SOL per coin, bin step 100)
  const mint = await createMint(conn, dev, dev.publicKey, null, 6);
  const devX = (await getOrCreateAssociatedTokenAccount(conn, dev, mint, dev.publicKey)).address;
  await mintTo(conn, dev, mint, devX, dev, 1_000_000_000n * 1_000_000n);
  await setAuthority(conn, dev, mint, dev, AuthorityType.MintTokens, null); // the lock refuses coins that can still be minted
  const presets = (await DLMM.getAllPresetParameters(conn)).presetParameter2.filter((p) => p.account.binStep === 100 && p.account.concreteFunctionType === 0 && p.account.collectFeeMode === 0);
  if (!presets.length) throw new Error("no bin-step-100 preset");
  const preset = presets[0].publicKey;
  const activeId = DLMM.getBinIdFromPrice(DLMM.getPricePerLamport(6, 9, 0.000001), 100, true);
  await send(await DLMM.createLbPair2(conn, dev.publicKey, mint, NATIVE_MINT, preset, new BN(activeId), { cluster: "devnet" }), [dev], "create pool");
  const [poolKey] = dlmmPkg.deriveLbPairWithPresetParamWithIndexKey(preset, mint, NATIVE_MINT, B.DLMM_ID);
  let dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
  step("DLMM pool created", true, poolKey.toBase58());
  const outside = Keypair.generate();
  await send(await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: outside.publicKey, user: dev.publicKey,
    totalXAmount: new BN(200_000 * 1e6), totalYAmount: new BN(0.2 * LAMPORTS_PER_SOL),
    strategy: { minBinId: activeId - 30, maxBinId: activeId + 30, strategyType: 0 }, slippage: 5,
  }), [dev, outside], "outside liquidity");
  step("outside liquidity added", true);
  // wrap the lock's SOL now: the SDK closes the dev's wrapped-SOL account after adding the outside liquidity
  const devY = getAssociatedTokenAddressSync(NATIVE_MINT, dev.publicKey);
  await getOrCreateAssociatedTokenAccount(conn, dev, NATIVE_MINT, dev.publicKey);
  await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: devY, lamports: 0.35 * LAMPORTS_PER_SOL }), createSyncNativeInstruction(devY)), [dev], "wrap SOL");

  // 2) the lock: 1 day, a separate keeper; place the shape and seal (the site's own builder)
  const lockX = 300_000n * 1_000_000n, lockY = BigInt(0.3 * LAMPORTS_PER_SOL);
  const { lock, ix: createIx } = L.createLockIx({ program: PROGRAM, dev: dev.publicKey, keeper: keeper.publicKey, lbPair: poolKey, mintX: mint, mintY: NATIVE_MINT, devX, devY, id: 1, lockDays: 1, amountX: lockX, amountY: lockY });
  await send(new Transaction().add(createIx), [dev], "create lock");
  let b = await L.readLock(conn, PROGRAM, lock);
  step("lock created", b.dev.equals(dev.publicKey) && b.keeper.equals(keeper.publicKey) && b.unlockAt - b.createdAt === 86_400 && !b.permanent, `${lock.toBase58()} unlocks ${new Date(b.unlockAt * 1000).toISOString()}`);
  dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
  const shape = await B.buildShape({ conn, dlmm, b, dev: dev.publicKey, amountX: lockX, amountY: lockY, depthPct: 25, api: L.LOCK_API });
  for (let i = 0; i < shape.txs.length; i++) await send(shape.txs[i], [dev], `place ${shape.kinds[i]}`);
  b = await L.readLock(conn, PROGRAM, lock);
  let ps = bins((await dlmm.getPositionsByUserAndLbPair(lock)).userPositions);
  step("shape placed and sealed", b.sealedFlag && ps.length >= 2 && total(ps, "x") > 0n && total(ps, "y") > 0n, `${shape.kinds.join(", ")}; ${ps.length} positions; anchor bin ${b.anchorBin}`);

  // 3) a buy moves the price, then the keeper lifts the lowest locked coin (its own planner)
  const traderY = (await getOrCreateAssociatedTokenAccount(conn, trader, NATIVE_MINT, trader.publicKey)).address;
  await getOrCreateAssociatedTokenAccount(conn, trader, mint, trader.publicKey);
  await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: traderY, lamports: 0.15 * LAMPORTS_PER_SOL }), createSyncNativeInstruction(traderY)), [trader], "trader wraps SOL");
  dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
  const before = dlmm.lbPair.activeId;
  const q = dlmm.swapQuote(new BN(0.05 * LAMPORTS_PER_SOL), false, new BN(500), await dlmm.getBinArrayForSwap(false, 6));
  await send(await dlmm.swap({ inToken: NATIVE_MINT, outToken: mint, inAmount: q.consumedInAmount, minOutAmount: q.minOutAmount, lbPair: poolKey, user: trader.publicKey, binArraysPubkey: q.binArraysPubkey }), [trader], "trader buys");
  await dlmm.refetchStates();
  const active = dlmm.lbPair.activeId;
  step("a buy moved the price", active > before, `active bin ${before} -> ${active}`);

  const reshapeTx = (plan, operator = keeper.publicKey) => new Transaction().add(cu(1_400_000), L.reshapeIx({
    b, pair: dlmm.lbPair, operator, activeId: dlmm.lbPair.activeId, removes: plan.removes, adds: plan.adds,
    bitmapExt: dlmm.binArrayBitmapExtension?.publicKey ?? null,
  }));
  ps = bins((await dlmm.getPositionsByUserAndLbPair(lock)).userPositions);
  const chunk = binsFor(5, dlmm.lbPair.binStep);
  const lift = planRoll({ positions: ps, active, side: "x", chunk });
  if (!lift) step("keeper lifts the lowest locked coin", false, "planner found nothing to lift");
  else {
    const x0 = total(ps, "x");
    await send(reshapeTx(lift), [keeper], "lift coin");
    const after = bins((await dlmm.getPositionsByUserAndLbPair(lock)).userPositions);
    const low = (p) => Math.min(...p.flatMap((q) => q.bins.filter((x) => x.x > 0n && x.binId > active).map((x) => x.binId)));
    step("keeper lifted the lowest locked coin", low(after) > low(ps) && total(after, "x") + 1000n >= x0, `coin bins ${lift.from.join("..")} -> ${lift.to.join("..")}; lowest coin bin ${low(ps)} -> ${low(after)}`);
    ps = after;
  }

  // 4) the keeper moves the top of the SOL wall lower (allowed)
  const drop = planRoll({ positions: ps, active, side: "y", chunk });
  if (!drop) step("keeper moves the top of the SOL wall lower", false, `planner found nothing to move; active ${active}; ` + ps.map((p) => `${p.lo}..${p.hi}: SOL in ${p.bins.filter((x) => x.y > 0n).map((x) => x.binId).join(",")}`).join(" | "));
  else {
    await send(reshapeTx(drop), [keeper], "drop SOL");
    const after = bins((await dlmm.getPositionsByUserAndLbPair(lock)).userPositions);
    const top = (p) => Math.max(...p.flatMap((q) => q.bins.filter((x) => x.y > 0n && x.binId < active).map((x) => x.binId)));
    step("keeper moved the top of the SOL wall lower", top(after) < top(ps), `SOL bins ${drop.from.join("..")} -> ${drop.to.join("..")}; highest SOL bin ${top(ps)} -> ${top(after)}`);
    ps = after;
  }

  // 5) what must fail
  b = await L.readLock(conn, PROGRAM, lock);
  const solBins = ps.flatMap((p) => p.bins.filter((x) => x.y > 0n).map((x) => ({ p: p.key, id: x.binId, lo: p.lo, hi: p.hi })));
  const coinBins = ps.flatMap((p) => p.bins.filter((x) => x.x > 0n && x.binId > active).map((x) => ({ p: p.key, id: x.binId, lo: p.lo, hi: p.hi })));
  const lowSol = solBins.reduce((a, x) => (x.id < a.id ? x : a));
  const highCoin = coinBins.reduce((a, x) => (x.id > a.id ? x : a));
  await mustFail(reshapeTx({ removes: [{ position: lowSol.p, lo: lowSol.id, hi: lowSol.id }], adds: [{ position: lowSol.p, lo: Math.min(lowSol.hi, active - 1), hi: Math.min(lowSol.hi, active - 1), amountX: 0n, amountY: (1n << 63n) - 1n }] }), [keeper], "SOL can't move up", /SolUp|6018/);
  await mustFail(reshapeTx({ removes: [{ position: highCoin.p, lo: highCoin.id, hi: highCoin.id }], adds: [{ position: highCoin.p, lo: Math.max(highCoin.lo, active + 1), hi: Math.max(highCoin.lo, active + 1), amountX: (1n << 63n) - 1n, amountY: 0n }] }), [keeper], "coin can't move down", /CoinDown|6019/);
  await mustFail(reshapeTx({ removes: [{ position: lowSol.p, lo: lowSol.id, hi: lowSol.id }], adds: [{ position: lowSol.p, lo: lowSol.lo, hi: active, amountX: 0n, amountY: (1n << 63n) - 1n }] }), [keeper], "nothing goes into the active bin", /WrongSide|6007/);
  await mustFail(reshapeTx({ removes: [{ position: lowSol.p, lo: lowSol.id, hi: lowSol.id }], adds: [{ position: lowSol.p, lo: lowSol.id, hi: lowSol.id, amountX: 0n, amountY: (1n << 63n) - 1n }] }, stranger.publicKey), [stranger], "a stranger can't reshape", /NotOperator|6014/);
  await mustFail(new Transaction().add(L.withdrawIx({ b, dev: dev.publicKey, devX, devY, amountX: 1n, amountY: 0n })), [dev], "dev can't withdraw before unlock", /Still locked|6001/);
  const kX = (await getOrCreateAssociatedTokenAccount(conn, keeper, mint, keeper.publicKey)).address;
  const kY = (await getOrCreateAssociatedTokenAccount(conn, keeper, NATIVE_MINT, keeper.publicKey)).address;
  await mustFail(new Transaction().add(L.withdrawIx({ b, dev: keeper.publicKey, devX: kX, devY: kY, amountX: 1n, amountY: 0n })), [keeper], "keeper can't withdraw", /has one|ConstraintHasOne|2001/i);
  const steal = L.reshapeIx({ b: { ...b, vaultX: kX, vaultY: kY }, pair: dlmm.lbPair, operator: keeper.publicKey, activeId: active, removes: [{ position: lowSol.p, lo: lowSol.id, hi: lowSol.id }], adds: [] });
  await mustFail(new Transaction().add(cu(1_400_000), steal), [keeper], "keeper can't pull liquidity into its own wallet", /has one|ConstraintHasOne|2001/i);
  await mustFail(new Transaction().add(L.removeLiquidityIx({ b, pair: dlmm.lbPair, dev: dev.publicKey, position: lowSol.p, lo: lowSol.lo, hi: lowSol.hi })), [dev], "dev can't remove before unlock", /Still locked|6001/);

  const out = { cluster: process.env.E2E_RPC ? "localnet" : "devnet", program: PROGRAM.toBase58(), pool: poolKey.toBase58(), lock: lock.toBase58(), coin: mint.toBase58(), at: new Date().toISOString(), results };
  writeFileSync(OUT, JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e?.stack || e); step("run", false, String(e?.message ?? e).slice(0, 1500)); writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2) + "\n"); process.exit(1); });
