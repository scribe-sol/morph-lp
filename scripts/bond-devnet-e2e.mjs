// End-to-end test of the Liquidity Bond on Solana DEVNET, using the same client the site and keeper use
// (netlify/lib/bond.mjs) against the deployed devnet program and Meteora's real DLMM program on devnet.
//
//   1. a test coin and a real DLMM coin/SOL pool (with some outside liquidity so it can trade)
//   2. the dev locks coin + SOL in a Bond for 1 day, naming a separate keeper key
//   3. the keeper shapes the liquidity (open + add from the vault)
//   4. someone buys, the price moves; the keeper reshapes (remove into the vault, close, reopen on the new price)
//   5. what must fail does: dev withdraw before unlock, keeper withdraw, keeper pulling liquidity to its own wallet
//
// Keys here are throwaway devnet keys made for this run. Run by .github/workflows/bond-e2e.yml.
// Usage: node scripts/bond-devnet-e2e.mjs   (env FUNDER_WAIT_MIN, default 60)
import { writeFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, createSyncNativeInstruction, NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import * as B from "../netlify/lib/bond.mjs";

const DLMM = dlmmPkg.default ?? dlmmPkg;
const conn = new Connection(process.env.DEVNET_RPC || "https://api.devnet.solana.com", "confirmed");
const PROGRAM = new PublicKey(B.BOND_PROGRAMS.devnet);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`); if (!ok) process.exitCode = 1; };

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
// must fail: simulate and check the program's error
async function mustFail(tx, signers, label, want) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const sim = await conn.simulateTransaction(tx);
  const logs = (sim.value.logs || []).join("\n");
  const failed = !!sim.value.err;
  step(label, failed && (!want || want.test(logs + JSON.stringify(sim.value.err))), failed ? (logs.match(/Error Message: [^\n.]+/)?.[0] || JSON.stringify(sim.value.err)) : "it went through");
}

async function main() {
  const dev = Keypair.generate(), keeper = Keypair.generate(), trader = Keypair.generate();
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

  // keeper and trader get a little SOL for fees and rent
  await send(new Transaction().add(
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: keeper.publicKey, lamports: 0.35 * LAMPORTS_PER_SOL }),
    SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: trader.publicKey, lamports: 0.25 * LAMPORTS_PER_SOL }),
  ), [dev], "fund keeper");

  // 1) test coin (6 decimals) and a DLMM pool with outside liquidity
  const mint = await createMint(conn, dev, dev.publicKey, null, 6);
  const devX = (await getOrCreateAssociatedTokenAccount(conn, dev, mint, dev.publicKey)).address;
  await mintTo(conn, dev, mint, devX, dev, 1_000_000_000n * 1_000_000n);
  const devY = getAssociatedTokenAddressSync(NATIVE_MINT, dev.publicKey);
  await getOrCreateAssociatedTokenAccount(conn, dev, NATIVE_MINT, dev.publicKey);
  await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: dev.publicKey, toPubkey: devY, lamports: 0.6 * LAMPORTS_PER_SOL }), createSyncNativeInstruction(devY)), [dev], "wrap SOL");

  const presets = (await DLMM.getAllPresetParameters(conn)).presetParameter2.filter((p) => p.account.binStep === 100 && p.account.concreteFunctionType === 0 && p.account.collectFeeMode === 0);
  if (!presets.length) throw new Error("no bin-step-100 preset on devnet");
  const preset = presets[0].publicKey;
  const activeId = DLMM.getBinIdFromPrice(DLMM.getPricePerLamport(6, 9, 0.000001), 100, true); // 0.000001 SOL per coin
  const createTx = await DLMM.createLbPair2(conn, dev.publicKey, mint, NATIVE_MINT, preset, new BN(activeId), { cluster: "devnet" });
  await send(createTx, [dev], "create pool");
  const [poolKey] = dlmmPkg.deriveLbPairWithPresetParamWithIndexKey(preset, mint, NATIVE_MINT, B.DLMM_ID);
  let dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
  step("devnet DLMM pool created", true, poolKey.toBase58());

  const outside = Keypair.generate();
  const seedTx = await dlmm.initializePositionAndAddLiquidityByStrategy({
    positionPubKey: outside.publicKey, user: dev.publicKey,
    totalXAmount: new BN(200_000 * 1e6), totalYAmount: new BN(0.2 * LAMPORTS_PER_SOL),
    strategy: { minBinId: activeId - 30, maxBinId: activeId + 30, strategyType: 0 }, slippage: 5,
  });
  await send(seedTx, [dev, outside], "outside liquidity");
  step("outside liquidity added", true);

  // 2) the Bond: 1 day, a separate keeper
  const lockX = 300_000n * 1_000_000n, lockY = BigInt(0.3 * LAMPORTS_PER_SOL);
  const { bond, ix: createIx } = B.createBondIx({ program: PROGRAM, dev: dev.publicKey, keeper: keeper.publicKey, lbPair: poolKey, mintX: mint, mintY: NATIVE_MINT, devX, devY, id: 1, lockDays: 1, amountX: lockX, amountY: lockY });
  await send(new Transaction().add(createIx), [dev], "create bond");
  let b = await B.readBond(conn, PROGRAM, bond);
  step("bond created", b.dev.equals(dev.publicKey) && b.keeper.equals(keeper.publicKey) && b.unlockAt - b.createdAt === 86_400, `${bond.toBase58()} unlocks ${new Date(b.unlockAt * 1000).toISOString()}`);
  const vx0 = BigInt((await conn.getTokenAccountBalance(b.vaultX)).value.amount), vy0 = BigInt((await conn.getTokenAccountBalance(b.vaultY)).value.amount);
  step("vault holds the locked coin and SOL", vx0 === lockX && vy0 === lockY, `${vx0} / ${vy0}`);

  const legs = [{ fromOffset: -15, toOffset: 15, xValueShare: 1, yValueShare: 1 }];
  const reshape = async (label) => {
    dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
    b = await B.readBond(conn, PROGRAM, bond);
    const r = await B.buildBondReshape({ conn, dlmm, b, operator: keeper.publicKey, legs, devX, devY });
    if (r.skipped) { step(label, false, r.skipped); return r; }
    for (let i = 0; i < r.txs.length; i++) await send(r.txs[i], [keeper], `${label} ${r.kinds[i]}`);
    return r;
  };

  // 3) first shape
  const r1 = await reshape("keeper shapes the bond");
  const pos1 = (await dlmm.getPositionsByUserAndLbPair(bond)).userPositions;
  step("keeper shaped the bond's liquidity", pos1.length === 1 && r1.kinds.includes("open"), `${r1.kinds.join(", ")}; ${pos1.length} position owned by the bond`);

  // 4) a buy moves the price, then the keeper reshapes onto it
  const traderY = (await getOrCreateAssociatedTokenAccount(conn, trader, NATIVE_MINT, trader.publicKey)).address;
  await getOrCreateAssociatedTokenAccount(conn, trader, mint, trader.publicKey);
  await send(new Transaction().add(SystemProgram.transfer({ fromPubkey: trader.publicKey, toPubkey: traderY, lamports: 0.15 * LAMPORTS_PER_SOL }), createSyncNativeInstruction(traderY)), [trader], "trader wraps SOL");
  dlmm = await DLMM.create(conn, poolKey, { cluster: "devnet" });
  const before = dlmm.lbPair.activeId;
  const arrays = await dlmm.getBinArrayForSwap(false, 6);
  const q = dlmm.swapQuote(new BN(0.06 * LAMPORTS_PER_SOL), false, new BN(500), arrays);
  const swapTx = await dlmm.swap({ inToken: NATIVE_MINT, outToken: mint, inAmount: q.consumedInAmount, minOutAmount: q.minOutAmount, lbPair: poolKey, user: trader.publicKey, binArraysPubkey: q.binArraysPubkey });
  await send(swapTx, [trader], "trader buys");
  await dlmm.refetchStates();
  const after = dlmm.lbPair.activeId;
  step("a buy moved the price", after > before, `active bin ${before} -> ${after}`);

  const r2 = await reshape("keeper reshapes onto the new price");
  const pos2 = (await dlmm.getPositionsByUserAndLbPair(bond)).userPositions;
  const centre2 = pos2[0] ? Math.round((pos2[0].positionData.lowerBinId + pos2[0].positionData.upperBinId) / 2) : null;
  step("keeper reshaped onto the new price", pos2.length === 1 && centre2 === after && !pos2[0].publicKey.equals(pos1[0].publicKey), `${r2.kinds.join(", ")}; new centre ${centre2}`);

  // 5) what must fail
  b = await B.readBond(conn, PROGRAM, bond);
  await mustFail(new Transaction().add(B.withdrawIx({ b, dev: dev.publicKey, devX, devY, amountX: 1n, amountY: 0n })), [dev], "dev can't withdraw before unlock", /Still locked/);
  const kX = (await getOrCreateAssociatedTokenAccount(conn, keeper, mint, keeper.publicKey)).address;
  const kY = (await getOrCreateAssociatedTokenAccount(conn, keeper, NATIVE_MINT, keeper.publicKey)).address;
  await mustFail(new Transaction().add(B.withdrawIx({ b, dev: keeper.publicKey, devX: kX, devY: kY, amountX: 1n, amountY: 0n })), [keeper], "keeper can't withdraw", /has one|ConstraintHasOne|2001/i);
  const p = pos2[0];
  const steal = B.removeLiquidityIx({ b: { ...b, vaultX: kX, vaultY: kY }, pair: dlmm.lbPair, operator: keeper.publicKey, position: p.publicKey, lo: p.positionData.lowerBinId, hi: p.positionData.upperBinId });
  await mustFail(new Transaction().add(steal), [keeper], "keeper can't pull liquidity into its own wallet", /has one|ConstraintHasOne|2001/i);
  const stranger = Keypair.generate();
  await mustFail(new Transaction().add(B.closePositionIx({ b, operator: stranger.publicKey, position: p.publicKey })), [keeper, stranger], "a stranger can't touch the bond", /keeper or the dev|NotOperator|6003/i);

  const out = { cluster: "devnet", program: PROGRAM.toBase58(), pool: poolKey.toBase58(), bond: bond.toBase58(), coin: mint.toBase58(), at: new Date().toISOString(), results };
  writeFileSync("bond/devnet-e2e.json", JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e?.stack || e); step("run", false, String(e?.message ?? e).slice(0, 300)); writeFileSync("bond/devnet-e2e.json", JSON.stringify({ at: new Date().toISOString(), results }, null, 2) + "\n"); process.exit(1); });
