// Links into /app from other pages (e.g. Discover's /app?pool=<pool>&ca=<mint>). Pure, unit-tested in test/hosted-flow.test.mjs.
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ok = (v) => (typeof v === "string" && B58.test(v.trim()) ? v.trim() : null);

/**
 * ?ca= (or ?mint=) is the coin to fill in; with it, ?pool= is the pool to use for that coin. Without a coin, ?pool=
 * keeps its old meaning (the expert view loads it: /me's Rebalance links), so `pool` is null then.
 * @param {string} search location.search
 * @returns {{ ca: string | null, pool: string | null }}
 */
export function appLink(search) {
  const q = new URLSearchParams(search || "");
  const ca = ok(q.get("ca")) || ok(q.get("mint"));
  return { ca, pool: ca ? ok(q.get("pool")) : null };
}

/** The linked pool, while the coin box still holds the linked coin. */
export const linkedPoolFor = (link, addr) => (link?.ca && link.pool && addr === link.ca ? link.pool : null);
