// Morph Guardian: shared constants for the hosted guardian (guardian-src/) and its API (functions/guardian.mjs).
//
// The guardian is a small program on a server that watches positions whose owners made it their position "operator".
// Meteora's program lets an operator pull a position's liquidity, but only back into the OWNER's own token accounts:
// an attempt to withdraw anywhere else fails with "Withdraw to wrong token account" (tested on mainnet by simulation).
// So the guardian can protect a position in a dump, and can never take the funds.

// The guardian's public key. Its private key is made on the guardian server at install and never leaves it.
// The server is Morph's guardian droplet. If this is ever empty, the site hides the guardian panel.
export const GUARDIAN_PUBKEY = "D7GP66tVcLhSwTAhwcGYfFeE3dgmkhwHhC8veSvXc4mf";

// Byte offset of `operator` in a DLMM PositionV2 account (8-byte discriminator, then lb_pair, owner, liquidity_shares,
// reward_infos, fee_infos, bin ids, timestamps, claimed amounts). Worked out from the program's IDL.
export const OP_OFFSET = 7960;
export const OWNER_OFFSET = 40;

export const DEFAULTS = { drop: 20, window: 15 };
export const DROPS = [10, 15, 20, 25, 30, 40];
export const WINDOWS = [5, 15, 30, 60];

// A rule is either { auto: true } (Jarvis picks it per coin from /api/autotune, the default) or a fixed drop/window.
export function cleanSettings(s) {
  if (s?.auto === true) return { auto: true };
  const drop = Number(s?.drop), window = Number(s?.window);
  return { drop: DROPS.includes(drop) ? drop : DEFAULTS.drop, window: WINDOWS.includes(window) ? window : DEFAULTS.window };
}

// What a wallet signs to change its guardian rule. Signing a message costs nothing and moves nothing.
export function settingsMessage(owner, s, at) {
  if (s?.auto) return `Morph Guardian rule\nwallet: ${owner}\nauto: Jarvis picks the rule for each coin\ntime: ${at}`;
  return `Morph Guardian rule\nwallet: ${owner}\npull if price falls ${s.drop}% within ${s.window} minutes\ntime: ${at}`;
}
