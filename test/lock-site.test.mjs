// /lock (Evolving Lock page): required wording, one-at-a-time signing, Permanent = lockDays 0, the route, the 409 path.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../site/lock.html", import.meta.url), "utf8");
const ts = readFileSync(new URL("../site/lock.ts", import.meta.url), "utf8");
const toml = readFileSync(new URL("../netlify.toml", import.meta.url), "utf8");
const build = readFileSync(new URL("../site/build.ts", import.meta.url), "utf8");

test("lock.html says what it is, what it can't do, and the review status", () => {
  for (const s of ["SOL to the same or lower prices", "the coin to the same or higher prices", "never comes out before the unlock date", "Swap fees go to the dev",
    "it can't chase the price", "AI-reviewed. Not audited by a human firm.", "Liquidity stays in the pool; its value can still change.",
    "Coming soon: the Evolving Lock is being reviewed", "Permanent", "None", "This wallet", "Another address"]) assert.ok(html.includes(s), s);
  for (const s of [/free money/i, /\baudited by\b(?! a human firm)/i]) assert.doesNotMatch(html, s);
  assert.ok(html.includes('src="/lock.js"'));
});

test("lock.ts signs one at a time in order, never batch-signs", () => {
  assert.match(ts, /signEachInOrder\(/);
  assert.doesNotMatch(ts, /signAllTransactions|signAll\b/);
});

test("Permanent sends lockDays 0; the 409 not-deployed path shows coming soon", () => {
  assert.match(ts, /if \(permanent\(\)\) return 0;/);
  assert.match(ts, /lockDays: d,/);
  assert.match(ts, /lockDays: 0/);
  assert.match(ts, /status === 409\) \{? ?comingSoon\(\)/);
  assert.match(ts, /\/run\?coin=/);
});

test("/lock route and build entry exist", () => {
  assert.match(toml, /from = "\/lock"\s+to = "\/lock\.html"\s+status = 200/);
  assert.match(build, /"bond", "lock"/);
});
