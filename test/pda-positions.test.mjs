// Wallet-only positions (pdaPositions: true on /api/build and /api/rebalance): each new position is opened with
// Meteora's initialize_position_pda at a program address, so the user's wallet is the only signer (Phantom flags
// transactions with a second, unknown signer). Without the option everything is built exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import BN from "bn.js";
import { Connection, Keypair, PublicKey, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { positionPda, initPositionPdaIx, pickPdaPositions, pdaCandidates, requiredSigners, simulateAll, PDA_MAX_WIDTH, INIT_POSITION, INIT_POSITION_PDA } from "../netlify/lib/pdapos.mjs";
import { buildDeposit } from "../netlify/lib/deposit.mjs";
import { buildRebalance } from "../netlify/lib/rebalance.mjs";

const PROGRAM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
const program = dlmmPkg.createProgram(new Connection("http://127.0.0.1:1")); // builds instructions offline
const disc = (ix) => Buffer.from(ix.data).subarray(0, 8);
const dlmmIxs = (tx) => tx.instructions.filter((ix) => ix.programId.equals(PROGRAM));
const ADD_DISC = Buffer.from(dlmmPkg.IDL.instructions.find((i) => i.name === "add_liquidity_by_strategy2").discriminator);

// A pool that answers like the SDK: initializePositionAndAddLiquidityByStrategy gives [compute limit, initialize_position
// (real instruction, position signs), add_liquidity_by_strategy2 (shape only: position writable, user signs)].
function mockPool({ activeId = 1000, user }) {
  const pair = Keypair.generate().publicKey, mintX = Keypair.generate().publicKey;
  const calls = [];
  const dlmm = {
    pubkey: pair, program,
    tokenX: { publicKey: mintX, mint: { decimals: 6 } },
    tokenY: { publicKey: new PublicKey("So11111111111111111111111111111111111111112"), mint: { decimals: 9 } },
    lbPair: { reserveX: Keypair.generate().publicKey, reserveY: Keypair.generate().publicKey, binStep: 100, vParameters: { volatilityAccumulator: 0 }, parameters: { maxVolatilityAccumulator: 0 } },
    async getActiveBin() { return { binId: activeId, pricePerToken: "0.000001" }; },
    async refetchStates() {},
    async initializePositionAndAddLiquidityByStrategy({ positionPubKey, user: u, totalXAmount, totalYAmount, strategy }) {
      calls.push({ positionPubKey: positionPubKey.toBase58(), strategy, x: totalXAmount.toString(), y: totalYAmount.toString() });
      const init = await program.methods.initializePosition(strategy.minBinId, strategy.maxBinId - strategy.minBinId + 1)
        .accountsPartial({ payer: u, position: positionPubKey, lbPair: pair, owner: u, rent: SYSVAR_RENT_PUBKEY }).instruction();
      const add = new TransactionInstruction({ programId: PROGRAM, data: Buffer.concat([ADD_DISC, Buffer.alloc(16)]), keys: [
        { pubkey: positionPubKey, isSigner: false, isWritable: true }, { pubkey: pair, isSigner: false, isWritable: true }, { pubkey: u, isSigner: true, isWritable: false }] });
      return new Transaction({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1, feePayer: u })
        .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), init, add);
    },
    async getPositionsByUserAndLbPair() {
      return { activeBin: { binId: activeId, pricePerToken: "0.000001" }, userPositions: dlmm.userPositions };
    },
    userPositions: [],
    async removeLiquidity({ user: u, position }) {
      return [new Transaction().add(new TransactionInstruction({ programId: PROGRAM, data: Buffer.alloc(8, 7), keys: [{ pubkey: position, isSigner: false, isWritable: true }, { pubkey: u, isSigner: true, isWritable: false }] }))];
    },
    async closePosition() { throw new Error("not used"); },
    calls,
  };
  return dlmm;
}

// exists(pubkey) → is there an account at that address. lookups records each getMultipleAccountsInfo call.
function mockConn({ exists = () => false, failLookup = false } = {}) {
  const conn = {
    lookups: [],
    async getRecentPrioritizationFees() { return []; },
    async getLatestBlockhash() { return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 99 }; },
    async simulateTransaction() { return { value: { err: null, unitsConsumed: 120_000, logs: Array.from({ length: 20 }, (_, i) => `log ${i}`) } }; },
    async getMultipleAccountsInfo(keys) {
      conn.lookups.push(keys.map((k) => k.toBase58()));
      if (failLookup) throw new Error("rpc down");
      return keys.map((k) => (exists(k) ? { lamports: 1, owner: PROGRAM, data: Buffer.alloc(8), executable: false } : null));
    },
    async getTokenAccountBalance() { return { value: { uiAmount: 1_000_000 } }; },
  };
  return conn;
}

const pdaIxOf = (tx) => dlmmIxs(tx).find((ix) => disc(ix).equals(INIT_POSITION_PDA));
const lowerWidth = (ix) => [Buffer.from(ix.data).readInt32LE(8), Buffer.from(ix.data).readInt32LE(12)];

test("PDA derivation matches the SDK's derivePosition, and the instruction matches Anchor's builder", async () => {
  const pair = Keypair.generate().publicKey, user = Keypair.generate().publicKey;
  for (const [lo, w] of [[-443636, 70], [-5, 10], [0, 1], [12345, 69]]) {
    const [sdk] = dlmmPkg.derivePosition(pair, user, new BN(lo), new BN(w), PROGRAM);
    assert.equal(positionPda(pair, user, lo, w, PROGRAM).toBase58(), sdk.toBase58(), `lower ${lo} width ${w}`);
  }
  const mine = initPositionPdaIx({ programId: PROGRAM, lbPair: pair, user, lowerBinId: -5, width: 10 });
  const theirs = await program.methods.initializePositionPda(-5, 10)
    .accountsPartial({ payer: user, base: user, position: positionPda(pair, user, -5, 10, PROGRAM), lbPair: pair, owner: user, rent: SYSVAR_RENT_PUBKEY }).instruction();
  assert.deepEqual(mine.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), theirs.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
  assert.equal(Buffer.from(mine.data).toString("hex"), Buffer.from(theirs.data).toString("hex"));
  assert.equal(INIT_POSITION_PDA.toString("hex"), Buffer.from([46, 82, 125, 146, 85, 141, 228, 153]).toString("hex"));
  assert.equal(PDA_MAX_WIDTH, 70);
});

test("deposit with pdaPositions: every open has the wallet as its only signer and uses initialize_position_pda", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user }), conn = mockConn();
  const legs = [{ fromOffset: -30, toOffset: -1, amountX: 0, amountY: 1 }, { fromOffset: 0, toOffset: 0, amountX: 5, amountY: 0.1 }, { fromOffset: 1, toOffset: 40, amountX: 100, amountY: 0 }];
  const r = await buildDeposit({ conn, dlmm, user, legs, slippage: 2.5, pdaPositions: true });
  assert.equal(r.txs.length, 3);
  assert.deepEqual(r.pda, [true, true, true]);
  r.txs.forEach((tx, k) => {
    assert.deepEqual(requiredSigners(tx), [user.toBase58()], `tx ${k} signers`);
    assert.equal(dlmmIxs(tx).filter((ix) => disc(ix).equals(INIT_POSITION)).length, 0, "no initialize_position");
    const ix = pdaIxOf(tx);
    assert.ok(ix, "initialize_position_pda present");
    assert.ok(disc(dlmmIxs(tx)[0]).equals(INIT_POSITION_PDA), "the position is opened before the deposit");
    const [lo, w] = lowerWidth(ix), l = legs[k];
    assert.deepEqual([lo, w], [1000 + l.fromOffset, l.toOffset - l.fromOffset + 1]);
    assert.equal(r.positions[k], positionPda(dlmm.pubkey, user, lo, w, PROGRAM).toBase58());
    assert.equal(ix.keys[2].pubkey.toBase58(), r.positions[k]);
    // the deposit goes into that same address
    assert.ok(dlmmIxs(tx).some((i) => disc(i).equals(ADD_DISC) && i.keys[0].pubkey.toBase58() === r.positions[k]));
  });
  assert.equal(conn.lookups.length, 1, "one existence check for every leg");
});

test("re-morph with pdaPositions: reopens are wallet-only and opened[].pda says so", async () => {
  const owner = Keypair.generate().publicKey, dlmm = mockPool({ user: owner }), conn = mockConn();
  dlmm.userPositions = [{ publicKey: Keypair.generate().publicKey, positionData: { lowerBinId: 960, upperBinId: 1019, totalXAmount: "1000000", totalYAmount: "1000000000", feeX: "0", feeY: "0" } }];
  const legs = [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
  const r = await buildRebalance({ conn, dlmm, owner, legs, slippagePct: 2.5, noScale: true, pdaPositions: true });
  assert.deepEqual(r.kinds, ["withdraw", "open", "open"]);
  assert.deepEqual(r.opened.map((o) => o.pda), [true, true]);
  r.txs.forEach((tx, i) => assert.deepEqual(requiredSigners(tx), [owner.toBase58()], `${r.kinds[i]} tx ${i}`));
  r.opened.forEach((o, k) => {
    const tx = r.txs[1 + k], [lo, w] = lowerWidth(pdaIxOf(tx));
    assert.equal(o.position, positionPda(dlmm.pubkey, owner, lo, w, PROGRAM).toBase58());
    assert.deepEqual([o.fromBinId, o.toBinId], [lo, lo + w - 1]);
  });
});

test("collision: an existing account at the PDA is never reused; the range is nudged to a free address", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user });
  const takenA = positionPda(dlmm.pubkey, user, 970, 30, PROGRAM).toBase58(); // the leg exactly
  const takenB = positionPda(dlmm.pubkey, user, 970, 29, PROGRAM).toBase58(); // first nudge too
  const conn = mockConn({ exists: (k) => [takenA, takenB].includes(k.toBase58()) });
  const legs = [{ fromOffset: -30, toOffset: -1, amountX: 0, amountY: 1 }];
  const r = await buildDeposit({ conn, dlmm, user, legs, slippage: 2.5, pdaPositions: true });
  assert.deepEqual(r.pda, [true]);
  assert.ok(![takenA, takenB].includes(r.positions[0]));
  const [lo, w] = lowerWidth(pdaIxOf(r.txs[0]));
  assert.deepEqual([lo, w], [971, 29], "lower + 1, one bin narrower, still inside the leg");
  assert.equal(r.positions[0], positionPda(dlmm.pubkey, user, 971, 29, PROGRAM).toBase58());
  assert.deepEqual([dlmm.calls[0].strategy.minBinId, dlmm.calls[0].strategy.maxBinId], [971, 999], "the deposit uses the nudged range");
  // the addresses checked include the taken ones
  assert.ok(conn.lookups.flat().includes(takenA) && conn.lookups.flat().includes(takenB));
});

test("collision: when every nearby address exists, that leg falls back to its position key", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user }), key = Keypair.generate().publicKey;
  const conn = mockConn({ exists: () => true });
  const r = await buildDeposit({ conn, dlmm, user, legs: [{ fromOffset: 1, toOffset: 10, amountX: 1, amountY: 0 }], slippage: 2.5, keys: [key], pdaPositions: true });
  assert.deepEqual(r.pda, [false]);
  assert.equal(r.positions[0], key.toBase58());
  assert.ok(dlmmIxs(r.txs[0]).some((ix) => disc(ix).equals(INIT_POSITION)));
  assert.deepEqual(requiredSigners(r.txs[0]).sort(), [user.toBase58(), key.toBase58()].sort());
});

test("collision: if the existence check fails, nothing is opened at a PDA", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user });
  const r = await buildDeposit({ conn: mockConn({ failLookup: true }), dlmm, user, legs: [{ fromOffset: 1, toOffset: 10, amountX: 1, amountY: 0 }], slippage: 2.5, pdaPositions: true });
  assert.deepEqual(r.pda, [false]);
  assert.equal(pdaIxOf(r.txs[0]), undefined);
});

test("nudges keep each leg's side of price and stay inside the leg", () => {
  // a leg holding coin (X) must still reach the active bin from above; one holding SOL (Y) from below
  const c = pdaCandidates({ lo: 990, hi: 1000, activeId: 1000, needX: true, needY: true });
  assert.ok(c.length > 1);
  for (const x of c) { assert.ok(x.lo >= 990 && x.hi <= 1000 && x.hi === x.lo + x.width - 1); assert.ok(x.hi >= 1000 && x.lo <= 1000); }
  assert.deepEqual(c[0], { lo: 990, hi: 1000, width: 11 });
  assert.deepEqual(pdaCandidates({ lo: 1000, hi: 1000, activeId: 1000, needX: true, needY: true }), [{ lo: 1000, hi: 1000, width: 1 }]);
});

test("a leg wider than the PDA limit uses the position-key path; the rest of the batch stays wallet-only", async () => {
  const owner = Keypair.generate().publicKey, dlmm = mockPool({ user: owner }), conn = mockConn();
  dlmm.userPositions = [{ publicKey: Keypair.generate().publicKey, positionData: { lowerBinId: 900, upperBinId: 1019, totalXAmount: "1000000", totalYAmount: "1000000000", feeX: "0", feeY: "0" } }];
  const keys = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const legs = [{ fromOffset: -75, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
  const r = await buildRebalance({ conn, dlmm, owner, legs, slippagePct: 2.5, noScale: true, pdaPositions: true, positionKeys: keys });
  assert.deepEqual(r.opened.map((o) => o.pda), [false, true]);
  assert.equal(r.opened[0].position, keys[0].toBase58(), "the browser's key for that segment");
  const wide = r.txs[1];
  assert.ok(dlmmIxs(wide).some((ix) => disc(ix).equals(INIT_POSITION)));
  assert.equal(pdaIxOf(wide), undefined);
  assert.deepEqual(requiredSigners(r.txs[2]), [owner.toBase58()]);
  assert.deepEqual(await pickPdaPositions(conn, { lbPair: dlmm.pubkey, owner, programId: PROGRAM, activeId: 1000, legs: [{ lo: 900, hi: 900 + PDA_MAX_WIDTH, needY: true }] }), [null]);
});

test("without pdaPositions nothing changes: position keys, initialize_position, no pda fields, no lookups", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user }), conn = mockConn();
  const keys = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const legs = [{ fromOffset: -30, toOffset: -1, amountX: 0, amountY: 1 }, { fromOffset: 0, toOffset: 29, amountX: 10, amountY: 0.5 }];
  const d = await buildDeposit({ conn, dlmm, user, legs, slippage: 2.5, keys });
  assert.deepEqual(Object.keys(d).sort(), ["activeBinId", "guardianLater", "legIndex", "positions", "txs"]);
  assert.deepEqual(d.positions, keys.map((k) => k.toBase58()));
  d.txs.forEach((tx, k) => {
    assert.ok(dlmmIxs(tx).some((ix) => disc(ix).equals(INIT_POSITION)));
    assert.equal(pdaIxOf(tx), undefined);
    assert.deepEqual(requiredSigners(tx).sort(), [user.toBase58(), keys[k].toBase58()].sort());
  });
  // no keys: a fresh key signs here, as before
  const fresh = await buildDeposit({ conn, dlmm, user, legs: legs.slice(0, 1), slippage: 2.5 });
  assert.equal(fresh.txs[0].signatures.filter((s) => s.signature).length, 1);
  assert.equal(fresh.txs[0].signatures.find((s) => s.signature).publicKey.toBase58(), fresh.positions[0]);

  const owner = Keypair.generate().publicKey, pool = mockPool({ user: owner });
  pool.userPositions = [{ publicKey: Keypair.generate().publicKey, positionData: { lowerBinId: 960, upperBinId: 1019, totalXAmount: "1000000", totalYAmount: "1000000000", feeX: "0", feeY: "0" } }];
  const rl = [{ fromOffset: -30, toOffset: -1, xValueShare: 0, yValueShare: 0.5 }, { fromOffset: 0, toOffset: 29, xValueShare: 0.5, yValueShare: 0 }];
  const r = await buildRebalance({ conn, dlmm: pool, owner, legs: rl, slippagePct: 2.5, noScale: true, positionKeys: keys });
  assert.deepEqual(r.opened.map((o) => Object.keys(o).sort()), [["amountX", "amountY", "fromBinId", "position", "toBinId"], ["amountX", "amountY", "fromBinId", "position", "toBinId"]]);
  assert.deepEqual(r.opened.map((o) => o.position), keys.map((k) => k.toBase58()));
  r.txs.slice(1).forEach((tx) => assert.ok(dlmmIxs(tx).some((ix) => disc(ix).equals(INIT_POSITION))));
  assert.equal(conn.lookups.length, 0, "no account lookups without the option");
});

test("simulate: per-transaction err, units and the tail of the logs", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user }), conn = mockConn();
  const d = await buildDeposit({ conn, dlmm, user, legs: [{ fromOffset: 1, toOffset: 5, amountX: 1, amountY: 0 }], slippage: 2.5, pdaPositions: true });
  const sim = await simulateAll(conn, d.txs);
  assert.equal(sim.length, 1);
  assert.equal(sim[0].err, null);
  assert.equal(sim[0].logs.length, 15);
  assert.equal(sim[0].logs.at(-1), "log 19");
  assert.deepEqual(sim[0].signers, [user.toBase58()]);
  const bad = await simulateAll({ simulateTransaction: async () => { throw new Error("boom"); } }, d.txs);
  assert.equal(bad[0].err, "boom");
});

test("Guardian as operator rides along in a PDA open without adding a signer", async () => {
  const user = Keypair.generate().publicKey, dlmm = mockPool({ user }), conn = mockConn(), guardian = Keypair.generate().publicKey.toBase58();
  const r = await buildDeposit({ conn, dlmm, user, legs: [{ fromOffset: 1, toOffset: 20, amountX: 1, amountY: 0 }], slippage: 2.5, guardian, pdaPositions: true });
  assert.deepEqual(r.pda, [true]);
  assert.deepEqual(r.guardianLater, []);
  const op = Buffer.from(dlmmPkg.IDL.instructions.find((i) => i.name === "update_position_operator").discriminator);
  const opIx = dlmmIxs(r.txs[0]).find((ix) => disc(ix).equals(op));
  assert.ok(opIx, "operator instruction included");
  assert.equal(opIx.keys[0].pubkey.toBase58(), r.positions[0]);
  assert.deepEqual(requiredSigners(r.txs[0]), [user.toBase58()]);
});
