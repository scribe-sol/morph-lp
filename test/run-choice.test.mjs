// "Run it 24/7": Run it on Morph's servers next to Download my keeper, each with a "?" (site/run-choice.mjs), on /keeper,
// /app and /me. Offline: the pure helpers, plus how the pages wire them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HOSTED_LABEL, DOWNLOAD_LABEL, HOSTED_HELP, DOWNLOAD_HELP, qHelp, hostedHelp, downloadHelp, hostedAsks } from "../site/run-choice.mjs";

const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("the ?: a <details> with an aria-label, so a tap, a click or the keyboard opens it with no script", () => {
  const h = hostedHelp();
  assert.match(h, /^<details class="qhelp"><summary aria-label="What is Run it on Morph&#39;s servers\?">\?<\/summary><p role="note">/);
  assert.ok(h.includes("Runs 24/7 on Morph&#39;s server"));
  assert.ok(downloadHelp().includes(`aria-label="What is ${DOWNLOAD_LABEL}?"`));
  assert.ok(downloadHelp().includes("your own computer"));
  assert.equal(qHelp("<b>", "x\"y"), '<details class="qhelp"><summary aria-label="What is &#60;b&#62;?">?</summary><p role="note">x&#34;y</p></details>', "escaped");
  // short: one or two plain lines each
  for (const t of [HOSTED_HELP, DOWNLOAD_HELP]) assert.ok(t.length < 200 && t.split(". ").length <= 3, t);
  // what the hosted note promises is what the keeper wallet's Turnkey policy enforces (guardian-src/policy.mjs)
  const pol = src("guardian-src/policy.mjs");
  assert.ok(pol.includes("// SOL: only into the keeper's own wrapped-SOL account, or out to the owner"));
  assert.ok(pol.includes("// the coin: only out to the owner's own token account"));
});

test("approvals: twice for a new or stopped keeper (sign a message, approve the deposit), once when it's already there", () => {
  assert.match(hostedAsks("enroll"), /asks twice: sign one message \(free, it moves nothing\), then approve the deposit/);
  assert.match(hostedAsks("resume"), /asks twice/);
  assert.match(hostedAsks(null), /asks once, to approve the deposit/);
});

test("/keeper: both buttons side by side in one card, hosted first and primary, Download my keeper the same button as before", () => {
  const html = src("site/keeper.html"), k = src("site/keeper.ts");
  assert.match(html, /<div id="log"><\/div>\n\s*<div id="hrun" class="card" hidden><\/div>\n\s*<div id="kset" hidden>/);
  assert.match(html, /<button class="btn primary" type="button" id="dl" hidden>Download my keeper<\/button>/, "EVM and the Hook keep it in Keeper settings");
  assert.match(html, /<script src="https:\/\/unpkg\.com\/@solana\/web3\.js@1\.99\.0\/lib\/index\.iife\.min\.js"><\/script>\n<script src="\/keeper\.js"><\/script>/, "the deposit is a web3.js Transaction");
  assert.ok(!/Advanced/.test(html), "nothing hidden under Advanced");
  assert.match(k, /<div class="runpick"><span><button class="btn primary" type="button" id="hgo"\$\{hosted && !full \? "" : " disabled"\}>\$\{full \? "Full right now" : esc\(HOSTED_LABEL\)\}<\/button>\$\{hostedHelp\(\)\}<\/span><span id="hdlslot"><\/span><\/div>/);
  assert.match(k, /dl\.className = "btn"; dl\.textContent = DOWNLOAD_LABEL; dl\.hidden = false; slot\.appendChild\(dl\); slot\.insertAdjacentHTML\("beforeend", downloadHelp\(\)\);/);
  // the card is shown after every Solana lookup, whatever keeper-setup found (hosted needs no liquidity in the wallet)
  assert.match(k, /await lookupSol\(mint, owner\);\n  \/\/ [^\n]*\n  if \(seq === lookupSeq\) await showChoice\(mint\);/);
  assert.match(k, /async function download\(\) \{\n  if \(!setup\) \{ if \(noDownloadWhy\) log\(noDownloadWhy, "err"\); return; \}/, "download says why it can't build");
  assert.match(k, /\$\("log"\)\.innerHTML = ""; setup = null; showDl\(false\); hideChoice\(\); hookMode = false;/, "a network switch puts the button back");
});

test("/keeper hosted press: the shared hosted steps, SOL only, Jarvis defaults, exact deposit to the keeper wallet shown", () => {
  const k = src("site/keeper.ts");
  const run = k.slice(k.indexOf("async function runHosted()"), k.indexOf("async function download()"));
  for (const f of ["parseAmount(", 'hostedDeposit({ mix: "sol"', "walletBtn.connect()", "listKeepers(owner)", 'hostedPlan(rec, "sol")', "signHosted({", "waitForKeeper({", "sendDeposit({"]) assert.ok(run.includes(f), f);
  assert.match(run, /expect: \{ keeper, exact: true \}/);
  // nothing but the deposit choice, what's put in and (when ticked and offered) the SOL-only wall: the rest are the hosted keeper's defaults
  assert.match(run, /startOptions\(\{ mix: "sol", deposit: \{ sol: dep\.sol, coin: 0, price: h\.price, at: Date\.now\(\) \},/);
  assert.ok(!/genome|router|sniper|dlmmPro/.test(run), "no extra options");
  assert.match(run, /hostedErrorText\(e\)/);
  // the hosted keeper's settings: Jarvis and Auto on (guardian-src/hosted.mjs, unchanged)
  assert.match(src("guardian-src/hosted.mjs"), /jarvis: \{ enabled: true \}/);
});

test("/me: the position card shows both ways side by side, each with its ?", () => {
  const me = src("site/me.ts");
  assert.ok(me.includes('href="/keeper?mint=${esc(p.coin)}&owner=${esc(shown)}&pool=${esc(p.pool)}&how=hosted">${HOSTED_LABEL}</a>${hostedHelp()}'));
  assert.ok(me.includes('href="/keeper?mint=${esc(p.coin)}&owner=${esc(shown)}&pool=${esc(p.pool)}&how=download">${DOWNLOAD_LABEL}</a>${downloadHelp()}'));
  assert.ok(!me.includes(">Run it 24/7</a>"));
  assert.match(src("site/styles.css"), /details\.qhelp>p\{position:absolute/);
  assert.equal(HOSTED_LABEL, "Run it on Morph's servers");
});
