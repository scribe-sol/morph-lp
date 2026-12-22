// "Run it 24/7": the two ways, shown side by side on /keeper, /app and /me, each with a small "?" that says the
// difference. Plain JS with no DOM (test/run-choice.test.mjs).
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const HOSTED_LABEL = "Run it on Morph's servers";
export const DOWNLOAD_LABEL = "Download my keeper";
// what a hosted keeper wallet's Turnkey policy allows (guardian-src/policy.mjs): Meteora moves in this pool, and money
// out only to the owner's own wallet
export const HOSTED_HELP = "Runs 24/7 on Morph's server: nothing to install, nothing to keep open. Your funds sit in a keeper wallet whose rules only let them go into this pool or back to your wallet.";
export const DOWNLOAD_HELP = "Runs on your own computer while it's on. You paste your own wallet's key into a file there (it never leaves your computer), and you can change every setting.";

/** A small "?" that opens a short note: a <details>, so it works with a tap, a click or the keyboard, with no script. */
export const qHelp = (what, text) => `<details class="qhelp"><summary aria-label="What is ${esc(what)}?">?</summary><p role="note">${esc(text)}</p></details>`;
export const hostedHelp = () => qHelp(HOSTED_LABEL, HOSTED_HELP);
export const downloadHelp = () => qHelp(DOWNLOAD_LABEL, DOWNLOAD_HELP);

/** Closes an open "?" note on a tap or click anywhere else, or Esc (which puts the focus back on its "?"). Call once per page. */
export function wireHelp(doc = document) {
  const open = () => [...doc.querySelectorAll("details.qhelp[open]")];
  doc.addEventListener("click", (e) => { for (const d of open()) if (!d.contains(e.target)) d.open = false; });
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape") for (const d of open()) { d.open = false; d.querySelector("summary")?.focus(); } });
}

/** What one press of the hosted button asks the wallet for, given hostedPlan()'s sign ("enroll" | "resume" | null). */
export const hostedAsks = (sign) => sign
  ? "Your wallet asks twice: sign one message (free, it moves nothing), then approve the deposit."
  : "Your keeper wallet is already there: your wallet asks once, to approve the deposit.";
