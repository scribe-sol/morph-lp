// "Copy this setup": what is copied from a keeper, and the link that carries it.
import test from "node:test";
import assert from "node:assert/strict";
import { setupFrom, copyLink, switchNames } from "../netlify/lib/copysetup.mjs";
import { cleanHostedOptions, GENOME_ID } from "../netlify/lib/hosted.mjs";

const NONE = { mix: null, solBelow: false, volShape: false };
test("a hosted keeper: its own settings, before what its report says", () => {
  assert.deepEqual(setupFrom({ mix: "both", solBelow: { boughtCoin: 1 } }, { mix: "sol", solBelow: false, volShape: true }), { mix: "sol", solBelow: false, volShape: true });
  assert.deepEqual(setupFrom({ mix: "sol", solBelow: { boughtCoin: 0 } }, { mix: "sol" }), { mix: "sol", solBelow: true, volShape: false });
});
test("a downloaded keeper: its report; nothing said = nothing copied", () => {
  assert.deepEqual(setupFrom({ mix: "token" }), { ...NONE, mix: "token" });
  assert.deepEqual(setupFrom({ solBelow: {} }), { ...NONE, solBelow: true });
  for (const r of [null, undefined, {}, { mix: "all", solBelow: true }, { mix: 1, solBelow: "on" }]) assert.deepEqual(setupFrom(r), NONE);
});
test("tokens only never comes with the SOL-only wall (it can't start that way)", () => assert.equal(setupFrom({ mix: "token", solBelow: {} }).solBelow, false));
test("amounts and wallet-bound options are never copied", () => {
  const s = setupFrom({ router: { enabled: true } }, { mix: "sol", deposit: { sol: 10 }, sniper: true, dlmmPro: "x", router: true });
  assert.deepEqual(Object.keys(s).sort(), ["mix", "solBelow", "volShape"]);
});
test("what is copied is what /run can sign", () => {
  const { options, error } = cleanHostedOptions(setupFrom(null, { mix: "both", solBelow: true, volShape: true }));
  assert.ok(!error, error);
  assert.deepEqual([options.mix, options.solBelow, options.volShape], ["both", true, true]);
});
test("the link carries the keeper's id whole, and the coin when known", () => {
  const id = `${"P".repeat(44)}:${"W".repeat(44)}`, q = new URL("https://x" + copyLink(id, "C".repeat(44))).searchParams;
  assert.ok(GENOME_ID.test(q.get("copy"))); assert.equal(q.get("copy"), id); assert.equal(q.get("coin"), "C".repeat(44));
  assert.equal(new URL("https://x" + copyLink(id, null)).searchParams.has("coin"), false);
});
test("switches by name", () => { assert.equal(switchNames({ solBelow: true, volShape: true }).length, 2); assert.deepEqual(switchNames(null), []); });
