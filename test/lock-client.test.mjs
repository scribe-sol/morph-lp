// The Lock client (netlify/lib/lock.mjs) must encode exactly what the on-chain program expects.
// Bytes printed by the program's own Rust test (bond/programs/morph-lock/tests/lock.rs, encoding_vectors).
// If the program changes, re-run that test and paste the new lines here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import * as L from "../netlify/lib/lock.mjs";

const RUST = {
  "create_lock": "abd85ca7a508995a03000000000000000000020202020202020202020202020202020202020202020202020202020202020240420f00000000000094357700000000",
  "extend_lock": "44978c908b7a76aa6d01",
  "seal": "66caaba31b9869f2",
  "set_keeper": "665e174e9ddef3d60202020202020202020202020202020202020202020202020202020202020202",
  "open_position": "87802f4d0f98f031e2ffffff46000000",
  "add_liquidity": "b59d59438fb6344800000000000000001600000000000000f1ffffff03000000e2fffffff0ffffff0600000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
  "remove_liquidity": "5055d14818ceb16ce2ffffff270000001027",
  "reshape": "1822b2e9086dc253020100000000f6ffffffffffffff1027000101000000010000000000000000f4010000000000000500000003000000d8fffffff5ffffff06000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001",
  "claim_fees": "52fbe99c0c34b8cae2ffffff27000000",
  "close_position": "7b86510031446262",
  "withdraw": "b712469c946da12207000000000000000800000000000000",
  "claim_rewards": "04908447741797500100000000000000e2ffffff27000000"
};
const KEYS = {
  "create_lock": "sw,--,-w,--,--,-w,-w,-w,-w,--,--,--",
  "dev_only": "s-,-w",
  "open_position": "sw,--,sw,--,--,--,--,--",
  "liquidity": "s-,-w,-w,-w,--,-w,-w,-w,-w,--,--,--,--,--,--,--",
  "reshape": "s-,-w,-w,--,-w,-w,-w,-w,--,--,--,--,--,--,--",
  "claim_fees": "--,-w,-w,-w,-w,-w,-w,--,--,--,--,--,--,--",
  "close_position": "s-,--,-w,-w,--,--",
  "claim_rewards": "--,-w,-w,-w,--,-w,--,--,--,--",
  "withdraw": "s-,--,--,--,-w,-w,-w,-w,--,--"
};
const ACCOUNT = "08ff24cad21639890101010101010101010101010101010101010101010101010101010101010101020202020202020202020202020202020202020202020202020202020202020203030303030303030303030303030303030303030303030303030303030303030404040404040404040404040404040404040404040404040404040404040404050505050505050505050505050505050505050505050505050505050505050506060606060606060606060606060606060606060606060606060606060606060808080808080808080808080808080808080808080808080808080808080808090000000000000040f83f6900000000ffffffffffffff7f017b00000000000000c801000000000000feefffffff000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

const z = PublicKey.default, k = new PublicKey(Buffer.alloc(32, 2));
const b = { program: z, address: z, mintX: z, mintY: z, vaultX: z, vaultY: z, lbPair: z, dev: z };
const pair = { reserveX: z, reserveY: z };
const p0 = new PublicKey(Buffer.alloc(32, 7)), p1 = new PublicKey(Buffer.alloc(32, 8));
const built = {
  create_lock: L.createLockIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 3, lockDays: 0, keeper: k, amountX: 1000000, amountY: 2000000000n }).ix,
  extend_lock: L.extendLockIx({ b, dev: z, lockDays: 365 }),
  seal: L.sealIx({ b, dev: z }),
  set_keeper: L.setKeeperIx({ b, dev: z, keeper: k }),
  open_position: L.openPositionIx({ b, payer: z, position: z, lowerBinId: -30, width: 70 }),
  add_liquidity: L.addLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: -16, amountX: 0, amountY: 22, activeId: -15, maxSlippage: 3 }),
  remove_liquidity: L.removeLiquidityIx({ b, pair, dev: z, position: z, lo: -30, hi: 39 }),
  reshape: L.reshapeIx({ b, pair, operator: z, activeId: 5, maxSlippage: 3,
    removes: [{ position: p0, lo: -10, hi: -1 }], adds: [{ position: p1, lo: -40, hi: -11, amountX: 0, amountY: 500 }] }),
  claim_fees: L.claimFeesIx({ b, pair, position: z, lo: -30, hi: 39, devX: z, devY: z }),
  close_position: L.closePositionIx({ b, operator: z, position: z }),
  withdraw: L.withdrawIx({ b, dev: z, devX: z, devY: z, amountX: 7, amountY: 8 }),
  claim_rewards: L.claimRewardsIx({ b, position: z, lo: -30, hi: 39, rewardIndex: 1, rewardVault: z, rewardMint: z, devReward: z }),
};
for (const [name, hex] of Object.entries(RUST)) test(`lock ${name} bytes match the program`, () => assert.equal(Buffer.from(built[name].data).toString("hex"), hex));

const flags = (i) => i.keys.map((a) => (a.isSigner ? "s" : "-") + (a.isWritable ? "w" : "-")).join(",");
for (const [name, group] of Object.entries({ create_lock: "create_lock", seal: "dev_only", open_position: "open_position", add_liquidity: "liquidity", claim_fees: "claim_fees", close_position: "close_position", withdraw: "withdraw", reshape: "reshape", claim_rewards: "claim_rewards" })) {
  test(`lock ${name} account flags match the program`, () => {
    const want = KEYS[group].split(",");
    assert.deepEqual(flags(built[name]).split(",").slice(0, want.length), want);
  });
}
test("lock reshape passes positions (writable) then bin arrays after the fixed accounts", () => {
  const i = built.reshape, n = KEYS.reshape.split(",").length;
  assert.equal(i.keys.length, n + 2 + 1);
  assert.ok(i.keys[n].pubkey.equals(p0) && i.keys[n + 1].pubkey.equals(p1));
  assert.ok(i.keys.slice(n).every((a) => a.isWritable && !a.isSigner));
});
test("lock account decodes like the program writes it (permanent)", () => {
  const d = L.decodeLock(Buffer.from(ACCOUNT, "hex"));
  assert.equal(Buffer.from(ACCOUNT, "hex").length, L.LOCK_ACCOUNT_SIZE);
  assert.ok(d.dev.equals(new PublicKey(Buffer.alloc(32, 1))) && d.keeper.equals(k));
  assert.ok(d.lbPair.equals(new PublicKey(Buffer.alloc(32, 3))) && d.vaultY.equals(new PublicKey(Buffer.alloc(32, 8))));
  assert.equal(d.id, 9n); assert.equal(d.createdAt, 1765800000); assert.equal(d.permanent, true); assert.equal(d.unlockAt, null);
  assert.equal(d.sealedFlag, true); assert.equal(d.depositedX, 123n); assert.equal(d.depositedY, 456n); assert.equal(d.bump, 254); assert.equal(d.anchorBin, -17);
});
test("client ratchet matches the program's rule", () => {
  const ok = (removes, adds) => L.ratchetOk({ removes, adds }).ok;
  assert.ok(ok([{ lo: -10, hi: -1, y: 100n, x: 0n }], [{ lo: -30, hi: -11, y: 100n, x: 0n }]));
  assert.ok(!ok([{ lo: -10, hi: -1, y: 100n, x: 0n }], [{ lo: -30, hi: -10 + 1, y: 100n, x: 0n }]));
  assert.ok(!ok([], [{ lo: -30, hi: -20, y: 1n, x: 0n }]));
  assert.ok(ok([{ lo: 5, hi: 9, x: 50n, y: 0n }], [{ lo: 9, hi: 20, x: 50n, y: 0n }]));
  assert.ok(!ok([{ lo: 5, hi: 9, x: 50n, y: 0n }], [{ lo: 8, hi: 20, x: 50n, y: 0n }]));
});
test("create_lock refuses bad lengths", () => {
  assert.throws(() => L.createLockIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: 3651, amountX: 1, amountY: 1 }));
  assert.throws(() => L.createLockIx({ program: z, dev: z, lbPair: z, mintX: z, mintY: z, devX: z, devY: z, id: 1, lockDays: 1.5, amountX: 1, amountY: 1 }));
});

test("price gate matches the program's check_price (300 bps band)", () => {
  assert.equal(L.priceBandBins(100), 3); assert.equal(L.priceBandBins(250), 1); assert.equal(L.priceBandBins(1), 300);
  const at = (activeId, indexReference, binStep = 100) => L.placeableNow({ activeId, binStep, vParameters: { indexReference } });
  assert.equal(at(-671, -675), false); // the 4-bin move that refused the first mainnet placement
  assert.equal(at(-671, -671), true); assert.equal(at(-672, -675), true); assert.equal(at(-678, -675), true);
});
