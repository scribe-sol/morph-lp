// node test/guardian.test.mjs
import assert from "node:assert/strict";
import { sides, addSample, dropPct, decide } from "../guardian-src/rules.mjs";
import { cleanSettings, settingsMessage, OP_OFFSET, OWNER_OFFSET, DEFAULTS } from "../netlify/lib/guardian.mjs";

let n = 0; const t = async (name, f) => { await f(); n++; console.log("  ✓", name); };
const SOL = "So11111111111111111111111111111111111111112", COIN = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
const M = 60_000, T0 = Date.UTC(2026, 11, 15, 5, 0, 0);
const binsFor = (pct, step) => Math.ceil(-Math.log(1 - pct / 100) / Math.log(1 + step / 10000));

await t("sides: coin/SOL and SOL/coin", () => {
  assert.deepEqual(sides(COIN, SOL), { coinIsX: true, quoteMint: SOL });
  assert.deepEqual(sides(SOL, COIN), { coinIsX: false, quoteMint: SOL });
  assert.equal(sides(COIN, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v").coinIsX, true);
});

await t("drop: coin/SOL falling bins", () => {
  const step = 100, fall = binsFor(20, step);
  let s = []; for (let i = 0; i <= 10; i++) s = addSample(s, T0 + i * M, 1000 - Math.round((fall * i) / 10));
  const d = dropPct(s, T0 + 10 * M, 15, step, true);
  assert.ok(d.drop >= 20 && d.drop < 21.5, String(d.drop)); assert.equal(d.minutes, 10);
});

await t("drop: SOL/coin falls when the bin goes UP", () => {
  let s = addSample([], T0, 500); s = addSample(s, T0 + M, 500 + binsFor(30, 25));
  assert.ok(dropPct(s, T0 + M, 15, 25, false).drop >= 30);
  assert.equal(dropPct(s, T0 + M, 15, 25, true).drop, 0); // the same move is a pump for coin/SOL
});

await t("drop: only inside the window, and never before 'since'", () => {
  let s = addSample([], T0, 1000); s = addSample(s, T0 + 20 * M, 900); s = addSample(s, T0 + 21 * M, 900);
  assert.equal(dropPct(s, T0 + 21 * M, 15, 100, true).drop, 0); // the peak is 21 min old
  assert.ok(dropPct(s, T0 + 21 * M, 30, 100, true).drop > 60);
  assert.equal(dropPct(s, T0 + 21 * M, 30, 100, true, T0 + 10 * M).drop, 0); // armed after the fall
});

await t("drop: a pump is 0, the high is the peak not the start", () => {
  let s = addSample([], T0, 1000); s = addSample(s, T0 + M, 1050); s = addSample(s, T0 + 2 * M, 1040);
  const d = dropPct(s, T0 + 2 * M, 15, 100, true);
  assert.ok(d.drop > 9 && d.drop < 10, String(d.drop)); assert.equal(d.minutes, 1);
});

await t("samples older than 70 min are dropped", () => {
  let s = addSample([], T0, 1); s = addSample(s, T0 + 71 * M, 2);
  assert.equal(s.length, 1);
});

await t("decide: needs two checks in a row", () => {
  const rule = { drop: 20, window: 15 };
  let r = decide({ drop: 25, rule, quoteAmount: 1e9, minQuote: 1e7, streak: 0 });
  assert.equal(r.pull, false); assert.equal(r.streak, 1);
  r = decide({ drop: 25, rule, quoteAmount: 1e9, minQuote: 1e7, streak: r.streak });
  assert.equal(r.pull, true);
  assert.equal(decide({ drop: 19.9, rule, quoteAmount: 1e9, minQuote: 1e7, streak: 1 }).streak, 0); // recovered: reset
});

await t("decide: nothing left to protect → no pull", () => {
  const r = decide({ drop: 50, rule: { drop: 20 }, quoteAmount: 1e6, minQuote: 1e7, streak: 1 });
  assert.equal(r.pull, false); assert.equal(r.reason, "nothing left to protect");
});

await t("settings: only the offered values, defaults otherwise", () => {
  assert.deepEqual(cleanSettings({ drop: 25, window: 30 }), { drop: 25, window: 30 });
  assert.deepEqual(cleanSettings({ drop: 3, window: 999 }), DEFAULTS);
  assert.ok(settingsMessage("abc", { drop: 20, window: 15 }, 123).includes("pull if price falls 20% within 15 minutes"));
});

// the byte offsets used to find guarded positions on chain, checked against Meteora's own decoder
await t("offsets match the SDK's PositionV2 decoder", async () => {
  process.env.GUARDIAN_NO_MAIN = "1";
  const { default: p } = await import("../netlify/lib/dlmm-sdk.cjs");
  const { Connection, Keypair, PublicKey } = await import("@solana/web3.js");
  const program = p.createProgram(new Connection("http://127.0.0.1:9"));
  const disc = p.IDL.accounts.find((a) => a.name === "PositionV2").discriminator;
  const pair = Keypair.generate().publicKey, owner = Keypair.generate().publicKey, op = Keypair.generate().publicKey;
  const buf = Buffer.alloc(8120); Buffer.from(disc).copy(buf, 0); pair.toBuffer().copy(buf, 8); owner.toBuffer().copy(buf, OWNER_OFFSET); op.toBuffer().copy(buf, OP_OFFSET);
  buf.writeInt32LE(-5, 8 + 32 + 32 + 16 * 70 + 48 * 70 + 48 * 70); // lower_bin_id lands right after fee_infos
  const w = p.wrapPosition(program, Keypair.generate().publicKey, { data: buf, owner: new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"), lamports: 1, executable: false });
  assert.ok(w.operator().equals(op), "operator offset"); assert.ok(w.owner().equals(owner)); assert.ok(w.lbPair().equals(pair));
  assert.equal(Number(w.lowerBinId().toString()), -5);
});

await t("update_position_operator builds offline with the owner as the only signer", async () => {
  const { default: p } = await import("../netlify/lib/dlmm-sdk.cjs");
  const { Connection, Keypair } = await import("@solana/web3.js");
  const program = p.createProgram(new Connection("http://127.0.0.1:9"));
  const position = Keypair.generate().publicKey, owner = Keypair.generate().publicKey, g = Keypair.generate().publicKey;
  const ix = await program.methods.updatePositionOperator(g).accountsPartial({ position, owner }).instruction();
  assert.deepEqual(ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()), [owner.toBase58()]);
  assert.ok(ix.data.subarray(8, 40).equals(g.toBuffer()), "operator argument");
});

console.log(`guardian: ${n} passed`);
