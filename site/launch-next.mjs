// "Next steps" on /launch: what a coin launched here still needs (Morph liquidity, a keeper, an Evolving Lock).
// Plain JS with no DOM, so test/launch-next.test.mjs runs it in Node.
const KEY = "morph_launches", B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isAddr = (s) => typeof s === "string" && B58.test(s);

/** Coins launched from this browser, newest first. */
export function launches(store) {
  try { const l = JSON.parse(store.getItem(KEY) || "[]"); return Array.isArray(l) ? l.filter((x) => x && isAddr(x.mint) && isAddr(x.owner)) : []; } catch { return []; }
}
export function rememberLaunch(store, { mint, owner, symbol = "" }) {
  try { store.setItem(KEY, JSON.stringify([{ mint, owner, symbol: String(symbol).slice(0, 10) }, ...launches(store).filter((x) => x.mint !== mint)].slice(0, 10))); } catch { /* storage unavailable: the steps show until the page closes */ }
}

/**
 * This wallet's pool for the coin, from what could be read. pools: candidates [{ pool, positions }] (positions null =
 * unread), the coin's standard Morph pool first · unread: a pool lookup failed.
 * → { pool, positions, unread }: the one with this wallet's liquidity, else the first. A failed read is never "no pool".
 */
export function pickPool({ pools = [], unread = false }) {
  const mine = pools.find((p) => p.positions > 0);
  if (mine) return { pool: mine.pool, positions: mine.positions, unread: false };
  const pool = pools[0]?.pool ?? null;
  const miss = unread || pools.some((p) => p.positions == null);
  return { pool, positions: pool && !miss ? 0 : null, unread: miss };
}
/** Time until the next read: 20 s at first, slower each time, at most 2 minutes. */
export const nextWait = (n) => Math.min(120_000, Math.round(20_000 * 1.4 ** Math.max(0, n)));

/**
 * The steps for one coin. pool, positions, unread: from pickPool · lock: /api/lock "ready" for that pool, or null
 * (couldn't be read) · loading: nothing has been read yet.
 * → [{ id, title, text, href, action, done, open }]
 */
export function nextSteps({ mint, pool = null, positions = null, unread = false, lock = null, loading = false }) {
  const placed = positions > 0, q = `${mint}${pool ? `&pool=${pool}` : ""}`;
  return [
    { id: "liquidity", title: "Add Morph liquidity", done: placed, open: !loading, href: unread ? (pool ? `/app?pool=${pool}#positions` : "/me") : `/app?ca=${q}`, action: placed ? "Open" : unread ? "Check my liquidity" : "Add liquidity",
      text: loading ? "Checking…" : placed ? "Your liquidity is in the pool."
        : unread ? "Couldn't check whether your liquidity is in already. Look before you add more."
          : `${pool ? "Puts your SOL in the coin's Meteora pool" : "Opens a Meteora coin/SOL pool next to the launchpad's and puts your SOL in it"}. Keep back what you want to lock: a lock is filled from your wallet, not from this liquidity.` },
    { id: "keeper", title: "Run it 24/7", done: false, open: placed, href: `/keeper?mint=${q}`, action: "Pick how it runs",
      text: placed ? "Morph's servers or your own computer re-shape the liquidity as price moves." : "After you add liquidity." },
    { id: "lock", title: "Lock liquidity (optional)", done: false, open: !!(pool && lock?.ready), href: pool ? `/lock?pool=${pool}` : "/lock", action: "Set up the lock",
      text: loading ? "Checking…" : !pool ? "After the pool is open and someone has traded in it."
        : !lock ? "Couldn't check the pool right now."
          : lock.ready ? "The pool is ready. An Evolving Lock takes coin, SOL or both from your wallet, and nobody can withdraw it before the unlock date."
            : lock.message },
  ];
}
