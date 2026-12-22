// Settings creatorFeesPct: the share of claimed creator fees that goes into the pool; the rest stays in the owner's wallet
// and is never treated as pool money or idle SOL. Missing: 100 (exactly as before). Offline: no network, no keys.
// Run: node --test test/creatorfees-pct.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { cfAddOpts, describeCfAdd, planCfAdd, bookCf } from "../keeper-src/cfadd.mjs";
import { keptSol, sweepableSol, creatorFeesPct, splitCreatorFees, launchLabSplit } from "../keeper-src/dust.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

test("creatorFeesPct: missing or invalid is 100, numbers clamp to 1–100", () => {
  for (const v of [undefined, null, "", "abc", NaN, Infinity, true, {}, []]) assert.equal(creatorFeesPct(v), 100, String(v));
  assert.equal(creatorFeesPct(40), 40);
  assert.equal(creatorFeesPct(12.5), 12.5);
  assert.equal(creatorFeesPct("25"), 25);
  assert.equal(creatorFeesPct(0), 1);
  assert.equal(creatorFeesPct(-5), 1);
  assert.equal(creatorFeesPct(250), 100);
});

// deterministic "random" amounts (no flaky seeds)
const amounts = (n) => { let x = 12345; return Array.from({ length: n }, () => { x = (x * 1103515245 + 12345) % 2 ** 31; return (x % 5_000_000) / 1e6 + 0.000001; }); };

test("split at 100% (or missing): exactly the old numbers, nothing kept", () => {
  for (const pct of [undefined, 100, 250, "abc"]) {
    assert.deepEqual(splitCreatorFees(0.023, pct, 0.98), { into: 0.023 * 0.98, kept: 0 });
    for (const c of amounts(500)) { const s = splitCreatorFees(c, pct, 0.98); assert.equal(s.into, c * 0.98); assert.equal(s.kept, 0); }
  }
  assert.equal(splitCreatorFees(0.023, undefined, 0.98).kept, 0);
});

test("split under 100%: pct of the 98% goes in, everything else claimed (margin included) is kept", () => {
  const forty = splitCreatorFees(1, 40, 0.98);
  near(forty.into, 0.392); near(forty.kept, 0.608);
  assert.deepEqual(splitCreatorFees(-1, 50, 0.98), { into: 0, kept: 0 });
});

test("LaunchLab: at 100% the old amount exactly (no re-flooring); under it, floored share in, the rest kept", () => {
  const old = (d) => Math.max(0, Math.floor(d * 1e6) / 1e6); // entry.mjs's `got`, as before
  for (const d of [0.000027, 0.123457, ...amounts(500)]) {
    const got = old(d);
    for (const pct of [undefined, 100]) { const s = launchLabSplit(got, pct); assert.equal(s.into, got); assert.equal(s.kept, 0); }
  }
  const s = launchLabSplit(0.5, 30);
  near(s.into, 0.15); near(s.kept, 0.35);
  near(launchLabSplit(0.123457, 50).into + launchLabSplit(0.123457, 50).kept, 0.123457);
});

const POS = Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 10)).publicKey.toBase58();
const SETTINGS = { pool: Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => 2)).publicKey.toBase58(), rpc: "https://rpc.example.invalid", policy: { mode: "coin", solBelow: true, creatorFeeMode: "add" } };
const BASE = { claimable: 0.1, walletSol: 0.5, floorSol: 0.13, positions: [{ address: POS, lowerBinId: 950, upperBinId: 1003 }], activeBinId: 1000, wallTop: 1000, ledger: { coin: 0, cost: 0, snap: { sol: 9, coin: 0, ledger: 0, price: 0.0001 } } };

test("creator fees into the wall: the add puts in pct, the threshold is on everything waiting", () => {
  const o100 = cfAddOpts(SETTINGS, true);
  assert.equal(o100.pct, 100);
  const p100 = planCfAdd(o100, BASE);
  assert.equal(p100.lamports, 98_000_000); assert.equal(p100.kept, 0);
  // the old formula, for any amount, at 100% or with the setting missing
  for (const o1 of [o100, { ...o100, pct: undefined }]) for (const c of amounts(500).map((a) => a / 5)) {
    const p = planCfAdd(o1, { ...BASE, claimable: c }), oldAvail = Math.floor(c * 0.98 * 1e6) / 1e6;
    if (oldAvail < o1.minSol || oldAvail > o1.maxSol) { assert.equal(p.add, false); continue; }
    assert.equal(p.lamports, Math.floor(oldAvail * 1e9)); assert.equal(p.kept, 0);
  }
  assert.doesNotMatch(describeCfAdd(o100), /stays in your wallet/);
  const o = cfAddOpts({ ...SETTINGS, creatorFeesPct: 25 }, true);
  assert.equal(o.pct, 25);
  const p = planCfAdd(o, BASE);
  assert.equal(p.add, true); assert.equal(p.lamports, 24_500_000); near(p.kept, 0.0755); // 0.1 claimed − 0.0245 added
  assert.match(describeCfAdd(o), /25% of that SOL \(the rest stays in your wallet\)/);
  // 0.098 SOL ready is over the 0.05 threshold even though only 0.0245 goes in
  assert.equal(planCfAdd(o, { ...BASE, claimable: 0.06 }).add, true);
  assert.match(planCfAdd(o, { ...BASE, claimable: 0.05 }).why, /threshold/);
  // the cap is on what goes in: 2 SOL waiting at 25% is 0.49 SOL in, under the 1 SOL cap
  assert.equal(planCfAdd(o, { ...BASE, claimable: 2 }).add, true);
  // booked: the kept share is counted as the owner's
  assert.equal(bookCf({ cfKept: 0.1 }, { sol: 0.0245, kept: 0.0735 }).cfKept, 0.1735);
  assert.equal(bookCf({}, { sol: 0.098 }).cfKept, undefined);
});

test("idle-SOL sweep never takes the kept creator fees, and forgets what the owner moved out", () => {
  const st = { cfKept: 0.5, dust: { sol: 0.01 } };
  assert.equal(keptSol(2, 0.1, st), 0.5);
  const close = (a, b) => assert.ok(a <= b && b - a <= 1e-4, `${a} ≈ ${b}`); // floored to 0.0001 SOL
  close(sweepableSol(2, 0.1, st.dust, keptSol(2, 0.1, st)), 1.39);
  close(sweepableSol(2, 0.1, st.dust), 1.89); // without kept fees: as before
  near(keptSol(0.31, 0.1, st), 0.2); // the owner moved some out: only what's still there
  assert.equal(keptSol(0.05, 0.1, st), 0);
  assert.equal(keptSol(2, 0.1, {}), 0);
});

test("wired: API, keeper paths, settings page", () => {
  const api = src("netlify/functions/rebalance.mjs");
  assert.match(api, /splitCreatorFees\(claimable, b\.creatorFeesPct, 0\.98\)/);
  assert.match(api, /creatorFees, creatorFeesKept, leftover/);
  const k = src("keeper-src/entry.mjs");
  assert.match(k, /creatorFeesPct: useFees && !llFees && cfPct < 100 \? cfPct : undefined/);
  assert.match(k, /\(\{ into: llClaimed, kept: llKept \} = launchLabSplit\(got, cfPct\)\);/);
  // the server's kept share: only when it answered it, never clamped to the keeper's own (maybe stale) reading
  assert.match(k, /cfPct >= 100 \|\| typeof r\.creatorFeesKept !== "number" \? 0/);
  assert.doesNotMatch(k, /creatorFeesKept\) \|\| 0\), Number\(waiting\)/);
  assert.match(k, /topUp && !llFees \? \(cfPct < 100 \? waiting \* 0\.98 \* cfPct \/ 100 : waiting \* 0\.98\) : 0/);
  assert.match(k, /const wrap = venOpt\.on \|\| Number\(state\.cfKept\) > 0;/);
  // never moved to the Backstop / Fee Ladder pool, never a restore, never dust, never swept
  assert.equal(k.match(/after\.sol - before\.sol - cfKeptMain - llKept, after\.sol - 0\.1/g)?.length, 2);
  assert.match(src("keeper-src/midbatch.mjs"), /num\(after\.sol\) - m\.before\.sol - pos\(m\.llKept\) - \(claim \? pos\(m\.kept\) : 0\)/);
  assert.match(k, /if \(first && m\.kinds\[0\] === "claim" && m\.kept > 0\)/); assert.match(k, /kept: cfKeptMain, llIn: llClaimed, llKept,/);
  assert.match(k, /after && \{ \.\.\.after, sol: after\.sol - cfKeptMain - llKept \}/);
  assert.match(k, /sweepableSol\(bal\.sol, Number\(cfg\.walletSolReserve\), state\.dust, kept\)/);
  const site = src("site/keeper.ts");
  assert.match(site, /id: "ks-cfpct", label: "…this % of them", def: 100, min: 1, max: 100, step: 1, unit: "%"/);
  assert.match(site, /creatorFeesToPool: kc\("ks-cfees", true\), creatorFeesPct: kv\("ks-cfpct", 100\)/);
});
