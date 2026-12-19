// Holder rate on the community keeper's fee split (Phase 9; numbers and rules in netlify/lib/holder.mjs).
//
// At fee-split time the keeper asks whether its wallet holds at least 2,000,000 Morph. A good read is used for 6 hours,
// a failed one means the normal cut (tried again after 15 minutes). The holder rate starts only once two reads at
// least 6 hours apart both saw the wallet holding, with no read between that didn't: a bag borrowed for one read
// doesn't get it. Any read that sees less resets that clock.
//
// Without a treasury wallet in the fee split there is no Morph cut, nothing is read, and nothing changes.
import { HOLDER_MINT, HOLDER_MIN, HOLDER_CUT_FACTOR, HOLDER_RECHECK_MS, HOLDER_RETRY_MS, HOLDER_MIN_HOLD_MS } from "../netlify/lib/holder.mjs";

/**
 * /api/holder's answer → { balance, holder }, only if it is for this wallet and the Morph mint; else it throws.
 * holder is the API's own exact verdict (raw amounts, no float rounding): only `holder === true` counts.
 */
export function holderBalance(j, wallet) {
  const b = Number(j?.balance);
  if (!j || j.wallet !== wallet || j.mint !== HOLDER_MINT || j.balance == null || !Number.isFinite(b) || b < 0 || typeof j.holder !== "boolean") throw new Error("bad holder answer");
  return { balance: b, holder: j.holder === true };
}

/** The keeper log line when the holder rate turns on or off (wasOn: state.holderOn), else null. */
export function holderNote(wasOn, on, rec) {
  if (!!wasOn === !!on) return null;
  if (on) return `Holder rate on: this wallet holds ${Math.floor(Number(rec?.balance) || 0).toLocaleString("en-US")} Morph, so Morph's cut of LP fees is halved.`;
  return `Holder rate off: ${rec?.err ? `couldn't read the wallet's Morph (${rec.err}), so the normal cut applies for now` : "the normal cut applies"}.`;
}

/**
 * Bring the holder record up to date. rec: the last record (state.holder) or null. read(): { balance, holder } from
 * holderBalance (holder decides), or a plain balance in whole coins (then balance >= HOLDER_MIN decides); may throw. Returns the same object when nothing was read (the cache), else a new record:
 * { at, okAt, balance, holding, since, err }.
 */
export async function refreshHolder(rec, { now, read }) {
  const r = rec && typeof rec === "object" ? rec : null;
  if (r && !r.err && Number(r.okAt) > 0 && now - r.okAt < HOLDER_RECHECK_MS && now >= r.okAt) return r;
  if (r && r.err && Number(r.at) > 0 && now - r.at < HOLDER_RETRY_MS && now >= r.at) return r;
  try {
    const v = await read(), obj = v != null && typeof v === "object";
    const balance = Number(obj ? v.balance : v);
    if (!Number.isFinite(balance) || balance < 0) throw new Error("bad balance");
    const holding = obj ? v.holder === true : balance >= HOLDER_MIN;
    // still holding since the last good read (a failed read in between keeps the clock): same start, else now
    const since = holding ? (r && r.holding && Number(r.since) > 0 && r.since <= now ? r.since : now) : null;
    return { at: now, okAt: now, balance, holding, since, err: null };
  } catch (e) {
    // failed: the normal cut until a good read. The holding clock is kept (a failed read says nothing either way).
    return { ...(r || {}), at: now, err: String(e?.message || e).slice(0, 120) };
  }
}

/** The holder rate applies now: the last read is good, recent and holding, and holding was seen across 6 hours. */
export function holderActive(rec, now) {
  if (!rec || rec.err || !rec.holding) return false;
  const okAt = Number(rec.okAt), since = Number(rec.since);
  if (!(okAt > 0 && since > 0) || now < okAt || now - okAt >= HOLDER_RECHECK_MS) return false;
  return okAt - since >= HOLDER_MIN_HOLD_MS;
}

/**
 * The fee split with the holder rate: Morph's cut (treasury + referrer) times HOLDER_CUT_FACTOR. The referrer keeps its
 * share (at most the new cut), the treasury takes the rest of the discount, and what Morph no longer takes goes to the
 * owner. The share back into the shape never changes. Not active: the very same split object.
 */
export function holderSplit(split, active) {
  if (!split || !active || !split.treasuryWallet) return split;
  const t = Number(split.treasury) || 0, r = Number(split.referral) || 0, morph = t + r;
  if (!(morph > 0)) return split;
  const cut = morph * HOLDER_CUT_FACTOR, referral = Math.min(r, cut), treasury = cut - referral;
  return { ...split, owner: (Number(split.owner) || 0) + (morph - cut), treasury, referral, holder: true, normalCut: morph, holderCut: cut };
}
