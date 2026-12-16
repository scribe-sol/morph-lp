// The keeper guard's Meteora rules (keeper-src/txguard.mjs DLMM_ALLOWED) must match Meteora's own IDL: discriminators,
// which accounts sign, where the pool, rent receiver and user token accounts are (from Red Team A's idlcheck).
// Creating a pool has no pool pin on purpose (the pool doesn't exist yet: the keeper makes its Backstop pool that way).
import test from "node:test";
import assert from "node:assert/strict";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import { DLMM_ALLOWED } from "../keeper-src/txguard.mjs";

const byName = Object.fromEntries(dlmmPkg.IDL.instructions.map((i) => [i.name, i]));
const CREATES_POOL = /^initialize_(customizable_permissionless_)?lb_pair2?$/;

test("every allowed Meteora instruction matches the IDL", () => {
  const bad = [];
  for (const [disc, r] of Object.entries(DLMM_ALLOWED)) {
    const i = byName[r.name];
    if (!i) { bad.push(`${r.name}: not in the IDL`); continue; }
    const names = i.accounts.map((a) => a.name);
    const signers = i.accounts.map((a, k) => (a.signer && !/position|base/.test(a.name) ? k : null)).filter((x) => x != null);
    if (Buffer.from(i.discriminator).toString("hex") !== disc) bad.push(`${r.name}: discriminator`);
    if (JSON.stringify(signers) !== JSON.stringify(r.signers)) bad.push(`${r.name}: signers ${r.signers} vs ${signers}`);
    if (r.pair != null && names[r.pair] !== "lb_pair") bad.push(`${r.name}: pair index is ${names[r.pair]}`);
    if (r.rent != null && names[r.rent] !== "rent_receiver") bad.push(`${r.name}: rent index is ${names[r.rent]}`);
    for (const u of r.user) if (!/^user_token/.test(names[u])) bad.push(`${r.name}: user index ${u} is ${names[u]}`);
    if (r.pair == null && names.includes("lb_pair") && !CREATES_POOL.test(r.name)) bad.push(`${r.name}: no pool pin`);
  }
  assert.deepEqual(bad, []);
});
