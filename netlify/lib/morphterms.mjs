// Morph Liquidity's launch rules, in one place: what a creator may choose, what is fixed, and the check that a coin's
// on-chain config really follows them. No imports: the pages use it too.
const WSOL = "So11111111111111111111111111111111111111112";
/** The morph-grad program, and its address (the PDA of "authority") that owns every coin's liquidity share and fees. Empty
 *  until the program is on chain; while they're empty, or don't belong together, nothing can launch. */
export const GRAD_PROGRAM = "GuKanrrbjFFHsvQPWu7AxbV8WA7JH8g3jkuUifWEbyCu";
export const GRAD_PDA = "5M6zFGk9Le63RVXPRYA2aTVonUJwa2o6mfUvmbg32298";
/** The empty Meteora pool every launch also opens, which the coin's Evolving Lock is later placed in. preset: the address of
 *  the one Meteora preset morph-grad allows (preset_parameter2 number 31: 4% bin step, 1% fee); filterSecs: the shortest filter period it may have. startPrice: SOL per coin it opens at. */
export const LOCK_POOL = Object.freeze({ preset: "Ak1mPM231mXP9e7GKNBdoSpyZRQ5nSpWuA2LH5xZKop2", binStep: 400, feeBps: 100, filterSecs: 60, rentSol: 0.035, startPrice: (t) => t.gradCapSol / SUPPLY });
/** Optional address lookup table with Morph's own fixed accounts: with it a launch, its first buy and its lock pool fit in one
 *  transaction. Made once, frozen, by the owner on the private test page (morphowner.mjs). Empty or unreadable: the first buy follows as a trade of its own. */
export const LOOKUP_TABLE = "9vUN2AquzVDRnqdrmQkJNjQtMbxUwHFhN1t2L65TcdYF";
export const PAD_READY = !!(GRAD_PROGRAM && GRAD_PDA && LOCK_POOL.preset);
export const SUPPLY = 1_000_000_000;

/** What a creator starts from. */
export const TERMS = Object.freeze({
  startCapSol: 30, gradCapSol: 400,            // market cap when the coin opens, and when it graduates
  feeBps: 100, openFeeBps: 2000, openSec: 60,  // 1% a trade; opens at 20% and falls to 1% in the first minute, against snipers
});
/** The same for every coin. */
export const FIXED = Object.freeze({
  creatorPct: 50,     // of the fee left after Meteora's 20%: this part to the coin's creator, the rest to Morph
  poolFeeBps: 100,    // the pool it graduates into: 1%, taken in SOL
  evoPct: 90,         // of the graduated liquidity: this part goes to the Evolving Lock, the rest is locked in Meteora's pool (at least 10%)
});
/** The bounds. None may be wider than morph-grad's (check_config in bond/programs/morph-grad): a coin outside them could never graduate into its lock. */
export const BOUNDS = Object.freeze({ raisedSol: [20, 1000], feeBps: [50, 500], openFeeBps: [50, 5000], openSec: [10, 600], startCapSol: [10, 1000], growth: [2, 20] });
/** growth in morph-grad's units: sqrt(graduation cap / opening cap), in thousandths. */
const CLIMB = [1414n, 4473n];

/** morph-grad's own rules: above this many times its graduation price a coin waits for its lock; after this many days anyone may lock it in Meteora's pool. */
export const MAX_RISE = 2.5, FALLBACK_DAYS = 7;
const EVO = `${FIXED.evoPct}% of its liquidity is set up to go into a Morph Evolving Lock, and the other ${100 - FIXED.evoPct}% is locked for good in Meteora's pool.`;
const ANYONE = `${FALLBACK_DAYS} days after it graduates anyone can lock all of its liquidity for good in Meteora's pool instead, and then nobody can withdraw it.`;
const EITHER = `Someone can block that lock by keeping their own liquidity in the way, and it waits while the price is over ${MAX_RISE} times the graduation price. If it isn't made, after ${FALLBACK_DAYS} days anyone can lock all of the liquidity for good in Meteora's pool instead. Once it's locked, either way, nobody can withdraw it.`;
export const GRAD_LINE = `When a coin graduates, ${EVO} ${EITHER} A coin whose trading fees are too small to pay for an Evolving Lock doesn't get one, and after ${FALLBACK_DAYS} days anyone can lock all of it in Meteora's pool.`;
/** For a coin whose numbers bring in too little for Morph to pay for its Evolving Lock (paysLock). */
export const LOW_LINE = `With these numbers the trading fees are too small to pay for a Morph Evolving Lock. The coin still launches and trades the same, but it gets no Evolving Lock: ${FALLBACK_DAYS} days after graduation anyone can lock all of its liquidity for good in Meteora's pool instead.`;
/** Which lock one coin gets: "low" (see paysLock), or its lock pool's state on chain, "ready", "missing" or "wrong". */
export const lockLine = (state) => state === "ready" ? `When it graduates, ${EVO} ${EITHER}`
  : state === "low" ? `This coin's trading fees are too small to pay for a Morph Evolving Lock. ${ANYONE}`
    : state === "wrong" ? `Someone opened this coin's lock pool the wrong way round, so it can't get a Morph Evolving Lock. ${ANYONE}`
      : `This coin's lock pool isn't open yet. It needs one to get a Morph Evolving Lock. Without it, ${ANYONE}`;

const HOLDER_LINE = "A creator, or anyone else, who holds a large share of a coin could still gain up to about 20% of the SOL it raised by pushing the price up around graduation. Later buyers would pay for that.";
/** What people should know before launching or buying. upgrade: who can change morph-grad, read from chain: an address, "" for
 *  nobody, or null when it couldn't be read. */
export const facts = (upgrade) => [
  upgrade === "" ? "Nobody can change the graduation program."
    : `${upgrade ? `The graduation program can still be changed, by this Solana account: ${upgrade}.` : "Who can change the graduation program couldn't be read from Solana just now. Treat it as changeable."} Whoever controls that could take liquidity that has graduated but isn't locked yet. They can't take what is already in an Evolving Lock, or the ${100 - FIXED.evoPct}% locked in Meteora's pool.`,
  HOLDER_LINE,
];

/** Coins the Morph team launched to test this on mainnet, with a smaller raise than anyone else's may have. Not in the list; their page says so. */
export const TEST_COINS = ["43AVeo2dWrArVGKP2bFAGqK9wjh75Lj6WVqqoRQmorph"], TEST_LINE = "Test launch by the Morph team";

/** SOL that has to be in the curve for a coin to graduate. */
export const raisedFor = (t) => t.gradCapSol / (1 + Math.sqrt(t.gradCapSol / t.startCapSol));
/** The least Morph's part of a coin's curve fees comes to, in SOL: 0.4 x fee x raise (after Meteora's 20% and the creator's half). */
export const curveIncome = (t) => (t.raisedSol ?? raisedFor(t)) * (t.feeBps / 1e4) * 0.8 * (1 - FIXED.creatorPct / 100);
/** Morph pays for a coin's Evolving Lock when that is at least this. The graduation bot uses the same rule, with readTerms(). */
export const MIN_LOCK_INCOME_SOL = 0.25;
export const paysLock = (t) => curveIncome(t) >= MIN_LOCK_INCOME_SOL;
/** The trading fee now, in basis points: it falls once a second from the opening fee to the normal one. */
export const feeNow = (t, openedAt, now = Date.now()) => t.openSec > 0 ? Math.max(t.feeBps, t.openFeeBps - ((t.openFeeBps - t.feeBps) * Math.max(0, Math.floor((now - openedAt) / 1000))) / t.openSec) : t.feeBps;

const out = (v, [lo, hi]) => !(v >= lo && v <= hi), show = (v) => v.toLocaleString("en-US");
/** A creator's choices, checked: { terms, errors: { field: words } }. Anything left out keeps its default.
 *  minRaise: lower only in the private test mode (morphtest.mjs), where the opening market cap may be small too. */
export function cleanTerms(b, minRaise = BOUNDS.raisedSol[0]) {
  const t = { ...TERMS }, errors = {}, B = minRaise < BOUNDS.raisedSol[0] ? { ...BOUNDS, raisedSol: [minRaise, BOUNDS.raisedSol[1]], startCapSol: [minRaise / 4, BOUNDS.startCapSol[1]] } : BOUNDS;
  if (b != null && (typeof b !== "object" || Array.isArray(b))) return { terms: t, errors: { startCapSol: "These settings can't be read." } };
  for (const k of Object.keys(TERMS)) {
    if (b?.[k] === undefined) continue;
    if (typeof b[k] !== "number" || !Number.isFinite(b[k])) { errors[k] = "Type a number."; continue; }
    t[k] = /Sol$/.test(k) ? Math.round(b[k] * 100) / 100 : Math.round(b[k]);
  }
  if (t.openFeeBps === t.feeBps) t.openSec = 0; // no opening fee: nothing falls
  const pct = ([lo, hi]) => `from ${lo / 100}% to ${hi / 100}%`;
  if (!errors.startCapSol && out(t.startCapSol, B.startCapSol)) errors.startCapSol = `From ${B.startCapSol[0]} to ${show(B.startCapSol[1])} SOL.`;
  if (!errors.feeBps && out(t.feeBps, B.feeBps)) errors.feeBps = `The fee can be ${pct(B.feeBps)}.`;
  if (!errors.openFeeBps && (out(t.openFeeBps, B.openFeeBps) || t.openFeeBps < t.feeBps)) errors.openFeeBps = `From your trading fee to ${B.openFeeBps[1] / 100}%.`;
  if (!errors.openSec && t.openSec !== 0 && out(t.openSec, B.openSec)) errors.openSec = `From ${B.openSec[0]} to ${B.openSec[1]} seconds.`;
  if (!errors.openSec && t.openSec === 0 && t.openFeeBps !== t.feeBps) errors.openSec = `From ${B.openSec[0]} to ${B.openSec[1]} seconds.`;
  if (!errors.startCapSol && !errors.gradCapSol) {
    const need = raisedFor(t);
    if (out(t.gradCapSol / t.startCapSol, B.growth)) errors.gradCapSol = `From ${B.growth[0]} to ${B.growth[1]} times the opening market cap: ${show(t.startCapSol * B.growth[0])} to ${show(t.startCapSol * B.growth[1])} SOL.`;
    else if (out(need, B.raisedSol)) errors.gradCapSol = `This needs ${need.toFixed(1)} SOL in the curve to graduate. It has to be from ${B.raisedSol[0]} to ${show(B.raisedSol[1])}: ${need < B.raisedSol[0] ? "raise" : "lower"} the market caps.`;
  }
  return { terms: t, errors };
}

const n = (v) => Number(String(v)), capOf = (sqrt) => { const x = n(sqrt) / 2 ** 64; return x * x * 1e6; }; // SOL, for 1B coins of 6 decimals
/** A config's own numbers, read from its account on chain. */
export function readTerms(c) {
  const f = c.poolFees.baseFee, open = n(f.cliffFeeNumerator), end = open - n(f.firstFactor) * n(f.thirdFactor);
  return { startCapSol: capOf(c.sqrtStartPrice), gradCapSol: capOf(c.migrationSqrtPrice), raisedSol: n(c.migrationQuoteThreshold) / 1e9, feeBps: Math.round(end / 1e3) / 100, openFeeBps: Math.round(open / 1e3) / 100, openSec: n(f.firstFactor) * n(f.secondFactor) };
}
/** "" when a config (its account, as the program stores it) follows every launch rule, or the first thing that doesn't.
 *  Anyone can make a config that names our program: only ones that pass here are launched on or shown. The same rules, in
 *  the same whole numbers, as check_config in bond/programs/morph-grad/src/lib.rs (test/morphpad-open.test.mjs compares them).
 *  minRaise: see cleanTerms. */
export function checkConfig(c, claimer = GRAD_PDA, minRaise = BOUNDS.raisedSol[0]) {
  if (!claimer) return "closed";
  const I = (v) => BigInt(String(v)), zero = (o) => Object.values(o).flat().every((v) => I(v) === 0n), within = (v, lo, hi) => v >= lo && v <= hi;
  const f = c.poolFees.baseFee, supply = BigInt(SUPPLY) * 1_000_000n, unused = supply - I(c.swapBaseAmount) - I(c.migrationBaseThreshold);
  const end = I(f.cliffFeeNumerator) - I(f.thirdFactor) * I(f.firstFactor), top = I(c.migrationSqrtPrice), start = I(c.sqrtStartPrice) / 1000n;
  const B = BOUNDS, sol = (v) => BigInt(v) * 1_000_000_000n, bps = (v) => BigInt(v) * 100_000n; // fees: 1e9 = 100%
  const rules = {
    version: I(c.version) <= 1n, quoteMint: String(c.quoteMint) === WSOL, feeClaimer: String(c.feeClaimer) === claimer, leftoverReceiver: String(c.leftoverReceiver) === claimer,
    // the coin: plain SPL, 6 decimals, 1 billion, nothing minted, vested or left over (at most 1,000 coins)
    tokenType: I(c.tokenType) === 0n, decimals: I(c.tokenDecimal) === 6n, authority: I(c.tokenUpdateAuthority) === 1n, transferFee: I(c.transferFeeFlag) === 0n, fixedSupply: I(c.fixedTokenSupplyFlag) === 1n,
    supply: I(c.preMigrationTokenSupply) === supply && I(c.postMigrationTokenSupply) === supply, tokenVesting: zero(c.lockedVestingConfig), leftover: within(unused, 0n, supply / 1_000_000n),
    // the curve: one piece, fees in SOL on a straight timed schedule, half of ours to the creator
    curve: I(c.curve[1].sqrtPrice) === 0n && I(c.curve[1].liquidity) === 0n, activation: I(c.activationType) === 1n, collectFeeMode: I(c.collectFeeMode) === 0n, feeMode: I(f.baseFeeMode) === 0n, dynamicFee: I(c.poolFees.dynamicFee.initialized) === 0n,
    creatorShare: I(c.creatorTradingFeePercentage) === BigInt(FIXED.creatorPct), creationFee: I(c.poolCreationFee) === 0n,
    // the migration: DAMM v2, 90% unlocked and 10% locked, all ours
    migration: I(c.migrationOption) === 1n, migrationFeeOption: I(c.migrationFeeOption) === 6n, migrationFee: I(c.migrationFeePercentage) === 0n && I(c.creatorMigrationFeePercentage) === 0n,
    partnerLiquidity: I(c.partnerLiquidityPercentage) === BigInt(FIXED.evoPct), partnerLocked: I(c.partnerPermanentLockedLiquidityPercentage) === BigInt(100 - FIXED.evoPct), creatorLiquidity: I(c.creatorLiquidityPercentage) === 0n && I(c.creatorPermanentLockedLiquidityPercentage) === 0n,
    vesting: zero(c.partnerLiquidityVestingInfo) && zero(c.creatorLiquidityVestingInfo),
    // its pool: a flat 1%, in SOL
    poolFee: I(c.migratedPoolFeeBps) === BigInt(FIXED.poolFeeBps), poolFeeMode: I(c.migratedCollectFeeMode) === 0n, poolDynamicFee: I(c.migratedDynamicFee) === 0n, poolFeeSchedule: I(c.migratedPoolBaseFeeMode) === 0n && zero(c.migratedPoolBaseFeeBytes), compounding: I(c.migratedCompoundingFeeBps) === 0n,
    // what a creator chooses. The fee's steps round down, so it can end a hair above what was asked for
    raisedSol: within(I(c.migrationQuoteThreshold), BigInt(Math.round(minRaise * 1e9)), sol(B.raisedSol[1])), feeBps: within(end, bps(B.feeBps[0]), bps(B.feeBps[1]) + I(f.firstFactor)),
    openFeeBps: I(f.cliffFeeNumerator) <= bps(B.openFeeBps[1]), openSec: I(f.firstFactor) <= BigInt(B.openSec[1]) && I(f.secondFactor) === (I(f.firstFactor) > 0n ? 1n : 0n), // (it falls every second: in longer steps it would stay higher than shown)
    growth: top / CLIMB[0] >= start && top / CLIMB[1] <= start,
  };
  return Object.keys(rules).find((k) => !rules[k]) ?? "";
}
