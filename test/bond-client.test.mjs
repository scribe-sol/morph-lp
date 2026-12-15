// The Bond client (netlify/lib/bond.mjs) must encode exactly what the on-chain program expects.
// These bytes were printed by the program's own Rust test (bond/programs/morph-bond/tests/bond.rs, encoding_vectors).
// If the program changes, re-run that test and paste the new lines here.
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as B from "../netlify/lib/bond.mjs";

const RUST = {
  "create_bond": "605146a66f213d3203000000000000002d00070707070707070707070707070707070707070707070707070707070707070740420f00000000000094357700000000",
  "top_up": "ece160093c6a4dd005000000000000000600000000000000",
  "extend_lock": "44978c908b7a76aa6d01",
  "open_position": "87802f4d0f98f031e2ffffff46000000",
  "add_liquidity": "b59d59438fb634480b000000000000001600000000000000f1ffffff03000000e2ffffff270000000600000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  "remove_liquidity": "5055d14818ceb16ce2ffffff270000001027",
  "claim_fees": "52fbe99c0c34b8cae2ffffff27000000",
  "close_position": "7b86510031446262",
  "withdraw": "b712469c946da12207000000000000000800000000000000"
};
const ACCOUNT = "e08030fbb6f66fc4010101010101010101010101010101010101010101010101010101010101010102020202020202020202020202020202020202020202020202020202020202020303030303030303030303030303030303030303030303030303030303030303040404040404040404040404040404040404040404040404040404040404040405050505050505050505050505050505050505050505050505050505050505050606060606060606060606060606060606060606060606060606060606060606080808080808080808080808080808080808080808080808080808080808080809000000000000002d0040f83f6900000000c04b7b6900000000efffffff12fd3f69000000007b00000000000000c801000000000000fe00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

let passed = 0;
const t = (name, f) => { f(); passed++; console.log("  ✓", name); };
const k = new PublicKey(new Uint8Array(32).fill(7)), z = PublicKey.default;
const b = { program: z, address: z, mintX: z, mintY: z, vaultX: z, vaultY: z, lbPair: z };
const pair = { reserveX: z, reserveY: z };
const built = {
  create_bond: B.createBondIx({ program: z, dev: z, keeper: k, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 3, lockDays: 45, amountX: 1000000, amountY: 2000000000n }).ix.data,
  top_up: B.topUpIx({ b, dev: z, devX: z, devY: z, amountX: 5, amountY: 6 }).data,
  extend_lock: B.extendLockIx({ b, dev: z, lockDays: 365 }).data,
  open_position: B.openPositionIx({ b, operator: z, position: z, lowerBinId: -30, width: 70 }).data,
  add_liquidity: B.addLiquidityIx({ b, pair, operator: z, position: z, lo: -30, hi: 39, amountX: 11, amountY: 22, activeId: -15 }).data,
  remove_liquidity: B.removeLiquidityIx({ b, pair, operator: z, position: z, lo: -30, hi: 39 }).data,
  claim_fees: B.claimFeesIx({ b, pair, operator: z, position: z, lo: -30, hi: 39, devX: z, devY: z }).data,
  close_position: B.closePositionIx({ b, operator: z, position: z }).data,
  withdraw: B.withdrawIx({ b, dev: z, devX: z, devY: z, amountX: 7, amountY: 8 }).data,
};
for (const [name, hex] of Object.entries(RUST)) t(`${name} bytes match the program`, () => assert.equal(Buffer.from(built[name]).toString("hex"), hex));

t("bond account decodes like the program writes it", () => {
  const d = B.decodeBond(Buffer.from(ACCOUNT, "hex"));
  assert.ok(d);
  assert.equal(d.lockDays, 45); assert.equal(d.createdAt, 1765800000); assert.equal(d.unlockAt, 1769688000);
  assert.equal(d.anchorBin, -17); assert.equal(d.anchorAt, 1765801234); assert.equal(d.bump, 254);
  assert.equal(d.id, 9n); assert.equal(d.depositedX, 123n); assert.equal(d.depositedY, 456n);
  assert.equal(d.dev.toBuffer()[0], 1); assert.equal(d.keeper.toBuffer()[0], 2); assert.equal(d.lbPair.toBuffer()[0], 3); assert.equal(d.vaultY.toBuffer()[0], 8);
});

t("lock length is checked before anything is sent", () => {
  for (const bad of [0, 3651, 1.5]) assert.throws(() => B.createBondIx({ program: z, dev: z, keeper: k, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: bad, amountX: 1, amountY: 1 }));
  for (const good of [1, 45, 3650]) B.createBondIx({ program: z, dev: z, keeper: k, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: good, amountX: 1, amountY: 1 });
});

t("price fence matches the program's arithmetic", () => {
  // same cases as the Rust anchor_math test: bin step 100 -> band 15 bins, 20 bins an hour
  assert.equal(B.nextAnchor(0, 0, 100, 100, 1800), 10);
  assert.equal(B.nextAnchor(0, 0, 100, 100, 3600), 20);
  assert.equal(B.nextAnchor(0, 0, -100, 100, 3600), -20);
  assert.equal(B.nextAnchor(0, 0, 5, 100, 3600), 5);
  assert.equal(B.fenceOk({ anchorBin: 0, anchorAt: 0 }, 15, 100, 0).ok, true);
  assert.equal(B.fenceOk({ anchorBin: 0, anchorAt: 0 }, 16, 100, 0).ok, false);
  // the Rust integration case: 2.5% bins, anchor 20 below, two hours later it is 4 below and inside the 6-bin band
  const f = B.fenceOk({ anchorBin: -5, anchorAt: 0 }, 15, 250, 7200);
  assert.equal(f.anchor, 11); assert.equal(f.ok, true);
});

const K = await import("../keeper-src/bond-keeper.mjs");
t("bond keeper: options are clamped to what one position can hold", () => {
  const o = K.bondOpts({ bond: { address: "x", halfWidth: 500, trigger: 5, everyMin: 0 } });
  assert.equal(o.halfWidth, 34); assert.equal(o.trigger, 1); assert.equal(o.cluster, "devnet"); assert.ok(o.everyMs >= 60_000);
  assert.equal(K.bondLegs(34)[0].toOffset - K.bondLegs(34)[0].fromOffset + 1, 69);
});
t("bond keeper: reshapes a fresh bond, waits while in shape, moves when price drifts", () => {
  const o = K.bondOpts({ bond: { halfWidth: 10, trigger: 0.6 } });
  assert.equal(K.bondNeedsReshape({ positions: [], vault: { x: 5, y: 1 } }, o).yes, true);
  assert.equal(K.bondNeedsReshape({ positions: [], vault: { x: 0, y: 0 } }, o).yes, false);
  const pos = [{ lowerBinId: 90, upperBinId: 110 }];
  assert.equal(K.bondNeedsReshape({ positions: pos, activeBinId: 105 }, o).yes, false);
  assert.equal(K.bondNeedsReshape({ positions: pos, activeBinId: 107 }, o).yes, true);
  assert.equal(K.bondNeedsReshape({ positions: pos, activeBinId: 93 }, o).yes, true);
});

console.log(`\n${passed} passed`);
