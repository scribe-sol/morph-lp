# MorphHook ABI: final interface (after four security review rounds)

## Round 4 ABI diff (latest)
- `anchorOf(key)` now returns `(int24 anchorTick, uint16 maxAnchorDrift, uint24 refUsed, uint24 refBudget)`.
- `keeperBounds(key)` now returns `(int24 ref, int24 tick, int24 d, bool near, int24 bidEdge, int24 askEdge, bool spotCovered)`.
- REMOVED: `keeperEdges` (merged into keeperBounds), `observationOf`, and all public constant getters (values below
  are unchanged and listed for reference; removed to stay under the 24,576-byte contract size limit).
- No new errors or events. Budget exhaustion does not revert anything: the reference just stops moving until
  `ackReference`.

Names and argument order from plan-hook.md are unchanged (`Range {int24 tickLower; int24 tickUpper; uint16 weightBps}`,
`vaultOf` 15-field tuple, `rangesOf`, `positionAmounts`, `reshape`, `setFee`, `configure`, `deposit`, `withdraw`,
`extendLock`, `pause`, `unpause`, `transferOwnership`). ABI + bytecode: `artifacts/MorphHook.json`.
`PoolKey` in the ABI is `tuple(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)`;
`PoolId` is `bytes32`; `Currency` is `address` (0x0 = native ETH).

## Constructor (CHANGED)
`constructor(address poolManager, address admin, uint24 defaultFee, uint256 betaCap0, uint256 betaCap1)`.
`admin` is new (beta allow-list admin; passed explicitly because the CREATE2 deployer is msg.sender; must be
non-zero, else `ZeroAddress`).
Init code hash: `initCodeHash(bytecode, {poolManager, admin, defaultFee, betaCap0, betaCap1})` from
`scripts/hookminer.mjs` (artifact has `initCodeHash: null`). `scripts/deploy-plan.mjs` now requires `--admin`.
Hook address low 14 bits = `0x1080`.

## Functions added beyond the plan
| Function | Who | Notes |
| --- | --- | --- |
| `acceptOwnership(PoolKey key)` | pending owner | Second step of `transferOwnership`. Clears the keeper and the pending owner (emits `Configured(id, 0, min, max)`). |
| `pendingOwnerOf(PoolKey key) view → address` | | |
| `exit(PoolKey key)` | owner, after lock | Removes all liquidity WITHOUT moving tokens: proceeds become PoolManager ERC6909 claims held by the hook for this vault. Sets `paused`. Works even if a token blocks the hook. |
| `claim(PoolKey key, address currency, address to)` | owner, after lock | One currency: burns its claims and takes them from PoolManager straight to `to`, then sends the hook-held idle part if the token allows (else it stays idle). Requires no placed ranges (`exit` first). Emits `Claimed` with the amount actually sent. |
| `claimsOf(PoolKey key) view → (uint256 claim0, uint256 claim1)` | | NEW. Vault funds held as ERC6909 claims (not in `vaultOf` idle, not in `positionAmounts`). A later reshape/withdraw folds them back. |
| `referenceOf(PoolKey key) view → (int24 tick, uint64 blockNumber, uint64 timestamp)` | | `tick` = the reference a keeper reshape sent now would be checked against (time-weighted, see below). `blockNumber` = block of the latest observation. `timestamp` = time the stored reference was advanced to. |
| `keeperBounds(PoolKey key) view → (int24 ref, int24 tick, int24 d, bool near, int24 bidEdge, int24 askEdge, bool spotCovered)` | | Reference, current tick, fee-bounded distance `d = max(1, minFee/100)` ticks, `near = |tick - ref| <= d`, `bidEdge = floor(min(tick, ref))`, `askEdge = ceil(max(tick+1, ref))` (aligned to tickSpacing), `spotCovered` = vault has counted liquidity at the current tick (only then does the reference advance). |
| `anchorOf(PoolKey key) view → (int24 anchorTick, uint16 maxAnchorDrift, uint24 refUsed, uint24 refBudget)` | | Anchor band, plus the reference movement since the last ack and the budget (2 × maxAnchorDrift). At `refUsed == refBudget` the reference is frozen until the owner acks: keeper should alert the owner well before that (e.g. at 80%). |
| `ackReference(PoolKey key)` | owner | anchor := current reference, budget reset to 0. Emits `AnchorSet`. Compare the reference with the outside market first (someone who held the pool price off-market wants you to ack it). |
| `setMaxAnchorDrift(PoolKey key, uint16 maxDrift)` | owner | NEW (round 3). 60..2000 ticks (default 300), else `BadDrift`. Separate function so `configure` keeps its signature. Emits `AnchorSet`. |
| `setAllowedInitializer(address account, bool allowed)` | admin, before `openBeta` | Beta allow-list for pool registration. |
| `openBeta()` | admin | One way; reverts `BetaIsOpen` if already open. After it there is no global cap (per-vault caps only). |
| `admin() → address`, `betaOpen() → bool`, `allowedInitializer(address) → bool` | | |

Constants (internal since round 4, values for reference): `FEE_FLOOR` 100, `FEE_CEILING` 50000, `DEFAULT_MIN_FEE` 500, `DEFAULT_MAX_FEE` 20000, `MAX_RANGES` 8,
`MAX_TICK_DISTANCE` 20000, `MIN_RESHAPE_INTERVAL` 60, `MIN_FEE_INTERVAL` 300,
`MAX_REF_MOVE` 30, `REF_PERIOD` 300, `MIN_CORE_BPS` 2000, `CORE_SPACINGS` 4, NEW `CORE_MAX_WIDTH_SPACINGS` 8,
NEW `MIN_KEEPER_RESHAPE_INTERVAL` 600, NEW (round 3) `MIN_EDGE_BPS` 1000, `DEFAULT_ANCHOR_DRIFT` 300,
`MIN_ANCHOR_DRIFT` 60, `MAX_ANCHOR_DRIFT` 2000, reference budget = 2 × maxAnchorDrift. REMOVED (round 3):
`MAX_RESHAPE_DEVIATION`. Public immutables (getters kept): `poolManager`, `admin`,
`defaultFee`, `betaCap0`, `betaCap1`.

## Reference (time-weighted, only through vault liquidity) and anchor
On the first swap of each block the hook reads the pre-swap tick, i.e. the tick held since the previous swap block.
The stored reference moves toward it by at most 1 tick per 10 s held (30 ticks / 300 s), but ONLY if the vault had
counted liquidity at that tick: any owner-placed range, or a keeper-placed range at most 8 spacings wide with at
least 10% of the weight (thin wide keeper ranges do not count). Total movement since the last ack is capped at
2 × maxAnchorDrift (budget); then it freezes until `ackReference`. Swaps inside a
block add no weight; no allowance is banked. `referenceOf` also applies the current tick for the time held since the
last swap (unless a swap already ran in this block). The result is always clamped to
`anchorTick ± maxAnchorDrift`; the anchor starts at the initialize tick and moves only by the owner's `ackReference`.

## Keeper reshape rules (owner skips all of these; owner waits only 60 s)
With `(ref, tick, d, near, bidEdge, askEdge, spotCovered) = keeperBounds(key)`, `m` = tickSpacing:
0. At least 600 s since the last reshape (any), else `KeeperTooSoon`.
1. `tick` within `anchorTick ± maxAnchorDrift`, else `AnchorDrift`.
2. Bid (`tickUpper <= tick`): `tickUpper <= min(tick, ref)`. Ask (`tickLower > tick`): `tickLower >= max(tick+1, ref)`.
   Else `SideRule`.
3. Range holding the price (`tickLower <= tick < tickUpper`): only if `near`, and `tickLower <= ref < tickUpper`.
   Else `SideRule`.
4. Every range within `[ref - 20000, ref + 20000]`, else `BadRanges`.
5. If `near`: straddles at most 8m wide carry >= 20% of the weight of each currency (straddles take both), else
   `CoreTooThin`. If not near: a bid with `tickUpper == bidEdge` and an ask with `tickLower == askEdge`, each at most
   8m wide and with >= 10% of its currency's total weight, else `EdgeGap`.

## Recommended honest shape (contiguous, no gaps around the price)
Near: straddle `[L, U)` with `L = floor(min(tick, ref))`, `U = floor(max(tick, ref)) + m`, weight 4000; bids
`[L-6m, L)` 1500 and `[L-20m, L-6m)` 1500; asks `[U, U+6m)` 1500 and `[U+6m, U+20m)` 1500.
Away: bids `[bidEdge-6m, bidEdge)` 2500 and `[bidEdge-20m, bidEdge-6m)` 2500; asks `[askEdge, askEdge+6m)` 2500 and
`[askEdge+6m, askEdge+20m)` 2500. (`honestShape` in `test/helpers.mjs`.) Recompute from fresh views right before
sending; if the reference ticks over between read and send the reshape may revert `SideRule`/`EdgeGap`: retry
next cycle.
**Honest policy (changed in round 4): reshape in every allowed 10-minute window, near or away. Never wait while the
price is covered**: stale ranges let a pushed-and-held price walk the reference and sell the vault's inventory back
at fair (tested: about 1% per cycle for a "lazy" keeper until the budget stops it; 0 loss for the every-window keeper).
Near MIN/MAX_TICK the shape may fall outside usable ticks (`BadRanges`): clip, and if clipping breaks the edge/core
rules, skip and let the owner reshape.

## L-3: reshape reverts the keeper should treat as "skip and wait" (no state change, retry next cycle)
- `KeeperTooSoon` (600 s), `TooSoon` (60 s), `IsPaused`, `PriceOutOfBand` (price moved between read and send).
- `AnchorDrift`: price outside the owner's anchor band. Alert the owner to check the market and `ackReference`.
  (An outsider can force this by pushing through vault liquidity, at about 0.3% of the vault's value per push.)
- Budget spent (`anchorOf().refUsed == refBudget`, no revert): the reference is frozen; shapes still pass around the
  frozen reference. Alert the owner to compare with the outside market and ack.
- `SideRule`, `CoreTooThin`, `EdgeGap`: the shape does not fit the current regime (near/away may have flipped or an
  edge moved). Rebuild it from `keeperBounds` and retry next cycle.
- PoolManager-side `SafeCastOverflow()` (0x93dafdf1): liquidity for a range exceeds uint128, typically near
  MIN/MAX_TICK with large amounts. Use wider ranges or skip.
- PoolManager-side `TickLiquidityOverflow(int24)` (0xb8e3c385): max liquidity per tick reached (tiny tickSpacing,
  huge amounts). Use wider or other ranges.
- `BadRanges`: a shape bug in the keeper (alignment, count, weights, distance); log it, do not retry the same shape.
- REMOVED: `ReferenceDeviation` (round 3; replaced by the anchor band and the edge rules).

## Events
- `PoolRegistered(bytes32 indexed poolId, address indexed owner, address currency0, address currency1, uint24 fee)`
- `Configured(bytes32 indexed poolId, address keeper, uint24 minFee, uint24 maxFee)` (also on acceptOwnership)
- `FeeSet(bytes32 indexed poolId, uint24 oldFee, uint24 newFee, address by)`
- `Deposited(bytes32 indexed poolId, address indexed from, uint256 amount0, uint256 amount1)`
- `Reshaped(bytes32 indexed poolId, Range[] ranges, uint128[] liquidityPerRange, uint256 idle0, uint256 idle1, uint256 fees0, uint256 fees1)`
- `Withdrawn(bytes32 indexed poolId, address indexed to, uint256 amount0, uint256 amount1)`
- `LockExtended(bytes32 indexed poolId, uint64 lockUntil)`
- `PausedSet(bytes32 indexed poolId, bool paused)` (pause, unpause, exit)
- `OwnershipTransferStarted(bytes32 indexed poolId, address indexed from, address indexed to)`
- `OwnershipTransferred(bytes32 indexed poolId, address indexed from, address indexed to)`
- NEW `Exited(bytes32 indexed poolId, uint256 amount0, uint256 amount1)` (idle + claims after exit)
- NEW `Claimed(bytes32 indexed poolId, address indexed currency, address indexed to, uint256 amount)`
- NEW `InitializerAllowed(address indexed account, bool allowed)`
- NEW `BetaOpened()`
- NEW (round 3) `AnchorSet(bytes32 indexed poolId, int24 anchorTick, uint16 maxAnchorDrift)` (ackReference, setMaxAnchorDrift)

## Errors (custom)
`NotPoolManager, NotOwner, NotKeeperOrOwner, NotPendingOwner, UnknownPool, NotDynamicFee, Reentrancy, IsPaused,
BadFee, TooSoon, BadRanges, PriceOutOfBand, Locked, LockNotIncreased, BadAmount, CapExceeded,
TransferFailed, ZeroAddress`, NEW: `SideRule, CoreTooThin, NotAdmin, NotAllowed, BetaIsOpen, NotExited,
WrongCurrency, KeeperTooSoon`, NEW (round 3) `AnchorDrift, EdgeGap, BadDrift`. REMOVED (round 3) `ReferenceDeviation`. REMOVED: `NoReference` (could not trigger). `ZeroAddress` is also the constructor
error for `admin == 0`; `BetaIsOpen` also for a second `openBeta`.
Initialize reverts from the hook (no dynamic flag, not allow-listed) surface as PoolManager's
`WrappedError(target = hook, selector = afterInitialize, reason = NotDynamicFee() / NotAllowed() selector, details)`.

## Semantics worth matching
- `positionAmounts` = principal at the current price + uncollected fees (idle excluded); `+ idle` = what `withdraw` pays (±1 wei).
- `feesEarned0/1` in `vaultOf` = fees already collected (each reshape / withdraw / exit).
- `deposited0/1` reset on `withdraw`, and per side on `claim`.
- Vault value for the Truth Card = `positionAmounts` + `vaultOf` idle + `claimsOf`. "Vs holding what went in":
  value both at the reference price (`referenceOf`), not spot.
- `claim` resets `deposited` for the claimed currency only.
- `withdraw` is convenience-only (both tokens in one tx); the safe path is `exit` + `claim` per currency.
- Before `acceptOwnership`, a buyer should check the fee bounds and `lockUntil` in `vaultOf` (the seller can change
  them until the accept). Accepting clears the keeper.
