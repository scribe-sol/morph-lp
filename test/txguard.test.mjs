// The keeper's transaction guard (keeper-src/txguard.mjs): what a hacked website could try, and a normal deposit.
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createSyncNativeInstruction, createTransferInstruction, createApproveInstruction, createSetAuthorityInstruction, AuthorityType, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { checkTx, PROGRAMS, DLMM_ALLOWED } from "../keeper-src/txguard.mjs";

let passed = 0;
const t = (name, f) => { f(); passed++; console.log("  ✓", name); };
const me = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, guardian = Keypair.generate().publicKey;
const coin = Keypair.generate().publicKey, pool = Keypair.generate().publicKey, pos = Keypair.generate().publicKey;
const DLMM = new PublicKey(PROGRAMS.DLMM);
const myWsol = getAssociatedTokenAddressSync(NATIVE_MINT, me), myCoin = getAssociatedTokenAddressSync(coin, me);
const evilWsol = getAssociatedTokenAddressSync(NATIVE_MINT, evil), evilCoin = getAssociatedTokenAddressSync(coin, evil);
const disc = (name) => Buffer.from(Object.entries(DLMM_ALLOWED).find(([, v]) => v.name === name)[0], "hex");
const R = () => Keypair.generate().publicKey;
const m = (pubkey, w = true, s = false) => ({ pubkey, isWritable: w, isSigner: s });
// add_liquidity_by_strategy2 accounts: position, lb_pair, bitmap, user_token_x, user_token_y, reserve_x, reserve_y, mint_x, mint_y, sender, ...
const add2 = (ux, uy, sender = me) => new TransactionInstruction({ programId: DLMM, keys: [m(pos), m(pool), m(DLMM, false), m(ux), m(uy), m(R()), m(R()), m(coin, false), m(NATIVE_MINT, false), m(sender, false, true), m(R(), false), m(R(), false), m(R(), false), m(DLMM, false)], data: Buffer.concat([disc("add_liquidity_by_strategy2"), Buffer.alloc(100)]) });
// claim_fee2: lb_pair, position, sender, reserve_x, reserve_y, user_token_x, user_token_y, ...
const claim2 = (ux, uy) => new TransactionInstruction({ programId: DLMM, keys: [m(pool), m(pos), m(me, false, true), m(R()), m(R()), m(ux), m(uy), m(coin, false), m(NATIVE_MINT, false), m(R(), false), m(R(), false), m(R(), false), m(R(), false), m(DLMM, false)], data: Buffer.concat([disc("claim_fee2"), Buffer.alloc(12)]) });
const opIx = (op) => new TransactionInstruction({ programId: DLMM, keys: [m(pos), m(me, false, true), m(R(), false), m(DLMM, false)], data: Buffer.concat([disc("update_position_operator"), op.toBuffer()]) });
const tx = (...ixs) => { const x = new Transaction().add(...ixs); x.feePayer = me; return x; };
const cb = (price = 100_000, limit = 400_000) => [ComputeBudgetProgram.setComputeUnitLimit({ units: limit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })];
const ok = (x) => checkTx(x, { me, guardian });

t("a normal deposit passes: wrap SOL into own account, add liquidity, Guardian as operator", () => {
  assert.equal(ok(tx(...cb(), createAssociatedTokenAccountIdempotentInstruction(me, myWsol, me, NATIVE_MINT), SystemProgram.transfer({ fromPubkey: me, toPubkey: myWsol, lamports: 5e8 }), createSyncNativeInstruction(myWsol), add2(myCoin, myWsol), opIx(guardian), createCloseAccountInstruction(myWsol, me, me))), null);
});
t("a fee claim to this wallet passes", () => assert.equal(ok(tx(...cb(), claim2(myCoin, myWsol))), null));
t("paid by someone else: refused", () => { const x = tx(add2(myCoin, myWsol)); x.feePayer = evil; assert.match(ok(x), /not paid/); });
t("SOL sent to another wallet: refused", () => assert.match(ok(tx(add2(myCoin, myWsol), SystemProgram.transfer({ fromPubkey: me, toPubkey: evil, lamports: 1e9 }))), /SOL transfer/));
t("SOL into someone else's wrapped-SOL account: refused", () => assert.match(ok(tx(SystemProgram.transfer({ fromPubkey: me, toPubkey: evilWsol, lamports: 1e9 }))), /SOL transfer/));
t("coin transferred out: refused", () => assert.match(ok(tx(createTransferInstruction(myCoin, evilCoin, me, 1000n))), /token instruction/));
t("approve a delegate / change owner: refused", () => {
  assert.match(ok(tx(createApproveInstruction(myCoin, evil, me, 1000n))), /token instruction/);
  assert.match(ok(tx(createSetAuthorityInstruction(myCoin, me, AuthorityType.AccountOwner, evil))), /token instruction/);
});
t("closing own wrapped SOL to someone else: refused", () => assert.match(ok(tx(createCloseAccountInstruction(myWsol, evil, me))), /token instruction/));
t("fees claimed into someone else's accounts: refused", () => assert.match(ok(tx(claim2(evilCoin, evilWsol))), /isn't this wallet's/));
t("liquidity added from someone else's accounts / for another sender: refused", () => {
  assert.match(ok(tx(add2(evilCoin, myWsol))), /isn't this wallet's/);
  assert.match(ok(tx(add2(myCoin, myWsol, evil))), /someone other/);
});
t("position handed to an unknown operator: refused", () => assert.match(ok(tx(opIx(evil))), /unknown operator/));
t("token account made for someone else: refused", () => assert.match(ok(tx(createAssociatedTokenAccountIdempotentInstruction(me, evilWsol, evil, NATIVE_MINT))), /someone else/));
t("unknown program / unknown Meteora instruction: refused", () => {
  assert.match(ok(tx(new TransactionInstruction({ programId: R(), keys: [], data: Buffer.alloc(1) }))), /not allowed/);
  assert.match(ok(tx(new TransactionInstruction({ programId: DLMM, keys: [], data: Buffer.alloc(8, 7) }))), /not allowed/);
});
t("priority fee above the cap: refused (1.4M units at 1.5 lamports each = 0.0021 SOL)", () => {
  assert.match(ok(tx(...cb(1_500_000, 1_400_000), add2(myCoin, myWsol))), /priority fee/);
  assert.equal(checkTx(tx(...cb(1_500_000, 1_400_000), add2(myCoin, myWsol)), { me, guardian, maxPrioritySol: 0.003 }), null);
});
t("liquidity or fee claims in a pool that isn't this keeper's: refused when the keeper's pools are given", () => {
  const mine = { me, guardian, pools: [pool.toBase58()] };
  assert.equal(checkTx(tx(...cb(), add2(myCoin, myWsol), claim2(myCoin, myWsol)), mine), null);
  const other = R();
  const addOther = new TransactionInstruction({ programId: DLMM, keys: add2(myCoin, myWsol).keys.map((k, i) => (i === 1 ? m(other) : k)), data: add2(myCoin, myWsol).data });
  assert.match(checkTx(tx(...cb(), addOther), mine), /isn't this keeper's/);
});
t("closing a position: rent back to this wallet passes, to anyone else refused", () => {
  const close2 = (rent) => new TransactionInstruction({ programId: DLMM, keys: [m(pos), m(me, false, true), m(rent), m(R(), false), m(DLMM, false)], data: disc("close_position2") });
  const closeIfEmpty = (rent) => new TransactionInstruction({ programId: DLMM, keys: [m(pos), m(me, false, true), m(rent), m(R(), false), m(DLMM, false)], data: disc("close_position_if_empty") });
  assert.equal(ok(tx(close2(me))), null);
  assert.equal(ok(tx(closeIfEmpty(me))), null);
  assert.match(ok(tx(close2(evil))), /rent would go to another wallet/);
  assert.match(ok(tx(closeIfEmpty(evil))), /rent would go to another wallet/);
});
t("swaps are refused (a re-morph never swaps)", () => {
  const swapDisc = Buffer.from("414b3f4ceb5b5b88", "hex");
  const sw = new TransactionInstruction({ programId: DLMM, keys: [m(pool), m(DLMM, false), m(R()), m(R()), m(myWsol), m(myCoin), m(coin, false), m(NATIVE_MINT, false), m(R()), m(DLMM, false), m(me, false, true)], data: Buffer.concat([swapDisc, Buffer.alloc(20)]) });
  assert.match(ok(tx(...cb(), sw)), /not allowed/);
  assert.ok(!Object.values(DLMM_ALLOWED).some((v) => v.name.startsWith("swap")));
});

console.log(`\n${passed} passed`);
