// MORPH Eats. The fixture is real program state and real transactions, saved from the compiled graduation program, Meteora's DLMM
// and Token-2022 in a local simulator: 1.659862 SOL of launchpad fees, and one buy + burn of half of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { gunzipSync } from "node:zlib";
import { Connection, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
const TREASURY = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX";
// (for the endpoint: an RPC that answers what `rpc` says)
let rpc = () => ({}); const srv = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { const j = JSON.parse(b); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(Array.isArray(j) ? j.map(rpc) : rpc(j))); }); }); await new Promise((ok) => srv.listen(0, ok)); srv.unref();
Object.assign(process.env, { MORPH_PAD_TEST_WALLETS: TREASURY, MORPH_EATS_OPEN: "", SOLANA_RPC_URL: `http://localhost:${srv.address().port}/?api-key=SECRET` });
registerHooks({ resolve: (s, c, next) => s === "@netlify/blobs" ? { url: "test:blobs", shortCircuit: true } : next(s, c), load: (u, c, next) => u === "test:blobs" ? { format: "module", shortCircuit: true, source: "export const getStore = () => globalThis.__store;" } : next(u, c) });
const X = await import("../netlify/lib/eats.mjs"), { TEST_KEY } = await import("../netlify/lib/morphtest.mjs"), { default: api } = await import("../netlify/functions/eats.mjs"), { stillGood } = await import("../netlify/lib/swapquote.mjs");
const F = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/eats.json.gz", import.meta.url)))), e = { ...X.EATS, ...F.e, since: 0 }, FEES = BigInt(F.fees), HALF = FEES / 2n, clone = structuredClone;
const blobs = (doc) => { const m = new Map(); let n = 0; const s = { m, async get(k) { return m.has(k) ? JSON.parse(m.get(k).v) : null; }, async getWithMetadata(k) { const x = m.get(k); return x ? { data: JSON.parse(x.v), etag: x.e } : null; }, async setJSON(k, v, o = {}) { const x = m.get(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.e !== o.onlyIfMatch)) return { modified: false }; m.set(k, { v: JSON.stringify(v), e: `e${++n}` }); return { modified: true }; } }; if (doc) m.set("ledger-2", { v: JSON.stringify(doc), e: "e0" }); return s; };
/** What the record holds. */
const docOf = (st) => { const x = [...st.m.values()][0]; return x ? JSON.parse(x.v) : null; };
const CLEAN = { v: 2, fees: "0", eats: [], to: null, walk: null, read: 0, pending: null };
/** A chain with these transactions (newest last) and the saved accounts. o.after: what the test run finds in the three accounts;
 *  without it, what this very transaction would do to them. */
function world(list, o = {}) {
  const acc = clone(F.accounts), all = list.map((x, i) => ({ status: "finalized", ...clone(x), slot: x.slot ?? x.json.slot + i })), calls = { sim: 0, get: 0, list: 0 }; let height = o.height ?? 100;
  const wire = (a) => (a ? { owner: a.owner, lamports: a.lamports, executable: false, rentEpoch: 0, data: [a.data, "base64"] } : null), ctx = (value) => ({ context: { slot: 5 }, value });
  const pays = (tx) => { const i = tx.instructions, d = i.find((x) => String(x.programId).startsWith("LBUZ")).data, t = i.find((x) => String(x.programId) === "11111111111111111111111111111111"); return { spent: d.readBigUInt64LE(8), wrap: t ? t.data.readBigUInt64LE(4) : 0n, sync: i.some((x) => x.data.length === 1 && x.data[0] === 17) }; };
  acc[e.treasury] ??= { owner: "11111111111111111111111111111111", lamports: 5e9, data: "" }; const RES = Number(Buffer.from(F.accounts[wsol].data, "base64").readBigUInt64LE(113));
  const bal = (k) => Buffer.from(acc[k].data, "base64").readBigUInt64LE(64), withBal = (k, v) => { const d = Buffer.from(acc[k].data, "base64"); d.writeBigUInt64LE(v, 64); return { ...acc[k], data: d.toString("base64") }; };
  const tokenAcc = (k, v) => { const base = acc[k]?.owner.startsWith("Token") ? acc[k] : F.accounts[k], d = Buffer.from(base.data, "base64"); d.writeBigUInt64LE(v, 64); return { ...base, data: d.toString("base64") }; };
  const RPC = {
    getAccountInfo: ([k]) => ctx(wire(acc[k])), getMultipleAccounts: ([ks]) => ctx(ks.map((k) => wire(acc[k]))), getLatestBlockhash: () => ctx({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: height + 150 }), getMinimumBalanceForRentExemption: () => RES, getSlot: () => 1e6, getBlockHeight: () => height, getEpochInfo: () => ({ epoch: 1, slotIndex: 0, slotsInEpoch: 1, absoluteSlot: 1e6, blockHeight: height }), getRecentPrioritizationFees: () => [], getProgramAccounts: () => [],
    getSignaturesForAddress: ([a, p]) => { calls.list++; if (o.behind && p?.minContextSlot) throw new Error("Minimum context slot has not been reached"); let l = all.filter((t) => t.keys.includes(a)).reverse(); if (o.forgot && p?.before) { const at = all.findIndex((t) => t.sig === p.before); if (o.forgot(at)) return []; } if (p?.before) l = l.slice(l.findIndex((t) => t.sig === p.before) + 1); return l.slice(0, p?.limit ?? 1000).map((t) => ({ signature: t.sig, slot: t.slot, err: t.json.meta?.err ?? null, memo: t.memo, blockTime: t.json.blockTime, confirmationStatus: t.status })); },
    getTransaction: ([s, c]) => { calls.get++; const t = all.find((x) => x.sig === s); if (t?.garbled) return { nonsense: true };
      if (t?.busy > 0 && c?.maxSupportedTransactionVersion !== 255) { t.busy--; throw new Error("Node is busy"); }
      if (typeof t?.json.version === "number" && t.json.version > (c?.maxSupportedTransactionVersion ?? -1)) throw new Error(`Transaction version (${t.json.version}) is not supported by the requesting client. Please try the request again with the following configuration parameter: "maxSupportedTransactionVersion": ${t.json.version}`); // (as an RPC says it)
      return t && !t.lost ? { ...t.json, slot: t.slot } : null; },
    simulateTransaction: ([b64, c]) => { calls.sim++; const ks = c?.accounts?.addresses; if (!ks) return ctx({ err: null, logs: [], unitsConsumed: 50_000 }); const p = pays(Transaction.from(VersionedTransaction.deserialize(Buffer.from(b64, "base64")).message.serialize ? Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from(VersionedTransaction.deserialize(Buffer.from(b64, "base64")).message.serialize())]) : [])), a = acc[ks[1]], real = a?.owner.startsWith("Token"), was = BigInt(Math.max(0, (a?.lamports ?? 0) - RES)), d = { ...p, extra: 1n, fee: 5000, ...o.after };
      const end = (p.sync ? was : real ? bal(ks[1]) : 0n) + p.wrap - d.spent; return ctx({ err: d.err ?? null, logs: [], accounts: [{ ...wire(acc[ks[0]]), lamports: acc[ks[0]].lamports - d.fee - Number(p.wrap) - (real ? 0 : Math.max(0, RES - (a?.lamports ?? 0))) }, wire(tokenAcc(ks[1], end)), wire(withBal(ks[2], bal(ks[2]) + d.extra))] }); },
  };
  const one = (x) => { try { return RPC[x.method] ? { jsonrpc: "2.0", id: x.id, result: RPC[x.method](x.params) } : { jsonrpc: "2.0", id: x.id, error: { code: 1, message: `no ${x.method}` } }; } catch (y) { return { jsonrpc: "2.0", id: x.id, error: { code: 2, message: y.message } }; } };
  const conn = new Connection("http://saved.test", { commitment: "confirmed", fetch: async (_, r) => { const j = JSON.parse(r.body); return new Response(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j))); } });
  return { conn, all, acc, calls, bal, setBal: (k, v) => { acc[k] = { ...withBal(k, v), lamports: Number(v) + RES }; }, own: (v) => { acc[e.treasury].lamports = v; }, drop: (k) => { delete acc[k]; }, squat: (k, v) => { acc[k] = { owner: "11111111111111111111111111111111", lamports: v, data: "" }; }, gift: (k, v) => { acc[k].lamports += v; }, opts: o, tick: (h) => { height = h; } };
}
const wsol = String((await import("@solana/spl-token")).getAssociatedTokenAddressSync(new PublicKey("So11111111111111111111111111111111111111112"), new PublicKey(e.treasury), true));
const past = [...F.feeTxs, F.deposit], read = async (w, sig = F.eatTx.sig) => X.readEat(sig, await w.conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }), e);

test("the promise's two numbers sit in one place: half of the fees, all of it burned", () => {
  assert.equal(X.EATS.cutBps, 5000); assert.equal(X.EATS.burnBps, 10000); assert.equal(X.EATS.treasury, JSON.parse(readFileSync(new URL("../bond/grad-mainnet.json", import.meta.url))).treasury);
  const src = readFileSync(new URL("../netlify/lib/eats.mjs", import.meta.url), "utf8"); assert.equal(src.split("cutBps: ").length, 2); assert.equal(src.split("burnBps: ").length, 2);
});
test("fees come from the graduation program's own payments, to the lamport; wrapped SOL from anywhere else isn't a fee", async () => {
  const w = world(past), st = blobs(), s = await X.sync(w.conn, st, e); assert.ok(s.complete); assert.equal(s.doc.fees, F.fees); assert.equal(X.budget(s.doc, e), HALF); assert.equal(w.bal(wsol), FEES + 3_000_000_000n, "3 SOL more in the account, and still only the fees count");
  // read once, never twice; and only what is final is written down
  w.calls.get = 0; assert.equal((await X.sync(w.conn, st, e)).doc.fees, F.fees); assert.equal(w.calls.get, 0);
  const x = world(F.feeTxs); x.all[F.feeTxs.length - 1].status = "confirmed"; const st2 = blobs(), a = await X.sync(x.conn, st2, e); assert.ok(a.complete && BigInt(a.doc.fees) < FEES, "a fee that could still be undone can't be spent"); x.all[F.feeTxs.length - 1].status = "finalized"; assert.equal((await X.sync(x.conn, st2, e)).doc.fees, F.fees);
  // a failed one counts nothing; one Solana can't return stops everything
  const y = world(past); y.all[0].json.meta.err = { InstructionError: [0, "Custom"] }; assert.ok(BigInt((await X.sync(y.conn, blobs(), e)).doc.fees) < FEES); const z = world(past); z.all[0].lost = true; await assert.rejects(X.sync(z.conn, blobs(), e), /every transaction/);
});
test("a coin of our own: the creator's half isn't counted as Morph's", () => {
  const split = F.feeTxs.find((x) => x.json.transaction.message.instructions.some((i) => i.accounts.length === 7 && Buffer.from(bs58.decode(i.data)).length === 8)); assert.ok(split);
  const t = clone(split.json), msg = t.transaction.message, i = msg.instructions.findIndex((x) => x.accounts.length === 7), ix = msg.instructions[i], mine = ix.accounts[5], creator = ix.accounts[4], keys = split.keys;
  const as = (j) => ({ meta: { err: null, innerInstructions: j.meta.innerInstructions, loadedAddresses: undefined }, transaction: { message: { header: msg.header, compiledInstructions: j.transaction.message.instructions.map((x) => ({ programIdIndex: x.programIdIndex, accountKeyIndexes: x.accounts, data: bs58.decode(x.data) })), getAccountKeys: () => ({ keySegments: () => [keys] }) } } });
  const usual = X.feesIn(as(t), e); assert.ok(usual > 0n); ix.accounts[4] = mine; for (const x of t.meta.innerInstructions.find((y) => y.index === i).instructions) x.accounts = x.accounts.map((a) => (a === creator ? mine : a)); assert.equal(X.feesIn(as(t), e), usual, "both halves land in one account, one counts");
});
test("never more than the cut that's left, whatever else is in the wallet", async () => {
  const w = world(past); await assert.rejects(X.planEat(w.conn, blobs(), { lamports: HALF + 1n }, e), /Only 0\.82993. SOL of launchpad fees may be spent/); await assert.rejects(X.planEat(w.conn, blobs(), { lamports: HALF + 1n, build: true, minOutSeen: 1 }, e), /Nothing was built/);
  const q = await X.planEat(w.conn, blobs(), {}, e); assert.equal(q.lamports, String(HALF)); assert.equal(q.quote.inSol, Number(HALF) / 1e9); assert.ok(Math.abs(q.burn - F.quote.burn) < 1e-6);
  // after an eat, only the rest
  const x = world([...past, F.eatTx]), s = await X.sync(x.conn, blobs(), e); assert.equal(X.budget(s.doc, e), 0n); assert.match((await X.planEat(x.conn, blobs(), {}, e)).why, /nothing to eat/); await assert.rejects(X.planEat(x.conn, blobs(), { lamports: 1_000_000n }, e), /Only 0 SOL/);
});
test("the transaction: one swap, one burn of exactly the least it brings, one memo; it wraps, unwraps and sends nothing", async () => {
  const w = world(past), st = blobs(), b = await X.planEat(w.conn, st, { lamports: HALF, minOutSeen: F.quote.quote.minOutCoin, build: true }, e), t = Transaction.from(Buffer.from(b.tx, "base64")), P = t.instructions.map((i) => String(i.programId));
  assert.deepEqual(P.slice(2), ["LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"]); assert.equal(String(t.feePayer), e.treasury); assert.ok(t.signatures.every((s) => s.signature === null && String(s.publicKey) === e.treasury)); assert.ok(Buffer.from(b.tx, "base64").length <= 1232);
  const [swap, burn, memo] = t.instructions.slice(2), min = swap.data.readBigUInt64LE(16); assert.equal(swap.data.readBigUInt64LE(8), HALF); assert.equal(burn.data[0], 15); assert.equal(burn.data.readBigUInt64LE(1), min, "burned = the swap's own minimum"); assert.equal(String(burn.keys[1].pubkey), e.mint); assert.equal(memo.data.toString(), "MORPH Eats"); assert.ok(swap.keys.some((k) => String(k.pubkey) === wsol));
  // one at a time: until this one can't land any more, no second one
  await assert.rejects(X.planEat(w.conn, st, {}, e), /prepared a moment ago/); w.tick(280); await assert.rejects(X.planEat(w.conn, st, {}, e), /prepared a moment ago/); w.tick(281); assert.ok((await X.planEat(w.conn, st, {}, e)).quote);
});
test("the last buy landed but was never recorded (a closed tab): it's found before anything else is built", async () => {
  const w = world(past), st = blobs(); await X.planEat(w.conn, st, { lamports: HALF, minOutSeen: 1, build: true }, e); assert.ok(docOf(st).pending);
  const x = world([...past, F.eatTx]); x.all.at(-1).memo = null; // also when the RPC doesn't give memos
  assert.match((await X.planEat(x.conn, st, {}, e)).why, /nothing to eat/); const d = docOf(st); assert.equal(d.eats.length, 1); assert.equal(d.pending, null);
});
test("a test run that doesn't come out exactly right stops it", async () => {
  for (const after of [{ spent: HALF + 1n, extra: 1n, fee: 5000 }, { spent: 0n, extra: 1n, fee: 5000 }, { spent: HALF, extra: -1n, fee: 5000 }, { spent: HALF, extra: 1n, fee: 800_000_000 }, { spent: HALF, extra: 1n, fee: 5000, err: "x" }]) { const st = blobs(); await assert.rejects(X.planEat(world(past, { after }).conn, st, { lamports: HALF, minOutSeen: 1, build: true }, e), /Nothing was sent/); assert.equal(docOf(st).pending, null); }
  assert.throws(() => stillGood(99, 100), /price moved/); assert.doesNotThrow(() => stillGood(99.95, 100)); await assert.rejects(X.planEat(world(past).conn, blobs(), { lamports: HALF, minOutSeen: F.quote.quote.minOutCoin * 1.01, build: true }, e), /price moved/);
});
test("a record: read from chain, once; forged, failed and foreign transactions are refused", async () => {
  const w = world([...past, F.eatTx]), st = blobs(), r = await X.record(w.conn, blobs(CLEAN), F.eatTx.sig, e); assert.equal(r.added, true); assert.equal(r.eat.sol, String(HALF)); assert.ok(BigInt(r.eat.burned) > 0n && BigInt(r.eat.burned) <= BigInt(r.eat.bought));
  await X.record(w.conn, st, F.eatTx.sig, e); await X.record(w.conn, st, F.eatTx.sig, e); await Promise.all([1, 2, 3].map(() => X.record(w.conn, st, F.eatTx.sig, e))); assert.equal(docOf(st).eats.length, 1, "the same one again and again is one");
  await assert.rejects(X.record(w.conn, st, "1".repeat(88), e), /doesn't have that transaction/); await assert.rejects(X.record(w.conn, st, F.feeTxs[0].sig, e), /wasn't signed by the treasury|memo/); await assert.rejects(X.record(w.conn, st, F.deposit.sig, e), /wasn't signed by the treasury/);
  const forged = async (f) => { const y = world([...past, F.eatTx]), t = y.all.at(-1), msg = t.json.transaction.message, prog = (p) => msg.instructions.findIndex((i) => msg.accountKeys[i.programIdIndex].startsWith(p)); f(t.json, msg, prog); return (await read(y)).why; };
  const swapKeys = (msg, a, b) => { msg.accountKeys = msg.accountKeys.map((k) => (k === a ? b : k)); }, other = "7hQ2mVdX4bTgKc9RzYpWn3LsEa8JfUu6Dk5Bv1NtCqHx";
  assert.match(await forged((t) => { t.meta.err = { InstructionError: [2, "Custom"] }; }), /failed/);
  assert.match(await forged((_, msg) => swapKeys(msg, e.treasury, other)), /wasn't signed by the treasury/, "somebody else's buy and burn");
  assert.match(await forged((_, msg, p) => { msg.instructions[p("Memo")].data = bs58.encode(Buffer.from("MORPH Eats!")); }), /memo/); assert.match(await forged((_, msg) => swapKeys(msg, e.pool, other)), /main pool/); assert.match(await forged((_, msg, p) => { msg.instructions.splice(p("LBUZ"), 1); }), /main pool/);
  assert.match(await forged((_, msg) => swapKeys(msg, e.mint, other)), /burn|buy/); assert.match(await forged((_, msg, p) => { const i = p("Tokenz"); msg.instructions.splice(i, 1); }), /didn't burn/); assert.match(await forged((_, msg, p) => { const i = msg.instructions[p("Tokenz")], d = Buffer.from(bs58.decode(i.data)); d.writeBigUInt64LE(10n ** 15n, 1); i.data = bs58.encode(d); }), /more than it bought/);
  assert.match(await forged((_, msg) => swapKeys(msg, wsol, other)), /wrapped SOL/);
});
test("the record is lost: fees and eats are read back from chain, the same", async () => {
  const w = world([...past, F.eatTx]), a = blobs(), b = blobs(); await X.sync(w.conn, a, e); await X.sync(w.conn, b, e); assert.deepEqual(docOf(a), docOf(b)); const d = docOf(a); assert.equal(d.eats.length, 1); assert.equal(d.fees, F.fees);
  const c = blobs(); await X.record(w.conn, c, F.eatTx.sig, e); await X.sync(w.conn, c, e); assert.deepEqual([docOf(c).eats.length, docOf(c).fees], [1, F.fees], "recorded first, read later: once"); //
  for (const to of [{ sig: "x", slot: 5 }, { sig: "x", slot: d.to.slot - 0.5 }]) { const gone = blobs({ ...d, to }); await assert.rejects(X.planEat(w.conn, gone, {}, e), /back to where it was left/, "a gap in the history is an error, never counted twice"); }
});
// ---- the review of 2af09d6 (B1, B2, B3, the rebuild without memos), and wrapping
const dust = (n, slot) => ({ ...clone(F.deposit), sig: bs58.encode(Buffer.from(`${String(n).padStart(8, "0")}${"d".repeat(56)}`)), slot }), many = (n) => { const from = F.deposit.json.slot + 100; return Array.from({ length: n }, (_, i) => dust(i, from + Math.floor(i / 7))); };
const caught = async (w, st) => { let looks = 0, r; do { r = await X.sync(w.conn, st, e); looks++; } while (!r.complete && looks < 500); assert.ok(r.complete, "it ends"); return looks; };
const build = (w, st, o = {}) => X.planEat(w.conn, st, { lamports: HALF, minOutSeen: 1, build: true, ...o }, e);
test("B1: two tabs, one old buy: only one of them gets a new one", async () => {
  const w = world(past), st = blobs(); await build(w, st); w.tick(400); // the first one is over
  // tab A has read the record when tab B, which started later, finishes first
  let hold, waiting = new Promise((ok) => { hold = ok; }), first = true; const slow = { ...st, async setJSON(...a) { if (first) { first = false; await waiting; } return st.setJSON(...a); } };
  const A = build(w, slow).catch((x) => x); await new Promise((ok) => setTimeout(ok, 60)); const B = await build(w, st).catch((x) => x); hold(); const got = [await A, B];
  assert.equal(got.filter((x) => x.tx).length, 1, "two live buys for the same fees"); assert.match(got.find((x) => !x.tx).message, /Wait about a minute/); assert.ok(docOf(st).pending);
  // only looking doesn't wipe it either
  await assert.rejects(X.planEat(w.conn, st, {}, e), /could still go through/); assert.ok(docOf(st).pending);
});
test("B2: a buy that shows up late, after it was given up, is still found on the next look", async () => {
  const w = world(past), st = blobs(); await build(w, st); w.tick(400); assert.ok((await X.planEat(w.conn, st, {}, e)).quote); assert.equal(docOf(st).pending, null);
  const x = world([...past, F.eatTx]); x.tick(400); assert.match((await X.planEat(x.conn, st, {}, e)).why ?? "still offered", /nothing to eat/); assert.equal(docOf(st).eats.length, 1);
  // not final yet: the buy already counts
  const y = world([...past, F.eatTx]); y.all.at(-1).status = "confirmed"; const s2 = blobs(); await caught(y, s2); assert.equal(X.budget(docOf(s2), e), 0n); y.all.at(-1).status = "finalized"; await caught(y, s2); assert.equal(docOf(s2).eats.length, 1);
});
test("a pending buy: given up only when its blockhash is over and the history past it is read, from a node that is that far", async () => {
  const w = world(past), st = blobs(); await build(w, st); w.tick(280); await assert.rejects(build(w, st), /could still go through/); w.tick(281);
  w.opts.behind = true; await assert.rejects(build(w, st), /context slot/); assert.ok(docOf(st).pending, "a node that's behind settles nothing"); w.opts.behind = false;
  const far = world([...past, ...many(500)]); far.tick(400); const r = await X.sync(far.conn, st, e); assert.ok(!r.complete && r.doc.pending, "not while there is more to read"); await assert.rejects(build(far, st), /read first/); await caught(far, st); assert.equal(docOf(st).pending, null);
  // a different buy doesn't settle it
  const o = blobs({ ...CLEAN, pending: { sol: "5", burned: "5", last: 250 } }); await X.record(world([...past, F.eatTx]).conn, o, F.eatTx.sig, e); assert.ok(docOf(o).pending);
});
test("B3: a history of any length is caught up over several looks, each one kept; the button waits for all of it", async () => {
  const n = 21_000, w = world([...past, ...many(n), F.eatTx].map((x, i, l) => (i === l.length - 1 ? { ...x, slot: 90_000 } : x))), st = blobs();
  const one = await X.planEat(w.conn, st, {}, e); assert.equal(one.reading, true); assert.ok(one.read > 0); await assert.rejects(build(w, st), /read first/); const before = docOf(st).read;
  w.calls.get = 0; await X.sync(w.conn, st, e); assert.ok(docOf(st).read > before && w.calls.get <= 400, `${w.calls.get} at once`);
  const looks = await caught(w, st); assert.ok(looks > 50); assert.equal(docOf(st).fees, F.fees); assert.equal(docOf(st).eats.length, 1); assert.equal(docOf(st).read, past.length + n + 1, "each one read exactly once"); assert.equal(X.budget(docOf(st), e), 0n);
  w.calls.get = 0; assert.equal(await caught(w, st), 1); assert.equal(w.calls.get, 0);
});
test("new transactions while an old history is being read: none skipped, none counted twice", async () => {
  const st = blobs(), w = world([...F.feeTxs.slice(0, 2), ...many(900)]); await X.sync(w.conn, st, e); assert.ok(docOf(st).walk);
  const late = F.feeTxs.slice(2).map((x, i) => ({ ...clone(x), status: "finalized", slot: 50_000 + i })); w.all.push(...late, { ...clone(F.eatTx), status: "finalized", slot: 60_000 }); await caught(w, st); assert.equal(docOf(st).fees, F.fees); assert.equal(docOf(st).eats.length, 1);
});
test("the rebuild doesn't need the RPC's memos", async () => {
  const w = world([...past, F.eatTx]); for (const x of w.all) x.memo = null; const st = blobs(); await caught(w, st); assert.equal(docOf(st).eats.length, 1); assert.equal(X.budget(docOf(st), e), 0n); assert.match((await X.planEat(w.conn, st, {}, e)).why, /nothing to eat/);
  const z = world([...past, F.eatTx]); z.all.at(-1).lost = true; await assert.rejects(build(z, blobs()), /every transaction/, "one it can't read stops it");
});
test("one empty answer isn't the start of history: it has to be shown", async () => {
  const w = world([...past, ...many(900)]), st = blobs(); await X.sync(w.conn, st, e); assert.ok(docOf(st).walk); const read = docOf(st).read;
  w.opts.forgot = () => true; await assert.rejects(X.planEat(w.conn, st, {}, e), /wasn't complete/); assert.equal(docOf(st).to, null); assert.equal(docOf(st).read, read, "what was read is kept"); await assert.rejects(build(w, st), /wasn't complete/);
  // only the older half is forgotten: still no
  w.opts.forgot = (at) => at < 700; for (let i = 0; i < 6; i++) await X.sync(w.conn, st, e).catch(() => {}); assert.equal(docOf(st).to, null);
  w.opts.forgot = null; await caught(w, st); assert.equal(docOf(st).fees, F.fees); assert.equal(docOf(st).read, past.length + 900);
  const one = world([F.deposit]), s1 = blobs(); await caught(one, s1); assert.equal(docOf(s1).read, 1); const none = blobs(); await caught(world([]), none); assert.equal(X.budget(docOf(none), e), 0n);
});
test("the wrapped account was closed and somebody sent plain SOL to its address: treated as missing, and what lies there is used", async () => {
  const kinds = (b) => Transaction.from(Buffer.from(b.tx, "base64")).instructions.slice(2).map((i) => String(i.programId).slice(0, 5)), RENT = Number(Buffer.from(F.accounts[wsol].data, "base64").readBigUInt64LE(113));
  for (const lies of [500_000, 1_000_000, RENT + 40_000_000]) {
    const w = world(past); w.squat(wsol, lies); const q = await X.planEat(w.conn, blobs(), {}, e), over = BigInt(Math.max(0, lies - RENT)); assert.equal(q.wrapLamports, String(HALF - over)); assert.equal(q.rentSol, +(Math.max(0, RENT - lies) / 1e9).toFixed(6));
    assert.deepEqual(kinds(await build(w, blobs(), { wrapSeen: HALF })), ["AToke", "11111", "Token", "LBUZK", "Token", "MemoS"]);
  }
  const all = world(past); all.squat(wsol, RENT + Number(HALF)); const q = await X.planEat(all.conn, blobs(), {}, e); assert.equal(q.wrapLamports, "0"); assert.ok((await build(all, blobs())).tx); assert.equal((await X.planEat(world(past).conn, blobs(), {}, e)).rentSol, 0);
});
/** The same transaction as version 1 (SIMD-0385): every address inline, no lookup tables, the compute budget in transactionConfig. */
const CBP = "ComputeBudget111111111111111111111111111111";
const asV1 = (x) => {
  const y = clone(x), j = y.json, msg = j.transaction.message, at = []; msg.accountKeys = [...x.keys]; delete msg.addressTableLookups; delete j.meta.loadedAddresses;
  msg.instructions = msg.instructions.filter((ix, i) => { const keep = msg.accountKeys[ix.programIdIndex] !== CBP; if (keep) at.push(i); return keep; }); j.meta.innerInstructions = j.meta.innerInstructions.map((g) => ({ ...g, index: at.indexOf(g.index) }));
  msg.transactionConfig = { computeUnitLimit: 200000, heapSize: null, loadedAccountsDataSizeLimit: null, priorityFee: 5000 }; j.version = 1; return y;
};
test("version 1 transactions: a foreign one, one that pays in a fee and one of our buys are read like any other", async () => {
  const st = blobs(), w = world([...F.feeTxs.map(asV1), asV1(F.deposit), asV1(F.eatTx)]); assert.ok(w.all.every((x) => x.json.version === 1)); await caught(w, st);
  assert.equal(docOf(st).fees, F.fees); assert.equal(docOf(st).eats.length, 1); const old = blobs(); await caught(world([...past, F.eatTx]), old); assert.deepEqual(docOf(st), docOf(old), "the same record as from the older formats");
  const { eat } = await X.record(w.conn, blobs(CLEAN), F.eatTx.sig, e); assert.equal(eat.sol, String(HALF)); await assert.rejects(X.record(w.conn, blobs(CLEAN), F.deposit.sig, e), /wasn't signed by the treasury/);
  // only the foreign one: what the real wallet ran into
  const x = world([...F.feeTxs, asV1(F.deposit)]); assert.ok((await X.planEat(x.conn, blobs(), {}, e)).quote); assert.equal((await fetchRaw(x, F.deposit.sig)).message.version, 1);
});
const fetchRaw = async (w, sig) => (await w.conn.getTransaction(sig, { maxSupportedTransactionVersion: 1 })).transaction;
/** A transaction in a format from the future. f changes what the RPC says about it. */
const future = (x, f = () => {}) => { const y = asV1(x), n = y.keys.length; y.json.version = 7; y.json.meta.preBalances = Array(n).fill(5e9); y.json.meta.postBalances = Array(n).fill(5e9); y.json.transaction.message.instructions = []; f(y.json, (k) => y.keys.indexOf(k)); return y; };
test("a format nobody can decode yet: a stranger's doesn't lock the button, anything that could be ours does", async () => {
  const look = (x) => { const st = blobs(); return X.planEat(world([...F.feeTxs, x]).conn, st, {}, e).then((q) => ({ q, d: docOf(st) })); }, stop = /can't be read right now, so nothing can be bought/;
  // dust from a stranger: the treasury didn't sign, and nothing left it
  const { q, d } = await look(future(F.deposit, (j, at) => { j.meta.postBalances[at(wsol)] += 7; })); assert.ok(q.quote); assert.equal(d.fees, F.fees, "never counted as a fee"); assert.equal(d.read, F.feeTxs.length + 1);
  // a fee paid in that way is missed, not guessed: the budget is only smaller
  const st = blobs(); await caught(world([...F.feeTxs.slice(1), future(F.feeTxs[0])]), st); assert.ok(BigInt(docOf(st).fees) < FEES);
  // signed by the treasury (it could be a buy), or its SOL dropped, or something is missing from the answer: it blocks, and nothing is skipped
  const deny = [future(F.eatTx), future(F.deposit, (j, at) => { j.meta.postBalances[at(wsol)] -= 1; }), future(F.deposit, (j) => { delete j.meta.postBalances; }), future(F.deposit, (j) => { j.meta.preBalances.pop(); }), future(F.deposit, (j) => { delete j.transaction.message.header; }), future(F.deposit, (j) => { j.transaction.message.accountKeys = ["x"]; }), future(F.deposit, (j) => { j.meta = null; }), { ...clone(F.deposit), garbled: true }, { ...clone(F.eatTx), garbled: true }];
  for (const x of deny) { await assert.rejects(look(x), stop); const s1 = blobs(), w = world([...F.feeTxs, x]); await assert.rejects(build(w, s1), stop); assert.equal(docOf(s1), null, "nothing is written past it"); }
  // one of our own buys, wrapped from ordinary SOL: the wrapped balance alone would look untouched
  assert.equal(X.surelyForeign({ ...future(F.eatTx, (j, at) => { j.meta.postBalances[at(e.treasury)] -= Number(HALF); }).json }, e), false);
});
test("a fee whose first read fails is asked for again, never passed over as a stranger's", async () => {
  const busy = (x, n) => { const y = clone(x), k = y.keys.length; y.json.meta.preBalances = Array(k).fill(5e9); y.json.meta.postBalances = Array(k).fill(5e9); y.busy = n; return y; };
  for (const f of [(x) => x, asV1]) {
    const st = blobs(); await caught(world([busy(f(F.feeTxs[0]), 1), ...F.feeTxs.slice(1)]), st); assert.equal(docOf(st).fees, F.fees, "counted in full");
    const s2 = blobs(), w = world([busy(f(F.feeTxs[0]), 2), ...F.feeTxs.slice(1)]); await assert.rejects(X.planEat(w.conn, s2, {}, e), /can't be read right now/); assert.equal(docOf(s2), null, "nothing is written past it"); await caught(w, s2); assert.equal(docOf(s2).fees, F.fees, "and it's there the next time");
  }
});
test("wrapping: exactly the missing part, shown first, and nothing else new in the transaction", async () => {
  const steps = (b) => Transaction.from(Buffer.from(b.tx, "base64")).instructions, sys = (i) => String(i.programId) === "11111111111111111111111111111111", w = world(past); w.setBal(wsol, 300_000_000n); const miss = HALF - 300_000_000n;
  const q = await X.planEat(w.conn, blobs(), {}, e); assert.equal(q.lamports, String(HALF)); assert.equal(q.wrappedSol, 0.3); assert.equal(q.wrapLamports, String(miss)); assert.ok(Math.abs(q.ownSol - Number(miss) / 1e9) < 1e-6);
  const st = blobs(), b = await build(w, st, { wrapSeen: miss }), ix = steps(b), k = ix.findIndex(sys); assert.equal(ix.filter(sys).length, 1); assert.equal(ix[k].data.readUInt32LE(0), 2); assert.equal(ix[k].data.readBigUInt64LE(4), miss); assert.deepEqual(ix[k].keys.map((x) => String(x.pubkey)), [e.treasury, wsol]);
  assert.deepEqual([...ix[k + 1].data], [17]); assert.equal(String(ix[k + 1].keys[0].pubkey), wsol); assert.ok(String(ix[k + 2].programId).startsWith("LBUZ")); assert.ok(!ix.some((x) => x.data.length === 1 && x.data[0] === 9), "nothing is closed"); assert.ok(Buffer.from(b.tx, "base64").length <= 1232);
  // the ordinary part grew since he looked, or was never shown
  await assert.rejects(build(w, blobs(), { wrapSeen: miss - 1n }), /more than you saw/); await assert.rejects(build(w, blobs()), /more than you saw/);
  // plenty of ordinary SOL doesn't raise the budget, or allow a second one
  w.own(900e9); await assert.rejects(X.planEat(w.conn, blobs(), { lamports: HALF + 1n }, e), /Only/); await assert.rejects(build(w, st, { wrapSeen: 10n ** 12n }), /could still go through/); const x = world([...past, F.eatTx]); x.own(900e9); x.setBal(wsol, 0n); await assert.rejects(build(x, st, { wrapSeen: 10n ** 12n }), /Only 0 SOL/);
  // enough wrapped SOL: nothing is wrapped, no new step
  const y = world(past), p = steps(await build(y, blobs())); assert.ok(!p.some(sys) && !p.some((i) => i.data.length === 1 && i.data[0] === 17));
});
test("wrapping: some ordinary SOL is always left; an account that's gone is made again; SOL sent without a sync counts and can't block it", async () => {
  const w = world(past); w.setBal(wsol, 0n); w.own(550_000_000); const q = await X.planEat(w.conn, blobs(), {}, e); assert.equal(q.lamports, "500000000", "0.05 SOL stays"); await assert.rejects(X.planEat(w.conn, blobs(), { lamports: 500_000_001n }, e), /kept for fees/); w.own(40_000_000); assert.match((await X.planEat(w.conn, blobs(), {}, e)).why, /kept for fees/);
  const gone = world(past); gone.drop(wsol); const g = await X.planEat(gone.conn, blobs(), {}, e); assert.equal(g.wrapLamports, String(HALF)); const t = Transaction.from(Buffer.from((await build(gone, blobs(), { wrapSeen: HALF })).tx, "base64")).instructions.map((i) => String(i.programId).slice(0, 5)); assert.deepEqual(t.slice(2), ["AToke", "11111", "Token", "LBUZK", "Token", "MemoS"]);
  const sent = world(past); sent.setBal(wsol, 100_000_000n); sent.gift(wsol, 7); const s = await X.planEat(sent.conn, blobs(), {}, e); assert.equal(s.wrapLamports, String(HALF - 100_000_007n)); assert.ok((await build(sent, blobs(), { wrapSeen: BigInt(s.wrapLamports) })).tx);
  const all = world(past); all.setBal(wsol, 0n); all.gift(wsol, Number(HALF)); const a = Transaction.from(Buffer.from((await build(all, blobs())).tx, "base64")).instructions; assert.ok(a.some((i) => i.data.length === 1 && i.data[0] === 17) && !a.some((i) => String(i.programId) === "11111111111111111111111111111111"), "enough was sent: only the sync");
  for (const after of [{ fee: 4_000_000 }, { spent: HALF - 1n }]) { const o = world(past, { after }); o.setBal(wsol, 0n); await assert.rejects(build(o, blobs(), { wrapSeen: HALF }), /Nothing was sent/); }
});
test("the API: closed it isn't there; the owner's steps need his page and his wallet", async () => {
  const get = (q = "") => api(new Request(`https://x/api/eats${q}`)), send = async (b) => { const r = await api(new Request("https://x/api/eats", { method: "POST", body: JSON.stringify(b) })); return [r.status, (await r.json()).error]; };
  assert.equal((await get()).status, 404); assert.equal((await get("?t=x")).status, 404); assert.equal((await get("?t=")).status, 404);
  for (const t of [undefined, "", "x", `${TEST_KEY}0`]) assert.deepEqual(await send({ t, publicKey: TREASURY, action: "quote" }), [404, "Not found."]);
  assert.equal((await send({ t: TEST_KEY, publicKey: e.mint, action: "quote" }))[0], 403);

  for (const lamports of ["0", "-5", "1.5", "abc", "1e9", "9".repeat(30)]) assert.equal((await send({ t: TEST_KEY, publicKey: TREASURY, action: "quote", lamports }))[0], 400, lamports); assert.match((await send({ t: TEST_KEY, publicKey: TREASURY, action: "build", lamports: "5" }))[1], /numbers first/); assert.equal((await send({ t: TEST_KEY, publicKey: TREASURY, action: "record", sig: "<x>" }))[0], 400);
});
test("the page never shows an RPC's own words", async () => {
  const log = console.error, said = []; console.error = (...a) => said.push(a.join(" ")); globalThis.__store = blobs();
  try {
    rpc = (x) => (x.method === "getLatestBlockhash" ? { jsonrpc: "2.0", id: x.id, result: { context: { slot: 1 }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 } } } : { jsonrpc: "2.0", id: x.id, error: { code: -32015, message: "Transaction version (1) is not supported by the requesting client https://rpc.example/?api-key=SECRET" } });
    for (const action of ["quote", "record"]) { const r = await api(new Request("https://x/api/eats", { method: "POST", body: JSON.stringify({ t: TEST_KEY, publicKey: TREASURY, action, sig: F.eatTx.sig }) })), { error } = await r.json(); assert.ok(r.status >= 500); assert.match(error, /Try again in a minute\.$/); assert.ok(!/version|client|maxSupported|failed to get|SECRET|http/i.test(error), error); }
    const page = await (await api(new Request(`https://x/api/eats?t=${TEST_KEY}`))).json(); assert.match(page.error, /^Solana couldn't be read just now/); assert.ok(said.length && !said.join().includes("SECRET"), "the log has the cause, without the key");
  } finally { console.error = log; }
});
test("the server's other readers ask for version 1 too", async () => {
  for (const f of ["lib/backfill", "lib/creator", "functions/replay", "functions/send", "functions/jit", "functions/history"]) { const all = [...readFileSync(new URL(`../netlify/${f}.mjs`, import.meta.url), "utf8").matchAll(/maxSupportedTransactionVersion: (\d+)/g)].map((x) => x[1]); assert.ok(all.length && all.every((v) => v === "1"), f); }
  const { makeRpc } = await import("../netlify/lib/backfill.mjs"), asked = [], rpc = makeRpc("http://x", { fetchFn: async (_, o) => { const j = JSON.parse(o.body); asked.push(j[0].params[1].maxSupportedTransactionVersion); return new Response(JSON.stringify(j.map((x) => ({ id: x.id, result: asV1(F.deposit).json })))); } }); assert.equal((await rpc.transactions(["a"]))[0].version, 1); assert.deepEqual(asked, [1]);
});
test("the page: by hand, launchpad only, no word about profit", () => {
  const t = readFileSync(new URL("../site/eats.html", import.meta.url), "utf8") + readFileSync(new URL("../site/eats.ts", import.meta.url), "utf8");
  for (const x of ["Nothing eaten yet.", "Only the launchpad pays in today. Perps and credit aren't open.", "The owner approves each buy by hand.", "It usually brings up to about 1% more", "Morph's owner has liquidity in that pool too"]) assert.ok(t.includes(x), x); assert.ok(!/profit|moon|price (will|goes)|deflation|scarce|invest/i.test(t));
});
