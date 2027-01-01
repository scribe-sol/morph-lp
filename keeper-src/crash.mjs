// Crash guard: when price crashes, take the SOL out of the pool into the keeper's own wallet and stay out.
// Rule (research/crashguard: study.js, results.txt): 5-minute closes; price 30% or more under the highest close of the last
// 60 minutes, counted only since this keeper has had liquidity in. The coin above price stays where it is; nothing is
// ever sold. "auto" (the default): on while the coin is less than 3 days old, off after that or when its age isn't known.
// One wrong price never fires it: a high counts only once two reads in a row show it, a crash needs a 5-minute close and
// two reads in a row, and the wider market's price is asked when price jumps up or the guard is about to fire.
// Pure: no I/O. keeper-src/entry.mjs reads the prices and does the withdraw.

const BAR = 300_000;
export const YOUNG_MS = 3 * 86_400_000;
const JUMP = 1.2, FAR_PCT = 15, NEAR = 1.1;

/** settings crashGuard ("auto" | true | false), crashDrop (%), crashWindowMin, crashBackIn (a new value = go back in). */
export function crashOpts(cfg) {
  const n = (v, d, lo, hi) => { const x = v == null || v === "" ? NaN : Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  // (the calm wall for big coins has its own rule)
  const mode = cfg?.calmWall === true || cfg?.crashGuard === false ? false : cfg?.crashGuard === true ? true : "auto";
  return { mode, drop: n(cfg?.crashDrop, 30, 10, 90), windowMin: n(cfg?.crashWindowMin, 60, 15, 240), backIn: cfg?.crashBackIn == null ? null : String(cfg.crashBackIn) };
}

/** Whether it may fire now. bornAt: when the coin's oldest known pool was made (ms), 0 or null: not known. */
export const crashArmed = (o, bornAt, now) => o.mode === true || (o.mode === "auto" && bornAt > 0 && now - bornAt < YOUNG_MS);

/** Price is well above the last trusted read: worth asking the wider market before it counts as a high. */
export const jumped = (st, price) => st?.ok > 0 && price > st.ok * JUMP;
/** gapPct: how far the pool's price is above the wider market's (%), null when it can't be read. */
export const notReal = (gapPct) => gapPct != null && gapPct > FAR_PCT;
/** About to fire: the wider market must be down too (or not readable). line: the price the guard fires at. */
export const marketAgrees = (price, gapPct, line) => gapPct == null || !(gapPct > -100) || price / (1 + gapPct / 100) <= line * NEAR;

/** One price read. st: { px, prev, ok, bars: [[slot, close, high]] }; far: the wider market says this price isn't real. */
export function tickCrash(st, price, now, o, far = false) {
  if (!(price > 0)) return st || null;
  const slot = Math.floor(now / BAR), old = st?.bars || [];
  const bars = old.length && old[old.length - 1][0] > slot ? [] : old.filter((b) => b[0] < slot && (slot - b[0]) * BAR <= o.windowMin * 60_000 + 2 * BAR);
  const high = far || !(st?.px > 0) ? 0 : Math.min(price, st.px);
  return { ...st, px: price, prev: st?.px || null, ok: far ? st?.ok || null : price, bars: [...bars, [slot, price, high]] };
}

/** { hit, top, line, drop }: is the last finished 5-minute close, and both of the last two reads, at or under the line? */
export function judgeCrash(st, now, o) {
  const slot = Math.floor(now / BAR), done = (st?.bars || []).filter((b) => b[0] < slot), last = done[done.length - 1];
  if (!last) return { hit: false };
  const top = Math.max(...done.filter((b) => (last[0] - b[0]) * BAR < o.windowMin * 60_000).map((b) => b[2]));
  if (!(top > 0)) return { hit: false };
  const line = top * (1 - o.drop / 100);
  return { hit: last[1] <= line && st.px <= line && st.prev > 0 && st.prev <= line, top, line, drop: 1 - st.px / top };
}

/** The positions with SOL in them: price is inside or above their range. The ones above price hold only coin: they stay. */
export const withSol = (pos) => (pos?.positions || []).filter((p) => p.lowerBinId <= pos.activeBinId).map((p) => p.address);

export const describeCrash = (o) => (o.mode === false ? "Crash guard: off." : `Crash guard: ${o.mode === true ? "on" : "on while the coin is less than 3 days old"}. If price falls ${o.drop}% or more from its high of the last ${o.windowMin} minutes, your SOL comes out of the pool into the wallet and stays out until you say so. Nothing is sold. It covers this pool and the 2% pool, not Raydium, Orca or DLMM Pro positions.`);

/** The one line the owner sees. */
export function firedLine(f, sol, hosted, next) {
  const where = hosted ? "your keeper wallet" : "your wallet";
  return `${sol > 0 ? `Crash guard pulled your SOL at -${f.dropPct}%. It's safe in ${where}: ${sol.toFixed(4)} SOL.` : `Crash guard fired at -${f.dropPct}%. There was no SOL left in the pool to pull.`} Nothing was sold. ${backLine(hosted, next)}`;
}
export const backLine = (hosted, next) => (hosted ? "To go back in: withdraw, then start again." : `To go back in: put "crashBackIn": ${next} in settings.json and restart the keeper.`);

/** report.crash (only once everything it chose is out: the site says "pulled") */
export const crashReport = (st, sol) => (st?.fired?.said ? { out: true, at: st.fired.at, dropPct: st.fired.dropPct, sol: Math.round(sol * 1e6) / 1e6 } : undefined);
