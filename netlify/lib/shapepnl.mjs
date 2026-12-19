// Profit and loss of every wallet Morph has built a shape for, from Meteora's own indexer: the same numbers as the PNL
// card on /me (netlify/functions/pnl.mjs), for /api/project-stats' "shapes" section.
//
// Why: the main stats only count keepers that send Morph a signed report. A wallet that set a Morph shape from the site,
// or runs a keeper without reports, never shows there. Every wallet+pool Morph built a shape for is in the coins registry
// (netlify/functions/rebalance.mjs registers it), so this reads those from Meteora instead.
//
// What it is: PNL = value now + withdrawn + fees − deposited, each valued in SOL when it happened (Meteora's numbers),
// for every position the wallet ever had in that pool, open and closed. Not "vs holding". Not checked against Morph's
// own reports: Meteora's data, labelled as such. No wallet ever leaves this module (rows carry the pool only).
//
// Cost: per wallet two requests (open positions, closed pools page 1; more closed pages only if Meteora says there are),
// at most one look per wallet per ttlMs, cached in one blob. concurrency 4, each request bounded by timeoutMs, the run by
// startedAt + deadlineMs. A failed look keeps the last good one for up to staleMs. Nothing here throws.
const MIN = 60_000, HOUR = 60 * MIN;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SHAPES_STORE = "shape-pnl";
export const SHAPES_KEY = "v1";
export const SHAPES_DEFAULTS = { ttlMs: 10 * MIN, staleMs: 6 * HOUR, maxWallets: 80, concurrency: 4, timeoutMs: 4_000, deadlineMs: 7_000, closedPages: 3, top: 8 };
const API = "https://dlmm.datapi.meteora.ag";
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r6 = (x) => Math.round(n(x) * 1e6) / 1e6;
const withTimeout = (p, ms) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); })]).finally(() => clearTimeout(t)); };

/** One pool's PNL from Meteora's open row and closed row (either may be null): the PNL card's math, shared with /api/pnl. */
export function pnlFrom(o, c) {
  const now = o ? {
    pnlSol: n(o.pnlSol), pnlUsd: n(o.pnl), pct: n(o.pnlSolPctChange),
    valueSol: n(o.balancesSol), valueUsd: n(o.balances),
    feesSol: n(o.unclaimedFeesSol), feesUsd: n(o.unclaimedFees),
    depositSol: n(o.totalDepositSol), positions: n(o.openPositionCount),
  } : null;
  // % is PNL over what's still in (deposited − withdrawn); none when more came out than went in
  const pnlSol = (now?.pnlSol ?? 0) + n(c?.pnlSol);
  const deposited = (now?.depositSol ?? 0) + n(c?.totalDepositSol);
  const netIn = deposited - n(c?.totalWithdrawalSol);
  const all = {
    pnlSol, pnlUsd: (now?.pnlUsd ?? 0) + n(c?.pnlUsd),
    pct: netIn > 1e-9 ? (pnlSol / netIn) * 100 : null,
    valueSol: now?.valueSol ?? 0, valueUsd: now?.valueUsd ?? 0,
    feesSol: n(c?.totalFeeSol) + (now?.feesSol ?? 0), feesUsd: n(c?.totalFeeUsd ?? c?.totalFee) + (now?.feesUsd ?? 0),
    netInSol: netIn, depositedSol: deposited,
  };
  return { now, all };
}

async function getJson(fetchFn, url, timeoutMs) {
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  const r = await fetchFn(url, { headers: { accept: "application/json" }, ...(signal ? { signal } : {}) });
  if (!r || !r.ok) throw new Error(`http ${r?.status ?? "?"}`);
  return r.json();
}

/** Meteora's open + closed rows for one wallet: { open: [...], closed: [...] }. Throws on a failed request. */
export async function lookWallet(user, { fetchFn = fetch, timeoutMs = SHAPES_DEFAULTS.timeoutMs, closedPages = SHAPES_DEFAULTS.closedPages } = {}) {
  const closedP = (async () => {
    const out = [];
    for (let page = 1; page <= closedPages; page++) {
      const j = await getJson(fetchFn, `${API}/portfolio?user=${user}&page=${page}&page_size=100`, timeoutMs);
      out.push(...(Array.isArray(j?.pools) ? j.pools : []));
      if (!j?.hasNext) break;
    }
    return out;
  })();
  // both together, so one failing never leaves the other's rejection unhandled
  const [open, closed] = await Promise.all([getJson(fetchFn, `${API}/portfolio/open?user=${user}&page_size=100`, timeoutMs), closedP]);
  return { open: Array.isArray(open?.pools) ? open.pools : [], closed };
}

// Registry entries made before this count as they are; newer ones only once the wallet really sent a Morph transaction
// (netlify/functions/send.mjs marks it) or has a signed keeper report: building a shape is unsigned, so anyone could
// register someone else's wallet, and its whole PNL would land in the users' numbers.
export const SENT_CUTOVER = Date.UTC(2026, 11, 20);

/**
 * Which wallet+pool pairs to look at, and whose they are.
 * coins: registry entries { pool, owner, first }; hosted: hosted records { pool, keeper, owner } (a hosted keeper's positions
 * sit in its keeper wallet; it is the project's when its owner is). sent: { wallet: Set(pools it sent a Morph tx for) };
 * reported: Set("<pool>:<wallet>") with a stored signed report. Scope: "project" (projectWallets) or "users".
 * who: the person behind the wallet (a hosted keeper's owner), for counting wallets. Project and hosted first, then newest.
 */
export function shapeCandidates({ coins = [], hosted = [], projectWallets = [], sent = {}, reported = new Set() }) {
  const proj = new Set(projectWallets), out = new Map();
  for (const c of coins || []) {
    if (!c || !B58.test(c.pool || "") || !B58.test(c.owner || "")) continue;
    const key = `${c.pool}:${c.owner}`;
    const ok = proj.has(c.owner) || n(c.first) < SENT_CUTOVER || sent?.[c.owner]?.has?.(c.pool) || reported?.has?.(key);
    if (ok) out.set(key, { pool: c.pool, wallet: c.owner, who: c.owner, mint: B58.test(c.mint || "") ? c.mint : null, scope: proj.has(c.owner) ? "project" : "users", rank: proj.has(c.owner) ? 0 : 2, last: n(c.last) });
  }
  for (const h of hosted || []) if (h && B58.test(h.pool || "") && B58.test(h.keeper || "")) {
    const key = `${h.pool}:${h.keeper}`;
    out.set(key, { pool: h.pool, wallet: h.keeper, who: B58.test(h.owner || "") ? h.owner : h.keeper, mint: out.get(key)?.mint ?? null,
      scope: proj.has(h.owner) || proj.has(h.keeper) ? "project" : "users", rank: 1, last: Infinity });
  }
  return [...out.values()].sort((a, b) => a.rank - b.rank || b.last - a.last).map(({ rank, last, ...c }) => c);
}

const sumOf = (rows) => {
  const s = { wallets: new Set(rows.map((r) => r.who ?? r.wallet)).size, pools: rows.length, pnlSol: 0, feesSol: 0, valueSol: 0, depositedSol: 0, winning: 0, open: 0 };
  for (const r of rows) { s.pnlSol += r.pnlSol; s.feesSol += r.feesSol; s.valueSol += r.valueSol; s.depositedSol += r.depositedSol; if (r.pnlSol > 0) s.winning++; if (r.open) s.open++; }
  for (const k of ["pnlSol", "feesSol", "valueSol", "depositedSol"]) s[k] = r6(s[k]);
  return s;
};

/**
 * The "shapes" section: { at, source, definition, byScope: { users, project }, top: [...users' best by PNL], summary }.
 * cache: { load(), save(v) } (one blob: { [wallet]: { at, ok, open, closed } }). symbols: { mint: ticker } (best effort).
 */
export async function shapePnl({ coins, hosted, projectWallets, sent = {}, reported = new Set(), privateWallets = [], symbols = {}, cache = null, now = Date.now(), opts = {} }) {
  const o = { ...SHAPES_DEFAULTS, ...opts }, startedAt = o.startedAt ?? Date.now(), fetchFn = o.fetchFn || fetch;
  const summary = { wallets: 0, looked: 0, cached: 0, stale: 0, failed: 0, skipped: 0 };
  const cands = shapeCandidates({ coins, hosted, projectWallets, sent, reported });
  // a cache that can't be read is never overwritten (that would drop every other wallet's last good look)
  let saved = {}, loadFailed = false;
  try { saved = (cache && (await withTimeout(Promise.resolve().then(() => cache.load()), 1_500))) || {}; } catch { loadFailed = true; }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const wallets = [...new Set(cands.map((c) => c.wallet))];
  summary.wallets = wallets.length;
  const looks = {};
  const todo = [];
  for (const w of wallets.slice(0, o.maxWallets)) {
    const s = saved[w];
    if (s?.ok && now - n(s.at) < o.ttlMs) { looks[w] = s; summary.cached++; } else todo.push(w);
  }
  summary.skipped = Math.max(0, wallets.length - o.maxWallets);
  let i = 0;
  const fallback = (w) => { const s = saved[w]; if (s?.ok && now - n(s.at) < o.staleMs) { looks[w] = s; summary.stale++; } else summary.failed++; };
  const worker = async () => {
    while (i < todo.length) {
      const w = todo[i++];
      // the whole look (open + every closed page) ends by the deadline, so the run never outlasts it
      const left = startedAt + o.deadlineMs - Date.now();
      if (left <= 0) { fallback(w); continue; }
      try { looks[w] = { at: now, ok: true, ...(await withTimeout(lookWallet(w, { fetchFn, timeoutMs: o.timeoutMs, closedPages: o.closedPages }), left)) }; summary.looked++; }
      catch { fallback(w); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency, todo.length) }, worker));
  if (cache && summary.looked && !loadFailed) {
    // keep only wallets still in the registry, only their Morph pools, only the fields the math reads: the blob stays small
    const mine = new Map();
    for (const c of cands) { if (!mine.has(c.wallet)) mine.set(c.wallet, new Set()); mine.get(c.wallet).add(c.pool); }
    const slim = (rows, pools) => (rows || []).filter((p) => p && typeof p === "object" && pools.has(p.poolAddress)).map((p) => ({
      poolAddress: p.poolAddress, tokenX: p.tokenX, tokenY: p.tokenY, pnlSol: p.pnlSol, pnl: p.pnl, pnlSolPctChange: p.pnlSolPctChange,
      balancesSol: p.balancesSol, balances: p.balances, unclaimedFeesSol: p.unclaimedFeesSol, unclaimedFees: p.unclaimedFees,
      totalDepositSol: p.totalDepositSol, openPositionCount: p.openPositionCount, totalWithdrawalSol: p.totalWithdrawalSol,
      totalFeeSol: p.totalFeeSol, totalFeeUsd: p.totalFeeUsd, totalFee: p.totalFee, pnlUsd: p.pnlUsd }));
    const next = {};
    for (const w of wallets) { const l = looks[w] || saved[w]; if (l?.ok) next[w] = { at: l.at, ok: true, open: slim(l.open, mine.get(w)), closed: slim(l.closed, mine.get(w)) }; }
    await withTimeout(Promise.resolve().then(() => cache.save(next)), 1_500).catch(() => { /* next run looks again */ });
  }
  const rows = [];
  for (const c of cands) {
    const l = looks[c.wallet]; if (!l) continue;
    const op = (l.open || []).find((p) => p?.poolAddress === c.pool) || null, cl = (l.closed || []).find((p) => p?.poolAddress === c.pool) || null;
    if (!op && !cl) continue; // Meteora has nothing for this pair (shape built but never sent, or not indexed yet)
    const { all } = pnlFrom(op, cl);
    const tk = (c.mint && symbols[c.mint]) || null; // a real ticker, else Meteora's pair name ("TECH/SOL")
    const sym = tk || [op?.tokenX ?? cl?.tokenX, op?.tokenY ?? cl?.tokenY].filter(Boolean).join("/") || null;
    rows.push({ ...c, symbol: typeof sym === "string" ? sym.slice(0, 24) : null, ticker: !!tk, pnlSol: r6(all.pnlSol), pct: all.pct == null ? null : Math.round(all.pct * 100) / 100,
      feesSol: r6(all.feesSol), valueSol: r6(all.valueSol), depositedSol: r6(all.depositedSol), open: !!op });
  }
  const users = rows.filter((r) => r.scope === "users"), project = rows.filter((r) => r.scope === "project");
  // wallets that asked not to be shown still count in the totals, never in the list
  const hide = new Set(privateWallets || []);
  const top = users.filter((r) => !hide.has(r.wallet) && !hide.has(r.who)).sort((a, b) => b.pnlSol - a.pnlSol).slice(0, o.top)
    .map(({ pool, symbol, ticker, pnlSol, pct, feesSol, valueSol, open }) => ({ pool, symbol, ticker, pnlSol, pct, feesSol, valueSol, open }));
  return {
    at: now, source: "Meteora data API (dlmm.datapi.meteora.ag/portfolio)",
    definition: "Wallets Morph built a shape for in a pool (from Dec 20, 2026 only once the wallet sent it through Morph or a keeper reports to Morph). PNL is that wallet's whole history in that pool on Meteora, with Morph or not: value now + withdrawn + fees − deposited, each in SOL when it happened. Meteora's numbers, not Morph's reports; not compared with holding.",
    byScope: { users: sumOf(users), project: sumOf(project) }, top, summary,
  };
}
