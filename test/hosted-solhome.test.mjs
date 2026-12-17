import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { sendSolHome } from "../guardian-src/hosted.mjs";

const keeper = Keypair.generate().publicKey, owner = Keypair.generate().publicKey;
const BH = "11111111111111111111111111111111";
const lamportsOf = (tx) => Number(tx.instructions[0].data.readBigUInt64LE(4));
function fakeConn(balances, fee = 5000) {
  let i = 0;
  return {
    reads: () => i,
    getBalance: async () => balances[Math.min(i++, balances.length - 1)],
    getLatestBlockhash: async () => ({ blockhash: BH, lastValidBlockHeight: 1 }),
    getFeeForMessage: async () => ({ value: fee }),
  };
}
const noWait = async () => {};

test("sends everything above the fee once two reads agree", async () => {
  const conn = fakeConn([1_000_000, 1_000_000]);
  const sent = [];
  const sig = await sendSolHome({ conn, keeper, owner, wait: noWait, send: async (tx) => { sent.push(lamportsOf(tx)); return "sig1"; } });
  assert.equal(sig, "sig1");
  assert.deepEqual(sent, [995_000]);
});

test("a stale higher read is replaced by the settled one (the 2026-12-17 case)", async () => {
  const conn = fakeConn([487_967_480, 487_962_480, 487_962_480]);
  const sent = [];
  await sendSolHome({ conn, keeper, owner, wait: noWait, send: async (tx) => { sent.push(lamportsOf(tx)); return "s"; } });
  assert.deepEqual(sent, [487_957_480]);
});

test("uses the quoted fee when it is higher than 5000", async () => {
  const conn = fakeConn([1_000_000, 1_000_000], 10_000);
  const sent = [];
  await sendSolHome({ conn, keeper, owner, wait: noWait, send: async (tx) => { sent.push(lamportsOf(tx)); return "s"; } });
  assert.deepEqual(sent, [990_000]);
});

test("a transfer refused for being short is read and tried again", async () => {
  const conn = fakeConn([1_000_000, 1_000_000, 995_000, 995_000]);
  const sent = [];
  const sig = await sendSolHome({ conn, keeper, owner, wait: noWait, send: async (tx) => {
    sent.push(lamportsOf(tx));
    if (sent.length === 1) throw new Error('transaction X failed on-chain: {"InstructionError":[0,{"Custom":1}]}');
    return "s2";
  } });
  assert.equal(sig, "s2");
  assert.deepEqual(sent, [995_000, 990_000]);
});

test("other errors are not retried", async () => {
  const conn = fakeConn([1_000_000, 1_000_000]);
  let n = 0;
  await assert.rejects(sendSolHome({ conn, keeper, owner, wait: noWait, send: async () => { n++; throw new Error("blockhash not found"); } }), /blockhash/);
  assert.equal(n, 1);
});

test("gives up after 3 short tries", async () => {
  const conn = fakeConn([1_000_000]);
  let n = 0;
  await assert.rejects(sendSolHome({ conn, keeper, owner, wait: noWait, send: async () => { n++; throw new Error("Transfer: insufficient lamports 1, need 2"); } }), /insufficient/);
  assert.equal(n, 3);
});

test("nothing above the fee: sends nothing", async () => {
  const conn = fakeConn([4_000, 4_000]);
  let n = 0;
  assert.equal(await sendSolHome({ conn, keeper, owner, wait: noWait, send: async () => { n++; return "x"; } }), null);
  assert.equal(n, 0);
});

test("a rent error from a stale-low read is retried too", async () => {
  const conn = fakeConn([1_000_000, 1_000_000, 1_003_000, 1_003_000]);
  const sent = [];
  await sendSolHome({ conn, keeper, owner, wait: noWait, send: async (tx) => {
    sent.push(lamportsOf(tx));
    if (sent.length === 1) throw new Error('{"InstructionError":[0,{"Custom":0}]} InsufficientFundsForRent');
    return "s";
  } });
  assert.deepEqual(sent, [995_000, 998_000]);
});
