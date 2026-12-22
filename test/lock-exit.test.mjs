// Getting out of a lock or bond: claim and unwind create the dev's token accounts first (the wrapped-SOL one is often
// closed), withdraw is refused while the pool still holds anything, and /api/lock says "unknown" when it can't check upgrades.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import * as B from "../netlify/lib/bond.mjs";
import * as L from "../netlify/lib/lock.mjs";
import { DLMM } from "../netlify/lib/dlmm.mjs";
import { unwindEach, unwindResult, userRejected } from "../site/wallet-core.mjs";

const key = () => Keypair.generate().publicKey, bn = (v) => ({ toString: () => String(v) });
const dev = key(), mint = key(), program = new PublicKey(L.LOCK_PROGRAMS["mainnet-beta"]), bitmap = key();
const devX = getAssociatedTokenAddressSync(mint, dev, true, B.TOKEN22_ID), devY = getAssociatedTokenAddressSync(NATIVE_MINT, dev, true, B.TOKEN_ID);
const pos = (x, y, feeX, feeY, lowerBinId = -34, upperBinId = 34) => ({ publicKey: key(), positionData: { totalXAmount: x, totalYAmount: y, feeX: bn(feeX), feeY: bn(feeY), lowerBinId, upperBinId } });
const pool = (userPositions) => ({
  lbPair: { reserveX: key(), reserveY: key(), activeId: 0, binStep: 100 }, binArrayBitmapExtension: { publicKey: bitmap },
  tokenX: { publicKey: mint, owner: B.TOKEN22_ID, mint: { decimals: 6 } }, tokenY: { publicKey: NATIVE_MINT, owner: B.TOKEN_ID, mint: { decimals: 9 } },
  refetchStates: async () => {}, getPositionsByUserAndLbPair: async () => ({ userPositions }),
});
const b = { address: key(), program, dev, lbPair: key(), mintX: mint, mintY: NATIVE_MINT, vaultX: key(), vaultY: key() };
const conn = { getLatestBlockhash: async () => ({ blockhash: key().toBase58(), lastValidBlockHeight: 1 }) };
const disc = (i) => i.data.subarray(0, 8).toString("hex"), D = (n) => B.ixDisc(n).toString("hex");
const steps = (t) => t.instructions.filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));

/** The first two steps create the dev's coin (Token-2022) and SOL (classic) accounts, only if missing, paid by `payer`. */
function createsAccounts(t, payer) {
  for (const [i, [account, m, tokenProgram]] of [[devX, mint, B.TOKEN22_ID], [devY, NATIVE_MINT, B.TOKEN_ID]].entries()) {
    const ix = steps(t)[i];
    assert.ok(ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
    assert.deepEqual([...ix.data], [1], "idempotent");
    assert.deepEqual(ix.keys.map((k) => k.pubkey.toBase58()), [payer, account, dev, m, SystemProgram.programId, tokenProgram].map((k) => k.toBase58()));
  }
  assert.ok(t.feePayer.equals(payer));
  assert.deepEqual([...new Set(t.instructions.flatMap((i) => i.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())))], [payer.toBase58()], "only the payer signs");
  assert.ok(t.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232, "fits in one transaction");
}

for (const [name, api] of [["bond", undefined], ["lock", L.LOCK_API]]) {
  test(`${name} unwind: every remove (accounts, remove, claim) before any close (69 bins, two bin arrays, bitmap extension)`, async () => {
    const ps = [pos("5", "0.5", 1, 2), pos("0", "0", 3, 4)], [p0, p1] = ps.map((p) => p.publicKey.toBase58());
    const r = await B.buildUnwind({ conn, dlmm: pool(ps), b, dev, devX, devY, api });
    assert.deepEqual(r.kinds, ["remove", "remove", "close", "close"]);
    assert.deepEqual(r.positions, [p0, p1, p0, p1]);
    r.txs.forEach((t, i) => assert.ok(t.instructions.some((x) => x.keys.some((k) => k.pubkey.toBase58() === r.positions[i]))));
    createsAccounts(r.txs[0], dev); createsAccounts(r.txs[1], dev);
    assert.deepEqual(steps(r.txs[0]).slice(2).map(disc), [D("remove_liquidity"), D("claim_fees")]);
    assert.deepEqual(steps(r.txs[1]).slice(2).map(disc), [D("claim_fees")]);
    for (const t of r.txs.slice(2)) assert.deepEqual(steps(t).map(disc), [D("close_position")]);
  });
  test(`${name} claim by anyone: the payer makes the dev's accounts, on every position`, async () => {
    const payer = key(), r = await B.buildClaim({ conn, dlmm: pool([pos("5", "5", 1, 2), pos("5", "0", 3, 4)]), b, payer, devX, devY, api });
    assert.equal(r.txs.length, 2);
    for (const t of r.txs) { createsAccounts(t, payer); assert.deepEqual(steps(t).slice(2).map(disc), [D("claim_fees")]); }
  });
}

// three positions through the real builder, then the page's own runner; `fail(kind, n)` says what goes wrong for position n
async function unwindWith(fail, provider = { publicKey: dev }) {
  const ps = [1, 2, 3].map(() => pos("5", "5", 1, 1)), ids = ps.map((p) => p.publicKey.toBase58()), done = [];
  const r = await B.buildUnwind({ conn, dlmm: pool(ps), b, dev, devX, devY, api: L.LOCK_API });
  const out = await unwindEach({ ...r, provider, owner: dev.toBase58(), sleep: async () => {}, run: async (t, i) => {
    const step = `${r.kinds[i]} ${ids.indexOf(r.positions[i])}`, e = fail(r.kinds[i], ids.indexOf(r.positions[i]));
    done.push(step); if (e) throw e;
  } });
  return { done, out, ids, text: unwindResult(out) };
}
test("a position that won't come out doesn't hold up the others, and isn't closed", async () => {
  const { done, out, ids, text } = await unwindWith((k, n) => k === "remove" && n === 0 && new Error("failed on-chain: 6030"));
  assert.deepEqual(done, ["remove 0", "remove 1", "remove 2", "close 1", "close 2"]);
  assert.deepEqual([out.stuck, out.unclosed, out.stopped], [[ids[0]], [], ""]);
  assert.equal(text[1], "err"); assert.match(text[0], /^1 position couldn't be pulled out of the pool \(failed on-chain: 6030\).*again to carry on/);
});
test("a position that won't close is only a warning: everything is in the vault", async () => {
  const { done, out, ids, text } = await unwindWith((k, n) => k === "close" && n === 0 && new Error("NonEmptyPosition"));
  assert.deepEqual(done, ["remove 0", "remove 1", "remove 2", "close 0", "close 1", "close 2"]);
  assert.deepEqual([out.stuck, out.unclosed], [[], [ids[0]]]);
  assert.equal(text[1], "info"); assert.match(text[0], /^Everything is back in the vault\. 1 position left empty but not closed/);
});
test("a no in the wallet, a lost wallet or another account stops everything", async () => {
  for (const e of [{ code: 4001, message: "x" }, { code: 4100, message: "x" }, new Error("User rejected the request.")]) {
    const { done, out, text } = await unwindWith((k, n) => k === "remove" && n === 1 && e);
    assert.deepEqual(done, ["remove 0", "remove 1"]); assert.ok(out.stopped); assert.match(text[0], /^Stopped: /);
  }
  for (const next of [key(), null]) {
    const provider = { publicKey: dev };
    const { done, out } = await unwindWith((k, n) => { if (n === 1) provider.publicKey = next; }, provider);
    assert.deepEqual(done, ["remove 0", "remove 1"]); assert.match(out.stopped, /another account/);
  }
  assert.deepEqual((await unwindWith(() => null)).text, ["Everything is back in the vault.", "info"]);
});
test("only a 4001 counts as declined (the remembered address is dropped); a timeout or any other error doesn't", () => {
  assert.equal(userRejected({ code: 4001 }), true);
  for (const e of [new Error("not confirmed after 90 seconds: abc"), new Error("User rejected the request."), { code: -32603 }, undefined]) assert.equal(userRejected(e), false);
});

test("withdraw and read through /api/lock and /api/bond", async (t) => {
  process.env.SOLANA_RPC_URL = "http://127.0.0.1:1"; // nothing is reached: every call below is mocked
  const now = BigInt(Math.floor(Date.now() / 1000)), vaults = [key(), key()], lb = key();
  const u64 = (v) => { const x = Buffer.alloc(8); x.writeBigInt64LE(v); return x; };
  const lockData = Buffer.concat([L.LOCK_ACCOUNT_DISC, ...[dev, PublicKey.default, lb, mint, NATIVE_MINT, ...vaults].map((k) => k.toBuffer()), u64(1n), u64(now - 90_000n), u64(now - 10n), Buffer.from([1]), Buffer.alloc(L.LOCK_ACCOUNT_SIZE - 257)]);
  const bondData = Buffer.concat([B.BOND_ACCOUNT_DISC, ...[dev, lb, mint, NATIVE_MINT, ...vaults].map((k) => k.toBuffer()), u64(1n), Buffer.from([1, 0]), u64(now - 90_000n), u64(now - 10n), Buffer.from([1]), Buffer.alloc(B.BOND_ACCOUNT_SIZE - 227)]);
  const lock = key(), bond = key(), programData = key();
  let positions = [], authority = 0, poolDown = false;
  const P = Connection.prototype;
  t.mock.method(P, "getLatestBlockhash", conn.getLatestBlockhash);
  t.mock.method(P, "getTokenAccountBalance", async () => ({ value: { amount: "7", uiAmount: 7 } }));
  t.mock.method(P, "getAccountInfo", async (k) => {
    if (k.equals(lock)) return { owner: program, data: lockData };
    if (k.equals(bond)) return { owner: new PublicKey(B.BOND_PROGRAMS["mainnet-beta"]), data: bondData };
    if (authority === null) throw new Error("rpc down");
    return { data: k.equals(program) ? Buffer.concat([Buffer.alloc(4), programData.toBuffer()]) : Buffer.concat([Buffer.alloc(12), Buffer.from([authority])]) };
  });
  t.mock.method(P, "getMultipleAccountsInfo", async (ks) => ks.map((k) => ({ owner: k.equals(mint) ? B.TOKEN22_ID : B.TOKEN_ID })));
  const create = t.mock.method(DLMM, "create", async () => {
    if (poolDown === "pool") throw new Error("rpc down");
    return { ...pool(positions), ...(poolDown ? { getPositionsByUserAndLbPair: async () => { throw new Error("rpc down"); } } : {}) };
  });
  const call = async (fn, body) => { const r = await fn(new Request("http://x/", { method: "POST", body: JSON.stringify(body) })); return { status: r.status, ...(await r.json()) }; };
  for (const [name, id] of [["lock", lock], ["bond", bond]]) {
    const fn = (await import(`../netlify/functions/${name}.mjs`)).default, withdraw = { action: "withdraw", [name]: id.toBase58(), dev: dev.toBase58() };
    for (const left of [pos("5", "0", 0, 0), pos("0", "0.4", 0, 0), pos("0", "0", 0, 1)]) {
      positions = [left, pos("0", "0", 0, 0)];
      const r = await call(fn, withdraw);
      assert.equal(r.status, 400); assert.equal(r.tx, undefined);
      assert.match(r.error, /^Nothing was withdrawn: 1 position still has liquidity or fees in the pool\. Press "Pull everything into the vault" first/);
    }
    positions = [pos("0", "0", 0, 0)]; // emptied but not closed yet: nothing is left behind, so it may go
    const r = await call(fn, withdraw);
    assert.equal(r.status, 200, r.error);
    const ixs = steps(Transaction.from(Buffer.from(r.tx, "base64")));
    assert.equal(disc(ixs[2]), D("withdraw"));
    assert.deepEqual([ixs[3].data[0], ixs[3].keys[0].pubkey.toBase58(), ixs[3].keys[1].pubkey.toBase58()], [9, devY.toBase58(), dev.toBase58()], "wrapped SOL closed to the dev: plain SOL");
    assert.equal(ixs.length, 4);
    // vaultOnly: the same transaction with liquidity still in the pool, and with the pool or its positions unreadable
    positions = [pos("5", "5", 1, 1)];
    for (poolDown of [false, "positions", "pool"]) {
      const before = create.mock.callCount(), v = await call(fn, { ...withdraw, vaultOnly: true });
      assert.equal(v.status, 200, v.error); assert.equal(create.mock.callCount(), before, "nothing is read from the pool");
      const same = (t) => steps(Transaction.from(Buffer.from(t, "base64"))).map((i) => [i.programId.toBase58(), i.data.toString("hex"), i.keys.map((k) => k.pubkey.toBase58())]);
      assert.deepEqual(same(v.tx), same(r.tx));
      const read = await call(fn, { action: "read", [name]: id.toBase58() });
      assert.equal(read.status, 200, read.error); assert.deepEqual(read.vault, { x: 7, y: 7 });
      assert.equal(read.positions?.length ?? null, poolDown ? null : 1);
      if (poolDown) assert.notEqual((await call(fn, withdraw)).status, 200, "a full withdraw is still refused when it can't check");
    }
    poolDown = false;
    for (const no of ["true", 1]) assert.equal((await call(fn, { ...withdraw, vaultOnly: no })).status, 400);
    assert.equal((await call(fn, { ...withdraw, vaultOnly: true, dev: key().toBase58() })).status, 403);
  }
  const read = (await import("../netlify/functions/lock.mjs")).default;
  for (const [a, want] of [[0, true], [1, false], [null, null]]) { authority = a; assert.equal((await call(read, { action: "read", lock: lock.toBase58() })).immutable, want); }
});

for (const [name, v] of [["lock", "addr"], ["bond", "bond"]]) test(`${name}.ts: the address is kept before anything is sent; no Withdraw while the pool holds anything`, () => {
  const ts = readFileSync(new URL(`../site/${name}.ts`, import.meta.url), "utf8");
  const kept = ts.indexOf(`remember(${v});`), sent = ts.indexOf("await signAndSend(r.txs, ");
  assert.ok(kept > 0 && kept < sent);
  assert.match(ts, /isDev && s\.unlocked \? \(inPool \? `<p[^`]*Pull everything into the vault[^`]*` : `<button class="btn primary" id="withdraw">/);
  assert.match(ts, new RegExp(`if \\(${v} && userRejected\\(e\\) && !e\\.at\\) \\{ forget\\(${v}\\)`));
  assert.match(ts, /const inPool = unread \|\|/);
  assert.match(ts, /if \(confirm\("Withdraw only what's in the vault\?[^"]*stays there[^"]*"\)\) act\(\{ action: "withdraw", dev: me, vaultOnly: true \}, "The vault is in your wallet\. Anything still in the pool stays there"\)/);
  if (name === "lock") assert.match(ts, /s\.immutable == null \? "Unknown/);
});
