// Holder perks (Phase 9). A wallet holding at least HOLDER_MIN Morph pays Morph a smaller cut of its LP fees.
//
// Today Morph's only cut is the community keeper's fee split: a fixed 5% of the LP fees each re-morph claims goes to
// the Morph treasury (or 3% to the treasury and 2% to the wallet that referred the LP). Hosted keepers ("Run it here")
// and dev keepers have no fee split, so there is nothing to discount there.
//
// The holder rate halves that cut: 2.5% instead of 5%. A referrer still gets its 2 points; the treasury takes the
// whole discount (0.5% instead of 3%). The LP's chosen share back into the shape doesn't change; what Morph no
// longer takes stays in the LP's wallet.
//
// Plain JS with no imports: the keeper (keeper-src/holder.mjs), the API (netlify/functions/holder.mjs) and the pages
// (site/keeper.ts, site/live.ts) share these numbers.

export const HOLDER_MINT = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
/** Morph (whole coins) the wallet must hold, in its own token accounts. Morph inside liquidity positions doesn't count. */
export const HOLDER_MIN = 2_000_000;
/** Morph's normal cut of a community keeper's LP fees (treasury + referrer together). */
export const MORPH_CUT = 0.05;
/** The holder rate is this share of the normal cut. */
export const HOLDER_CUT_FACTOR = 0.5;
export const HOLDER_CUT = MORPH_CUT * HOLDER_CUT_FACTOR; // 0.025
/** A good balance read is used for this long before the keeper reads again. */
export const HOLDER_RECHECK_MS = 6 * 3600_000;
/** After a failed read (normal cut meanwhile), wait this long before trying again. */
export const HOLDER_RETRY_MS = 15 * 60_000;
/** The holder rate starts once two reads at least this far apart both saw the wallet holding, with no read between that didn't. */
export const HOLDER_MIN_HOLD_MS = 6 * 3600_000;

const pctOf = (x) => `${Math.round(x * 1000) / 10}%`;
export const HOLDER_TEXT = {
  min: HOLDER_MIN.toLocaleString("en-US"),
  normal: pctOf(MORPH_CUT),
  holder: pctOf(HOLDER_CUT),
};

/**
 * The wallet's holding from getParsedTokenAccountsByOwner(wallet, { mint }).value. Every account must be a parsed token
 * account of this mint owned by this wallet, with a whole-number raw amount; anything else throws (the caller then
 * uses the normal cut). → { raw: bigint, decimals, balance: number (whole coins) }
 */
export function holdingOf(accounts, { wallet, mint = HOLDER_MINT }) {
  if (!Array.isArray(accounts)) throw new Error("no token account list");
  let raw = 0n, decimals = null;
  for (const a of accounts) {
    const info = a?.account?.data?.parsed?.info, amt = info?.tokenAmount;
    if (!info || info.mint !== mint || info.owner !== wallet || !amt || typeof amt.amount !== "string" || !/^\d+$/.test(amt.amount)) throw new Error("unexpected token account");
    const d = Number(amt.decimals);
    if (!Number.isInteger(d) || d < 0 || d > 18 || (decimals != null && d !== decimals)) throw new Error("unexpected token decimals");
    decimals = d; raw += BigInt(amt.amount);
  }
  if (decimals == null) return { raw: 0n, decimals: 0, balance: 0 };
  const unit = 10n ** BigInt(decimals);
  return { raw, decimals, balance: Number(raw / unit) + Number(raw % unit) / Number(unit) };
}

/** At least HOLDER_MIN whole coins, compared on the raw amount (no rounding). */
export function isHolder({ raw, decimals }) {
  return typeof raw === "bigint" && Number.isInteger(decimals) && raw >= BigInt(HOLDER_MIN) * 10n ** BigInt(decimals);
}

/**
 * Read a wallet's Morph from Solana: every token account of the mint it owns. The RPC picks the mint's own token
 * program for a mint filter, so classic SPL and Token-2022 accounts are both covered. Errors are not swallowed.
 * conn: a web3.js Connection, owner and mint: PublicKeys.
 */
export async function readHolding(conn, owner, mint) {
  const res = await conn.getParsedTokenAccountsByOwner(owner, { mint }, "confirmed");
  return holdingOf(res?.value, { wallet: owner.toBase58(), mint: mint.toBase58() });
}
