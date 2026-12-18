// One-click deploy on /app: exactly one confirmation (the final summary, with a "Good to know" list), the existing
// hard refusals still refuse, and Re-morph / other dialogs are untouched. site/deploy-confirm.mjs + site/app.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { goodToKnow, goodToKnowHtml, deploySummaryHtml, pctPlain, severeFlags, severeConfirmHtml } from "../site/deploy-confirm.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// the MORPH-SOL case testers saw: Rug Radar flags + a "not a fee opportunity" read
const MORPH_FLAGS = [
  "84% of this pool's liquidity is held by the wallet that launched the coin",
  "a top liquidity wallet cut its liquidity from 12.4 to 3.1 SOL (at today's price) since 2026-12-10",
];
const MORPH_SUMMARY_LINES = [
  "Open 2 Meteora positions in the shape Morph picked, with <b>0.05 SOL</b> (SOL only, so liquidity goes below the price and buys the coin as it falls).",
  "Meteora also holds about 0.12 SOL as a refundable deposit. Your wallet will show every transaction.",
];

test("Good to know: every warning sign and the fee read, one plain line each", () => {
  const g = goodToKnow({ flags: MORPH_FLAGS, verdict: "no-fees", positionType: "two-sided-narrow", netDayPct: -4.86, regime: "choppy", regimeLine: "Choppy: price swings both ways", profitWarn: "Heads up: at this size this pool likely won't earn more in fees than it costs to run." });
  assert.deepEqual(g, [
    "84% of this pool's liquidity is held by the wallet that launched the coin.",
    "A top liquidity wallet cut its liquidity from 12.4 to 3.1 SOL (at today's price) since 2026-12-10.",
    "Not a fee opportunity right now, so Morph's read is to wait, not deposit now. It would earn about -4.86% a day after impermanent loss.",
  ]);
  // nothing claims safety, nothing hidden
  for (const l of g) assert.doesNotMatch(l, /\bsafe\b|guarantee|audited/i);
});

test("Good to know: thin pool, dead pool, sit-out, running-cost warning, nothing to say", () => {
  assert.deepEqual(goodToKnow({ verdict: "thin", netDayPct: 0.0012 }), ["This pool won't pay much at this size (about 0.0012% a day after impermanent loss). A smaller amount costs less to try."]);
  assert.deepEqual(goodToKnow({ verdict: "no-fees", regime: "dead", regimeLine: "Dead pool: almost no trading in the last day", netDayPct: -0.5 }),
    ["Not a fee opportunity right now, so Morph's read is to wait, not deposit now. Dead pool: almost no trading in the last day."]);
  assert.deepEqual(goodToKnow({ verdict: "pays", positionType: "sit-out", regimeLine: "Dumping: the coin is falling fast." }),
    ["Not a fee opportunity right now, so Morph's read is to wait, not deposit now. Dumping: the coin is falling fast."]);
  assert.deepEqual(goodToKnow({ verdict: "pays", profitWarn: "Heads up: at this size this pool likely won't earn more in fees than it costs to run. Volume is low." }),
    ["At this size this pool likely won't earn more in fees than it costs to run. Volume is low."]);
  assert.deepEqual(goodToKnow({ verdict: "pays", netDayPct: 1.2 }), []);
  assert.equal(goodToKnowHtml([], esc), "");
  // honeypot / authority flags from the coin read are listed too, never dropped
  const hp = goodToKnow({ flags: ["price sites flag it as a honeypot (you may not be able to sell)", "the dev can still freeze holders' coins"] });
  assert.equal(hp.length, 2); assert.match(hp[0], /^Price sites flag it as a honeypot/);
});

test("plain numbers only: no scientific notation", () => {
  assert.equal(pctPlain(-4.86), "-4.86%");
  assert.equal(pctPlain(0.0000123), "0.0000%");
  assert.equal(pctPlain(-0.001), "-0.0010%");
  assert.doesNotMatch(goodToKnow({ verdict: "thin", netDayPct: 1.2e-7 }).join(" "), /e-\d/);
});

test("the summary is one dialog: deploy lines, then Good to know with the warnings, calm (no red)", () => {
  const g = goodToKnow({ flags: MORPH_FLAGS, verdict: "no-fees", netDayPct: -4.86 });
  const html = deploySummaryHtml(MORPH_SUMMARY_LINES, g, esc);
  assert.match(html, /^Open 2 Meteora positions/);
  assert.match(html, /<b>Good to know<\/b>/);
  assert.ok(html.indexOf("Good to know") > html.indexOf("Your wallet will show every transaction"));
  assert.match(html, /84% of this pool&#39;s liquidity is held by the wallet that launched the coin\./);
  assert.match(html, /A top liquidity wallet cut its liquidity/);
  assert.match(html, /about -4\.86% a day after impermanent loss/);
  assert.doesNotMatch(html, /ff8a80|var\(--bad\)|Deploy anyway|Deposit anyway/);
  assert.doesNotMatch(html, /<(p|div|ul|li)\b/); // spans only: confirmBox wraps it in a <p>
  // without anything worth noting, the summary is unchanged
  assert.equal(deploySummaryHtml(MORPH_SUMMARY_LINES, [], esc), MORPH_SUMMARY_LINES.join("<br><br>"));
});

// ---- site/app.ts: the deploy path itself ----
const app = src("site/app.ts");
const body = (name) => { const i = app.indexOf(`async function ${name}(`); assert.ok(i >= 0, name); const j = app.indexOf("\n}\n", i); return app.slice(i, j); };
const morph = body("morphIt");

test("severe flags: honeypot, live mint or freeze authority (from the coin read or Rug Radar); nothing else", () => {
  const severe = [
    "price sites flag it as a honeypot (you may not be able to sell)",
    "the dev can still mint more of this coin",
    "the dev can still freeze holders' coins",
    "the mint authority is live: more of this coin can be made",
    "the freeze authority is live: holders' coins can be frozen",
    "the wallet that launched the coin cut its liquidity from 2.1 to 0.3 SOL (at today's price) since 2026-12-15",
  ];
  const mild = [
    ...MORPH_FLAGS,
    "this pool has almost no liquidity in it",
    "the coin graduated only 5 hours ago: new coins often fall hard in their first day or two, and liquidity below the price buys all the way down",
    "the coin is down 32% in the last 6 hours: starting into a fall means the SOL side keeps buying as it drops",
  ];
  assert.deepEqual(severeFlags([...mild, ...severe]), severe);
  assert.deepEqual(severeFlags(mild), []);
  assert.equal(severeConfirmHtml(MORPH_FLAGS, esc), null); // MORPH-SOL: no separate confirm
  const h = severeConfirmHtml([...MORPH_FLAGS, "the freeze authority is live: holders' coins can be frozen"], esc);
  assert.match(h, /The freeze authority is live: holders&#39; coins can be frozen\./);
  assert.match(h, /Deploy anyway\?$/);
  assert.doesNotMatch(h, /84%|top liquidity wallet/); // only the severe ones in that confirm
});

// Walks the deploy path's dialogs in order: each confirmBox after the coin is read, with the condition it sits under.
// A dialog inside `if (severe) { ... }` runs only for severe flags; the rest always run.
function dialogsAfterRead(flags) {
  const afterRead = morph.slice(morph.indexOf('S.step("Reading the coin")'));
  const out = [];
  for (const m of afterRead.matchAll(/confirmBox\(/g)) {
    const before = afterRead.slice(0, m.index);
    const guarded = /if \(severe\) \{\s*const ok = await $/.test(before);
    if (guarded && !severeConfirmHtml(flags, esc)) continue;
    out.push(afterRead.slice(m.index, m.index + 60));
  }
  return out;
}

test("deploy (morphIt): a normal pool with warnings and bad fees (MORPH-SOL) gets exactly one dialog", () => {
  const d = dialogsAfterRead(MORPH_FLAGS);
  assert.equal(d.length, 1);
  assert.match(d[0], /^confirmBox\(deploySummaryHtml\(lines, good, esc\)/);
  const afterRead = morph.slice(morph.indexOf('S.step("Reading the coin")'));
  assert.equal((afterRead.match(/confirmBox\(/g) ?? []).length, 2, "the summary, plus the severe-only confirm");
  assert.match(afterRead, /goodToKnow\(\{ flags: rd\?\.flags \?\? \[\], verdict: ec\.verdict, positionType: type/);
  assert.doesNotMatch(app, /Deposit anyway|Don't deposit|Deploy a minimal position/);
  // the summary comes before anything is swapped or opened
  const c = afterRead.indexOf("confirmBox(deploySummaryHtml");
  assert.ok(c < afterRead.indexOf("minOutCoin: quote?.minOutCoin"));
  assert.ok(c < afterRead.indexOf("openLegs(owner, legs"));
  // before the coin read, only the existing ones: a new pool (no pool yet); a failed genome link asks in genomeLinkReady
  const beforeRead = morph.slice(0, morph.indexOf('S.step("Reading the coin")'));
  assert.equal((beforeRead.match(/confirmBox\(/g) ?? []).length, 1);
  assert.match(beforeRead, /This coin has no Meteora pool yet/);
});

test("deploy (morphIt): a severe flag gets its own Deploy anyway confirm first, then the summary", () => {
  const d = dialogsAfterRead([...MORPH_FLAGS, "price sites flag it as a honeypot (you may not be able to sell)"]);
  assert.equal(d.length, 2);
  assert.match(d[0], /^confirmBox\(severe, \{ yes: "Deploy anyway", no: "Stop" \}\)/);
  assert.match(d[1], /^confirmBox\(deploySummaryHtml/);
  // Stop really stops, before the shape search
  assert.match(morph, /if \(!ok\) throw new Error\(`Stopped: \$\{severeFlags\(rd\.flags\)\.join\("; "\)\}\. Nothing was deposited\.`\)/);
  assert.ok(morph.indexOf("confirmBox(severe") < morph.indexOf('S.step("Finding the best liquidity shape")'));
});

test("deploy (morphIt): the existing hard refusals still refuse, before the confirmation", () => {
  const c = morph.indexOf("confirmBox(deploySummaryHtml");
  const refusals = [
    "throw new Error(`You set ${fmt(coinIn)} ${symC} to put in, but this wallet holds",
    "if (bal.sol < solNeed) throw new Error(",
    "throw new Error(\"The shape that won has no coin side, so there's nowhere to put the tokens. Nothing was deposited.\")",
    "throw new Error(\"The shape that won has no SOL side, so there's nowhere to put the SOL. Nothing was deposited.\")",
    "throw new Error(\"Nothing to deposit: set an amount above zero.\")",
    "throw new Error(\"No price for this coin yet.",
  ];
  for (const r of refusals) { const i = morph.indexOf(r); assert.ok(i >= 0, `still refuses: ${r}`); assert.ok(i < c, `refuses before the confirmation: ${r}`); }
  // and Cancel still stops it with nothing deposited
  assert.match(morph, /if \(!ok\) throw new Error\("Stopped before depositing\. Nothing was deposited\."\)/);
});

test("other flows keep their own dialogs: Re-morph, advanced deploy, Run it 24/7, withdraw", () => {
  assert.match(app, /confirmBox\(`Re-morph \$\{tracked\}\? Morph will withdraw them/);
  assert.match(body("deploy"), /confirmBox\(`Open \$\{legs\.length\} Meteora positions in/);
  assert.match(app, /confirmBox\("Stop Morph and send everything in your keeper wallet back to your wallet\?/);
  assert.match(app, /if \(plan\.blocked\) \{ toast\(esc\(plan\.blocked\), "err"\)/);
});

test("the inline Heads up line under the inputs is neutral, not red", () => {
  const html = src("site/app.html");
  const pw = html.match(/\.profitline \.pwarn\{[^}]*\}/)?.[0] ?? "";
  assert.ok(pw, "pwarn style present");
  assert.doesNotMatch(pw, /--bad|ff8a80|red/);
  assert.match(pw, /color:var\(--mute\)/);
  assert.doesNotMatch(html, /\.profitline \.pv\.poor::before\{background:var\(--bad\)\}/);
});
