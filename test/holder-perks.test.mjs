// Phase 9 holder perks (netlify/lib/holder.mjs, keeper-src/holder.mjs) and the share card's hidden vs-holding line for
// Morph's own coin (netlify/lib/share.mjs). Mocks only, no network. Run: node --test test/holder-perks.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  HOLDER_MINT, HOLDER_MIN, MORPH_CUT, HOLDER_CUT, HOLDER_CUT_FACTOR, HOLDER_RECHECK_MS, HOLDER_RETRY_MS, HOLDER_MIN_HOLD_MS, HOLDER_TEXT,
  holdingOf, isHolder, readHolding,
} from "../netlify/lib/holder.mjs";
import { refreshHolder, holderActive, holderSplit, holderBalance, holderNote } from "../keeper-src/holder.mjs";
import { cardModel, MORPH_MINT, SEED, HIDE_VS_HOLD_COINS, hidesVsHold, truthImageLayout } from "../netlify/lib/share.mjs";
import { renderCard } from "../netlify/lib/og-render.mjs";

const W = "DyzQhrt18DbFpBd6WWiVw4gmffEKDDT7Bfb2e3vPpQqX";
const H = 3600_000;
const acct = (amount, { mint = HOLDER_MINT, owner = W, decimals = 6 } = {}) => ({ account: { data: { parsed: { info: { mint, owner, tokenAmount: { amount: String(amount), decimals } } } } } });
const raw = (coins, d = 6) => BigInt(coins) * 10n ** BigInt(d);

test("the numbers: 2,000,000 Morph, 5% normal cut, 2.5% holder cut, 6h checks", () => {
  assert.equal(HOLDER_MINT, MORPH_MINT);
  assert.equal(HOLDER_MIN, 2_000_000);
  assert.equal(MORPH_CUT, 0.05); assert.equal(HOLDER_CUT_FACTOR, 0.5); assert.equal(HOLDER_CUT, 0.025);
  assert.equal(HOLDER_RECHECK_MS, 6 * H); assert.equal(HOLDER_MIN_HOLD_MS, 6 * H); assert.equal(HOLDER_RETRY_MS, 15 * 60_000);
  assert.deepEqual(HOLDER_TEXT, { min: "2,000,000", normal: "5%", holder: "2.5%" });
});

test("holding: every token account of the mint is added up, on the raw amount", () => {
  const h = holdingOf([acct(raw(1_500_000)), acct(raw(500_000))], { wallet: W });
  assert.equal(h.raw, raw(2_000_000)); assert.equal(h.balance, 2_000_000); assert.equal(isHolder(h), true);
  // exactly the threshold counts, one raw unit under doesn't
  assert.equal(isHolder(holdingOf([acct(raw(2_000_000) - 1n)], { wallet: W })), false);
  assert.equal(isHolder(holdingOf([acct(raw(1_999_999))], { wallet: W })), false);
  // no accounts: holds nothing (a good read, not an error)
  assert.deepEqual(holdingOf([], { wallet: W }), { raw: 0n, decimals: 0, balance: 0 });
  assert.equal(isHolder(holdingOf([], { wallet: W })), false);
  // anything odd throws, so the caller keeps the normal cut
  for (const bad of [null, undefined, "x", [acct(5, { mint: "So11111111111111111111111111111111111111112" })], [acct(5, { owner: "11111111111111111111111111111111" })],
    [acct("1.5")], [acct(-1)], [{ account: { data: "raw" } }], [acct(5, { decimals: 6 }), acct(5, { decimals: 9 })]]) {
    assert.throws(() => holdingOf(bad, { wallet: W }), String(JSON.stringify(bad)).slice(0, 60));
  }
});

test("readHolding asks the RPC for the wallet's accounts of the Morph mint and never swallows an error", async () => {
  const pk = (s) => ({ toBase58: () => s });
  let asked = null;
  const conn = { getParsedTokenAccountsByOwner: async (o, f, c) => { asked = { o: o.toBase58(), mint: f.mint.toBase58(), c }; return { value: [acct(raw(3_000_000))] }; } };
  const h = await readHolding(conn, pk(W), pk(HOLDER_MINT));
  assert.deepEqual(asked, { o: W, mint: HOLDER_MINT, c: "confirmed" });
  assert.equal(h.balance, 3_000_000);
  await assert.rejects(readHolding({ getParsedTokenAccountsByOwner: async () => { throw new Error("429"); } }, pk(W), pk(HOLDER_MINT)), /429/);
  await assert.rejects(readHolding({ getParsedTokenAccountsByOwner: async () => ({}) }, pk(W), pk(HOLDER_MINT)), /no token account list/);
});

test("the keeper only takes /api/holder's answer for its own wallet and the Morph mint", () => {
  assert.deepEqual(holderBalance({ wallet: W, mint: HOLDER_MINT, balance: 2_500_000, holder: true }, W), { balance: 2_500_000, holder: true });
  // the API's exact verdict decides, not the rounded balance: 1,999,999.9999995 shows as 2,000,000 but isn't enough
  assert.deepEqual(holderBalance({ wallet: W, mint: HOLDER_MINT, balance: 2_000_000, holder: false }, W), { balance: 2_000_000, holder: false });
  for (const j of [null, {}, { wallet: W, mint: HOLDER_MINT }, { wallet: W, mint: HOLDER_MINT, balance: 2_500_000 }, { wallet: W, mint: HOLDER_MINT, balance: 2_500_000, holder: "yes" }, { wallet: W, mint: HOLDER_MINT, balance: null }, { wallet: W, mint: HOLDER_MINT, balance: "lots" },
    { wallet: W, mint: HOLDER_MINT, balance: -1 }, { wallet: "other", mint: HOLDER_MINT, balance: 9e9, holder: true }, { wallet: W, mint: "other", balance: 9e9, holder: true }, { error: "no Solana RPC reachable right now" }]) {
    assert.throws(() => holderBalance(j, W), JSON.stringify(j));
  }
});

test("holder rate: only at 2M+, seen on two reads 6h apart, cached 6h, fail-closed", async () => {
  let reads = 0, bal = 2_000_000, fail = false;
  const read = async () => { reads++; if (fail) throw new Error("rpc down"); return bal; };
  const t0 = Date.UTC(2026, 11, 18, 12);
  // first read: holding, but not yet seen across 6 hours
  let r = await refreshHolder(null, { now: t0, read });
  assert.equal(reads, 1); assert.equal(r.holding, true); assert.equal(r.since, t0);
  assert.equal(holderActive(r, t0), false);
  // within 6 hours the cache is used: no read, same record, still not active
  for (const dt of [1, 60_000, 3 * H, 6 * H - 1]) {
    const again = await refreshHolder(r, { now: t0 + dt, read });
    assert.equal(again, r); assert.equal(holderActive(again, t0 + dt), false);
  }
  assert.equal(reads, 1);
  // 6 hours on: read again, still holding → the holder rate applies
  r = await refreshHolder(r, { now: t0 + 6 * H, read });
  assert.equal(reads, 2); assert.equal(holderActive(r, t0 + 6 * H), true);
  // a stale record (no refresh for 6h+) doesn't count by itself
  assert.equal(holderActive(r, t0 + 12 * H), false);
  // a failed read: normal cut straight away, retried only after 15 minutes, clock kept
  fail = true;
  r = await refreshHolder(r, { now: t0 + 12 * H, read });
  assert.equal(reads, 3); assert.ok(r.err); assert.equal(holderActive(r, t0 + 12 * H), false); assert.equal(r.since, t0);
  const same = await refreshHolder(r, { now: t0 + 12 * H + 60_000, read });
  assert.equal(same, r); assert.equal(reads, 3);
  fail = false;
  r = await refreshHolder(r, { now: t0 + 12 * H + HOLDER_RETRY_MS, read });
  assert.equal(reads, 4); assert.equal(r.err, null); assert.equal(holderActive(r, t0 + 12 * H + HOLDER_RETRY_MS), true);
  // a read under 2M: off at once and the clock starts over
  bal = 1_999_999.5;
  r = await refreshHolder(r, { now: t0 + 19 * H, read });
  assert.equal(r.holding, false); assert.equal(r.since, null); assert.equal(holderActive(r, t0 + 19 * H), false);
  bal = 5_000_000;
  r = await refreshHolder(r, { now: t0 + 25 * H, read });
  assert.equal(r.since, t0 + 25 * H); assert.equal(holderActive(r, t0 + 25 * H), false);
  r = await refreshHolder(r, { now: t0 + 31 * H, read });
  assert.equal(holderActive(r, t0 + 31 * H), true);
});

test("with the API's answer, holder === true decides (no float rounding)", async () => {
  const t0 = Date.UTC(2026, 11, 18);
  let r = await refreshHolder(null, { now: t0, read: async () => ({ balance: 2_000_000, holder: false }) });
  assert.equal(r.holding, false);
  r = await refreshHolder(null, { now: t0, read: async () => ({ balance: 2_000_000, holder: true }) });
  assert.equal(r.holding, true);
  r = await refreshHolder(r, { now: t0 + 6 * H, read: async () => ({ balance: 2_000_000, holder: true }) });
  assert.equal(holderActive(r, t0 + 6 * H), true);
});

test("the holder rate is said once when it turns on and once when it turns off", async () => {
  // replay what splitNow does: note from state.holderOn, then remember the new state
  const lines = [];
  let state = {}, bal = 3_000_000, fail = false;
  const read = async () => { if (fail) throw new Error("rpc down"); return { balance: bal, holder: bal >= HOLDER_MIN }; };
  const step = async (now) => {
    const rec = await refreshHolder(state.holder || null, { now, read });
    state = { ...state, holder: rec };
    const on = holderActive(rec, now), note = holderNote(state.holderOn, on, rec);
    if (note) { lines.push(note); state = { ...state, holderOn: on }; }
    return on;
  };
  const t0 = Date.UTC(2026, 11, 18);
  assert.equal(await step(t0), false);
  for (let k = 1; k <= 4; k++) await step(t0 + k * H);            // cached, still off: nothing said
  assert.deepEqual(lines, []);
  assert.equal(await step(t0 + 6 * H), true);
  for (let k = 7; k <= 20; k++) await step(t0 + k * H);           // stays on across reads: said once
  assert.deepEqual(lines, ["Holder rate on: this wallet holds 3,000,000 Morph, so Morph's cut of LP fees is halved."]);
  bal = 10;
  for (let k = 0; k < 5; k++) await step(t0 + 24 * H + k * H);   // turns off: said once
  assert.equal(lines.length, 2); assert.equal(lines[1], "Holder rate off: the normal cut applies.");
  // a failed read while on says why
  assert.match(holderNote(true, false, { err: "rpc down" }), /^Holder rate off: couldn't read the wallet's Morph \(rpc down\)/);
  assert.equal(holderNote(undefined, false, {}), null); assert.equal(holderNote(true, true, {}), null);
  // and the keeper keeps that state in state.holderOn
  const src = readFileSync("keeper-src/entry.mjs", "utf8");
  assert.match(src, /const note = holderNote\(state\.holderOn, on, rec\);\n\s+if \(note\) \{ say\(`  \$\{note\}`\); state = \{ \.\.\.state, holderOn: on \}; saveState\(state\); \}/);
});

test("a wallet under 2M never gets it, and a first read that fails gives nothing", async () => {
  const t0 = Date.UTC(2026, 11, 18);
  let r = null;
  for (let i = 0; i < 6; i++) { r = await refreshHolder(r, { now: t0 + i * 6 * H, read: async () => 1_999_999 }); assert.equal(holderActive(r, t0 + i * 6 * H), false); }
  const e = await refreshHolder(null, { now: t0, read: async () => { throw new Error("timed out"); } });
  assert.equal(holderActive(e, t0), false); assert.equal(e.err, "timed out");
  assert.equal(holderActive(null, t0), false); assert.equal(holderActive({}, t0), false);
  // a bad balance from read() is a failed read
  const nan = await refreshHolder(null, { now: t0, read: async () => NaN });
  assert.ok(nan.err); assert.equal(holderActive(nan, t0), false);
});

test("holder split: half of Morph's cut, the difference to the owner, the shape's share unchanged; non-holders untouched", () => {
  const TW = "43pSFBi2K8mQMhdS9xxtYuwHkR6WS8S4MtWcAoqMJqA2", REF = "So11111111111111111111111111111111111111112";
  const plain = { pool: 0.5, owner: 0.45, treasury: 0.05, treasuryWallet: TW, referral: 0, referrer: null };
  // not a holder: the very same object (byte-identical behaviour)
  assert.equal(holderSplit(plain, false), plain);
  assert.equal(holderSplit(null, true), null);
  // no treasury wallet: there is no Morph cut, nothing changes
  const none = { pool: 0.5, owner: 0.5, treasury: 0, treasuryWallet: null, referral: 0, referrer: null };
  assert.equal(holderSplit(none, true), none);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
  const h = holderSplit(plain, true);
  near(h.pool, 0.5); near(h.owner, 0.475); near(h.treasury, 0.025); near(h.referral, 0);
  near(h.pool + h.owner + h.treasury + h.referral, 1); assert.equal(h.holder, true); near(h.normalCut, 0.05); near(h.holderCut, 0.025);
  // with a referrer (3% treasury + 2% referrer): the referrer keeps 2 points, the treasury takes the discount
  const withRef = { pool: 0.5, owner: 0.45, treasury: 0.03, treasuryWallet: TW, referral: 0.02, referrer: REF };
  const hr = holderSplit(withRef, true);
  near(hr.referral, 0.02); near(hr.treasury, 0.005); near(hr.owner, 0.475); near(hr.pool, 0.5); assert.equal(hr.referrer, REF);
  // Morph never gets more than before, for any split
  for (const s of [plain, withRef, { ...plain, pool: 0, owner: 0.95 }, { ...withRef, pool: 0.95, owner: 0 }]) {
    const x = holderSplit(s, true);
    assert.ok(x.treasury <= s.treasury && x.referral <= s.referral && x.owner >= s.owner && x.pool === s.pool);
  }
});

test("the keeper reads the holder balance only for a split that pays Morph, and uses it for that re-morph's split", () => {
  const src = readFileSync("keeper-src/entry.mjs", "utf8");
  assert.match(src, /async function splitNow\(\) \{\n\s+if \(!split\?\.treasuryWallet\) return split;/);
  assert.match(src, /const sx = split && r\.before \? await splitNow\(\) : null;/);
  // the accrual uses the holder-aware split, the payouts still go only to the configured treasury / referrer
  assert.match(src, /owedSol: \(sp\.owedSol \|\| 0\) \+ fy \* sx\.treasury/);
  assert.match(src, /if \(split\?\.treasuryWallet\) await payOne\(price, split\.treasuryWallet, "", "treasury"\);/);
  // the report only gains the holder fields while the rate applies
  assert.match(src, /return h === split \? \{\} :/);
});

test("pages say the same numbers", () => {
  const docs = readFileSync("site/docs.html", "utf8");
  assert.match(docs, /<h2 id="holder-perks">Holder perks<\/h2>/);
  assert.match(docs, /href="#holder-perks">Holder perks<\/a>/);
  assert.match(docs, /2,000,000 Morph or more pays Morph a smaller cut of its LP fees: <b>2\.5% instead of 5%<\/b>/);
  assert.ok(docs.includes(HOLDER_MINT));
  assert.ok(!/\$MORPH|audited/i.test(docs.slice(docs.indexOf('id="holder-perks"'), docs.indexOf('id="stats"'))));
  assert.match(readFileSync("site/live.ts", "utf8"), /LP fee split · Holder rate/);
  assert.match(readFileSync("site/keeper.ts", "utf8"), /Holder rate: this wallet holds/);
});

test("Morph's own share card and preview leave out the vs-holding number; other coins keep it", () => {
  assert.deepEqual(HIDE_VS_HOLD_COINS, [MORPH_MINT]); assert.equal(hidesVsHold(MORPH_MINT), true);
  const OTHER = "So11111111111111111111111111111111111111112", now = Date.UTC(2026, 11, 18, 12);
  const rep = { pool: SEED[0].pool, owner: SEED[0].owner, at: now - 60_000, armor: { range: { pct24h: 96.4 }, truth: { vsHoldSol: -32.1, vsHoldPct: -21.5, vsBasisSol: -30, holdBasisSol: 140, holdBasis: "token", feesSol: 4.2, valueSol: 18.5, days: 9 } } };
  const m = cardModel({ report: rep, symbol: "MORPH", coin: MORPH_MINT, now });
  const all = JSON.stringify(m);
  assert.ok(!/hold|vs |−32|−30|32\.1|21\.5/i.test(all), all);
  assert.notEqual(m.big.tone, "neg");
  assert.equal(m.big.text, "4.200 SOL"); assert.equal(m.big.label, "LP fees earned · 9 days");
  assert.deepEqual(m.cells, [["In range (24h)", "96%"], ["Value now", "18.50 SOL"]]);
  assert.equal(m.metaDescription, "MORPH on Morph: 4.200 SOL in LP fees, 96% in range over 24h, worth 18.50 SOL now.");
  assert.ok(renderCard(m).length > 1000);
  // an old report says so; no range yet says tracking
  const old = cardModel({ report: { ...rep, at: now - 3 * H, armor: { truth: rep.armor.truth } }, symbol: "MORPH", coin: MORPH_MINT, now });
  assert.deepEqual(old.cells, [["In range (24h)", "tracking"], ["Value", "18.50 SOL"]]);
  assert.match(old.metaDescription, /time in range still tracking, worth 18\.50 SOL at the last report\. From the keeper's last report\.$/);
  assert.ok(!/hold/i.test(JSON.stringify(old)));
  // another coin: unchanged, vs holding and the red number still there
  const o = cardModel({ report: rep, symbol: "BONK", coin: OTHER, now });
  assert.match(o.big.label, /vs holding BONK/); assert.equal(o.big.tone, "neg"); assert.match(o.metaDescription, /vs holding BONK/);
  assert.equal(o.cells.length, 3);
  // no Truth Card yet: the fees card, same for both
  const f = cardModel({ report: { pool: rep.pool, owner: rep.owner, at: now, instinct: { feesTotal: 7.19 } }, symbol: "MORPH", coin: MORPH_MINT, now });
  assert.equal(f.big.text, "7.190 SOL"); assert.ok(!/hold/i.test(JSON.stringify(f)));
  // no value reported: no Value cell (never "0 SOL")
  for (const valueSol of [null, undefined]) {
    const nv = cardModel({ report: { ...rep, armor: { range: rep.armor.range, truth: { ...rep.armor.truth, valueSol } } }, symbol: "MORPH", coin: MORPH_MINT, now });
    assert.deepEqual(nv.cells, [["In range (24h)", "96%"]]);
    assert.equal(nv.metaDescription, "MORPH on Morph: 4.200 SOL in LP fees, 96% in range over 24h.");
    assert.ok(!/ 0 SOL|worth/.test(JSON.stringify(nv)));
  }
});

test("the /live Truth Card download leaves out vs-holding for Morph's coin only", () => {
  const OTHER = "So11111111111111111111111111111111111111112";
  const m = truthImageLayout(MORPH_MINT);
  assert.equal(m.hide, true); assert.equal(m.big, "fees");
  assert.ok(!m.cells.includes("hold") && !/hold/i.test(m.subtitle));
  assert.deepEqual(m.cells, ["value", "range", "compounded", "price"]);
  const o = truthImageLayout(OTHER);
  assert.deepEqual(o, { hide: false, subtitle: "Morph liquidity vs simply holding", big: "vs", cells: ["value", "hold", "fees", "range", "compounded", "price"] });
  // cardImage draws from that layout for the page's coin
  const live = readFileSync("site/live.ts", "utf8");
  const img = live.slice(live.indexOf("function cardImage("), live.indexOf("function memory("));
  assert.match(img, /const L = truthImageLayout\(COIN\);/);
  assert.match(img, /if \(L\.big === "fees"\)/);
  assert.match(img, /L\.cells\.map\(/);
  assert.ok(!/\["Holding instead"[^\n]*\]\s*,\s*\["LP fees earned"[^\n]*\]\s*,\s*\n\s*\["Time in range/.test(img), "no fixed cell list");
});

test("/api addresses that don't decode are a 400, not a 502", async () => {
  const { pubkey, HttpError } = await import("../netlify/lib/dlmm.mjs");
  // 44 base58 characters that decode to more than 32 bytes
  const bad = "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
  assert.throws(() => pubkey(bad, "wallet"), (e) => e instanceof HttpError && e.status === 400 && e.message === "invalid wallet");
  assert.throws(() => pubkey("0OIl", "wallet"), (e) => e instanceof HttpError && e.status === 400);
  assert.equal(pubkey(W, "wallet").toBase58(), W);
});
