// The Bond client (netlify/lib/bond.mjs) must encode exactly what the on-chain program expects.
// These bytes were printed by the program's own Rust test (bond/programs/morph-bond/tests/bond.rs, encoding_vectors).
// If the program changes, re-run that test and paste the new lines here.
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as B from "../netlify/lib/bond.mjs";

const RUST = {
  "create_bond": "605146a66f213d3203000000000000002d0040420f00000000000094357700000000",
  "extend_lock": "44978c908b7a76aa6d01",
  "seal": "66caaba31b9869f2",
  "open_position": "87802f4d0f98f031e2ffffff46000000",
  "add_liquidity": "b59d59438fb6344800000000000000001600000000000000f1ffffff03000000e2fffffff0ffffff0600000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  "remove_liquidity": "5055d14818ceb16ce2ffffff270000001027",
  "claim_fees": "52fbe99c0c34b8cae2ffffff27000000",
  "close_position": "7b86510031446262",
  "withdraw": "b712469c946da12207000000000000000800000000000000"
};
const ACCOUNT = "e08030fbb6f66fc401010101010101010101010101010101010101010101010101010101010101010303030303030303030303030303030303030303030303030303030303030303040404040404040404040404040404040404040404040404040404040404040405050505050505050505050505050505050505050505050505050505050505050606060606060606060606060606060606060606060606060606060606060606080808080808080808080808080808080808080808080808080808080808080809000000000000002d0040f83f6900000000c04b7b6900000000017b00000000000000c801000000000000fe00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

let passed = 0;
const t = (name, f) => { f(); passed++; console.log("  ✓", name); };
const z = PublicKey.default;
const b = { program: z, address: z, mintX: z, mintY: z, vaultX: z, vaultY: z, lbPair: z };
const pair = { reserveX: z, reserveY: z };
const built = {
  create_bond: B.createBondIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 3, lockDays: 45, amountX: 1000000, amountY: 2000000000n }).ix.data,
  extend_lock: B.extendLockIx({ b, dev: z, lockDays: 365 }).data,
  seal: B.sealIx({ b, dev: z }).data,
  open_position: B.openPositionIx({ b, dev: z, position: z, lowerBinId: -30, width: 70 }).data,
  add_liquidity: B.addLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16, amountX: 0, amountY: 22, activeId: -15, maxSlippage: 3 }).data,
  remove_liquidity: B.removeLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: 39 }).data,
  claim_fees: B.claimFeesIx({ b, pair, position: z, lo: -30, hi: 39, devX: z, devY: z }).data,
  close_position: B.closePositionIx({ b, dev: z, position: z }).data,
  withdraw: B.withdrawIx({ b, dev: z, devX: z, devY: z, amountX: 7, amountY: 8 }).data,
};
for (const [name, hex] of Object.entries(RUST)) t(`${name} bytes match the program`, () => assert.equal(Buffer.from(built[name]).toString("hex"), hex));

t("bond account decodes like the program writes it", () => {
  const buf = Buffer.from(ACCOUNT, "hex");
  assert.equal(buf.length, B.BOND_ACCOUNT_SIZE);
  const d = B.decodeBond(buf);
  assert.ok(d);
  assert.equal(d.lockDays, 45); assert.equal(d.createdAt, 1765800000); assert.equal(d.unlockAt, 1769688000);
  assert.equal(d.sealed, true); assert.equal(d.bump, 254);
  assert.equal(d.id, 9n); assert.equal(d.depositedX, 123n); assert.equal(d.depositedY, 456n);
  assert.equal(d.dev.toBuffer()[0], 1); assert.equal(d.lbPair.toBuffer()[0], 3); assert.equal(d.mintX.toBuffer()[0], 4); assert.equal(d.vaultY.toBuffer()[0], 8);
});

t("lock length is checked before anything is sent", () => {
  for (const bad of [0, 3651, 1.5]) assert.throws(() => B.createBondIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: bad, amountX: 1, amountY: 1 }));
  for (const good of [1, 45, 3650]) B.createBondIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: good, amountX: 1, amountY: 1 });
});

t("one side per add, like the program", () => {
  assert.throws(() => B.addLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16, amountX: 5, amountY: 5, activeId: 0 }));
  assert.throws(() => B.addLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16, amountX: 0, amountY: 0, activeId: 0 }));
});

t("the shape never touches the active bin, even after a move of SHAPE_GAP bins", () => {
  for (const step of [1, 10, 25, 80, 100, 250, 400]) {
    const r = B.shapeRanges(100, step);
    assert.ok(r.y.hi < 100 - B.SHAPE_GAP && r.x.lo > 100 + B.SHAPE_GAP, `step ${step}`);
    assert.ok(r.y.hi - r.y.lo + 1 <= 69 && r.x.hi - r.x.lo + 1 <= 69, `one position per side at step ${step}`);
    assert.ok(r.y.lo <= r.y.hi && r.x.lo <= r.x.hi);
  }
  // about 25% deep by default: bin step 100 -> 23 bins (1.01^23 = 1.257)
  assert.equal(B.shapeDepth(100), 23);
});

// signer/writable flags printed by the Rust test (KEYS lines)
const RUST_KEYS = {
  create_bond: "sw,--,-w,--,--,-w,-w,-w,-w,--,--,--",
  dev_only: "s-,-w",
  open_position: "sw,--,sw,--,--,--,--,--",
  liquidity: "s-,--,-w,-w,--,-w,-w,-w,-w,--,--,--,--,--,--,--",
  claim_fees: "--,-w,-w,-w,-w,-w,-w,--,--,--,--,--,--,--",
  close_position: "sw,--,-w,--,--",
  withdraw: "s-,--,--,--,-w,-w,-w,-w,--,--",
};
t("instruction accounts carry the program's signer/writable flags, in order", () => {
  const f = (i, n) => i.keys.slice(0, n).map((k) => (k.isSigner ? "s" : "-") + (k.isWritable ? "w" : "-")).join(",");
  const n = (k) => RUST_KEYS[k].split(",").length;
  const ix = {
    create_bond: B.createBondIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: 5, amountX: 1, amountY: 1 }).ix,
    dev_only: B.sealIx({ b, dev: z }),
    open_position: B.openPositionIx({ b, dev: z, position: z, lowerBinId: 0, width: 5 }),
    liquidity: B.addLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16, amountX: 0, amountY: 22, activeId: -15 }),
    claim_fees: B.claimFeesIx({ b, pair, position: z, lo: -30, hi: 39, devX: z, devY: z }),
    close_position: B.closePositionIx({ b, dev: z, position: z }),
    withdraw: B.withdrawIx({ b, dev: z, devX: z, devY: z, amountX: 1, amountY: 1 }),
  };
  for (const k of Object.keys(RUST_KEYS)) assert.equal(f(ix[k], n(k)), RUST_KEYS[k], k);
  assert.equal(B.extendLockIx({ b, dev: z, lockDays: 9 }).keys.length, 2);
  assert.equal(ix.liquidity.keys.length, 16 + 1); // 16 accounts + the bin array for bins -30..-16
  assert.equal(B.removeLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16 }).keys.length, 17);
});

console.log(`\n${passed} passed`);
