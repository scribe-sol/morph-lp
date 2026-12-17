// Phase 7 "Proof": the Lean models in proofs/Proofs/*.lean must say what the code does.
// For each modelled rule this runs the real JS on many generated cases and checks it against the Lean model's formula
// (written out again here, line for line), and checks the source text of the rules that run elsewhere (the Bond
// program in Rust, the Turnkey policy) still reads the way the model says. If a rule in the code changes, this fails
// and the Lean model (and proofs/README.md, site/docs.html#proofs) must be updated with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, ComputeBudgetProgram } from "@solana/web3.js";
import { remorphGate, remorphOpts, HARD, CAP_ONLY } from "../keeper-src/remorph.mjs";
import { treasuryTxOk, treasuryAta } from "../keeper-src/feesplit.mjs";
import { checkTx, PROGRAMS } from "../keeper-src/txguard.mjs";
import { offerPlan } from "../keeper-src/solbelow.mjs";
import { condition, addresses, SOL_MINT } from "../guardian-src/policy.mjs";
import { shapeRanges, SHAPE_GAP, MAX_LOCK_DAYS, MIN_LOCK_DAYS } from "../netlify/lib/bond.mjs";
import { buildRebalance } from "../netlify/lib/rebalance.mjs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
// deterministic generator, so a failure always reproduces
function rng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: (arr) => arr[Math.floor(next() * arr.length)], bit: (p = 0.5) => next() < p };
}

// ---------------------------------------------------------------- 1. keeper brakes (Proofs/Brakes.lean GateOk)

const leanReason = (r) => (HARD.has(r) ? "hard" : CAP_ONLY.has(r) ? "capOnly" : r === "rescue" ? "rescue" : "other");
const GateOk = (o, a) => a.reason === "hard" || (!a.failHold
  && ((a.reason === "rescue" && a.outOfRange) || a.today < o.maxPerDay)
  && (a.reason === "capOnly" || (a.outOfRange && o.outMinutes <= a.minutesOut) || (o.minMinutes <= a.minutesSince && o.paybackBp * a.cost <= a.fees * 10000)));

test("brakes: remorphGate agrees with the Lean GateOk on generated cases", () => {
  const R = rng(7), now = 1_800_000_000_000, MIN = 60_000;
  const reasons = ["restore", "redeploy", "first-deploy", "last-stand", "withdraw", "migrate", "rescue", "drift", "out-of-range", "optional", "backstop", "ladder"];
  let checked = 0, passed = 0;
  for (let i = 0; i < 20000; i++) {
    const payback = R.pick([0, 0.5, 1, 1.25, 1.5, 2, 2.5, 3]);
    const o = remorphOpts({ remorph: { maxPerDay: R.int(1, 48), minMinutes: R.int(0, 720), outMinutes: R.int(0, 240), payback } });
    const reason = R.pick(reasons), today = R.int(0, 50), failHold = R.bit(0.15), outOfRange = R.bit(), minutesOut = R.int(0, 300);
    const since = R.bit(0.1) ? null : R.int(0, 900);
    const fees = R.int(0, 10_000_000), cost = R.int(0, 6_000_000);
    const bp = Math.round(payback * 10000);
    // the JS works in SOL (floats), the model in lamports: skip the cases within 2 lamports of the fee boundary
    if (Math.abs(fees * 10000 - bp * cost) < 20000) continue;
    const st = { times: Array.from({ length: today }, (_, k) => [now - (k + 1) * 1000, 0, 0, "drift"]),
      ...(since != null ? { lastAt: now - since * MIN } : {}), ...(failHold ? { fails: 1, failHoldUntil: now + 5 * MIN } : {}) };
    const g = remorphGate(st, { reason, outOfRange, minutesOut, feesSinceLastSol: fees / 1e9, estCostSol: cost / 1e9, now }, o);
    const a = { reason: leanReason(reason), failHold, today, outOfRange, minutesOut, minutesSince: since ?? 1e9, fees, cost };
    const m = { maxPerDay: o.maxPerDay, minMinutes: o.minMinutes, outMinutes: o.outMinutes, paybackBp: bp };
    assert.equal(g.ok, GateOk(m, a), `case ${i}: ${JSON.stringify({ a, m, g })}`);
    // the proved properties, on the JS itself
    if (g.ok && m.maxPerDay <= a.today) assert.ok(a.reason === "hard" || (a.reason === "rescue" && a.outOfRange), "daily_cap");
    if (g.ok && a.failHold) assert.equal(a.reason, "hard", "backoff_holds");
    if (g.ok && a.reason !== "hard" && a.reason !== "capOnly" && !a.outOfRange) {
      assert.ok(m.minMinutes <= a.minutesSince && bp * cost <= fees * 10000, "optional_pays_for_itself");
      if (bp >= 10000) assert.ok(cost <= fees, "optional_fees_cover_cost");
    }
    checked++; if (g.ok) passed++;
  }
  assert.ok(checked > 15000 && passed > 1000 && passed < checked - 1000, `a real mix of cases (${passed}/${checked} passed)`);
});

// ---------------------------------------------------------------- 2a. fee split (Proofs/Guards.lean SplitOk)

const me = Keypair.generate().publicKey, tr = Keypair.generate().publicKey, ref = Keypair.generate().publicKey, evil = Keypair.generate().publicKey;
const mint = new PublicKey("797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe");
const TP = new PublicKey(PROGRAMS.TOKEN), ATA = new PublicKey(PROGRAMS.ATA);
const DEC = 6;
const solIx = (lamports, to) => SystemProgram.transfer({ fromPubkey: me, toPubkey: to, lamports });
const ataIx = (who) => new TransactionInstruction({ programId: ATA, data: Buffer.from([1]),
  keys: [me, new PublicKey(treasuryAta(who.toBase58(), mint.toBase58(), TP.toBase58())), who, mint, SystemProgram.programId, TP].map((p, i) => ({ pubkey: p, isSigner: i === 0, isWritable: i < 2 })) });
const coinIx = (raw, who) => {
  const data = Buffer.alloc(10); data.writeUInt8(12, 0); data.writeBigUInt64LE(BigInt(raw), 1); data.writeUInt8(DEC, 9);
  const d = new PublicKey(treasuryAta(who.toBase58(), mint.toBase58(), TP.toBase58()));
  return new TransactionInstruction({ programId: TP, data, keys: [Keypair.generate().publicKey, mint, d, me].map((p, i) => ({ pubkey: p, isSigner: i === 3, isWritable: i === 0 || i === 2 })) });
};
const asTx = (ixs, payer = me) => { const t = new Transaction(); t.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120000 }), ...ixs); t.feePayer = payer; t.recentBlockhash = Keypair.generate().publicKey.toBase58(); return t; };

const sumMap = (f, l) => l.reduce((s, x) => s + f(x), 0);
const SplitOk = ({ treasury, referrer, capLam, capCoin }, six) => treasury !== me.toBase58() && referrer !== me.toBase58() && (referrer == null || referrer !== treasury)
  && six.every((ix) => ix.kind === "budget" || ix.dst === treasury || (referrer != null && ix.dst === referrer))
  && sumMap((ix) => (ix.kind === "sol" ? ix.amt : 0), six) <= capLam
  && sumMap((ix) => (ix.kind === "coin" ? ix.amt : 0), six) <= capCoin
  && sumMap((ix) => (ix.kind === "sol" || ix.kind === "coin" ? 1 : 0), six) > 0;

test("fee split: treasuryTxOk agrees with the Lean SplitOk on generated transactions", () => {
  const R = rng(11);
  let pass = 0, n = 0;
  for (let i = 0; i < 600; i++) {
    const withRef = R.bit(0.4);
    const capLam = R.int(0, 6) * 1_000_000, maxCoin = R.int(0, 4) * 250;
    const dests = withRef ? [tr, ref, evil] : [tr, evil, ref];
    const six = [], ixs = [], ataDone = new Set();
    const k = R.int(1, 5);
    for (let j = 0; j < k; j++) {
      const to = R.bit(0.85) ? R.pick(dests.slice(0, withRef ? 2 : 1)) : R.pick(dests);
      const kind = R.pick(["sol", "coin", "ata"]);
      if (kind === "sol") { const amt = R.int(0, 4) * 1_000_000 + R.int(0, 1); ixs.push(solIx(amt, to)); six.push({ kind, dst: to.toBase58(), amt }); }
      else if (kind === "coin") { const amt = (R.int(0, 2) * 250 + R.int(0, 1)) * 10 ** DEC; ixs.push(coinIx(amt, to)); six.push({ kind, dst: to.toBase58(), amt }); }
      else if (!ataDone.has(to.toBase58())) { ataDone.add(to.toBase58()); ixs.push(ataIx(to)); six.push({ kind, dst: to.toBase58() }); }
    }
    const opts = { me: me.toBase58(), mint: mint.toBase58(), treasury: tr.toBase58(), maxLamports: capLam, maxCoin, ...(withRef ? { referrer: ref.toBase58() } : {}) };
    const js = treasuryTxOk(asTx(ixs), opts);
    const lean = SplitOk({ treasury: tr.toBase58(), referrer: withRef ? ref.toBase58() : null, capLam, capCoin: maxCoin * 10 ** DEC }, six);
    assert.equal(js, lean, `case ${i}: ${JSON.stringify({ six, capLam, maxCoin, withRef })}`);
    if (js) for (const ix of six) {
      if (ix.kind === "sol") assert.ok(ix.amt <= capLam, "split_each_sol_within_cap");
      if (ix.kind === "coin") assert.ok(ix.amt <= maxCoin * 10 ** DEC, "split_each_coin_within_cap");
      assert.notEqual(ix.dst, me.toBase58(), "split_never_pays_itself");
    }
    n++; if (js) pass++;
  }
  assert.ok(pass > 50 && pass < n - 50, `a real mix of cases (${pass}/${n} passed)`);
});

// ---------------------------------------------------------------- 2b. keeper transaction guard (Proofs/Guards.lean TxOk)

const DLMM = new PublicKey(PROGRAMS.DLMM), MEMO = new PublicKey(PROGRAMS.MEMO);
const WSOL = new PublicKey(SOL_MINT);
const ataOf = (owner, m, prog = TP) => new PublicKey(treasuryAta(owner.toBase58(), m.toBase58(), prog.toBase58()));
const myWsol = ataOf(me, WSOL);
const POOL = Keypair.generate().publicKey, mintX = Keypair.generate().publicKey;
const acct = (p, signer = false) => ({ pubkey: p, isSigner: signer, isWritable: true });
const disc = (hex) => Buffer.from(hex, "hex");

function genIx(R) {
  const who = () => (R.bit(0.7) ? me : evil);
  switch (R.int(0, 9)) {
    case 0: { const d = R.bit(0.7) ? myWsol : evil; return { ix: SystemProgram.transfer({ fromPubkey: me, toPubkey: d, lamports: 1000 }), m: { kind: "sysTransfer", src: me, dst: d } }; }
    case 1: return { ix: new TransactionInstruction({ programId: TP, keys: [acct(myWsol)], data: Buffer.from([17]) }), m: { kind: "tokenSync" } };
    case 2: { const a = R.bit(0.7) ? myWsol : ataOf(evil, WSOL), d = who(), o = who(); return { ix: new TransactionInstruction({ programId: TP, keys: [acct(a), acct(d), acct(o, true)], data: Buffer.from([9]) }), m: { kind: "tokenClose", acct: a, dst: d, owner: o } }; }
    case 3: { const d = R.bit() ? ataOf(evil, mintX) : ataOf(me, mintX); const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(5n, 1); return { ix: new TransactionInstruction({ programId: TP, keys: [acct(ataOf(me, mintX)), acct(d), acct(me, true)], data }), m: { kind: "tokenOther", dst: d } }; }
    case 4: { const o = who(); return { ix: new TransactionInstruction({ programId: ATA, keys: [acct(me, true), acct(ataOf(o, mintX)), acct(o), acct(mintX), acct(SystemProgram.programId), acct(TP)], data: Buffer.from([1]) }), m: { kind: "ataCreate", payer: me, owner: o } }; }
    case 5: return { ix: new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from("morph") }), m: { kind: "memo" } };
    case 6: { // claim_fee2: user token accounts at 5 and 6, signer at 2, pool at 0
      const ux = R.bit(0.7) ? ataOf(me, mintX) : ataOf(evil, mintX), uy = R.bit(0.7) ? myWsol : ataOf(evil, WSOL), s = who();
      const keys = [POOL, Keypair.generate().publicKey, s, Keypair.generate().publicKey, Keypair.generate().publicKey, ux, uy, mintX, WSOL, TP, TP, MEMO, Keypair.generate().publicKey, DLMM].map((p, i) => acct(p, i === 2));
      return { ix: new TransactionInstruction({ programId: DLMM, keys, data: Buffer.concat([disc("70bf65ab1c907fbb"), Buffer.alloc(8)]) }), m: { kind: "dlmm", known: true, user: [ux, uy], signers: [s], rent: [] } };
    }
    case 7: { // close_position2: signer at 1, rent to 2
      const s = who(), r = who();
      const keys = [Keypair.generate().publicKey, s, r, Keypair.generate().publicKey, DLMM].map((p, i) => acct(p, i === 1));
      return { ix: new TransactionInstruction({ programId: DLMM, keys, data: disc("ae5a2373ba2893e2") }), m: { kind: "dlmm", known: true, user: [], signers: [s], rent: [r] } };
    }
    case 8: { // a Meteora swap: not in DLMM_ALLOWED
      const keys = [POOL, mintX].map((p) => acct(p));
      return { ix: new TransactionInstruction({ programId: DLMM, keys, data: disc("f8c69e91e17587c8") }), m: { kind: "dlmm", known: false, user: [], signers: [], rent: [] } };
    }
    default: return { ix: new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [acct(evil)], data: Buffer.from([1]) }), m: { kind: "other", dst: [evil] } };
  }
}
const eq = (a, b) => a.toBase58() === b.toBase58();
const Allowed = (mine, m) => {
  switch (m.kind) {
    case "budget": case "memo": case "tokenSync": return true;
    case "sysTransfer": return eq(m.src, me) && eq(m.dst, myWsol);
    case "tokenClose": return eq(m.owner, me) && eq(m.dst, me) && mine(m.acct);
    case "tokenOther": return false;
    case "ataCreate": return eq(m.payer, me) && eq(m.owner, me);
    case "dlmm": return m.known && m.user.every(mine) && m.signers.every((s) => eq(s, me)) && m.rent.every((r) => eq(r, me));
    default: return false;
  }
};
const moneyTo = (m) => ({ sysTransfer: [m.dst], tokenClose: [m.dst], tokenOther: [m.dst], ataCreate: [m.owner], dlmm: [...(m.user || []), ...(m.rent || [])], other: m.dst || [] })[m.kind] || [];

test("keeper guard: checkTx agrees with the Lean TxOk, and what it passes only pays the wallet's own accounts", () => {
  const R = rng(23);
  let pass = 0, n = 0;
  for (let i = 0; i < 400; i++) {
    const parts = Array.from({ length: R.int(1, 4) }, () => genIx(R));
    const t = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), ...parts.map((p) => p.ix));
    t.feePayer = me; t.recentBlockhash = Keypair.generate().publicKey.toBase58();
    // `mine` exactly as checkTx builds it: the wallet and its associated token accounts for every account mentioned
    const keys = new Set(); for (const ix of t.instructions) for (const k of ix.keys) keys.add(k.pubkey.toBase58());
    const mineSet = new Set([me.toBase58()]);
    for (const k of keys) { mineSet.add(treasuryAta(me.toBase58(), k, PROGRAMS.TOKEN)); mineSet.add(treasuryAta(me.toBase58(), k, PROGRAMS.TOKEN22)); }
    const mine = (p) => mineSet.has(p.toBase58());
    const js = checkTx(t, { me, pools: [POOL.toBase58()] }) === null;
    const lean = parts.every((p) => Allowed(mine, p.m));
    assert.equal(js, lean, `case ${i}: ${parts.map((p) => p.m.kind).join(", ")} -> ${checkTx(t, { me, pools: [POOL.toBase58()] })}`);
    // the theorem's `mine`: the wallet's own accounts, its wrapped-SOL account included (hypothesis hw). checkTx builds
    // its set from the accounts the transaction mentions, so its set is the same or smaller: it only refuses more.
    const own = (p) => mine(p) || eq(p, myWsol);
    if (js) for (const p of parts) for (const d of moneyTo(p.m)) assert.ok(own(d), "keeper_money_stays_own");
    n++; if (js) pass++;
  }
  assert.ok(pass > 20 && pass < n - 20, `a real mix of cases (${pass}/${n} passed)`);
});

// ---------------------------------------------------------------- 2c. hosted keeper policy (Proofs/Guards.lean PolicyAllows)

test("hosted policy: the Turnkey condition still has exactly the money rules the Lean model states", () => {
  const k = () => Keypair.generate().publicKey.toBase58();
  const a = addresses({ keeper: k(), owner: k(), pool: k(), mintX: k(), mintY: SOL_MINT });
  const c = condition(a), q = (s) => `'${s}'`;
  const has = (rule) => assert.ok(c.includes(`(${rule})`), `policy rule missing or changed: ${rule}`);
  // solTransfer: from the keeper, to its wrapped-SOL account or the owner
  has(`solana.tx.transfers.all(t, t.from == ${q(a.keeper)} && (t.to == ${q(a.keeperWsol)} || t.to == ${q(a.owner)}))`);
  // coinTransfer: from the keeper, to the owner's coin account
  has(`solana.tx.spl_transfers.all(s, s.owner == ${q(a.keeper)} && s.to == ${q(a.ownerCoin)})`);
  // tokenClose: lamports back to the keeper
  assert.ok(c.includes(`.all(i, i.accounts[1].account_key == ${q(a.keeper)})`), "close-account rule");
  // ataCreate: only for the keeper or the owner
  assert.ok(c.includes(`i.accounts[2].account_key in [${q(a.keeper)}, ${q(a.owner)}]`), "token-account rule");
  // dlmmTokens / dlmmClose / dlmmOpen
  assert.ok(c.includes(`named_accounts['sender'] == ${q(a.keeper)} && i.parsed_instruction_data.named_accounts['user_token_x'] == ${q(a.keeperX)} && i.parsed_instruction_data.named_accounts['user_token_y'] == ${q(a.keeperY)}`), "pool token rule");
  assert.ok(c.includes(`named_accounts['rent_receiver'] == ${q(a.keeper)}`), "close position rule");
  assert.ok(c.includes(`named_accounts['owner'] == ${q(a.keeper)} && i.parsed_instruction_data.named_accounts['payer'] == ${q(a.keeper)}`), "open position rule");
  // every System Program instruction is one of the checked transfers; every other token instruction is a checked transfer
  assert.ok(c.includes(".count() == solana.tx.transfers.count()") && c.includes(".count() == solana.tx.spl_transfers.count()"), "no unchecked transfers");
});

// ---------------------------------------------------------------- 3. shape math (Proofs/Shape.lean)

const key = (n) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + n * 31 + 1) % 256)).publicKey;
const SOLK = new PublicKey(SOL_MINT);
function mockPool({ activeId, price, positions }) {
  const pair = key(1), coin = key(2);
  const raw = (ix) => new TransactionInstruction({ programId: DLMM, data: Buffer.from(JSON.stringify(ix)), keys: [{ pubkey: pair, isSigner: false, isWritable: true }] });
  return {
    pubkey: pair, program: { programId: DLMM },
    tokenX: { publicKey: coin, mint: { decimals: 6 } }, tokenY: { publicKey: SOLK, mint: { decimals: 9 } },
    lbPair: { reserveX: key(3), reserveY: key(4), binStep: 100, vParameters: { volatilityAccumulator: 0 }, parameters: { maxVolatilityAccumulator: 0 } },
    async refetchStates() {},
    async getPositionsByUserAndLbPair() { return { activeBin: { binId: activeId, pricePerToken: price }, userPositions: positions }; },
    async removeLiquidity({ position }) { return [new Transaction().add(raw({ w: position.toBase58() }))]; },
    async closePosition({ position }) { return new Transaction().add(raw({ c: position.publicKey.toBase58() })); },
    async getBinArrayForSwap() { return []; },
    swapQuote() { throw new Error("no swaps here"); },
    async initializePositionAndAddLiquidityByStrategy({ positionPubKey, totalXAmount, totalYAmount, strategy }) {
      return new Transaction().add(raw({ o: positionPubKey.toBase58(), x: totalXAmount.toString(), y: totalYAmount.toString(), lo: strategy.minBinId, hi: strategy.maxBinId }));
    },
  };
}
const mockConn = {
  async getRecentPrioritizationFees() { return []; },
  async getLatestBlockhash() { return { blockhash: key(99).toBase58(), lastValidBlockHeight: 99 }; },
  async simulateTransaction() { return { value: { err: null, unitsConsumed: 120_000 } }; },
  async getTokenAccountBalance() { return { value: { uiAmount: 1_000_000 } }; },
};

test("shape: buildRebalance never spends more than the deposit and never puts a side across the price (Lean coin/sol_within_deposit, *_never_*_price)", async () => {
  const R = rng(31);
  let opened = 0;
  for (let i = 0; i < 120; i++) {
    const activeId = 1000, centre = activeId + R.int(-6, 6);
    const legs = [];
    let at = -R.int(20, 60);
    for (let j = R.int(1, 5); j > 0; j--) {
      const w = R.int(1, 25), from = at, to = at + w - 1; at = to + 1 + R.int(0, 3);
      legs.push({ fromOffset: from, toOffset: to, xValueShare: R.bit(0.8) ? R.int(0, 10) / 10 : 0, yValueShare: R.bit(0.8) ? R.int(0, 10) / 10 : 0 });
    }
    if (!legs.some((l) => l.xValueShare + l.yValueShare > 0)) legs[0].yValueShare = 0.5;
    const rawX = BigInt(R.int(0, 5_000_000_000)), rawY = BigInt(R.int(0, 5_000_000_000)), feeX = BigInt(R.int(0, 9_000_000)), feeY = BigInt(R.int(0, 9_000_000));
    const positions = [{ publicKey: key(10), positionData: { lowerBinId: 960, upperBinId: 1019, totalXAmount: rawX.toString(), totalYAmount: rawY.toString(), feeX: feeX.toString(), feeY: feeY.toString() } }];
    const feeKeep = R.pick([0, 0.3, 0.5, 1]), holdBack = R.pick([0, 0.1, 0.5]);
    const r = await buildRebalance({ conn: mockConn, dlmm: mockPool({ activeId, price: "0.001", positions }), owner: key(5), legs, noScale: true, slippagePct: 1, centerBinId: centre, feeKeep, holdBack, positionKeys: Array.from({ length: 8 }, (_, k) => key(40 + k)) });
    // what the reopen may use: the withdrawn amounts plus the fees not kept (raw units)
    const X = Number(rawX) + Number(feeX) * (1 - feeKeep), Y = Number(rawY) + Number(feeY) * (1 - feeKeep);
    let inX = 0, inY = 0;
    for (const o of r.opened) {
      if (o.toBinId < activeId) assert.equal(o.amountX, 0, "coin_never_below_price");
      if (o.fromBinId > activeId) assert.equal(o.amountY, 0, "sol_never_above_price");
      inX += Math.floor(o.amountX * 1e6); inY += Math.floor(o.amountY * 1e9);
      opened++;
    }
    assert.ok(inX <= X + 1e-6 * X, `coin_within_deposit: ${inX} > ${X}`);
    assert.ok(inY <= Y + 1e-6 * Y, `sol_within_deposit: ${inY} > ${Y}`);
  }
  assert.ok(opened > 100, `positions were opened (${opened})`);
});

test("shape: the Bond's shapeRanges match the Lean bondSolHi / bondCoinLo and keep both sides off the active bin", () => {
  const bondSolHi = (active, gap) => active - gap - 1, bondCoinLo = (active, gap) => active + gap + 1;
  const R = rng(37);
  for (let i = 0; i < 2000; i++) {
    const active = R.int(-443636, 443636), step = R.pick([1, 2, 5, 10, 20, 25, 50, 80, 100, 200, 400]), depth = R.int(1, 60);
    const r = shapeRanges(active, step, depth);
    assert.equal(r.y.hi, bondSolHi(active, SHAPE_GAP));
    assert.equal(r.x.lo, bondCoinLo(active, SHAPE_GAP));
    assert.ok(r.y.lo <= r.y.hi && r.y.hi < active && active < r.x.lo && r.x.lo <= r.x.hi, "bond_shape_strict_sides");
  }
});

// ---------------------------------------------------------------- 4. the Bond program (Proofs/Bond.lean, Proofs/Shape.lean CheckSide)

test("bond: the program's lock rules still read the way the Lean model states them", () => {
  const rs = src("bond/programs/morph-bond/src/lib.rs");
  const flat = rs.replace(/\s+/g, " ");
  assert.ok(flat.includes("pub const DAY: i64 = 86_400;"), "DAY");
  assert.equal(MIN_LOCK_DAYS, 1); assert.equal(MAX_LOCK_DAYS, 3650);
  assert.ok(flat.includes("pub const MIN_LOCK_DAYS: u16 = 1;") && flat.includes("pub const MAX_LOCK_DAYS: u16 = 3_650;"), "lock days range");
  // extend_lock: 1..=3650 days from now, and only later
  const ext = flat.slice(flat.indexOf("pub fn extend_lock"), flat.indexOf("pub fn seal"));
  assert.ok(ext.includes("(MIN_LOCK_DAYS..=MAX_LOCK_DAYS).contains(&lock_days)"), "extend: days range");
  assert.ok(ext.includes("let new_unlock = now .checked_add(DAY * lock_days as i64)"), "extend: now + DAY x days");
  assert.ok(ext.includes("require!(new_unlock > bond.unlock_at, BondError::CannotShorten);"), "extend: strictly later");
  assert.ok(ext.includes("bond.unlock_at = new_unlock;"), "extend: sets the unlock");
  // unlock_at is written only by create_bond and extend_lock
  assert.equal((flat.match(/\.unlock_at = /g) || []).length, 2, "unlock_at written in exactly two places");
  // remove_liquidity and withdraw: refused before unlock
  const locked = "require!(now >= ctx.accounts.bond.unlock_at, BondError::StillLocked);";
  for (const fn of ["pub fn remove_liquidity", "pub fn withdraw"]) {
    const body = flat.slice(flat.indexOf(fn), flat.indexOf(fn) + 400);
    assert.ok(body.includes(locked), `${fn}: refused before unlock`);
  }
  // the only token transfers out with the bond's own signature are in withdraw (deposit is signed by the dev)
  assert.equal((flat.match(/transfer_checked\(/g) || []).length, 2, "transfer_checked: deposit and withdraw only");
  assert.ok(flat.slice(flat.indexOf("fn deposit"), flat.indexOf("fn deposit") + 600).includes("authority: dev.to_account_info()"), "deposit is signed by the dev");
  // remove_liquidity_by_range2 (liquidity out of a position) only in remove_liquidity
  assert.equal((flat.match(/dlmm::cpi::remove_liquidity_by_range2\(/g) || []).length, 1, "one remove path");
  // every instruction the program has is one the Lean model has a step for (create_bond sets the first unlock)
  const mod = flat.slice(flat.indexOf("pub mod morph_bond {"), flat.indexOf("// ---------------------------------------------------------------- helpers"));
  assert.deepEqual([...mod.matchAll(/pub fn (\w+)/g)].map((m) => m[1]).sort(),
    ["add_liquidity", "claim_fees", "close_position", "create_bond", "extend_lock", "open_position", "remove_liquidity", "seal", "withdraw"], "the model's list of instructions");
  const openFn = flat.slice(flat.indexOf("pub fn open_position"), flat.indexOf("pub fn add_liquidity"));
  assert.ok(openFn.includes("placing(&ctx.accounts.bond)?;"), "open_position: only while placing (not sealed)");
  assert.ok(flat.slice(flat.indexOf("pub fn add_liquidity"), flat.indexOf("pub fn remove_liquidity")).includes("placing(&ctx.accounts.bond)?;"), "add_liquidity: only while placing");
  const closeFn = flat.slice(flat.indexOf("pub fn close_position"), flat.indexOf("pub fn withdraw"));
  assert.ok(closeFn.includes("dlmm::cpi::close_position2(") && closeFn.includes("rent_receiver: a.dev.to_account_info()"), "close_position: an empty position, rent to the dev");
  assert.ok(flat.slice(flat.indexOf("pub fn seal"), flat.indexOf("pub fn open_position")).includes("require!(!bond.sealed, BondError::Sealed);"), "seal: once");
  // check_side: one side per add, coin strictly above, SOL strictly below
  const side = flat.slice(flat.indexOf("pub fn check_side"), flat.indexOf("pub fn check_side") + 600);
  assert.ok(side.includes("require!(s.min_bin_id <= s.max_bin_id, BondError::WrongSide);"));
  assert.ok(side.includes("(true, false) => require!(s.min_bin_id > active, BondError::WrongSide),"));
  assert.ok(side.includes("(false, true) => require!(s.max_bin_id < active, BondError::WrongSide),"));
  assert.ok(side.includes("_ => return err!(BondError::WrongSide),"));
});

// ---------------------------------------------------------------- 5. SOL-only wall (Proofs/SolWall.lean Offers)

test("SOL-only wall: offerPlan agrees with the Lean Offers / walletPart on generated ledgers", () => {
  const R = rng(41);
  let offers = 0, n = 0;
  for (let i = 0; i < 20000; i++) {
    const coin = R.bit(0.1) ? 0 : R.int(1, 1000), cost = R.bit(0.1) ? 0 : R.int(1, 1000);
    const hasSnap = R.bit(0.9), sc = R.int(0, 1000), sl = R.bit(0.8) ? R.int(sc, sc + 50) : R.int(0, sc), stale = R.bit(0.1);
    const snap = hasSnap ? { sol: R.int(0, 100), coin: sc, ledger: Math.min(sl, coin), ...(stale ? { stale: true } : {}) } : null;
    const num = R.bit(0.05) ? 0 : R.int(1, 50), den = R.int(1, 50), walletCoin = R.int(0, 1200), reoffer = R.bit(0.8);
    // wal: bought coin proven to be in the wallet (sometimes missing, as in a ledger saved before it was tracked)
    const wal = R.bit(0.2) ? undefined : R.int(0, 1100);
    const L = { coin, cost, snap, ...(wal !== undefined ? { wal } : {}) };
    const p = offerPlan(L, { price: num / den, reoffer, walletCoin });
    // the model's inputs, read the way initLedger / readSnap / isClean read them
    const poolPart = snap ? Math.min(snap.ledger, snap.coin) : 0;
    const clean = !!snap && !stale && poolPart >= snap.coin - (1e-6 + snap.coin * 1e-6);
    const notInPool = Math.max(0, coin - poolPart), walL = wal === undefined ? notInPool : Math.min(wal, notInPool);
    const walletPart = Math.min(Math.min(notInPool, walL), walletCoin);
    const Offers = reoffer && coin > 0 && cost > 0 && clean && num > 0 && cost * den <= num * coin && (walletPart > 0 || poolPart > 0);
    assert.equal(p.offer, Offers, `case ${i}: ${JSON.stringify({ L, num, den, walletCoin, reoffer, p })}`);
    assert.equal(p.poolCoin, poolPart);
    if (p.offer) {
      assert.equal(p.coin, walletPart, "the coin taken from the wallet is walletPart");
      assert.ok(p.coin <= walletCoin && p.coin <= notInPool && p.coin <= walL, "wallet_part_within_bought");
      if (poolPart <= coin) assert.ok(p.coin + poolPart <= coin, "offer_within_bought");
      assert.ok(num / den >= cost / coin, "offer_at_or_above_cost");
      offers++;
    }
    if (!reoffer) assert.equal(p.offer, false, "reoffer_off_holds");
    n++;
  }
  assert.ok(offers > 1000 && offers < n - 1000, `a real mix of cases (${offers}/${n} offered)`);
});

// ---------------------------------------------------------------- bookkeeping: the list on the site is the list in CI

const LEAN_DIR = new URL("../proofs/Proofs/", import.meta.url);
const HELPERS = new Set(["mul_mono", "div_add_div_le", "mul_div_self_le", "sumMap_div_le", "le_sumMap", "mem_single", "mem_pair", "step_unlock_mono"]);

test("proofs: every property is printed by CI, listed in the README and on the site; no sorry, no axioms", () => {
  const files = readdirSync(LEAN_DIR).filter((f) => f.endsWith(".lean"));
  const names = new Set();
  for (const f of files) {
    const body = readFileSync(new URL(f, LEAN_DIR), "utf8");
    // (the CI step greps for the same words, comments included)
    assert.ok(!/\bsorry\b|\badmit\b|\baxiom\b|native_decide/.test(body), `${f}: sorry, admit, axiom or native_decide`);
    assert.ok(!/^import Mathlib/m.test(body), `${f}: no Mathlib`);
    for (const m of body.matchAll(/^theorem (\w+)/gm)) if (!HELPERS.has(m[1])) names.add(m[1]);
  }
  const printed = [...src("proofs/Axioms.lean").matchAll(/^#print axioms Morph\.\w+\.(\w+)$/gm)].map((m) => m[1]);
  assert.deepEqual([...printed].sort(), [...names].sort(), "proofs/Axioms.lean prints every property, and only those");
  assert.ok(names.size >= 10, `at least 10 properties (${names.size})`);
  const readme = src("proofs/README.md");
  for (const n of names) assert.ok(readme.includes(`\`${n}\``), `README lists ${n}`);
  // the docs section goes live only once CI has built the proofs; from then on it must list every property, honestly
  const docs = src("site/docs.html");
  if (docs.includes('<h2 id="proofs">')) {
    const sec = docs.slice(docs.indexOf('<h2 id="proofs">'), docs.indexOf("<h2", docs.indexOf('<h2 id="proofs">') + 5));
    assert.ok(sec.length > 100, "docs have a Proofs section");
    assert.ok(docs.includes('<a href="#proofs">Proofs</a>'), "docs menu links it");
    assert.ok(/checked by CI on every push/.test(sec), "honest status line");
    assert.ok(!/verified secure|audited|guarantee/i.test(sec), "no claims beyond what is proved");
    const items = (sec.match(/<li>/g) || []).length;
    assert.equal(items, names.size, `the site lists every property (${items} vs ${names.size})`);
  } else assert.ok(!docs.includes('href="#proofs"'), "no menu link without the section");
  const wf = src(".github/workflows/proofs.yml");
  assert.ok(wf.includes("lake build") || wf.includes("leanprover/lean-action"), "CI builds the proofs");
  assert.ok(wf.includes("Axioms.lean"), "CI checks the axioms");
  // keep the gate honest: the toolchain is pinned to a release, not a nightly
  assert.match(src("proofs/lean-toolchain").trim(), /^leanprover\/lean4:v4\.\d+\.\d+$/);
});
