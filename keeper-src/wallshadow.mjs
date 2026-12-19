// Wall settings on paper (settings policy.wallShadow): scores other settings for the SOL-only wall next to the live one.
//
// Opt-in (settings.json): { "policy": { "solBelow": true, ..., "wallShadow": true } }. Only with the SOL-only wall on
// (keeper-src/solbelow.mjs). Off (the default, and every keeper without wallShadow: true) nothing here runs, records,
// logs or reports anything.
//
// On, each round the keeper keeps one price sample of its own pool (state.wallShadow: time and active bin, one per round
// when the active bin moved, else one every 10 min; at most 9 days and 13,000 samples, about 100 KB at most). Nothing it
// already kept covers days at round level: Last Stand keeps 3 hours, the Sniper's window is its own and off with the
// wall, Armor events and Swarm history are per event / generation.
//
// At most every 6 hours it replays the SOL-only wall's own decision rules (solbelow.mjs chaseOf / spentWall / offerPlan,
// remorph.mjs shapeGeometry / tickOut / gateWithRescue / recordRemorph, armor.mjs rescueAllowed) on that price path for
// the current settings and a small fixed set of others (chaseBins 3/5/8/10/15 × chasePct 1.5/2.5/5 × reoffer on/off),
// on non-overlapping 2-day windows over the last 8 days. Each window starts fresh: the live wall's SOL, opened in the
// live shape at the window's first price, nothing bought.
//
// Fills are modelled conservatively: only bins the recorded price really moved through change hands (the wall's SOL in
// a bin price fell through becomes coin at that bin's price; coin in a bin price climbed through becomes SOL at that
// bin's price); the bin price sits in is never counted as filled; between two rounds nothing happens that the samples
// don't show. Each fill earns the pool's base fee on what changed hands, nothing else (no volume or dynamic fee). Every
// re-morph costs what the keeper measured its re-morphs cost (state.remorphCostSol: signatures + priority fees; 0.003 SOL
// if not measured yet), and never less than one signature per position each way.
//
// Score: SOL value at the window's end (SOL + coin at the end price + unclaimed fees) minus the same for the current
// settings, after costs. A candidate is chosen on the oldest window only, then must beat the current settings in each of
// the 3 newer windows AND by at least 0.5% of the wall's SOL in total over them (no peeking: the windows it is judged on
// are never used to choose it). Even then nothing changes: the log says what to set in settings.json, and only the owner
// changes it. It never signs, sends or changes a setting.
//
// Pure: no I/O. Unit-tested in test/keeper-wallshadow.test.mjs.
import { chaseOf, spentWall, offerPlan, solOnlyLegs } from "./solbelow.mjs";
import { remorphOpts, initRemorph, tickOut, gateWithRescue, recordRemorph, shapeGeometry, COSTS } from "./remorph.mjs";
import { armorOpts, rescueAllowed, recordRescue } from "./armor.mjs";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const fin = (v) => typeof v === "number" && Number.isFinite(v);

export const WS = Object.freeze({
  everyHours: 6, windowDays: 2, windows: 4, testWindows: 3, marginPct: 0.5,
  keepDays: 9, maxSamples: 13_000, heartbeatMin: 10, minCoverage: 0.8, budgetMs: 5000,
  chaseBins: [3, 5, 8, 10, 15], chasePct: [1.5, 2.5, 5],
});

/** settings → { on } (policy.wallShadow === true with the SOL-only wall on), or { on: false, refused } when asked for
 * without the wall. Anything else: { on: false }. */
export function wallShadowOpts(cfg, sbOpt) {
  const p = cfg?.policy && typeof cfg.policy === "object" && !Array.isArray(cfg.policy) ? cfg.policy : null;
  if (!p || p.wallShadow !== true) return { on: false };
  if (!sbOpt?.on) return { on: false, refused: "the SOL-only wall (policy.solBelow) is off" };
  return { on: true, ...WS };
}

/** The startup line (only when on or refused). */
export function describeWallShadow(o) {
  if (o?.refused) return `Wall settings on paper (policy.wallShadow): not used, ${o.refused}.`;
  if (!o?.on) return null;
  return `Wall settings on paper (policy.wallShadow): on. The keeper records this pool's price each round and, every ${o.everyHours}h, replays the SOL-only wall on the last ${o.windows * o.windowDays} days of it with your settings and up to ${WS.chaseBins.length * WS.chasePct.length * 2} others. Paper only: it never signs, sends or changes a setting.`;
}

// The ring is one string ("t0,b0;dt,db;dt,db;..." in seconds and bins: the keeper pretty-prints state.json, so an array
// of samples would take several lines each), with its last entry, size and first time beside it so a round only appends.
// ref: [bin, price] of the newest sample; pts: the last 24 [bin, price] pairs seen on distinct bins (the bin step can be
// read from them when pool economics hasn't read it).
const MAX_RING = 400_000;
const RING_RE = /^-?\d+,-?\d+(?:;\d+,-?\d+)*$/;
const isPair = (x) => Array.isArray(x) && x.length >= 2 && Number.isInteger(x[0]) && fin(x[1]) && x[1] > 0;

/** state.wallShadow → a clean copy. Anything damaged is dropped (the ring starts over, bad numbers go); never throws. */
export function initShadow(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ring = typeof r.s === "string" && r.s.length <= MAX_RING && Number.isInteger(r.n) && r.n > 0 && Number.isInteger(r.t0) && Number.isInteger(r.tl) && Number.isInteger(r.bl) && r.tl >= r.t0 && RING_RE.test(r.s);
  const out = ring ? { s: r.s, n: r.n, t0: r.t0, tl: r.tl, bl: r.bl } : { s: "", n: 0 };
  if (ring && isPair(r.ref) && r.ref[0] === r.bl) out.ref = [r.ref[0], r.ref[1]];
  out.pts = Array.isArray(r.pts) ? r.pts.filter(isPair).slice(-24).map((x) => [x[0], x[1]]) : [];
  if (fin(r.at) && r.at > 0) out.at = r.at;
  if (fin(r.binStep) && r.binStep >= 1 && r.binStep <= 1000) out.binStep = r.binStep;
  if (fin(r.feePct) && r.feePct >= 0 && r.feePct <= 20) out.feePct = r.feePct;
  if (typeof r.pool === "string" && r.pool.length <= 64) out.pool = r.pool;
  const b = boardOf(r.board);
  if (b) out.board = b;
  return out;
}

// the last run's scoreboard, as saved: only its known fields, and none at all if it has grown past 4 KB
const BOARD_KEYS = ["at", "status", "days", "needDays", "windowDays", "checked", "wallSol", "costSol", "feePct", "binStep", "current", "pick", "windows", "line"];
const STATUSES = new Set(["collecting", "gaps", "current", "proven", "skipped"]);
function boardOf(b) {
  if (!b || typeof b !== "object" || Array.isArray(b) || !STATUSES.has(b.status) || (b.line != null && typeof b.line !== "string")) return null;
  const out = {};
  for (const k of BOARD_KEYS) if (b[k] !== undefined) out[k] = b[k];
  try { return JSON.stringify(out).length <= 4096 ? out : null; } catch { return null; }
}

/** The ring → [[t (s), bin], ...] oldest first, or [] when it doesn't add up to its own header (damaged: start over). */
export function decodeRing(raw) {
  const st = initShadow(raw);
  if (!st.n) return [];
  const parts = st.s.split(";"), out = [];
  let t = 0, b = 0;
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i].indexOf(",");
    const dt = Number(parts[i].slice(0, c)), db = Number(parts[i].slice(c + 1));
    if (c < 1 || !Number.isInteger(dt) || !Number.isInteger(db) || (i > 0 && dt <= 0)) return [];
    t = i ? t + dt : dt; b = i ? b + db : db;
    out.push([t, b]);
  }
  if (out.length !== st.n || out[0][0] !== st.t0 || t !== st.tl || b !== st.bl) return [];
  return out;
}
const encodeRing = (px) => px.map((x, i) => (i ? `${x[0] - px[i - 1][0]},${x[1] - px[i - 1][1]}` : `${x[0]},${x[1]}`)).join(";");

/** One round's price sample (bin moved, or 10 min since the last one), bounded to keepDays and maxSamples. pool: the
 * keeper's pool; a record kept for another pool (settings changed) starts over. */
export function recordSample(raw, { now, bin, price, pool } = {}, o = WS) {
  let st = initShadow(raw);
  if (typeof pool === "string" && pool && st.pool !== pool) st = { s: "", n: 0, pts: [], pool };
  if (!fin(now) || !Number.isInteger(bin) || !fin(price) || !(price > 0)) return st;
  const t = Math.floor(now / 1000), p = Number(price.toPrecision(8));
  if (st.n && t - st.tl < 55) return st; // at most one a minute (rounds can be 30 s apart)
  if (st.n && st.bl === bin && t - st.tl < (o.heartbeatMin || WS.heartbeatMin) * 60) return st;
  const pts = st.n && st.bl === bin ? st.pts : [...st.pts.filter((x) => x[0] !== bin), [bin, p]].slice(-24);
  let out = st.n ? { ...st, s: `${st.s};${t - st.tl},${bin - st.bl}`, n: st.n + 1, tl: t, bl: bin, ref: [bin, p], pts }
    : { ...st, s: `${t},${bin}`, n: 1, t0: t, tl: t, bl: bin, ref: [bin, p], pts };
  const keep = (o.keepDays || WS.keepDays) * 86_400, max = o.maxSamples || WS.maxSamples;
  // trimmed in one go once it is 6h past the kept span or past the most samples, to 600 under the most (so a trim is
  // hours apart, never every round; 12,400 one-minute samples still cover the 8 days the replay needs)
  if (out.n > max || t - out.t0 > keep + 6 * 3600 || out.s.length > MAX_RING - 64) {
    let px = decodeRing(out).filter((x) => x[0] >= t - keep);
    if (px.length > max - 600) px = px.slice(px.length - (max - 600));
    if (!px.length) px = [[t, bin]];
    out = { ...out, s: encodeRing(px), n: px.length, t0: px[0][0] };
  }
  return out;
}

/** The pool's bin step (bps) and base fee (%), as pool economics read them from Meteora (kept when they look right). */
export function shadowPool(raw, { binStep, feePct } = {}) {
  const st = initShadow(raw);
  return initShadow({ ...st, binStep: Number(binStep), feePct: Number(feePct) });
}

/** Due: never run, or everyHours since the last run (a failed run counts as a run: no retry every round). */
export function shadowDue(raw, now, o = WS) {
  const st = initShadow(raw);
  return !st.at || now - st.at >= (o.everyHours || WS.everyHours) * HOUR || now < st.at;
}

// ---- the price path ---------------------------------------------------------------------------------------------

/** Bin step (bps) from [bin, price] pairs on distinct bins (median of the price ratio per bin), or null. */
export function inferBinStep(pts) {
  const r = [];
  for (let i = 1; i < (pts || []).length; i++) {
    const d = pts[i][0] - pts[i - 1][0];
    if (d !== 0) { const k = (pts[i][1] / pts[i - 1][1]) ** (1 / d); if (k > 1 && k < 1.2) r.push(k); }
  }
  if (!r.length) return null;
  r.sort((a, b) => a - b);
  return Math.round((r[r.length >> 1] - 1) * 1e4 * 100) / 100;
}

/**
 * Samples → one active bin per round (dt ms), carried forward; a round more than holeMs after the last sample before it
 * is a hole (the keeper wasn't running: no decisions there, and the window's coverage drops).
 */
export function gridOf(px, { from, to, dt = MIN, holeMs = 15 * MIN } = {}) {
  const n = Math.max(0, Math.floor((to - from) / dt));
  const bins = new Int32Array(n), live = new Uint8Array(n);
  let j = -1, cov = 0;
  for (let i = 0; i < n; i++) {
    const t = from + i * dt;
    while (j + 1 < px.length && px[j + 1][0] * 1000 <= t) j++;
    if (j < 0) { bins[i] = px.length ? px[0][1] : 0; continue; }
    bins[i] = px[j][1];
    if (t - px[j][0] * 1000 <= holeMs) { live[i] = 1; cov++; }
  }
  return { bins, live, from, dt, coverage: n ? cov / n : 0 };
}

/**
 * The live shape as bin weights around the bin it is opened at: lower (SOL, offsets ≤ 0, the shape's lower half as
 * solOnlyLegs cuts it) stretched to the live wall's depth, and upper (offered coin, offsets ≥ 1: the shape's upper half,
 * or the lower half mirrored). Each list sums to 1.
 */
export function shapeOf(legs, depth) {
  const lowerLegs = Array.isArray(legs) && legs.length ? solOnlyLegs(legs) : null;
  const ok = (l) => l && Number.isFinite(l.fromOffset) && Number.isFinite(l.toOffset) && l.toOffset >= l.fromOffset;
  const low = (lowerLegs || []).filter((l) => ok(l) && l.toOffset <= 0 && (Number(l.yValueShare) || 0) > 0);
  const minOff = low.length ? Math.min(...low.map((l) => l.fromOffset)) : 0;
  const d = Number.isInteger(depth) && depth >= 1 ? Math.min(300, depth) : minOff < 0 ? Math.min(300, -minOff) : 60;
  const k = minOff < 0 ? d / -minOff : 1;
  const add = (m, o, w) => m.set(o, (m.get(o) || 0) + w);
  const lower = new Map();
  if (low.length) for (const l of low) {
    const a = Math.round(l.fromOffset * k), b = Math.min(0, Math.round(l.toOffset * k)), n = b - a + 1;
    for (let o = a; o <= b; o++) add(lower, o, (Number(l.yValueShare) || 0) / n);
  } else for (let o = -d; o <= 0; o++) add(lower, o, 1);
  const up = Array.isArray(legs) ? legs.filter((l) => ok(l) && l.toOffset >= 1 && (Number(l.xValueShare) || 0) > 0) : [];
  const upper = new Map();
  if (up.length) for (const l of up) {
    const a = Math.max(1, Math.round(l.fromOffset * k)), b = Math.max(a, Math.round(l.toOffset * k)), n = b - a + 1;
    for (let o = a; o <= b; o++) add(upper, o, (Number(l.xValueShare) || 0) / n);
  } else for (const [o, w] of lower) if (o < 0) add(upper, -o, w);
  if (!upper.size) add(upper, 1, 1);
  const norm = (m) => { const s = [...m.values()].reduce((x, y) => x + y, 0) || 1; return [...m.entries()].sort((x, y) => x[0] - y[0]).map(([o, w]) => [o, w / s]); };
  return { lower: norm(lower), upper: norm(upper) };
}

// ---- one replay ---------------------------------------------------------------------------------------------------

/**
 * The SOL-only wall on one window of the grid with settings o ({ on, reoffer, chaseBins, chasePct }). ctx: { shape,
 * wallSol, costSol, fee (fraction), price(bin), rmOpt, armor, cap, trigger, gapH }. Returns the end value and counts.
 */
export function replayWall(o, g, ctx, { start = 0, end = g.bins.length } = {}) {
  const { shape, wallSol, costSol, fee, price, rmOpt, armor, cap, trigger, gapH } = ctx;
  const pool = new Map();
  const L = { coin: 0, cost: 0 };
  let walSol = wallSol, poolSol = 0, poolCoin = 0, feeSol = 0, feeCoin = 0, costs = 0, remorphs = 0, boughtSol = 0, soldSol = 0, offers = 0;
  let lo = 0, hi = 0, anchorBin = 0, anchor = null, ref = null, openedSol = 0, offered = false;
  let t0 = g.from + start * g.dt;
  let rm = initRemorph(null, { lastAt: t0 }), range = { hours: [], rescueTimes: [] };
  const done = [];
  const open = (a) => {
    // what the keeper opens: the wall's SOL below price (the shape's lower half), plus the bought coin above price when
    // offerPlan says it may go back on offer (at or above its average cost, reoffer on)
    const view = { coin: L.coin, cost: L.cost, snap: { sol: 0, coin: 0, ledger: 0 }, wal: L.coin };
    const plan = L.coin > 1e-9 ? offerPlan(view, { price: price(a), reoffer: o.reoffer, walletCoin: L.coin }) : { offer: false };
    offered = !!plan.offer && plan.coin + plan.poolCoin > 0;
    pool.clear();
    for (const [off, w] of shape.lower) { const c = { sol: walSol * w, coin: 0 }; if (c.sol > 0) pool.set(a + off, c); }
    poolSol = walSol; openedSol = walSol; walSol = 0;
    lo = a + shape.lower[0][0]; hi = a + shape.lower[shape.lower.length - 1][0];
    if (offered) {
      const q = plan.coin + plan.poolCoin;
      for (const [off, w] of shape.upper) { const b = a + off, c = pool.get(b) || { sol: 0, coin: 0 }; c.coin += q * w; pool.set(b, c); }
      poolCoin = q; hi = a + shape.upper[shape.upper.length - 1][0]; offers++;
    } else poolCoin = 0;
    // (as remorph.mjs anchorFrom remembers it: the bin it was centred on, the positions' span, the build-time edge gap)
    anchorBin = a; anchor = { bin: a, lo, hi, gap: a > hi ? a - hi : a < lo ? lo - a : 0 }; ref = { bin: a, price: price(a) };
  };
  open(g.bins[start]);
  let prev = g.bins[start];
  for (let i = start + 1; i < end; i++) {
    const a = g.bins[i], now = g.from + i * g.dt;
    if (a < prev) {
      for (let b = prev; b > a; b--) {
        const c = pool.get(b);
        if (c && c.sol > 0) { const q = c.sol / price(b); L.coin += q; L.cost += c.sol; boughtSol += c.sol; feeCoin += fee * q; poolSol -= c.sol; poolCoin += q; c.coin += q; c.sol = 0; }
      }
    } else if (a > prev) {
      for (let b = prev; b < a; b++) {
        const c = pool.get(b);
        if (c && c.coin > 0) {
          const v = c.coin * price(b), avg = L.coin > 0 ? L.cost / L.coin : 0;
          L.cost = Math.max(0, L.cost - avg * c.coin); L.coin = Math.max(0, L.coin - c.coin); if (L.coin < 1e-12) { L.coin = 0; L.cost = 0; }
          soldSol += v; feeSol += fee * v; poolCoin -= c.coin; poolSol += v; c.sol += v; c.coin = 0;
        }
      }
    }
    prev = a;
    if (!g.live[i]) continue; // the keeper wasn't running here: price moved, nothing was decided
    // inside the wall (at or below its top, at or above its bottom): the wall doing its job, never a re-morph by itself
    // (chaseOf's intoWall; the shape is in range there, so the out-of-range clock is reset as tickOut would)
    if (a >= lo && a <= Math.min(hi, anchorBin)) { rm.outSince = null; continue; }
    const px = price(a);
    const P = { coin: L.coin, cost: L.cost, snap: { sol: Math.max(0, poolSol), coin: Math.max(0, poolCoin), ledger: Math.max(0, poolCoin), price: px }, wal: Math.max(0, L.coin - poolCoin) };
    const sbG = chaseOf(o, { lo, hi, active: a, price: px, ref, anchorBin, ledger: P });
    const spent = spentWall({ ...P, snap: { ...P.snap, sol: openedSol } }, P, { wallSol: poolSol, poolCoin, price: px, reoffer: o.reoffer });
    const geo0 = shapeGeometry({ lowerBinId: lo, upperBinId: hi }, a, anchor);
    const geo = sbG?.near ? { ...geo0, out: false } : geo0;
    const ot = tickOut(rm, geo.out, now); rm = ot.st;
    const inRange = !geo0.out;
    const outOfRange = armor.enabled && !inRange && !sbG?.near;
    const driftedRaw = Math.abs(geo.drift) > trigger * geo.half && !(sbG?.intoWall || sbG?.near);
    const feesNow = feeSol + feeCoin * px;
    const sinceHrs = Math.max(0.5, (now - (rm.lastAt || now)) / HOUR);
    const gain = (feesNow / sinceHrs) * 6 * Math.min(1, Math.abs(geo.drift) / Math.max(1, geo.half));
    const drifted = driftedRaw && (!inRange || gain >= 3 * costSol);
    if (spent.hold) continue; // a spent wall is held, never withdrawn
    const near = !!sbG?.near;
    if (!(drifted || outOfRange || near)) continue;
    const must = drifted || outOfRange;
    if (!must && gapH > 0 && now - (rm.lastAt || 0) < gapH * HOUR) continue;
    const today = done.filter((t) => now - t < DAY).length;
    const rg = gateWithRescue(rm, { reason: geo.out ? "out-of-range" : drifted ? "drift" : "optional", outOfRange: geo.out, minutesOut: ot.minutesOut, feesSinceLastSol: feesNow, estCostSol: costSol, now },
      rmOpt, { today, cap, outOfRange, rescueAllowed: outOfRange && rescueAllowed(range, armor, now) });
    if (today >= cap && !rg.rescue) continue;
    if (!rg.gate.ok) continue;
    // the re-morph: everything out (LP fees claimed: SOL fees to SOL, coin fees join the bought coin at today's price),
    // its cost paid, the wall reopened at this price
    walSol += poolSol + feeSol - costSol; L.coin += feeCoin; L.cost += feeCoin * px;
    feeSol = 0; feeCoin = 0; poolSol = 0; poolCoin = 0; costs += costSol; remorphs++;
    rm = recordRemorph(rm, { now, costSol, feesSol: feesNow, reason: rg.args.reason }, rmOpt);
    if (rg.rescue) range = recordRescue(range, now);
    done.push(now);
    open(a);
  }
  const pe = price(g.bins[end - 1]);
  const valueSol = walSol + poolSol + feeSol + (L.coin + feeCoin) * pe;
  return { valueSol, remorphs, costs, boughtSol, soldSol, offers, coin: L.coin + feeCoin, poolCoin: Math.max(0, poolCoin) };
}

// ---- candidates, windows, verdict ---------------------------------------------------------------------------------

const same = (a, b) => a.chaseBins === b.chaseBins && a.chasePct === b.chasePct && !!a.reoffer === !!b.reoffer;
export const label = (c) => `${c.chaseBins}/${c.chasePct}`;
const nice = (c, other) => `chase ${c.chaseBins} bins / ${c.chasePct}%${other && !!c.reoffer !== !!other.reoffer ? `, reoffer ${c.reoffer ? "on" : "off"}` : ""}`;

/** The fixed candidate set (never the current settings themselves). */
export function candidates(cur) {
  const out = [];
  for (const b of WS.chaseBins) for (const p of WS.chasePct) for (const r of [true, false]) {
    const c = { on: true, chaseBins: b, chasePct: p, reoffer: r };
    if (!same(c, cur)) out.push(c);
  }
  return out;
}
// how far a candidate is from the current settings (ties go to the smallest change)
const dist = (c, cur) => Math.abs(Math.log(c.chaseBins / cur.chaseBins)) + Math.abs(Math.log((c.chasePct + 0.5) / (cur.chasePct + 0.5))) + (!!c.reoffer !== !!cur.reoffer ? 1 : 0);

/**
 * The verdict from per-window results (pure, no replay): diffs[k][w] = candidate k's SOL value minus the current
 * settings' in window w (oldest first). The pick is chosen on the windows before the last testWindows only; it proves
 * itself only if it beats the current settings in each of the last testWindows AND by marginSol in total over them.
 */
export function judge(cands, diffs, { testWindows = WS.testWindows, marginSol = 0, current } = {}) {
  const nW = diffs[0]?.length || 0, sel = nW - testWindows;
  if (!cands.length || sel < 1) return { status: "current", pick: null };
  let best = -1, bestV = 0;
  for (let k = 0; k < cands.length; k++) {
    let v = 0; for (let w = 0; w < sel; w++) v += diffs[k][w];
    if (v > 1e-9 && (best < 0 || v > bestV + 1e-12 || (Math.abs(v - bestV) <= 1e-12 && current && dist(cands[k], current) < dist(cands[best], current)))) { best = k; bestV = v; }
  }
  if (best < 0) return { status: "current", pick: null, why: "nothing beat your settings in the window used to choose" };
  const test = diffs[best].slice(sel), total = test.reduce((a, b) => a + b, 0);
  const each = test.every((d) => d > 1e-9);
  const proven = each && total >= marginSol;
  return { status: proven ? "proven" : "current", pick: best, chosenOn: bestV, test, total, each,
    why: proven ? null : !each ? "it didn't beat your settings in each of the last windows" : "it won by less than the margin" };
}

const r4 = (x) => Math.round(x * 1e4) / 1e4;

/**
 * One run. st: state.wallShadow; ctx: { now, current (solBelowOpts), legs, anchor, wallSol, costSol, positions, cfg,
 * every (s), clock () → ms for the time budget }. Returns { st (with at and board), line }. Never throws.
 */
export function runShadow(raw, ctx = {}, o = WS) {
  const now = fin(ctx.now) ? ctx.now : Date.now();
  let st0 = initShadow(raw);
  const clock = typeof ctx.clock === "function" ? ctx.clock : Date.now;
  const cur = { on: true, chaseBins: ctx.current?.chaseBins ?? 10, chasePct: ctx.current?.chasePct ?? 5, reoffer: !!ctx.current?.reoffer };
  const done = (board) => ({ st: { ...st0, at: now, board }, line: board.line });
  try {
    const px = decodeRing(st0), span = o.windowDays * DAY, need = o.windows * span;
    // a record that doesn't add up to its own header isn't trusted: it starts over
    if (st0.n && !px.length) { const { s, n, t0, tl, bl, ref, ...rest } = st0; st0 = { ...rest, s: "", n: 0 }; }
    const lastT = px.length ? px[px.length - 1][0] * 1000 : now;
    const days = px.length ? (lastT - px[0][0] * 1000) / DAY : 0;
    if (!px.length || !st0.ref || lastT - px[0][0] * 1000 < need - 30 * MIN) {
      const line = `Wall settings on paper: collecting prices (${days.toFixed(1)} of ${o.windows * o.windowDays} days so far). Nothing was changed.`;
      return done({ at: now, status: "collecting", days: r4(days), needDays: o.windows * o.windowDays, current: cur, line });
    }
    const binStep = st0.binStep || inferBinStep(st0.pts) || 100, step = 1 + binStep / 1e4;
    const refB = st0.ref[0], refP = st0.ref[1];
    const cache = new Map();
    const price = (b) => { let v = cache.get(b); if (v === undefined) { v = refP * step ** (b - refB); cache.set(b, v); } return v; };
    const fee = (st0.feePct || 0) / 100;
    const cfg = ctx.cfg || {};
    const posN = Math.max(1, Number(ctx.positions) || 1);
    const costSol = Math.max(fin(ctx.costSol) && ctx.costSol > 0 ? ctx.costSol : COSTS.defaultRemorphSol, 2 * posN * COSTS.signatureSol);
    const wallSol = fin(ctx.wallSol) && ctx.wallSol > 0 ? ctx.wallSol : 1;
    const depth = ctx.anchor && Number.isInteger(ctx.anchor.bin) && Number.isInteger(ctx.anchor.lo) && ctx.anchor.bin > ctx.anchor.lo ? ctx.anchor.bin - ctx.anchor.lo : null;
    const dt = Math.max(60, Number(ctx.every) || 60) * 1000;
    const rctx = { shape: shapeOf(ctx.legs, depth), wallSol, costSol, fee, price, rmOpt: remorphOpts(cfg), armor: armorOpts(cfg),
      cap: Number(cfg.maxReMorphsPerDay) || 24, trigger: Math.min(1, Number(cfg.trigger) || 0.6), gapH: cfg.optionalRemorphHours == null ? 6 : Math.max(0, Number(cfg.optionalRemorphHours) || 0) };
    const from = lastT - need;
    const g = gridOf(px, { from, to: lastT, dt, holeMs: Math.max(15 * MIN, 2.5 * dt) });
    const per = Math.floor(span / dt);
    const wins = [];
    for (let w = 0; w < o.windows; w++) {
      const s = w * per, e = Math.min(g.bins.length, (w + 1) * per);
      let c = 0; for (let i = s; i < e; i++) c += g.live[i];
      wins.push({ s, e, from: g.from + s * dt, to: g.from + e * dt, coverage: e > s ? c / (e - s) : 0 });
    }
    const thin = wins.filter((w) => w.coverage < o.minCoverage).length;
    if (thin) {
      const line = `Wall settings on paper: not scored this time (the keeper wasn't running for part of ${thin} of the last ${o.windows} two-day windows). Nothing was changed.`;
      return done({ at: now, status: "gaps", days: r4(days), current: cur, line });
    }
    const t0 = clock();
    const base = wins.map((w) => replayWall(cur, g, rctx, { start: w.s, end: w.e }));
    const cands = candidates(cur), diffs = [];
    for (const c of cands) {
      // (checked between settings, so a run can go over the budget by about one setting's replay)
      if (clock() - t0 > o.budgetMs) throw new Error("the replay took too long");
      diffs.push(wins.map((w, i) => replayWall(c, g, rctx, { start: w.s, end: w.e }).valueSol - base[i].valueSol));
    }
    const marginSol = (o.marginPct / 100) * wallSol;
    const j = judge(cands, diffs, { testWindows: o.testWindows, marginSol, current: cur });
    const pick = j.pick != null ? cands[j.pick] : null;
    const curS = nice(cur, pick), sgn = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(x !== 0 && Math.abs(x) < 0.01 ? 4 : 2)}`;
    let line;
    if (j.status === "proven") {
      const set = [`chaseBins ${pick.chaseBins}`, `chasePct ${pick.chasePct}`, ...(!!pick.reoffer !== !!cur.reoffer ? [`reoffer ${pick.reoffer}`] : [])];
      line = `Wall settings on paper: ${nice(pick, cur)} has beaten your current ${curS} in each of the last ${o.testWindows} two-day windows (${sgn(j.total)} SOL after costs, on past prices). To use it, set ${set.slice(0, -1).join(", ")}${set.length > 1 ? " and " : ""}${set[set.length - 1]} in settings.json and restart. Nothing was changed.`;
    } else line = `Wall settings on paper: your current ${curS} is best so far (${cands.length} other settings replayed on the last ${o.windows * o.windowDays} days of this pool's prices). Nothing was changed.`;
    const board = {
      at: now, status: j.status, days: r4(days), windowDays: o.windowDays, checked: cands.length, wallSol: r4(wallSol), costSol: r4(costSol), feePct: st0.feePct ?? null, binStep,
      current: { chaseBins: cur.chaseBins, chasePct: cur.chasePct, reoffer: cur.reoffer, remorphs: base.map((b) => b.remorphs) },
      pick: pick ? { chaseBins: pick.chaseBins, chasePct: pick.chasePct, reoffer: pick.reoffer, chosenOnSol: r4(j.chosenOn), testSol: j.test.map(r4), totalSol: r4(j.total), totalPct: r4((j.total / wallSol) * 100), why: j.why || null } : null,
      windows: wins.map((w) => ({ from: w.from, to: w.to, use: w === wins[0] ? "choose" : "test" })), line,
    };
    return done(board);
  } catch (e) {
    const line = `Wall settings on paper: skipped this time (${String(e?.message ?? e).slice(0, 120)}). Nothing was changed.`;
    return done({ at: now, status: "skipped", current: cur, line });
  }
}

/** report.wallShadow (only when on): the last run's scoreboard, or that it is still collecting. */
export function shadowReport(raw) {
  const st = initShadow(raw);
  if (st.board) return { ...st.board, samples: st.n };
  const days = st.n ? (st.tl - st.t0) / 86_400 : 0;
  return { status: "collecting", days: r4(days), samples: st.n };
}
