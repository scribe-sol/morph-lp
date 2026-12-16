// Hosted keepers ("Run it here"): Morph Guardian runs the keeper for you, from a keeper wallet that lives in Turnkey.
// Shared by the site's API (functions/hosted.mjs), the page (site/run.ts) and the guardian (guardian-src/hosted.mjs).
//
// Every request a user makes is a message signed by their own wallet (costs nothing, moves nothing). Every update the
// guardian makes is signed by the guardian key. Both sides check both signatures, so neither the site nor anyone
// in between can make the guardian create, start or empty a keeper wallet that its owner didn't ask for.

// Off until Morph Guardian's Turnkey self-test has passed on the live server; then flipped to true.
export const HOSTED_OPEN = false;

export const HOSTED_ACTIONS = ["enroll", "withdraw", "resume"];
export const SIGN_WINDOW_MS = 10 * 60_000; // a signed request is good for 10 minutes

/** What the owner signs. */
export function hostedMessage(action, { owner, pool, at }) {
  const what = {
    enroll: "Create my Morph keeper wallet for this pool. Morph Guardian may run the keeper in it: Meteora moves in this pool only, money out only to my wallet.",
    withdraw: "Stop my hosted Morph keeper and send everything in its keeper wallet back to my wallet.",
    resume: "Start my hosted Morph keeper again.",
  }[action];
  if (!what) throw new Error("unknown action");
  return `Morph hosted keeper: ${action}\n${what}\nwallet: ${owner}\npool: ${pool}\ntime: ${at}`;
}

/** What the guardian signs when it reports back. */
export function guardianMessage(update) {
  const { owner, pool, status, keeper = "", subOrgId = "", at, note = "" } = update;
  return `Morph Guardian hosted update\nwallet: ${owner}\npool: ${pool}\nstatus: ${status}\nkeeper: ${keeper}\nturnkey: ${subOrgId}\nnote: ${String(note).slice(0, 200)}\ntime: ${at}`;
}

export const STATUSES = ["creating", "ready", "running", "withdrawing", "withdrawn", "failed"];
