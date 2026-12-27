// Beat the Hive (roadmap phase 19). A free practice match, no money: a player and the Hive each pick a liquidity shape for the
// same coin, both are locked in, and the next 24 hours of real trading decide. Pure: netlify/functions/beat.mjs and
// beat-tick.mjs do the reading and storing.
//
// - Both sides are replayed with "See it on your coin" (seeit.mjs): 1 SOL in, the keeper's real re-morph rules, the pool as it
//   was when the match was made (kept in the match, so neither side gets a different pool). Higher result wins; closer than
//   0.01% of the deposit is a draw.
// - The Hive picks, from its line-up, the shape that did best on this coin's days before the match. It picks when the match is
//   made and never sees the 24 hours. research/beat: a random shape beats it in about 29% of replayed days.
// - A shape that beats the Hive joins the line-up under the player's name. Only this game uses the line-up: real keepers don't.
import { pathOf, runStrategy, hasProfile, isAddress } from "./seeit.mjs";

export const HOUR = 3600, DAY = 86400, SOL_IN = 1, DRAW = 0.01, MIN_HOURS = 12, MIN_TVL = 5, LATE = 2 * HOUR, GIVE_UP = 3 * DAY, CHAMPS = 24, RECENT = 30, BOARD = 20;
export const KINDS = { spot: "Even", curve: "Peak", bidAsk: "Edges", solWall: "Wall" };
const RS = [5, 10, 20, 34, 50, 69, 95, 120], R_MIN = 3, R_MAX = 120, fin = Number.isFinite;
// look-alikes become the letter they stand for and separators go, in the name and in the lists alike ("Hl.tl3r" → "hitier")
const plain = (s) => String(s).toLowerCase().replace(/[ _.-]/g, "").replace(/[01345789lvq]/g, (c) => ({ 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", 9: "g", l: "i", v: "u", q: "g" })[c]);
const once = (s) => plain(s).replace(/(.)\1+/g, "$1"), list = (s, f) => s.split(" ").map(f);
const BAD = list("nigger nigga faggot retard hitler siegheil heilh wetback beaner raghead towelhead tranny pedophile rapist raping whitepower gasthe fuck cunt", once); // anywhere in a name, doubled letters or not
const WORDS = new Set(list("fag fags rape coon coons nazi nazis kike kikes chink chinks gook gooks spic spics dyke negro paki isis jihad pedo whore slut porn shit 1488 hive mod mods admin owner official support team moderator moneb scribe", plain)); // only as a word of its own
const banned = (n) => { const o = once(n).replace(/nigeria?/g, (x) => (x === "nigeria" ? "" : x)); return BAD.some((w) => o.includes(w)) || o.includes("morph") || [plain(n), ...n.split(/[ _]+/).map(plain)].some((w) => WORDS.has(w)); }; // "morph" and the rest: nobody plays as us
const HIDDEN = new Set(String(globalThis.process?.env?.MORPH_BEAT_HIDDEN || "").split(",").map((x) => x.trim()).filter(Boolean).flatMap((x) => [x, plain(x)])); // names or match ids to take off, commas between; needs a redeploy
/** The name to show: a hidden player or match is "Player" everywhere. */
export const shown = (name, id = "", hidden = HIDDEN) => (hidden.has(plain(name)) || hidden.has(id) ? "Player" : name);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

/** What a player sent → { coin, kind, width, name } or { error }. width: % of price on each side. */
export function parseEntry(b) {
  const coin = String(b?.coin ?? "").trim(), kind = String(b?.kind ?? ""), width = Number(b?.width), name = String(b?.name ?? "").trim().replace(/ +/g, " ");
  if (!isAddress(coin)) return { error: "Paste the coin's address first." };
  if (!Object.hasOwn(KINDS, kind)) return { error: "Pick a shape." };
  if (!(width >= 1 && width <= 90)) return { error: "Pick a width from 1% to 90%." };
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{1,15}$/.test(name)) return { error: "Pick a name: 2 to 16 letters or numbers." };
  if (/([a-z])\1\1/i.test(name.replace(/[ _.-]/g, "")) || banned(name)) return { error: "Pick another name." };
  return { coin, kind, width, name };
}
const binPct = (pool) => Math.log(1 + pool.binStep / 1e4);
/** % of price on each side → bins (what a Morph shape can really be: 3 to 120), and back. */
export const toBins = (pct, pool) => Math.max(R_MIN, Math.min(R_MAX, Math.round(-Math.log(1 - Math.min(95, pct) / 100) / binPct(pool))));
export const toPct = (R, pool) => Math.round((1 - Math.exp(-R * binPct(pool))) * 1000) / 10;

/** The coin's daily swing (standard deviation of hourly moves × √24) over its last 48 hours, or null. */
export function swing(candles) {
  const c = candles.slice(-48); if (c.length < 24) return null;
  let s = 0; for (let i = 1; i < c.length; i++) s += Math.log(c[i].c / c[i - 1].c) ** 2;
  const v = Math.sqrt((s / (c.length - 1)) * 24); return v > 0.003 ? v : null;
}
/** One shape on these candles: the result against holding the SOL, in % of the deposit. */
export function play(candles, shape, pool) {
  return runStrategy(pathOf(candles, pool.binStep), { shape: { kind: shape.kind, R: shape.R }, pool, depositSol: SOL_IN, remorphCostSol: 0.003 });
}
const wild = (candles, pool) => candles.some((c) => Math.log(c.h / c.l) / binPct(pool) > 2000);

/** The Hive's pick: { kind, R, by? } (by: the player whose shape it is), or null when this coin can't be judged. */
export function hivePick(candles, pool, champs = []) {
  const sd = swing(candles); if (!sd || candles.length < 48 || wild(candles, pool)) return null;
  const list = [...champs.filter((c) => KINDS[c?.kind] && c.mult > 0).map((c) => ({ kind: c.kind, R: Math.max(R_MIN, Math.min(R_MAX, Math.round((c.mult * sd) / binPct(pool)))), by: c.name })),
    ...Object.keys(KINDS).flatMap((kind) => RS.map((R) => ({ kind, R })))];
  let best = null; const seen = new Map();
  for (const s of list) { const k = s.kind + s.R; if (seen.has(k)) continue; const v = play(candles, s, pool).vsHoldPct; seen.set(k, v); if (fin(v) && (!best || v > best.v)) best = { ...s, v }; }
  return best && { kind: best.kind, R: best.R, ...(best.by ? { by: best.by } : {}) };
}

/** A new match, locked. data: { facts, candles } from /api/see-it's loader; now: ms. → match or { error } */
export function newMatch(entry, data, champs, now, id) {
  const f = data?.facts;
  if (!f || !hasProfile(f) || data.failedRequests) return { error: "Couldn't read this coin's pool just now. Try again in a minute." };
  if (!(f.tvlSol >= MIN_TVL)) return { error: `This coin's Meteora pool is too small for a match (it needs at least ${MIN_TVL} SOL in it).` };
  const day = data.candles.filter((c) => c.t >= now / 1000 - DAY - HOUR);
  if (day.length < MIN_HOURS) return { error: "This coin barely traded in the last day, so there'd be nothing to judge. Pick a busier one." };
  const pool = { binStep: f.binStep, baseFeePct: f.baseFeePct, lpFrac: f.lpFrac, tvlSol: r4(f.tvlSol), extProfile: f.extProfile.map((v) => r4(v)) };
  const hive = hivePick(data.candles, pool, champs); if (!hive) return { error: "This coin hasn't traded long enough yet. Pick one with at least 2 days of trading." };
  const start = Math.ceil((now / 1000 + 60) / HOUR) * HOUR, R = toBins(entry.width, pool), most = toPct(R_MAX, pool), least = toPct(R_MIN, pool);
  if (entry.width > most + 1) return { error: `On this coin's pool the widest shape is ${most}%. Pick ${Math.max(1, Math.floor(most))}% or less.` };
  if (entry.width < least - 1) return { error: `On this coin's pool the tightest shape is ${least}%. Pick ${Math.ceil(least)}% or more.` };
  return { id, coin: entry.coin, symbol: f.symbol || "", poolId: f.pool, name: entry.name, you: { kind: entry.kind, R }, hive, sd: r4(swing(data.candles)), pool, made: now, start, end: start + DAY };
}

/** The score on the candles so far (or at the end) → { you, hive, winner, hours } or null before anything traded. */
export function score(m, candles) {
  const c = (candles || []).filter((x) => x.t >= m.start && x.t < m.end); if (!c.length || wild(c, m.pool)) return null;
  const a = play(c, m.you, m.pool), b = play(c, m.hive, m.pool); if (!fin(a.vsHoldPct) || !fin(b.vsHoldPct)) return null;
  const side = (x) => ({ pct: Math.round(x.vsHoldPct * 100) / 100, fees: r4(x.feesSol), end: r4(x.endValueSol), moves: x.remorphs }), d = a.vsHoldPct - b.vsHoldPct;
  return { you: side(a), hive: side(b), winner: Math.abs(d) < DRAW ? "draw" : d > 0 ? "you" : "hive", hours: c.length };
}
/** A finished match: { ...match, result } · { ...match, void } when it can't be judged · null = not yet, ask again later. */
export function judge(m, data, now) {
  if (now / 1000 < m.end + 300) return null; // the last hour's candle needs a moment
  const good = data && !data.failedRequests && data.facts?.pool === m.poolId, late = now / 1000 > m.end + GIVE_UP;
  if (!good) return late ? { ...m, void: "The coin's trading couldn't be read." } : null;
  // the last hour isn't there: Meteora may be behind, or nobody traded. Wait two hours before taking it as a quiet hour.
  if (now / 1000 < m.end + LATE && !data.candles.some((c) => c.t >= m.end - HOUR && c.t < m.end)) return null;
  if (wild(data.candles.filter((c) => c.t >= m.start && c.t < m.end), m.pool)) return { ...m, void: "The price jumped too far to replay fairly." };
  const s = score(m, data.candles);
  if (!s || s.hours < MIN_HOURS) return { ...m, void: "The coin barely traded, so there was nothing to judge." };
  return { ...m, result: s };
}

export const emptyBoard = () => ({ you: 0, hive: 0, draw: 0, players: {}, champs: [], recent: [], done: [] });
export const line = (m) => ({ id: m.id, coin: m.coin, symbol: m.symbol, name: shown(m.name, m.id), you: m.you, hive: m.hive, start: m.start, end: m.end, ...(m.result ? { result: m.result } : {}), ...(m.void ? { void: m.void } : {}) });
/** The board with one finished match added (once: a match already counted changes nothing). */
export function addResult(b, m) {
  b = b || emptyBoard(); if (b.done.includes(m.id)) return b;
  b = { ...b, done: [m.id, ...b.done].slice(0, 1000), recent: [line(m), ...b.recent].slice(0, RECENT) };
  if (!m.result) return b;
  const w = m.result.winner, k = `n:${m.name.toLowerCase()}`, p = b.players[k] || { name: m.name, won: 0, lost: 0, drew: 0 };
  b[w] += 1; b.players = { ...b.players, [k]: { ...p, won: p.won + (w === "you"), lost: p.lost + (w === "hive"), drew: p.drew + (w === "draw"), at: m.end } };
  const keys = Object.keys(b.players); if (keys.length > 2000) { const old = keys.sort((x, y) => b.players[x].at - b.players[y].at)[0]; delete b.players[old]; }
  if (w === "you") b.champs = [{ kind: m.you.kind, mult: r4((m.you.R * binPct(m.pool)) / m.sd), name: m.name, id: m.id, symbol: m.symbol }, ...b.champs.filter((c) => `n:${c.name.toLowerCase()}` !== k)].slice(0, CHAMPS); // one shape per player, the newest
  return b;
}
/** Players by wins minus losses, then wins. */
export const topPlayers = (b) => Object.values(b?.players || {}).sort((x, y) => (y.won - y.lost) - (x.won - x.lost) || y.won - x.won || x.at - y.at).slice(0, BOARD).map(({ name, won, lost, drew }) => ({ name: shown(name), won, lost, drew }));

/** The share card (og-render.mjs renderCard's model). The Hive's pick stays secret until the match starts. */
export function cardOf(m, now = Date.now()) {
  m = { ...m, name: shown(m.name, m.id) };
  const what = (s) => `${KINDS[s.kind]} ${s.kind === "solWall" ? `${toPct(s.R, m.pool)}% deep` : `±${toPct(s.R, m.pool)}%`}`, coin = m.symbol ? `$${m.symbol}` : "a coin", r = m.result, pc = (v) => `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  const text = !r ? null : r.winner === "you" ? "Beat the Hive" : r.winner === "hive" ? "The Hive won" : "Draw";
  return { title: `${m.name} vs the Hive`, titleAlt: "You vs the Hive", sub: `${coin} · 1 SOL each · 24 hours of real trading`,
    ...(r ? { lines: [text] } : { lines: [m.void ? "Not judged" : "Locked in"] }),
    cells: r ? [[m.name, pc(r.you.pct)], ["The Hive", pc(r.hive.pct)], ["Both vs holding", "practice SOL"]] : [[m.name, what(m.you)], ["The Hive", now / 1000 < m.start ? "secret until the start" : what(m.hive)], ["Practice match", "no real money"]],
    footer: "morphliquidity.fun/beat" };
}
export const isId = (s) => typeof s === "string" && /^[0-9a-z]{16,24}$/.test(s);
