#!/usr/bin/env node
// X post drafts from /api/project-stats: 3 stats per post, one post every ~2 days, in rotation.
//   post 1: the honest tripod (SOL deposited at the price it went in, or else the value put in at today's price; LP fees
//           captured; vs simply holding net), every cycle
//   post 2: traction · post 3: leaderboard · post 4: engine · post 5: the tripod again …
// Plain numbers only, "Morph" (never a cashtag for it), no wallet addresses, the CA alone on the last line.
// Drafts only: nothing is posted. If vs holding is negative it says so, with a [WHAT WE'RE FIXING] line for the owner.
//
//   node scripts/stats-post.mjs stats.json            all four drafts
//   node scripts/stats-post.mjs stats.json --post 5   the 5th post of the rotation (the tripod)
//   curl -s https://morphliquidity.fun/api/project-stats | node scripts/stats-post.mjs
//   node scripts/stats-post.mjs --url https://morphliquidity.fun/api/project-stats
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CA = "797qSCYL7HCUkNkHEAQqLLHZzp9BsY6KP438YkEGEWwe";
export const FIX = "[WHAT WE'RE FIXING]";
const MAX = 600;
export const SETS = ["tripod", "traction", "leaderboard", "engine"];

/** A plain number: no scientific notation, thousands separators, trailing zeros dropped.
 * Default decimals: 2 from 1 up, 4 from 0.01 up, else enough for 2 significant digits (at most 9). */
export function plain(x, d) {
  if (x == null || x === "") return "?"; // missing is never shown as 0
  const v = Number(x);
  if (!Number.isFinite(v)) return "?";
  const a = Math.abs(v);
  if (d == null) d = a >= 1 ? 2 : a >= 0.01 ? 4 : a === 0 ? 0 : Math.min(9, -Math.floor(Math.log10(a)) + 1);
  let s = a.toFixed(d);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  const [i, f] = s.split(".");
  s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f ? `.${f}` : "");
  return s === "0" ? "0" : (v < 0 ? "-" : "") + s;
}
const signed = (x, d) => { const p = plain(x, d); return (Number(x) > 0 && p !== "0" ? "+" : "") + p; };
const sol = (x) => `${plain(x)} SOL`;
const usd = (x) => `$${plain(x, Math.abs(Number(x)) >= 100 ? 0 : 2)}`;
const pct = (x) => `${signed(x, 2)}%`;
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "?");
const coinName = (p) => (!p ? "?" : p.mint === CA ? "Morph" : p.symbol ? String(p.symbol).replace(/^\$/, "") : short(p.mint || p.pool));
const own = (p) => (p?.scope === "project" ? " (our own pool)" : "");
const ok = (st) => st && st.value != null && (st.n == null || st.n > 0);

// keep the lines that fit: drop the optional ones (highest drop number first) until the post is under MAX
function fit(lines) {
  const out = lines.slice();
  const text = () => out.filter((l) => l != null).map((l) => (typeof l === "string" ? l : l.t)).join("\n");
  while (text().length > MAX) {
    let worst = -1, at = -1;
    out.forEach((l, i) => { if (l && typeof l === "object" && l.drop > worst) { worst = l.drop; at = i; } });
    if (at < 0) break;
    out[at] = null;
  }
  return text().replace(/\n{3,}/g, "\n\n");
}

function tripod(s) {
  const st = s.stats || {}, v = st.vsHoldSol || {}, u = v.byScope?.users, n = st.vsHoldSol?.n ?? 0, days = s.window?.days ?? 7;
  const pm = st.priceMoveSol?.value, nf = st.networkFeesSol?.value;
  const parts = [];
  if (pm != null) parts.push(`price moves ${signed(pm)} SOL`);
  if (nf != null) parts.push(`network fees ${Number(nf) > 0 && plain(nf) !== "0" ? "-" : ""}${plain(nf)} SOL`);
  if (v.value == null || !(n > 0)) {
    // nothing honest to post: say so rather than print zeros
    return { set: "tripod", stats: [], text: fit([`Morph stats: no keeper with a Truth Card has reported in the last ${days} days, so there are no put-in, LP fee or vs-holding numbers to show yet.`, "", CA]) };
  }
  const behind = v.value < 0, usersBehind = u && u.value != null && u.value < 0 && u.n > 0;
  // SOL deposited at the price it went in (read from the chain, or the keeper's card) when it covers every keeper in the
  // tripod; otherwise the value put in at today's price, labelled as such, and the deposits known so far as an extra line
  // "deposited" only when every tripod keeper was read from the chain (a Truth Card misses deposits from before it started),
  // with no unpriced coin and no skipped transaction; "SOL deposited" only when all of it went in as SOL
  const dw = st.solDeposited?.inWindow, depAll = !!dw && dw.value != null && dw.n > 0 && dw.n === n && dw.fromChain === n && dw.clean === true;
  const allSol = depAll && dw.solOnly != null && Math.abs(dw.solOnly - dw.value) < 1e-6;
  const lines = [
    `Morph stats, the honest three: every keeper's latest signed report from the last ${days} days (${n} keeper${n === 1 ? "" : "s"}).`,
    "",
    depAll ? (allSol ? `SOL deposited: ${sol(dw.value)}` : `Deposited: ${sol(dw.value)} (coin valued at the price it went in)`) : `Value put in: ${sol(st.putInSol?.value)} (at today's price)`,
    `LP fees captured: ${sol(st.feesSol?.value)}`,
    `Vs simply holding: ${signed(v.value)} SOL (${pct(v.pct)})${parts.length ? `, after ${parts.join(" and ")}` : ""}`,
  ];
  // the users' line is never dropped when users are behind (the post says so below); otherwise it goes after the link
  if (!depAll && dw && dw.value != null && dw.n > 0 && dw.fromChain === dw.n && dw.clean === true) lines.push({ t: `Deposited, valued when it went in: ${sol(dw.value)} (${dw.n} of ${n} keepers read from the chain so far)`, drop: 3 });
  if (u && u.n > 0 && v.byScope?.project?.n > 0) { const t = `Users only (our own pool left out): ${signed(u.value)} SOL (${pct(u.pct)}), ${u.n} keeper${u.n === 1 ? "" : "s"}.`; lines.push(usersBehind ? t : { t, drop: 1 }); }
  if (behind || usersBehind) {
    lines.push("", behind ? `Net, Morph positions are behind holding right now. Saying it plainly.` : `Users' positions are behind holding right now. Saying it plainly.`, `What we're fixing: ${FIX}`);
  }
  lines.push("", { t: "Check every number: morphliquidity.fun/stats", drop: 2 }, CA);
  return { set: "tripod", stats: [depAll ? "solDeposited" : "putInSol", "feesSol", "vsHoldSol"], text: fit(lines) };
}

// the first three stats in a set that have data
function pick(cands) { return cands.filter((c) => c.ok).slice(0, 3); }

function traction(s) {
  const st = s.stats || {};
  const c = pick([
    { id: "keepers24h", ok: ok(st.keepers24h) && st.keepers24h.value > 0, t: () => `Keepers actually running (reported in the last 24h): ${plain(st.keepers24h.value, 0)}${st.keepers24h.byScope?.users ? `, ${plain(st.keepers24h.byScope.users.wallets ?? 0, 0)} user wallet${st.keepers24h.byScope.users.wallets === 1 ? "" : "s"}` : ""}` },
    // pool volume is everyone's trading in those pools (never "volume through Morph"); a floor says "at least"
    ...(() => {
      const w = st.volume7dUsd, d = st.volume24hUsd, atLeast = (x) => (x.note ? "at least " : "");
      if (ok(w) && w.value > 0) return [{ id: "volume7dUsd", ok: true, t: () => `Traded in pools Morph manages, ${w.trackedSince ? `since ${w.trackedSince}` : "last 7 days"}: ${atLeast(w)}${usd(w.value)} (all traders, not only Morph; days a Morph keeper ran there)` }];
      return [{ id: "volume24hUsd", ok: ok(d) && d.value > 0, t: () => `Traded in pools Morph manages, last 24h: ${atLeast(d)}${usd(d.value)} (all traders, not only Morph)` }];
    })(),
    { id: "newPositions7d", ok: ok(st.newPositions7d) && st.newPositions7d.value > 0, t: () => {
      const p = st.newPositions7d, q = st.newPositions24h, part = (p.perDay || []).slice(-7).some((x) => x.positions == null) && p.trackedSince;
      return `New Morph LP positions ${part ? `since ${p.trackedSince}` : "this week"}: ${plain(p.value, 0)}${ok(q) ? `, ${q.note ? "at least " : ""}${plain(q.value, 0)} in the last 24h` : ""}`;
    } },
    { id: "walletsEver", ok: ok(st.walletsEver), t: () => `Wallets that have run a Morph keeper: ${plain(st.walletsEver.value, 0)} (our own left out)` },
    { id: "coinsWithLiquidity", ok: ok(st.coinsWithLiquidity) && st.coinsWithLiquidity.value > 0, t: () => `Coins carrying Morph liquidity: ${plain(st.coinsWithLiquidity.value, 0)}` },
    { id: "newWallets7d", ok: ok(st.newWallets7d), t: () => `New wallets this week: ${plain(st.newWallets7d.value, 0)}${st.newWallets7d.previous7d != null ? ` (week before: ${plain(st.newWallets7d.previous7d, 0)})` : ""}` },
    { id: "retention7d", ok: ok(st.retention7d), t: () => `Keepers still running 7 days after they started: ${plain(st.retention7d.value, 1)}% (${st.retention7d.retained} of ${st.retention7d.n})` },
    { id: "inRange7d", ok: ok(st.inRange7d), t: () => `Time in range, 7 days: ${plain(st.inRange7d.value, 1)}% (median keeper, ${st.inRange7d.n} keepers)` },
    { id: "poolsCreated", ok: ok(st.poolsCreated) && st.poolsCreated.value > 0, t: () => `Pools Morph created for coins that had none: ${plain(st.poolsCreated.value, 0)}` },
    // only once every keeper is read from the chain (no note): a partial in / back pair would mislead
    // users only (never the project's own keepers under a users' label)
    { id: "netDeposited", ok: ok(st.solDeposited) && ok(st.solReturned) && !st.solDeposited.note && !st.solReturned.note && st.solDeposited.byScope?.users?.value > 0 && st.solReturned.byScope?.users?.value != null,
      t: () => `Deposited by users, all time (valued when it went in): ${sol(st.solDeposited.byScope.users.value)}; returned to them: ${sol(st.solReturned.byScope.users.value)}` },
  ]);
  return { set: "traction", stats: c.map((x) => x.id), text: fit(["Morph traction, from signed keeper reports:", "", ...c.map((x) => x.t()), "", { t: "Every number: morphliquidity.fun/stats", drop: 1 }, CA]) };
}

function leaderboard(s) {
  const st = s.stats || {}, lb = s.leaderboards || {};
  const f = lb.topByFees?.[0], v = lb.topByVsHoldPct?.[0], w = lb.biggestLoss?.all;
  const c = pick([
    { id: "topByFees", ok: !!f && f.feesSol > 0, t: () => `Most LP fees: ${coinName(f)}${own(f)}, ${sol(f.feesSol)} (vs holding ${pct(f.vsHoldPct)})` },
    { id: "topByVsHoldPct", ok: !!v, t: () => `Best vs holding: ${coinName(v)}${own(v)}, ${pct(v.vsHoldPct)} (${signed(v.vsHoldSol)} SOL over ${plain(v.days, 1)} days)` },
    { id: "inRange90Week", ok: ok(st.inRange90Week), t: () => `Kept over 90% in range for a full week: ${plain(st.inRange90Week.value, 0)} of ${plain(st.inRange90Week.n, 0)} keepers with a full week` },
    { id: "pumpAndDump", ok: ok(st.pumpAndDump) && st.pumpAndDump.value > 0, t: () => `Rode out a pump and a dump with the keeper on: ${plain(st.pumpAndDump.value, 0)} coin${st.pumpAndDump.value === 1 ? "" : "s"}` },
    { id: "biggestLoss", ok: !!w && w.vsHoldSol < 0, t: () => `Worst vs holding: ${coinName(w)}${own(w)}, ${signed(w.vsHoldSol)} SOL (${pct(w.vsHoldPct)})` },
  ]);
  return { set: "leaderboard", stats: c.map((x) => x.id), text: fit(["Morph leaderboard, last 7 days of keeper reports:", "", ...c.map((x) => x.t()), "", { t: "Full table: morphliquidity.fun/stats", drop: 1 }, CA]) };
}

function engine(s) {
  const st = s.stats || {}, e = st.evolution2MedianPct, wr = st.swarmWinRates, rc = st.remorphCost24h, rm = st.remorphs24h, cg = st.costGateHeldNow;
  // lifetime counters (newer keepers only): all-time re-morphs and how often the cost gate held one back
  const rt = st.remorphsTotal, rb = st.remorphsBlockedTotal;
  const life = () => ok(rt) ? `; all time${rt.note ? " (keepers that count it)" : ""}: ${plain(rt.value, 0)}${ok(rb) ? `, and the cost gate held a due one back ${plain(rb.value, 0)} time${rb.value === 1 ? "" : "s"} until fees paid for it` : ""}` : "";
  const c = pick([
    { id: "evolution2MedianPct", ok: ok(e), t: () => `Evolution 2 backtest on ${plain(e.n, 0)} coins it never trained on: median ${pct(e.value)} vs holding 50/50${e.lp?.breakEvenPct != null ? `, at or above holding in ${plain(e.lp.breakEvenPct, 0)}% of weeks` : ""}` },
    { id: "swarmWinRates", ok: ok(wr), t: () => `Swarm agent win rates over ${plain(wr.n, 0)} generations: Scalper ${plain(wr.value.scalper, 0)}%, Flank ${plain(wr.value.flank, 0)}%, Backstop ${plain(wr.value.backstop, 0)}%` },
    { id: "remorphCost24h", ok: ok(rm) && ok(rc), t: () => `Re-morphs in the last 24h: ${plain(rm.value, 0)}${rc.avgSol != null ? `, ${plain(rc.avgSol)} SOL each on average` : ""}${life() || (ok(cg) && cg.value > 0 ? `; ${plain(cg.value, 0)} keeper${cg.value === 1 ? "" : "s"} held back by the cost gate (fees hadn't paid for it yet)` : "")}` },
    { id: "fittestSpreadSol", ok: ok(st.fittestSpreadSol), t: () => `Gap between the best and worst agent per generation: ${sol(st.fittestSpreadSol.value)} (median)` },
    { id: "vs5050Sol", ok: ok(st.vs5050Sol), t: () => `Live pools vs holding 50/50: ${signed(st.vs5050Sol.value)} SOL (${pct(st.vs5050Sol.pct)}), ${plain(st.vs5050Sol.n, 0)} keepers` },
    { id: "rangeRescues", ok: ok(st.rangeRescues) && st.rangeRescues.value > 0, t: () => `Range Rescues (re-morphs just to get back on price): ${plain(st.rangeRescues.value, 0)}` },
    { id: "launchArmorActivations", ok: ok(st.launchArmorActivations) && st.launchArmorActivations.value > 0, t: () => `Launch Armor switched on for a launch: ${plain(st.launchArmorActivations.value, 0)} time${st.launchArmorActivations.value === 1 ? "" : "s"}${st.launchArmorActivations.note ? " (keepers that count it)" : ""}` },
    { id: "feeLadderSwitchesTotal", ok: ok(st.feeLadderSwitchesTotal) && st.feeLadderSwitchesTotal.value > 0, t: () => `Fee Ladder moves between the 1% and 2% pool: ${st.feeLadderSwitchesTotal.lowerBound ? "at least " : ""}${plain(st.feeLadderSwitchesTotal.value, 0)}` },
  ]);
  return { set: "engine", stats: c.map((x) => x.id), text: fit(["Morph engine check:", "", ...c.map((x) => x.t()), "", { t: "Backtest and live pools: morphliquidity.fun/metrics", drop: 1 }, CA]) };
}

const BUILD = { tripod, traction, leaderboard, engine };
/** The drafts. post: the post's number in the rotation (1 = tripod, 2 traction, 3 leaderboard, 4 engine, 5 tripod …). */
export function drafts(s, { post } = {}) {
  if (post != null) { if (!(Number(post) >= 1)) throw new Error("--post must be 1 or more"); const set = SETS[(Math.floor(post) - 1) % SETS.length]; return [{ n: post, ...BUILD[set](s) }]; }
  return SETS.map((set, i) => ({ n: i + 1, ...BUILD[set](s) }));
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  const url = opt("--url"), post = opt("--post");
  const file = args.find((a, i) => !a.startsWith("--") && !["--url", "--post"].includes(args[i - 1]));
  const raw = url ? await (await fetch(url)).text() : readFileSync(file && file !== "-" ? file : 0, "utf8");
  const s = JSON.parse(raw);
  if (s.error) throw new Error(s.error);
  // for the person approving the post, never in the post itself
  for (const f of s.flags || []) console.error(`note: ${f.stat} is concentrated: one users' keeper is ${Math.round(f.share * 100)}% of it (n = ${f.n})`);
  if (s.sample?.unverified) console.error(`note: ${s.sample.unverified} report(s) left out as unverified ${JSON.stringify(s.sample.unverifiedReasons || {})}`);
  for (const d of drafts(s, { post: post != null ? Number(post) : undefined })) {
    console.log(`----- post ${d.n} (${d.set}: ${d.stats.join(", ")}) · ${d.text.length} chars -----`);
    console.log(d.text);
    console.log();
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
