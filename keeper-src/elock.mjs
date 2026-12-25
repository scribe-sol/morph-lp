// Evolving Lock in the self-run keeper (roadmap Phase 11), behind settings
//   "lock": { "address": "<lock>", "enabled": true, "rollAsks": true, "rollBids": false, "pumpPct": 8, "chunkPct": 5 }
// Without "lock" (the default) nothing here runs, reads, sends or logs. The keeper's wallet must be the lock's keeper
// (or its dev): the Lock program refuses anyone else.
//
// What it does: the program only lets the locked SOL move to the same or lower prices and the locked coin to the same
// or higher prices (bond/programs/morph-lock). Inside that rule the useful move is rolling the ask ladder up during a
// pump: when price has risen pumpPct in the last hour and is about to reach the lock's lowest coin, that lowest chunk
// (chunkPct of price wide) is lifted to just above the top of the ladder (or, with no room in the position, spread over
// the rest of the ladder). The coin then sells higher, and because DLMM turns sold coin into SOL right where it sold,
// the lock's SOL support forms higher too: it follows the pump up. rollBids (off by default) is the mirror on a dump:
// the SOL nearest the price moves below the wall, so the lock buys lower (but holds less support near the price).
// At most one reshape per cooldown (10 minutes). Every reshape is checked here against the same rule as the program
// (lock.mjs ratchetOk) and by checkLockTx before it is signed.
//
// Refused (off, with the reason in the log): on a hosted keeper (its wallet policy doesn't allow the Lock program yet),
// without "rpc" in settings, or with no valid lock address.

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MIN = 60_000;
const num = (v, d, lo, hi) => { const x = Number(v); return v != null && v !== "" && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
/** Cap passed as an add's amount: the program spends only what this reshape removed and hasn't put back. */
export const ALL = (1n << 63n) - 1n;

/** settings → options. Off ({ on: false }) unless settings has "lock" with enabled: true. */
export function elockOpts(cfg) {
  const l = cfg?.lock;
  if (l == null || l.enabled !== true) return { on: false };
  const no = (why) => ({ on: false, refused: why });
  if (cfg.hosted) return no("not on hosted keepers yet: their wallet policy doesn't allow the Lock program");
  if (typeof cfg.rpc !== "string" || !/^https?:\/\/\S+$/.test(cfg.rpc)) return no('needs "rpc" in settings (a Solana RPC URL): it reads the lock from the chain');
  if (typeof l.address !== "string" || !B58.test(l.address)) return no('"lock.address" must be the lock\'s address');
  if (l.program != null && (typeof l.program !== "string" || !B58.test(l.program))) return no('"lock.program" must be a program address');
  return {
    on: true, address: l.address, ...(l.program ? { program: l.program } : {}),
    rollAsks: l.rollAsks !== false, rollBids: l.rollBids === true,
    pumpPct: num(l.pumpPct, 8, 2, 100), chunkPct: num(l.chunkPct, 5, 1, 50), cooldownMin: num(l.cooldownMin, 10, 2, 1440),
  };
}

export function describeElock(o) {
  if (!o.on) return `Evolving Lock: not used, ${o.refused}.`;
  return `Evolving Lock ${o.address.slice(0, 6)}…: ${[o.rollAsks && `lifts the lowest ${o.chunkPct}% of locked coin above the ladder when price rises ${o.pumpPct}% in an hour`, o.rollBids && `drops the nearest ${o.chunkPct}% of locked SOL below the wall when price falls ${o.pumpPct}% in an hour`].filter(Boolean).join("; ") || "watching only"}. The lock's program only allows SOL to move lower and coin higher.`;
}

/** Bins for a move of `pct` percent at this bin step (at least 1). */
export const binsFor = (pct, binStep) => Math.max(1, Math.ceil(Math.log(1 + pct / 100) / Math.log(1 + Math.max(1, binStep) / 10_000)));

/** How far from the price the program lets a reshape put liquidity: 4x either way (depth_band_bins in morph-lock). */
export const depthBand = (binStep) => { const s = Math.min(10_000, Math.max(1, binStep)); return Math.max(1, Math.floor((13_863 * 20_000) / (s * (20_000 - s)))); };

/**
 * One roll, or null. positions: [{ key, lo, hi, bins: [{ binId, x: bigint, y: bigint }] }] (the lock's positions).
 * side "x" (coin, lift the lowest chunk) or "y" (SOL, drop the highest chunk). min/max: the bins an add may reach. Returns { removes, adds, side, from, to }
 * where removes are per position ({ position, lo, hi }) and the one add is inside one position, capped at ALL.
 */
export function planRoll({ positions, active, side, chunk, min = -Infinity, max = Infinity }) {
  const held = [];
  for (const p of positions) for (const b of p.bins) {
    const amt = side === "x" ? b.x : b.y;
    if (amt > 0n && (side === "x" ? b.binId > active : b.binId < active)) held.push({ binId: b.binId, amt });
  }
  if (!held.length) return null;
  const lo = Math.min(...held.map((h) => h.binId)), hi = Math.max(...held.map((h) => h.binId));
  let from, to, target;
  if (side === "x") {
    from = [lo, Math.min(hi, lo + chunk - 1)];
    const up = positions.filter((p) => p.hi > hi).sort((a, b) => a.lo - b.lo)[0];
    if (up) to = [Math.max(hi + 1, up.lo), Math.min(up.hi, hi + chunk)], target = up;
    else if (from[1] < hi) { target = positions.filter((p) => p.hi > from[1]).sort((a, b) => a.lo - b.lo)[0]; to = target && [Math.max(from[1] + 1, target.lo), Math.min(hi, target.hi)]; }
    if (!to || to[0] <= from[1] || to[0] <= active) return null;
  } else {
    from = [Math.max(lo, hi - chunk + 1), hi];
    const down = positions.filter((p) => p.lo < lo).sort((a, b) => b.hi - a.hi)[0];
    if (down) to = [Math.max(down.lo, lo - chunk), Math.min(lo - 1, down.hi)], target = down;
    else if (from[0] > lo) { target = positions.filter((p) => p.lo < from[0]).sort((a, b) => b.hi - a.hi)[0]; to = target && [Math.max(lo, target.lo), Math.min(from[0] - 1, target.hi)]; }
    if (!to || to[1] >= from[0] || to[1] >= active) return null;
  }
  to = [Math.max(to[0], min), Math.min(to[1], max)];
  if (to[0] > to[1]) return null;
  const removes = positions
    .filter((p) => p.lo <= from[1] && p.hi >= from[0] && p.bins.some((b) => b.binId >= from[0] && b.binId <= from[1] && (side === "x" ? b.x : b.y) > 0n))
    .map((p) => ({ position: p.key, lo: Math.max(p.lo, from[0]), hi: Math.min(p.hi, from[1]) }));
  const moved = held.filter((h) => h.binId >= from[0] && h.binId <= from[1]).reduce((s, h) => s + h.amt, 0n);
  return {
    side, from, to, moved, removes,
    adds: [{ position: target.key, lo: to[0], hi: to[1], amountX: side === "x" ? ALL : 0n, amountY: side === "y" ? ALL : 0n }],
  };
}

/** The roll to make now, or null. samples: [{ t, active }] the keeper's recent readings (any order). */
export function elockDecide({ o, samples, now, positions, active, binStep, anchor = active, last = 0 }) {
  if (!o.on || now - last < o.cooldownMin * MIN) return null;
  const hour = samples.filter((s) => now - s.t <= 60 * MIN).sort((a, b) => a.t - b.t)[0];
  if (!hour) return null;
  const move = active - hour.active, pump = binsFor(o.pumpPct, binStep), chunk = binsFor(o.chunkPct, binStep);
  const edge = (side) => {
    const bins = positions.flatMap((p) => p.bins).filter((b) => (side === "x" ? b.x > 0n && b.binId > active : b.y > 0n && b.binId < active)).map((b) => b.binId);
    return bins.length ? (side === "x" ? Math.min(...bins) - active : active - Math.max(...bins)) : Infinity;
  };
  const reach = { min: Math.max(anchor, active) - depthBand(binStep), max: active + depthBand(binStep) };
  if (o.rollAsks && move >= pump && edge("x") <= chunk) return planRoll({ positions, active, side: "x", chunk, ...reach });
  if (o.rollBids && -move >= pump && edge("y") <= chunk) return planRoll({ positions, active, side: "y", chunk, ...reach });
  return null;
}

/**
 * Guard for a reshape the keeper built itself, before signing: compute budget (fee capped), then only the Lock
 * program's reshape, with this wallet as the only signer and fee payer, for this lock. tx: a legacy Transaction.
 */
export function checkLockTx(tx, { me, program, lock, maxPriorityLamports = 2_000_000 }) {
  const CB = "ComputeBudget111111111111111111111111111111";
  const RESHAPE = "1822b2e9086dc253"; // sha256("global:reshape")[0..8]
  if (tx.feePayer?.toBase58() !== me) return "fee payer isn't this wallet";
  let price = 0n, limit = 0n;
  for (const ix of tx.instructions) {
    const pid = ix.programId.toBase58();
    if (pid === CB) {
      const d = Buffer.from(ix.data);
      if (d[0] === 2) limit = BigInt(d.readUInt32LE(1));
      else if (d[0] === 3) price = d.readBigUInt64LE(1);
      else return "unexpected compute-budget instruction";
      continue;
    }
    if (pid !== program) return `unexpected program ${pid}`;
    if (Buffer.from(ix.data).subarray(0, 8).toString("hex") !== RESHAPE) return "only reshape may be signed";
    if (ix.keys[0]?.pubkey.toBase58() !== me || !ix.keys[0].isSigner) return "reshape signer isn't this wallet";
    if (ix.keys[1]?.pubkey.toBase58() !== lock) return "not this keeper's lock";
    if (ix.keys.slice(1).some((k) => k.isSigner)) return "a second signer";
  }
  if ((price * limit) / 1_000_000n > BigInt(maxPriorityLamports)) return "priority fee over the cap";
  return null;
}

/**
 * One round. chain: { read() -> { active, binStep, positions, lockKeeper, lockDev, sealed, unlocked }, build(plan) -> tx,
 * simulate(tx) -> error|null } (keeper-src/elockchain.mjs). send(tx) signs (with signer) and sends; returns a signature.
 */
export async function elockRound({ o, me, chain, signer, send, say, get, put, now = Date.now() }) {
  const st = get().elock || { samples: [], last: 0 };
  const r = await chain.read();
  const samples = [...st.samples.filter((s) => now - s.t <= 90 * MIN), { t: now, active: r.active }].slice(-120);
  put({ elock: { ...st, samples } });
  const once = (k, msg) => { if (st[k]) return; put({ elock: { ...get().elock, [k]: true } }); say(msg); };
  if (r.unlocked) return void once("saidUnlocked", `Evolving Lock: unlocked; nothing to reshape (the dev can remove and withdraw).`);
  if (!r.sealed) return; // the dev is still placing it
  if (r.lockKeeper !== me && r.lockDev !== me) return void once("saidNotKeeper", `Evolving Lock: this wallet isn't the lock's keeper (${r.lockKeeper || "none"}); not reshaping.`);
  const plan = elockDecide({ o, samples, now, positions: r.positions, active: r.active, binStep: r.binStep, anchor: r.anchor, last: st.last });
  if (!plan) return;
  const { ratchetOk } = await import("../netlify/lib/lock.mjs");
  const amounts = (p) => p.side === "x" ? { x: p.moved, y: 0n } : { x: 0n, y: p.moved };
  const ok = ratchetOk({ removes: plan.removes.map((x) => ({ ...x, ...amounts(plan) })), adds: plan.adds.map((x) => ({ ...x, ...amounts(plan) })) });
  if (!ok.ok) return void say(`Evolving Lock: planned move refused by the ratchet check (${ok.why}); skipped.`);
  const tx = await chain.build(plan);
  const bad = checkLockTx(tx, { me, program: r.program, lock: o.address });
  if (bad) return void say(`Evolving Lock: transaction refused by the guard (${bad}); skipped.`);
  const simErr = await chain.simulate(tx);
  if (simErr) { put({ elock: { ...get().elock, last: now } }); return void say(`Evolving Lock: reshape would fail (${String(simErr).slice(0, 120)}); trying again after the cooldown.`); }
  const sig = await send(tx, signer);
  put({ elock: { ...get().elock, last: now, rolls: (st.rolls || 0) + 1 } });
  say(`Evolving Lock: ${plan.side === "x" ? `lifted locked coin from bins ${plan.from[0]}..${plan.from[1]} to ${plan.to[0]}..${plan.to[1]}` : `dropped locked SOL from bins ${plan.from[0]}..${plan.from[1]} to ${plan.to[0]}..${plan.to[1]}`} (price at bin ${r.active}). ${sig}`);
}
