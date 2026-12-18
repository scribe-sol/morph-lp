// App alerts (Phase 9): the pure part. Given what the alerts remembered last time (state), what the read-only APIs say
// now (a snapshot) and the user's choices (prefs), work out which notifications to show and what to remember next.
// No fetching, no storage, no DOM here (site/alerts.ts does that), so it can be tested on its own.
//
// Rules:
//  - The first look at anything is the starting point: it never alerts (no burst of old news when alerts are turned on).
//  - A part of the snapshot that couldn't be read (null) changes nothing and alerts nothing.
//  - Out of range: a pool that was in range and now isn't. Once per pool per OUT_COOLDOWN_MS, so a price sitting on the
//    edge of the range doesn't alert again and again.
//  - Guardian: a Guardian event id not seen before. Hosted keeper: its status moving into "withdrawing" or "withdrawn".
//  - Truth Card: the vs-holding % moving by at least the chosen number of points from where it was at the last alert
//    (or the first look), or crossing from ahead to behind (or back) by at least SIGN_FLIP_MIN_PTS.
//  - A turned-off alert type forgets what it remembered, so turning it back on starts from a fresh first look and
//    never replays old changes.
//  - Watching a different wallet starts over.

export const OUT_COOLDOWN_MS = 30 * 60_000;
export const TRUTH_STEPS = [1, 2, 5, 10];
export const SIGN_FLIP_MIN_PTS = 0.5;
export const MAX_PER_TYPE = 3; // more new things of one type than this in one check become a single summary
export const POLL_MS = 2 * 60_000;
export const POLL_HIDDEN_MS = 5 * 60_000; // while the page is in the background
const SEEN_EVENTS_CAP = 200;
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const isWallet = (s) => typeof s === "string" && B58.test(s);
const num = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const short = (a) => (typeof a === "string" && a.length > 8 ? `${a.slice(0, 4)}…${a.slice(-4)}` : String(a ?? ""));
/** A coin symbol safe to show: no control or direction characters, no leading "$", at most 24 characters. */
export const plain = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").replace(/^\$+/, "").trim().slice(0, 24);
/** A signed percent with plain decimals: +3.10%, -0.42%, 0.00%. */
export const pctText = (x) => { const r = Math.round(x * 100) / 100 || 0; return `${r > 0 ? "+" : ""}${r.toFixed(2)}%`; };

export const DEFAULT_PREFS = Object.freeze({ on: false, wallet: "", range: true, guardian: true, truth: true, truthPts: 2 });
/** Prefs from storage (or anything), made safe: unknown keys dropped, bad values back to the defaults. */
export function normalizePrefs(p) {
  const o = p && typeof p === "object" ? p : {};
  const b = (v, d) => (typeof v === "boolean" ? v : d);
  return {
    on: b(o.on, DEFAULT_PREFS.on),
    wallet: isWallet(o.wallet) ? o.wallet : "",
    range: b(o.range, DEFAULT_PREFS.range),
    guardian: b(o.guardian, DEFAULT_PREFS.guardian),
    truth: b(o.truth, DEFAULT_PREFS.truth),
    truthPts: TRUTH_STEPS.includes(Number(o.truthPts)) ? Number(o.truthPts) : DEFAULT_PREFS.truthPts,
  };
}

// ---- reading the existing APIs into a snapshot ----

/** GET /api/mine?owner= → [{ key, pool, pair, inRange, binsOut, owner }] (null if the answer isn't usable). */
export function poolsFromMine(resp, owner) {
  if (!resp || !Array.isArray(resp.pools)) return null;
  return resp.pools.filter((p) => p && isWallet(p.pool) && typeof p.inRange === "boolean").map((p) => ({
    key: `${owner}:${p.pool}`, pool: p.pool, owner, inRange: p.inRange, binsOut: Math.max(0, Number(p.binsOut) || 0),
    pair: [plain(p.symX), plain(p.symY)].every(Boolean) ? `${plain(p.symX)}/${plain(p.symY)}` : short(p.pool),
    keeper: !!(p.keeper && !p.keeper.backstopOf),
  }));
}

/** GET /api/guardian?owner= → [{ id, at, kind, ok, pair, pool, dropPct, minutes }] ([] when the Guardian isn't set up). */
export function eventsFromGuardian(resp) {
  if (!resp || typeof resp !== "object") return null;
  if (resp.configured === false) return [];
  if (!Array.isArray(resp.events)) return null;
  return resp.events.filter((e) => e && typeof e.id === "string" && e.id).map((e) => ({
    id: e.id.slice(0, 120), at: num(e.at), kind: plain(e.kind) || "pull", ok: !!e.ok, pool: String(e.pool || ""),
    pair: plain(e.pair) || (e.pool ? short(e.pool) : "a pool"), dropPct: num(e.dropPct), minutes: num(e.minutes),
  }));
}

/** GET /api/hosted?owner= → [{ key, pool, keeper, status }] */
export function hostedFromApi(resp) {
  if (!resp || !Array.isArray(resp.keepers)) return null;
  return resp.keepers.filter((k) => k && isWallet(k.pool) && typeof k.status === "string")
    .map((k) => ({ key: k.pool, pool: k.pool, keeper: isWallet(k.keeper) ? k.keeper : null, status: k.status }));
}

/** The Truth Card headline from GET /api/swarm?pool=&owner= (same choice as /live: vs the mix the user picked, else vs
 *  simply holding). → { pct, vsSol } or null when there's no Truth Card yet. */
export function truthFromReport(report) {
  const t = report && !report.none ? report.armor?.truth : null;
  if (!t || typeof t !== "object") return null;
  const basis = num(t.vsBasisSol) != null && num(t.holdBasisSol) != null;
  const vs = basis ? num(t.vsBasisSol) : num(t.vsHoldSol);
  const hold = basis ? num(t.holdBasisSol) : num(t.holdSol);
  let pct = basis ? num(t.vsBasisPct) : num(t.vsHoldPct);
  if (pct == null && vs != null && hold != null && hold > 0) pct = (vs / hold) * 100;
  if (pct == null || !Number.isFinite(pct)) return null;
  return { pct, vsSol: vs };
}

// ---- the diff ----

const sectionOk = (x) => Array.isArray(x);

/**
 * @param state  what was remembered (or null/undefined the first time)
 * @param snap   { wallet, pools: [...]|null, guardianEvents: [...]|null, hosted: [...]|null, truth: [{ key, pool, pair, pct, vsSol }]|null }
 * @param prefs  normalizePrefs(...)
 * @param now    ms
 * @returns { alerts: [{ type, tag, title, body, url }], state }
 */
export function diffAlerts(state, snap, prefs, now) {
  const p = normalizePrefs(prefs);
  let s = state && typeof state === "object" && state.wallet === snap.wallet ? state : { wallet: snap.wallet };
  s = { ...s };
  const out = { range: [], guardian: [], truth: [] };

  // a turned-off type forgets (turning it back on starts from a fresh first look)
  if (!p.range) delete s.pools;
  if (!p.guardian) { delete s.seen; delete s.hosted; }
  if (!p.truth) delete s.truth;

  // out of range
  if (p.range && sectionOk(snap.pools)) {
    const prev = s.pools && typeof s.pools === "object" ? s.pools : null;
    const next = {};
    for (const x of snap.pools) {
      const was = prev?.[x.key];
      let lastOut = Number(was?.lastOut) || 0;
      if (prev && was && was.inRange === true && x.inRange === false && now - lastOut >= OUT_COOLDOWN_MS) {
        lastOut = now;
        if (p.range) out.range.push({ type: "range", tag: `morph-range-${x.key}`, title: `${x.pair} is out of range`,
          body: `The price moved ${x.binsOut ? `${x.binsOut} bin${x.binsOut === 1 ? "" : "s"} ` : ""}outside your liquidity, so it isn't earning fees right now.`,
          url: `/me?wallet=${encodeURIComponent(x.owner || snap.wallet)}` });
      }
      next[x.key] = { inRange: x.inRange, lastOut };
    }
    s.pools = next;
  }

  // Guardian pulls (new event ids)
  if (p.guardian && sectionOk(snap.guardianEvents)) {
    const first = !Array.isArray(s.seen);
    const seen = new Set(first ? [] : s.seen);
    const fresh = snap.guardianEvents.filter((e) => !seen.has(e.id));
    if (!first) for (const e of fresh) {
      if (!p.guardian) continue;
      const how = e.dropPct ? ` after the price fell ${Math.round(e.dropPct * 10) / 10}%${e.minutes ? ` in ${e.minutes} min` : ""}` : "";
      out.guardian.push(e.kind === "pull"
        ? { type: "guardian", tag: `morph-guardian-${e.id}`, title: e.ok ? `Guardian pulled ${e.pair}` : `Guardian tried to pull ${e.pair}`,
            body: e.ok ? `Morph Guardian took your liquidity out${how}, as your rule asked. It's back in your wallet.` : `Morph Guardian tried to take your liquidity out${how}, but it didn't go through. Check My positions.`,
            url: `/me?wallet=${encodeURIComponent(snap.wallet)}` }
        : { type: "guardian", tag: `morph-guardian-${e.id}`, title: `Guardian: ${e.kind} on ${e.pair}`, body: "Open My positions to see what Morph Guardian did.", url: `/me?wallet=${encodeURIComponent(snap.wallet)}` });
    }
    // remember every id we've now seen (newest last), capped
    const ids = [...(first ? [] : s.seen), ...fresh.map((e) => e.id)];
    s.seen = ids.slice(-SEEN_EVENTS_CAP);
  }

  // hosted keeper withdraws
  if (p.guardian && sectionOk(snap.hosted)) {
    const prev = s.hosted && typeof s.hosted === "object" ? s.hosted : null;
    const next = {};
    for (const h of snap.hosted) {
      const was = prev?.[h.key];
      if (prev && was && was !== h.status && (h.status === "withdrawing" || h.status === "withdrawn") && p.guardian) {
        const pair = snap.pairs?.[h.pool] || short(h.pool);
        out.guardian.push(h.status === "withdrawing"
          ? { type: "guardian", tag: `morph-hosted-${h.key}-withdrawing`, title: `Hosted keeper withdrawing: ${pair}`, body: "Morph Guardian is taking the liquidity out and sending it back to your wallet.", url: "/run" }
          : { type: "guardian", tag: `morph-hosted-${h.key}-withdrawn`, title: `Hosted keeper withdrawn: ${pair}`, body: "The keeper stopped and the funds were sent back to your wallet. See Run it here for details.", url: "/run" });
      }
      next[h.key] = h.status;
    }
    s.hosted = next;
  }

  // Truth Card moves
  if (p.truth && sectionOk(snap.truth)) {
    const prev = s.truth && typeof s.truth === "object" ? s.truth : {};
    const next = {};
    for (const t of snap.truth) {
      if (!Number.isFinite(t.pct)) { if (prev[t.key]) next[t.key] = prev[t.key]; continue; }
      const base = prev[t.key] && Number.isFinite(prev[t.key].pct) ? prev[t.key].pct : null;
      if (base == null) { next[t.key] = { pct: t.pct }; continue; }
      const d = t.pct - base;
      const flip = (base >= 0) !== (t.pct >= 0) && Math.abs(d) >= SIGN_FLIP_MIN_PTS;
      if (Math.abs(d) >= p.truthPts || flip) {
        next[t.key] = { pct: t.pct };
        if (p.truth) out.truth.push({ type: "truth", tag: `morph-truth-${t.key}`, title: `${t.pair} Truth Card ${d > 0 ? "up" : "down"}`,
          body: `Now ${pctText(t.pct)} vs holding (was ${pctText(base)}).${flip ? (t.pct >= 0 ? " It's ahead of holding again." : " It's now behind holding.") : ""}`,
          url: t.coin ? `/live?coin=${encodeURIComponent(t.coin)}&pool=${encodeURIComponent(t.pool)}${t.owner ? `&owner=${encodeURIComponent(t.owner)}` : ""}` : `/me?wallet=${encodeURIComponent(snap.wallet)}` });
      } else next[t.key] = { pct: base };
    }
    s.truth = next;
  }

  const alerts = [];
  const LABEL = { range: ["pools went out of range", "/me"], guardian: ["Guardian or keeper changes", "/me"], truth: ["Truth Cards moved", "/me"] };
  for (const k of ["range", "guardian", "truth"]) {
    const list = out[k];
    if (list.length > MAX_PER_TYPE) alerts.push({ type: k, tag: `morph-${k}-many`, title: `${list.length} ${LABEL[k][0]}`, body: list.map((a) => a.title).slice(0, 6).join(" · "), url: `${LABEL[k][1]}?wallet=${encodeURIComponent(snap.wallet)}` });
    else alerts.push(...list);
  }
  return { alerts, state: s };
}
