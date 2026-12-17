// The fee-split guard (keeper-src/feesplit.mjs): what the keeper signs when it pays the treasury / referrer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { treasuryTxOk, treasuryAta } from "../keeper-src/feesplit.mjs";
import { priorityLamports } from "../keeper-src/txguard.mjs";

const me = Keypair.generate().publicKey, tr = Keypair.generate().publicKey, ref = Keypair.generate().publicKey, evil = Keypair.generate().publicKey;
const mint = new PublicKey("797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe");
const TP = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), T22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const CAP_SOL = 5_000_000n, CAP_COIN = 1000, DEC = 6, RAW = (n) => BigInt(n) * 10n ** BigInt(DEC);

const sol = (lamports, to = tr) => SystemProgram.transfer({ fromPubkey: me, toPubkey: to, lamports });
const ataIx = (who = tr, tp = TP, dst) => new TransactionInstruction({ programId: ATA, data: Buffer.from([1]),
  keys: [me, new PublicKey(dst || treasuryAta(who.toBase58(), mint.toBase58(), tp.toBase58())), who, mint, SystemProgram.programId, tp].map((p, i) => ({ pubkey: p, isSigner: i === 0, isWritable: i < 2 })) });
const coin = (raw, who = tr, { tp = TP, dec = DEC, auth = me, dst } = {}) => {
  const data = Buffer.alloc(10); data.writeUInt8(12, 0); data.writeBigUInt64LE(raw, 1); data.writeUInt8(dec, 9);
  const d = new PublicKey(dst || treasuryAta(who.toBase58(), mint.toBase58(), tp.toBase58()));
  return new TransactionInstruction({ programId: tp, data, keys: [Keypair.generate().publicKey, mint, d, auth].map((p, i) => ({ pubkey: p, isSigner: i === 3, isWritable: i === 0 || i === 2 })) });
};
const tx = (ixs, payer = me) => { const t = new Transaction(); t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120000 }), ...ixs); t.feePayer = payer; t.recentBlockhash = Keypair.generate().publicKey.toBase58(); return t; };
// what /api/fee-split builds: SOL, the treasury's coin account (idempotent), coin into it
const build = ({ lam = CAP_SOL, raw = RAW(CAP_COIN), to = tr, extra = [] } = {}) => tx([sol(lam, to), ataIx(to), coin(raw, to), ...extra]);
const o = { me: me.toBase58(), mint: mint.toBase58(), treasury: tr.toBase58(), maxLamports: CAP_SOL, maxCoin: CAP_COIN };
const oRef = { ...o, referrer: ref.toBase58() };
const ok = (t, opts = o) => treasuryTxOk(t, opts);

test("what the site builds, exactly at the caps, passes", () => {
  assert.equal(ok(build()), true);
  assert.equal(ok(tx([sol(CAP_SOL)])), true, "SOL only");
  assert.equal(ok(tx([ataIx(), coin(RAW(CAP_COIN))])), true, "coin only");
  assert.equal(ok(tx([ataIx(tr, T22), coin(RAW(CAP_COIN), tr, { tp: T22 })])), true, "Token-2022 coin");
  assert.equal(ok(build({ lam: 1_000_000, raw: RAW(10) })), true, "under the caps");
});

test("the researcher's repro: 3 SOL transfers of the cap each is refused", () => {
  const t = new Transaction();
  for (let i = 0; i < 3; i++) t.add(sol(CAP_SOL));
  t.feePayer = me; t.recentBlockhash = Keypair.generate().publicKey.toBase58();
  assert.equal(treasuryTxOk(t, { ...o, maxCoin: 0 }), false);
});

test("SOL: the cap is the total of every transfer", () => {
  assert.equal(ok(tx([sol(CAP_SOL), sol(1n)])), false, "cap + 1 lamport in a second transfer");
  assert.equal(ok(tx([sol(CAP_SOL / 2n), sol(CAP_SOL / 2n)])), true, "two halves add up to exactly the cap");
  assert.equal(ok(tx([sol(CAP_SOL / 2n), sol(CAP_SOL / 2n + 1n)])), false, "two halves add up to one over");
  assert.equal(ok(build({ lam: Number(CAP_SOL) + 1 })), false, "one transfer over");
  assert.equal(ok(tx([sol(1n)]), { ...o, maxLamports: 0n }), false, "nothing owed in SOL, SOL sent");
});

test("coin: the cap is the total of every transfer (classic and Token-2022)", () => {
  for (const tp of [TP, T22]) {
    const c = (raw) => coin(raw, tr, { tp });
    assert.equal(ok(tx([ataIx(tr, tp), c(RAW(CAP_COIN)), c(1n)])), false, `cap + 1 raw (${tp.toBase58().slice(0, 5)})`);
    assert.equal(ok(tx([ataIx(tr, tp), c(RAW(CAP_COIN)), c(RAW(CAP_COIN)), c(RAW(CAP_COIN))])), false, `3 x cap (${tp.toBase58().slice(0, 5)})`);
    assert.equal(ok(tx([ataIx(tr, tp), c(RAW(CAP_COIN / 2)), c(RAW(CAP_COIN / 2))])), true, `two halves (${tp.toBase58().slice(0, 5)})`);
  }
  assert.equal(ok(build({ raw: RAW(CAP_COIN) + 1n })), false, "one transfer over");
  // mixed classic + Token-2022 transfers still add up (a mint lives under one program; the totals don't care)
  assert.equal(ok(tx([coin(RAW(CAP_COIN)), coin(RAW(CAP_COIN), tr, { tp: T22 })])), false, "classic + Token-2022, 2 x cap");
  // a transfer that claims different decimals than another can't be the same mint: refused
  assert.equal(ok(tx([coin(1n), coin(1n, tr, { dec: 9 })])), false, "mixed decimals");
  assert.equal(ok(tx([coin(1n)]), { ...o, maxCoin: 0 }), false, "nothing owed in coin, coin sent");
});

test("referrer split: treasury + referrer together stay within the cap", () => {
  const both = (a, b, ca = RAW(CAP_COIN / 2), cb = RAW(CAP_COIN / 2)) => tx([sol(a, tr), sol(b, ref), ataIx(tr), ataIx(ref), coin(ca, tr), coin(cb, ref)]);
  assert.equal(ok(both(3_000_000n, 2_000_000n), oRef), true, "SOL 3M + 2M = cap, coin half + half");
  assert.equal(ok(both(3_000_000n, 2_000_001n), oRef), false, "SOL one lamport over in total");
  assert.equal(ok(both(CAP_SOL, CAP_SOL), oRef), false, "each at the cap is twice the cap");
  assert.equal(ok(both(1n, 1n, RAW(CAP_COIN / 2), RAW(CAP_COIN / 2) + 1n), oRef), false, "coin one raw unit over in total");
  assert.equal(ok(both(1n, 1n, RAW(CAP_COIN), RAW(CAP_COIN)), oRef), false, "coin each at the cap");
  // the keeper's own payments: one transaction per wallet, each with its own cap, referrer not allowed in the treasury's
  assert.equal(ok(tx([sol(1n, tr), sol(1n, ref)])), false, "referrer in the treasury's transaction (no referrer passed)");
  assert.equal(ok(tx([sol(CAP_SOL, ref)]), { ...o, treasury: ref.toBase58() }), true, "the referrer's own payment");
  assert.equal(ok(tx([sol(CAP_SOL, ref), sol(1n, ref)]), { ...o, treasury: ref.toBase58() }), false, "the referrer's own payment, over in total");
  assert.equal(ok(tx([sol(1n)]), { ...o, referrer: tr.toBase58() }), false, "referrer = treasury");
  assert.equal(ok(tx([sol(1n)]), { ...o, referrer: me.toBase58() }), false, "referrer = this wallet");
});

test("everything refused before is still refused", () => {
  assert.equal(ok(build({ to: evil })), false, "SOL to someone else");
  assert.equal(ok(tx([sol(1n), coin(1n, tr, { dst: Keypair.generate().publicKey.toBase58() })])), false, "coin to another account");
  assert.equal(ok(tx([coin(1n, tr, { auth: evil })])), false, "coin from another authority");
  assert.equal(ok(tx([ataIx(tr, TP, Keypair.generate().publicKey.toBase58()), sol(1n)])), false, "made a token account that isn't the treasury's");
  assert.equal(ok(build({ extra: [SystemProgram.transfer({ fromPubkey: me, toPubkey: evil, lamports: 1 })] })), false, "extra transfer to someone else");
  assert.equal(ok(build({ extra: [new TransactionInstruction({ programId: evil, keys: [], data: Buffer.alloc(0) })] })), false, "unknown program");
  const plain = Buffer.alloc(9); plain.writeUInt8(3, 0); plain.writeBigUInt64LE(1n, 1);
  assert.equal(ok(tx([new TransactionInstruction({ programId: TP, data: plain, keys: [me, treasuryAta(tr.toBase58(), mint.toBase58(), TP.toBase58()), me].map((p) => ({ pubkey: new PublicKey(p), isSigner: false, isWritable: true })) })])), false, "plain Transfer (unchecked) refused");
  const t2 = build(); t2.feePayer = evil; assert.equal(ok(t2), false, "paid by someone else");
  assert.equal(ok(tx([ataIx()])), false, "nothing moved");
  assert.equal(ok(tx([ataIx(), ataIx(), sol(1n)])), false, "the same token account made twice");
  assert.equal(ok(build(), { ...o, treasury: me.toBase58() }), false, "treasury is this wallet");
  const s = sol(1n); s.keys.push({ pubkey: evil, isSigner: true, isWritable: false });
  assert.equal(ok(tx([s])), false, "another signer (more signature fees for this wallet)");
});

test("bad caps are refused, never treated as no cap", () => {
  for (const maxLamports of [NaN, -1, -1n, 1.5, "x", Infinity]) assert.equal(ok(tx([sol(1n)]), { ...o, maxLamports }), false, `maxLamports ${String(maxLamports)}`);
  for (const maxCoin of [NaN, -1, Infinity, "1000"]) assert.equal(ok(tx([coin(1n)]), { ...o, maxCoin }), false, `maxCoin ${String(maxCoin)}`);
  // a cap too big to work out in raw units (overflows to Infinity) is refused, not treated as unlimited
  assert.equal(ok(tx([coin(1n, tr, { dec: 255 })]), { ...o, maxCoin: 1e300 }), false, "cap overflows");
});

test("priority fee is capped, also when no unit limit is set", () => {
  const price = (p) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports: p });
  // /api/fee-split's own: 120,000 micro-lamports
  const site = new Transaction().add(price(120_000), sol(1n), ataIx(), coin(1n)); site.feePayer = me; site.recentBlockhash = Keypair.generate().publicKey.toBase58();
  assert.equal(ok(site), true);
  assert.equal(ok(tx([price(1_000_000_000_000), sol(1n)])), false, "a huge unit price");
  // no limit: 3 instructions can use 600,000 units, so 4,000,000 micro-lamports x 600,000 = 2.4M lamports > 2M
  const noLimit = new Transaction().add(price(4_000_000), sol(1n), ataIx(), coin(1n)); noLimit.feePayer = me; noLimit.recentBlockhash = Keypair.generate().publicKey.toBase58();
  assert.equal(ok(noLimit), false, "no limit set, default units add up over the cap");
  assert.equal(ok(tx([price(1), price(1), sol(1n)])), false, "price set twice");
  assert.equal(ok(tx([new TransactionInstruction({ programId: ComputeBudgetProgram.programId, keys: [], data: Buffer.from([1, 0, 0, 0, 0]) }), sol(1n)])), false, "other compute-budget instruction");
});

test("txguard priorityLamports counts the network's default units when no limit is set", () => {
  const p = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 });
  assert.equal(priorityLamports([p, sol(1n)]), 200_000);
  assert.equal(priorityLamports([p, sol(1n), sol(1n), sol(1n)]), 600_000);
  assert.equal(priorityLamports([p, ...Array(10).fill(sol(1n))]), 1_400_000);
  assert.equal(priorityLamports([p, ComputeBudgetProgram.setComputeUnitLimit({ units: 50_000 }), sol(1n), sol(1n)]), 50_000);
});
