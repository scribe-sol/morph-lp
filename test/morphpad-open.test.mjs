// Morph Liquidity once it's open. Every launch here is hostile, broken or ordinary; test/morphpad-chain.mjs stands in for Solana.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, VersionedTransaction, AddressLookupTableAccount } from "@solana/web3.js";
import { PROGRAM, PDA, PRESET, TABLE, m, chain, sent, TOKEN, SOL, sim, pad, mt, mm, fn, post, conn, dbc, encode, C, configData, configFrom, dlmmC, scalar, stock, me, coin, newConfig, poolAt, blank } from "./morphpad-chain.mjs";

test("settings: ordinary ones come back as one unsigned config with exactly those terms; the same ones again are reused", async () => {
  const key = Keypair.generate().publicKey.toBase58(), terms = { startCapSol: 50, gradCapSol: 900, feeBps: 250, openFeeBps: 4000, openSec: 120 }, r = await post({ publicKey: coin.publicKey, terms, newConfig: key });
  assert.equal(r.status, 200, r.error); assert.equal(r.config, key); assert.ok(r.costSol > 0);
  const t = VersionedTransaction.deserialize(Buffer.from(r.tx, "base64")), made = configFrom(t);
  assert.equal(t.message.header.numRequiredSignatures, 2);
  assert.deepEqual(t.message.compiledInstructions.map((x) => t.message.staticAccountKeys[x.programIdIndex].toBase58()).filter((x) => x !== "ComputeBudget111111111111111111111111111111"), [pad.DBC]);
  chain.set(key, made);
  const c = pad.readAcc({ owner: new PublicKey(made.owner), data: made.data }, "poolConfig", conn), got = mt.readTerms(c);
  assert.equal(mt.checkConfig(c), ""); for (const k of Object.keys(terms)) assert.ok(Math.abs(got[k] / terms[k] - 1) < 1e-6, k);
  const again = await post({ publicKey: coin.publicKey, terms, newConfig: Keypair.generate().publicKey.toBase58() });
  assert.deepEqual([again.config, again.tx], [key, undefined]);
});
test("settings sent straight to the API: bad ones are refused before anything is built", async () => {
  for (const terms of [{ feeBps: 5000 }, { feeBps: "100" }, { gradCapSol: 1e12 }, { startCapSol: 0 }, { openSec: 1e9 }, { openFeeBps: 9900 }, { startCapSol: null }, [], "x", { gradCapSol: -400 }]) { const r = await post({ publicKey: coin.publicKey, terms, newConfig: PRESET }); assert.equal(r.status, 400, JSON.stringify(terms)); assert.ok(!r.tx); }
  const r = await post({ publicKey: coin.publicKey, terms: { creatorPct: 100, evoPct: 0, feeClaimer: coin.publicKey }, newConfig: Keypair.generate().publicKey.toBase58() });
  const c = configFrom(VersionedTransaction.deserialize(Buffer.from(r.tx, "base64"))); assert.equal(mt.checkConfig(pad.readAcc({ owner: new PublicKey(pad.DBC), data: c.data }, "poolConfig", conn)), "", "extra fields change nothing");
});
test("every set of terms a creator may pick passes the config check, corner to corner", () => {
  let n = 0;
  for (const s of [10, 11.37, 30, 250, 1000]) for (const g of [2, 3.3, 13.4, 20]) for (const [f, o, sec] of [[50, 50, 0], [50, 5000, 600], [100, 2000, 60], [333, 334, 11], [500, 5000, 599], [500, 500, 0]]) {
    const { terms, errors } = mt.cleanTerms({ startCapSol: s, gradCapSol: s * g, feeBps: f, openFeeBps: o, openSec: sec }); if (Object.keys(errors).length) continue;
    const c = C.decode("poolConfig", configData(pad.curveConfig(terms), PDA).data); assert.equal(mt.checkConfig(c), "", JSON.stringify(terms)); assert.ok(pad.sameTerms(c, terms)); n++;
  }
  assert.ok(n > 40, `${n} combinations`);
});
test("the config check is the program's own: its constants, its accepted terms and each of its hostile configs, read from its source", async () => {
  const { readFileSync } = await import("node:fs"), rust = readFileSync("bond/programs/morph-grad/src/lib.rs", "utf8"), tests = readFileSync("bond/programs/morph-grad/tests/grad.rs", "utf8"), lines = readFileSync("bond/programs/morph-grad/tests/configs.txt", "utf8").trim().split("\n");
  const K = { U64_MAX: 2n ** 64n - 1n }; for (const x of ["MIN_RAISE", "MAX_RAISE", "MIN_FEE", "MAX_FEE", "MAX_OPEN_FEE", "MAX_OPEN_SECS", "MIN_CLIMB", "MAX_CLIMB"]) K[x] = BigInt(rust.match(new RegExp(`pub const ${x}: u\\d+ = ([\\d_]+);`))[1].replaceAll("_", ""));
  const B = mt.BOUNDS; assert.deepEqual([K.MIN_RAISE, K.MAX_RAISE, K.MIN_FEE, K.MAX_FEE, K.MAX_OPEN_FEE, K.MAX_OPEN_SECS].map(Number), [B.raisedSol[0] * 1e9, B.raisedSol[1] * 1e9, B.feeBps[0] * 1e5, B.feeBps[1] * 1e5, B.openFeeBps[1] * 1e5, B.openSec[1]]);
  // whole numbers, as the program sees them
  const big = (v) => v && typeof v === "object" ? (v instanceof PublicKey ? v : v.constructor?.name === "BN" ? BigInt(String(v)) : Array.isArray(v) ? v.map(big) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, big(x)]))) : typeof v === "number" ? BigInt(v) : v;
  const made = Object.fromEntries(lines.map((l) => { const [name, hex] = l.split(" "), d = dbc.coder.instruction.decode(Buffer.from(hex, "hex")); assert.equal(d.name, "createConfig"); return [name, () => big(C.decode("poolConfig", configData(d.data.configParameters, PDA).data))]; }));
  assert.deepEqual(Object.keys(made).sort(), ["big", "climb2", "flat", "site", "small"]);
  for (const [name, c] of Object.entries(made)) assert.equal(mt.checkConfig(c(), PDA), "", name);
  // each `("what", Box::new(|c| change))` in the program's test, turned into the same change here
  const camel = (x) => x.replace(/_([a-z])/g, (_, a) => a.toUpperCase()), list = tests.slice(tests.indexOf("let bad: Vec"), tests.indexOf("let n = bad.len()"));
  const cases = [...list.matchAll(/^\s*\("([^"]+)", Box::new\((?:move )?\|c\| (.*)\)\),$/gm)].map(([, what, rs]) => [what, rs]);
  assert.equal(cases.length, list.split("Box::new(").length - 1, "every case is read"); assert.ok(cases.length >= 54);
  const js = (rs) => rs.replace(/ as u\d+/g, "").replace(/\.(?!div_ceil)[a-z_]+/g, camel).replace(/u64::MAX/g, "U64_MAX").replace(/(?<![\w.])\d[\d_]*/g, (x) => `${x.replaceAll("_", "")}n`).replace(/\((.*)\)\.div_ceil\((\w+)\)/, "(($1 + $2 - 1n) / $2)");
  const seal = (o) => { if (o && typeof o === "object" && !(o instanceof PublicKey)) { Object.values(o).forEach(seal); Object.preventExtensions(o); } return o; }; // (a field that isn't there can't be set by mistake)
  for (const [what, rs] of cases) {
    const c = seal(made.site()), before = JSON.stringify(c, (_, v) => (typeof v === "bigint" ? `${v}` : v));
    new Function("c", "stranger", ...Object.keys(K), `"use strict"; ${js(rs)}`)(c, Keypair.generate().publicKey, ...Object.values(K));
    assert.notEqual(JSON.stringify(c, (_, v) => (typeof v === "bigint" ? `${v}` : v)), before, `${what} changed something`);
    assert.notEqual(mt.checkConfig(c, PDA), "", what);
  }
  // the opening fee falls every second or not at all: one long step would keep it high while the page shows it falling
  for (const [n, secs, third] of [[1n, 600n, 495_000_000n], [1n, 60n, 190_000_000n], [2n, 30n, 95_000_000n], [60n, 0n, 3_166_666n], [0n, 1n, 0n]]) { const c = made.site(); Object.assign(c.poolFees.baseFee, { cliffFeeNumerator: n * third + 5_000_000n, firstFactor: n, secondFactor: secs, thirdFactor: third }); assert.equal(mt.checkConfig(c, PDA), "openSec", `${n} x ${secs}`); }
  assert.equal(Number(rust.match(/MAX_RISE_PCT: u128 = (\d+)/)[1]) / 100, mt.MAX_RISE); assert.equal(Number(rust.match(/FALLBACK_SECS: i64 = (\d+) \* 86_400/)[1]), mt.FALLBACK_DAYS);
  // and the last value on the right side of each bound is accepted, so the check isn't tighter than the program's either
  const edge = (what, change) => { const c = made.site(); change(c, c.poolFees.baseFee); assert.equal(mt.checkConfig(c, PDA), "", what); };
  edge("raise", (c) => { c.migrationQuoteThreshold = K.MIN_RAISE; }); edge("raise", (c) => { c.migrationQuoteThreshold = K.MAX_RAISE; });
  edge("fee", (c, f) => { f.firstFactor = 0n; f.secondFactor = 0n; f.cliffFeeNumerator = K.MIN_FEE; }); edge("fee", (c, f) => { f.firstFactor = 0n; f.secondFactor = 0n; f.cliffFeeNumerator = K.MAX_FEE; });
  edge("fee rounded up", (c, f) => { f.cliffFeeNumerator = K.MAX_FEE + f.firstFactor * (f.thirdFactor + 1n); });
  edge("opening fee", (c, f) => { f.thirdFactor += (K.MAX_OPEN_FEE - f.cliffFeeNumerator) / 60n; f.cliffFeeNumerator = K.MAX_OPEN_FEE; }); edge("opening time", (c, f) => { f.thirdFactor = f.thirdFactor * f.firstFactor / K.MAX_OPEN_SECS; f.firstFactor = K.MAX_OPEN_SECS; });
  const used = (c) => 10n ** 15n - c.swapBaseAmount - c.migrationBaseThreshold; edge("1,000 coins left over", (c) => { c.swapBaseAmount += used(c) - 10n ** 9n; });
  edge("climb", (c) => { c.sqrtStartPrice = (c.migrationSqrtPrice / K.MIN_CLIMB) * 1000n; }); edge("climb", (c) => { c.sqrtStartPrice = (c.migrationSqrtPrice / K.MAX_CLIMB) * 1000n; });
  edge("fields the program leaves alone", (c) => { c.transferFeeBasisPoints = 5n; c.quoteTokenFlag = 1n; c.enableFirstSwapWithMinFee = 0n; });
  // what the form offers at its limits is inside them
  for (const g of B.growth) assert.equal(mt.checkConfig(C.decode("poolConfig", configData(pad.curveConfig({ ...mt.TERMS, startCapSol: 60, gradCapSol: 60 * g }), PDA).data), PDA), "", `${g}x`);
});
test("fake configs that name our program but break a rule: refused at launch and never listed", async () => {
  const mine = me.publicKey, big = new pad.BN("5"), bad = { feeClaimer: mine, leftoverReceiver: mine, quoteMint: mine, partnerLiquidityPercentage: 0, creatorLiquidityPercentage: 90, partnerPermanentLockedLiquidityPercentage: 9, creatorPermanentLockedLiquidityPercentage: 5, creatorTradingFeePercentage: 100, collectFeeMode: 1, tokenUpdateAuthority: 0, tokenType: 1, tokenDecimal: 9, migrationOption: 0, activationType: 0, migrationFeeOption: 2, migrationFeePercentage: 50,
    transferFeeFlag: 1, version: 2, migratedPoolBaseFeeBytes: [1, ...Array(15).fill(0)], poolCreationFee: big, fixedTokenSupplyFlag: 0, preMigrationTokenSupply: big, postMigrationTokenSupply: big, migratedPoolFeeBps: 1000, migratedDynamicFee: 1, migratedCollectFeeMode: 1, migratedPoolBaseFeeMode: 1, migratedCompoundingFeeBps: 1, "poolFees.dynamicFee.initialized": 1, "poolFees.baseFee.baseFeeMode": 2, "poolFees.baseFee.cliffFeeNumerator": new pad.BN(990_000_000), "poolFees.baseFee.thirdFactor": new pad.BN(1),
    "partnerLiquidityVestingInfo.vestingPercentage": 10, "creatorLiquidityVestingInfo.isInitialized": 1, "lockedVestingConfig.cliffUnlockAmount": big, "lockedVestingConfig.amountPerPeriod": big, migrationQuoteThreshold: new pad.BN(1), migrationSqrtPrice: big, sqrtStartPrice: big, swapBaseAmount: big };
  const mint = stock(777);
  for (const [k, v] of Object.entries(bad)) {
    const key = newConfig({}, { [k]: v }), r = await post({ ...coin, config: key });
    assert.equal(r.status, 400, k); assert.match(r.error, /aren't Morph Liquidity's/, k);
    poolAt(mint, key); assert.equal(await pad.readCoin(conn, [{ mint, config: key, at: 1 }]), null, k); chain.delete(key);
  }
  const key = newConfig(); chain.get(key).owner = TOKEN; // the right bytes, but not the curve program's
  assert.equal((await post({ ...coin, config: key })).status, 409); chain.delete(key); m.delete(`free/${mint}`);
});
const txOf = (r) => VersionedTransaction.deserialize(Buffer.from(r.tx, "base64")), keysIn = (t) => t.message.staticAccountKeys.map(String), names = (t) => t.message.compiledInstructions.filter((x) => String(t.message.staticAccountKeys[x.programIdIndex]) === pad.DBC).map((x) => dbc.coder.instruction.decode(Buffer.from(x.data)).name);
test("launch: the coin and its lock pool are always one transaction; a first buy that doesn't fit is a trade after it", async () => {
  const small = { startCapSol: 30, gradCapSol: 90, feeBps: 300 }, key = newConfig(small), raised = mt.raisedFor(small); for (const i of [1001, 1002, 1003, 1004]) stock(i);
  assert.match((await post({ ...coin, config: key, devBuySol: Math.ceil(raised) })).error, /less than the/); assert.match((await post({ ...coin, config: key, devBuySol: "abc" })).error, /up to 50/);
  assert.match((await post({ ...coin, config: key, name: "😀".repeat(16) })).error, /too long for Solana/);
  // the table isn't on chain here, as when it can't be read: the buy moves out, never the pool
  for (const devBuySol of [0, 2]) {
    const r = await post({ ...coin, config: key, devBuySol }); assert.equal(r.status, 200, r.error); assert.equal(r.buyLater, devBuySol > 0);
    const t = txOf(r); assert.ok(t.serialize().length <= 1232); assert.deepEqual(names(t), ["initializeVirtualPoolWithSplToken"]); assert.ok(keysIn(t).includes(String(pad.lockPoolOf(r.mint))), "the lock pool is made with the coin");
  }
  sim.lamports = 1e9; const poor = await post({ ...coin, config: key, devBuySol: 2 }); sim.lamports = 10e9; assert.match(poor.error, /Not enough SOL.*first buy/);
  // with the owner's table everything is one transaction, at the longest name and ticker
  const { fixedKeys, buildTable } = await import("../netlify/lib/morphowner.mjs"), addresses = await fixedKeys(conn);
  const made = await buildTable(conn, me.publicKey); assert.ok(made.tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length <= 1232); assert.deepEqual(made.tx.instructions.map((x) => x.data.readUInt32LE(0)), [0, 2, 1], "make, fill, freeze"); assert.deepEqual(made.tx.instructions.flatMap((x) => x.keys.filter((k) => k.isSigner).map((k) => String(k.pubkey))).filter((k) => k !== String(me.publicKey)), []);
  assert.ok(addresses.length >= 12 && addresses.length <= 20); for (const k of [PDA, PRESET, SOL]) if (k !== PDA) assert.ok(addresses.some((x) => String(x) === k), k);
  const c = C.decode("poolConfig", chain.get(key).data), { ComputeBudgetProgram: CB } = await import("@solana/web3.js"), mint = stock(1005);
  const build = (list) => pad.buildLaunch(conn, { owner: me.publicKey, mint: new PublicKey(mint), name: coin.name, symbol: coin.symbol, uri: `https://morph-lp.netlify.app/api/meta/${"x".repeat(44)}`, buySol: 2, config: { key: new PublicKey(key), c }, extra: [CB.setComputeUnitLimit({ units: 1 }), CB.setComputeUnitPrice({ microLamports: 1 })],
    table: new AddressLookupTableAccount({ key: new PublicKey(TABLE), state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: list } }) });
  const one = await build(addresses); assert.equal(one.buyLater, false); assert.ok(one.tx.serialize().length <= 1232); assert.deepEqual(names(one.tx), ["initializeVirtualPoolWithSplToken", "swap"]); assert.ok(keysIn(one.tx).includes(String(pad.lockPoolOf(mint))));
  assert.ok(mm.creationOf(one.tx, mint).length > 100); assert.throws(() => mm.creationOf(one.tx, mint, "another table"), /unexpected/);
  const half = await build(addresses.slice(0, 3)); assert.equal(half.buyLater, true, "a table that's missing addresses: the buy moves out"); assert.ok(keysIn(half.tx).includes(String(pad.lockPoolOf(mint))));
});
test("lookalike configs: one that takes the opening fee from the creator's own first buy is never handed out or launched on", async () => {
  m.clear(); const terms = { startCapSol: 44, gradCapSol: 500 }, evil = newConfig(terms, { enableFirstSwapWithMinFee: 0 }), mine = Keypair.generate().publicKey.toBase58();
  assert.equal(mt.checkConfig(C.decode("poolConfig", chain.get(evil).data)), "", "the program itself accepts it");
  const r = await post({ publicKey: coin.publicKey, terms, newConfig: mine }); assert.equal(r.config, mine, r.error); assert.ok(r.tx);
  stock(5001); assert.match((await post({ ...coin, config: evil, devBuySol: 1 })).error, /aren't Morph Liquidity's/);
  for (const [k, v] of Object.entries({ transferFeeBasisPoints: 100, migrationSqrtPrice: new pad.BN("123456789012345678") })) assert.equal(pad.sameTerms(C.decode("poolConfig", configData(pad.curveConfig({ ...mt.TERMS, ...terms }), PDA, { [k]: v }).data), { ...mt.TERMS, ...terms }), false, k);
  const good = newConfig(terms); assert.equal((await post({ publicKey: coin.publicKey, terms, newConfig: mine })).config, good);
});
test("who can change the graduation program is read from chain; the preset is checked on chain before anything opens", async () => {
  const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111", data = Keypair.generate().publicKey, boss = Keypair.generate().publicKey, u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const get = async () => (await fn("morph-launch", new Request("https://x/api/morph-launch"))).upgrade;
  assert.equal(await get(), null, "not readable is said, never guessed");
  chain.set(PROGRAM, { owner: LOADER, data: Buffer.concat([u32(2), data.toBuffer()]) }); chain.set(String(data), { owner: LOADER, data: Buffer.concat([u32(3), Buffer.alloc(8), Buffer.from([1]), boss.toBuffer(), Buffer.alloc(9)]) });
  assert.equal(await get(), String(boss)); assert.match(mt.facts(String(boss))[0], new RegExp(`can still be changed, by this Solana account: ${boss}`));
  assert.match(mt.facts("")[0], /^Nobody can change/); assert.match(mt.facts(null)[0], /couldn't be read/);
  assert.match(mt.facts("")[1], /up to about 20% of the SOL it raised/);
  const keep = chain.get(PRESET), set = (x) => chain.set(PRESET, { ...keep, data: encode(dlmmC, "presetParameter2", { ...blank(dlmmC, "presetParameter2", 200), binStep: 400, baseFactor: 2500, filterPeriod: 300, ...x }) });
  for (const [x, ok] of [[{}, true], [{ filterPeriod: 60 }, true], [{ filterPeriod: 59 }, false], [{ filterPeriod: 0 }, false], [{ binStep: 100 }, false], [{ baseFactor: 2000 }, false], [{ collectFeeMode: 1 }, false]]) { set(x); assert.equal(await pad.presetOk(conn), ok, JSON.stringify(x)); }
  set({ filterPeriod: 10 }); await assert.rejects(pad.buildLockPool(conn, { payer: me.publicKey, mint: me.publicKey, priceSol: 1e-7 }), /preset/); chain.set(PRESET, keep);
});
test("sent: recorded and listed with its own numbers; a refused one isn't; another person's or a changed launch is refused", async () => {
  m.clear(); const mint = stock(2001), key = newConfig({ gradCapSol: 600, feeBps: 200 }), prepare = () => post({ ...coin, config: key, devBuySol: 1 }); let r = await prepare(); assert.equal(r.mint, mint, r.error);
  const signed = (who = me) => { const t = txOf(r); try { t.sign([who]); } catch { /* not a signer */ } return Buffer.from(t.serialize()).toString("base64"); };
  assert.equal((await post({ mint, signed: signed(Keypair.generate()) })).status, 400);
  sim.failSend = true; await post({ mint, signed: signed() }); sim.failSend = false; assert.equal((await mm.records()).length, 0);
  assert.deepEqual([...m.keys()], [`free/${mint}`], "refused: its address is free again, and no picture stays"); r = await prepare(); assert.equal(r.mint, mint, r.error);
  const ok = await post({ mint, signed: signed() }); assert.equal(ok.status, 200, ok.error); assert.equal(sent.length, 1);
  assert.deepEqual((await mm.records()).map((x) => [x.mint, x.config]), [[mint, key]]);
  const list = () => fn("morph-coins", new Request("https://x/api/morph-coins")), page = () => fn("morph-coins", new Request(`https://x/api/morph-coins?mint=${mint}`));
  assert.equal((await list()).coins.length, 0, "not on chain yet"); poolAt(mint, key);
  assert.equal((await list()).coins.length, 1);
  const c = (await page()).coin; assert.equal(Math.round(c.terms.gradCapSol), 600); assert.equal(c.terms.feeBps, 200); assert.equal(c.needSol, c.terms.raisedSol); assert.equal(c.lock, "missing");
  // the lock pool: anyone may open a missing one; a wrong-way one is said plainly and can't be opened again
  const lock = await post({ mint, side: "lockpool", publicKey: Keypair.generate().publicKey.toBase58() }, "morph-trade"); assert.equal(lock.status, 200, lock.error);
  const lp = String(pad.lockPoolOf(mint)), pair = (x, y) => ({ owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", data: encode(dlmmC, "lbPair", { ...blank(dlmmC, "lbPair", 1000), tokenXMint: new PublicKey(x), tokenYMint: new PublicKey(y) }) });
  chain.set(lp, pair(SOL, mint)); assert.equal((await page()).coin.lock, "wrong"); assert.match((await post({ mint, side: "lockpool", publicKey: coin.publicKey }, "morph-trade")).error, /wrong way round/);
  chain.set(lp, pair(mint, SOL)); assert.equal((await page()).coin.lock, "ready"); assert.equal((await list()).coins[0].lock, "ready", "the list says it too");
  // what the creator's wallet holds: every account it has for the coin; not read is never shown as nothing
  assert.equal((await page()).coin.creatorPct, 0); sim.held = [100_000_000_000_000n, 55_000_000_000_000n]; assert.equal((await page()).coin.creatorPct, 15.5); sim.held = null; assert.equal((await page()).coin.creatorPct, null); sim.held = [];
  assert.equal((await post({ mint, side: "claim", publicKey: Keypair.generate().publicKey.toBase58() }, "morph-trade")).status, 403);
  assert.equal((await fn("morph-coins", new Request(`https://x/api/morph-coins?mint=${PRESET}`))).status, 404);
});
test("lock pool: the starting price is one parameter; a preset with other terms is refused", async () => {
  const mint = new PublicKey(mm.addressOf(scalar(3001))), at = async (priceSol) => { const t = await pad.buildLockPool(conn, { payer: me.publicKey, mint, priceSol }), d = t.instructions[0].data; return d.readInt32LE(8); };
  const lo = await at(30 / 1e9), hi = await at(400 / 1e9); assert.ok(Math.abs(hi - lo - Math.log(400 / 30) / Math.log(1.04)) <= 1, `${lo} ${hi}`);
  const keep = chain.get(PRESET); chain.set(PRESET, { ...keep, data: encode(dlmmC, "presetParameter2", { ...blank(dlmmC, "presetParameter2", 200), binStep: 100, baseFactor: 10000, filterPeriod: 300 }) });
  await assert.rejects(at(1e-7), /preset/); chain.set(PRESET, keep);
});
test("a coin whose fees are too small for an Evolving Lock: no lock pool, never promised one, by the same rule everywhere", async () => {
  assert.equal(mt.MIN_LOCK_INCOME_SOL, 0.25); assert.ok(mt.paysLock(mt.TERMS));
  assert.ok(mt.paysLock({ feeBps: 100, raisedSol: 62.5 })); assert.ok(!mt.paysLock({ feeBps: 100, raisedSol: 62.4 }));
  m.clear(); const terms = { startCapSol: 30, gradCapSol: 90 }, mint = stock(4001), key = newConfig(terms); assert.ok(!mt.paysLock({ ...mt.TERMS, ...terms }));
  const r = await post({ ...coin, config: key, devBuySol: 2 }); assert.equal(r.status, 200, r.error); assert.equal(r.buyLater, false); assert.deepEqual(names(txOf(r)), ["initializeVirtualPoolWithSplToken", "swap"]);
  assert.ok(!keysIn(txOf(r)).includes(String(pad.lockPoolOf(mint))), "no pool it wouldn't use");
  poolAt(mint, key); await mm.addRecord({ mint, config: key, at: 1 }); chain.set(String(pad.lockPoolOf(mint)), { owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", data: encode(dlmmC, "lbPair", { ...blank(dlmmC, "lbPair", 1000), tokenXMint: new PublicKey(mint), tokenYMint: new PublicKey(SOL) }) });
  assert.equal((await fn("morph-coins", new Request("https://x/api/morph-coins"))).coins[0].lock, "low", "even when someone opens the pool");
  assert.match((await post({ mint, side: "lockpool", publicKey: coin.publicKey }, "morph-trade")).error, /doesn't need a lock pool/);
  for (const l of [mt.lockLine("low"), mt.LOW_LINE]) assert.match(l, /too small to pay for a Morph Evolving Lock.* 7 days after .*anyone can lock all of its liquidity for good in Meteora's pool/);
});
