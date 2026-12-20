// /api/send: one more try when a lagging RPC node's preflight doesn't know a just-fetched blockhash; nothing else retried
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendRaw } from "../netlify/functions/send.mjs";

const conn = (fails) => { const c = { calls: 0, sendRawTransaction: async () => { c.calls++; const e = fails.shift(); if (e) throw new Error(e); return "SIG"; } }; return c; };
const now = async () => {};

test("sendRaw: retries once on Blockhash not found, never on other errors", async () => {
  const a = conn(["Transaction simulation failed: Blockhash not found"]);
  assert.equal(await sendRaw(a, Buffer.alloc(1), now), "SIG"); assert.equal(a.calls, 2);
  const b = conn(["Blockhash not found", "Blockhash not found"]);
  await assert.rejects(sendRaw(b, Buffer.alloc(1), now), /Blockhash not found/); assert.equal(b.calls, 2);
  const c = conn(["custom program error: 0x1"]);
  await assert.rejects(sendRaw(c, Buffer.alloc(1), now), /0x1/); assert.equal(c.calls, 1);
  const d = conn([]);
  assert.equal(await sendRaw(d, Buffer.alloc(1), now), "SIG"); assert.equal(d.calls, 1);
});
