# MorphHook (capped beta)

A Uniswap v4 hook that lets the Morph Swarm set the fee and the shape of a pool's liquidity, while the funds stay
locked-friendly and only the owner can take them out. One hook contract serves many pools.

Status: capped beta, AI-reviewed, **not externally audited**. Tested only on a local chain.

## What it does

- **Fee.** Every swap in a hook pool pays the vault's current fee (`beforeSwap` returns `fee | OVERRIDE_FEE_FLAG`).
  The fee starts at `defaultFee` (2500 = 0.25%) and the keeper can move it inside `[minFee, maxFee]`
  (default 500 to 20000, owner can set 100 to 50000), at most ×2 or ÷2 per change and at most once every 5 minutes.
- **Shape.** The keeper calls `reshape(key, ranges, minSqrtPriceX96, maxSqrtPriceX96)` with up to 8 tick ranges
  and weights (sum 10000). Inside one `PoolManager.unlock` the hook removes all of the vault's liquidity, collects
  the fees (compounding them), and adds liquidity across the new ranges. No swaps: a range above the price only
  takes currency0, a range below only currency1, a straddling range both; each currency is split by weight among the
  ranges that can hold it, and whatever cannot be placed stays idle in the hook.
- **Vault.** Positions are owned by the hook (salt = `keccak256(poolId, rangeIndex)`). Tokens only leave through
  `withdraw` (or `exit` + `claim`), by the owner, after the owner's own lock.

Liquidity that other people add to the same pool is untouched and works as in any v4 pool.

## Permissions

`afterInitialize` + `beforeSwap` only, so the hook address must end in exactly these low 14 bits: `0x1080`
(`1<<12 | 1<<7`). The constructor checks this (`Hooks.validateHookPermissions`).

Pools must be created with `fee = 0x800000` (dynamic-fee flag); otherwise `afterInitialize` reverts.

## Roles

| Who | Can |
| --- | --- |
| Owner (the wallet that called `PoolManager.initialize`) | `deposit`, `configure` (keeper + fee bounds), `setFee`, `reshape`, `extendLock`, `pause`/`unpause`, `transferOwnership` (two-step, `acceptOwnership`), `withdraw` after the lock |
| Keeper (set by the owner, default none; cleared when ownership changes) | `setFee` and `reshape` only, within the limits below, including the reference rules |
| Beta admin (constructor arg, immutable) | During the beta only: `setAllowedInitializer(account, bool)`, and the one-way `openBeta()`. Nothing else: no funds, fees, keepers, ranges or vault settings |
| Anyone else | Swap, add their own liquidity. Nothing on the vault. |

Caps are immutable. Nobody but the owner can move vault funds, and only to an address the owner names in
`withdraw` / `claim`. Until `openBeta()`, only allow-listed wallets can register pools (others revert in
`afterInitialize` with `NotAllowed`); this keeps the number of vaults, and so total exposure, under control.

Important: the owner is `sender` of `PoolManager.initialize`. Initialize directly from the owner's wallet, not
through a router (a router would become the owner and the vault would be unusable).

## Limits (constants)

- `MAX_RANGES` 8; ticks aligned to the pool's tickSpacing; every range within ±`MAX_TICK_DISTANCE` (20000 ticks) of
  the current tick; each weight > 0, weights sum 10000.
- `MIN_RESHAPE_INTERVAL` 60 s, `MIN_FEE_INTERVAL` 300 s.
- Price band: `reshape` reverts unless the pool's sqrtPriceX96 is within the caller's `[min, max]` (the keeper
  sends ±0.5% around the price it read). The caller picks this band, so it is no protection against a compromised
  keeper on its own; the reference rules below are.
- **Slow reference, moved only through vault liquidity** (keeper reshapes only). Only swaps move a v4 price, so
  the tick seen before the first swap of a block is the tick that was held since the previous swap block
  (`referenceOf().blockNumber` is the block of the latest one). The reference (`referenceOf`) chases that held tick by at most 30 ticks per 300 s of time it was
  held (about 0.3% per 5 minutes), and **only while the vault had liquidity at that tick** (`keeperBounds().spotCovered`).
  Keeper ranges count as liquidity only if they are dense: at most 8 spacings wide and at least 10% of the weight
  (a thin, wide range cannot be used to walk the reference). The owner's own ranges all count.
  A price parked in an empty area, or held for seconds, moves nothing. Quiet periods do not bank allowance.
- **Owner anchor.** The reference is clamped to `anchorTick ± maxAnchorDrift` (default 300 ticks, owner can set 60 to
  2000 with `setMaxAnchorDrift`). Keeper reshapes revert with `AnchorDrift` while the price is outside that band; the
  owner confirms a genuine move with `ackReference(key)` (anchor := current reference). The anchor starts at the
  initialize price.
- **Movement budget.** The reference's total movement since the last ack (sum of |change|) is capped at
  `2 * maxAnchorDrift` (600 ticks by default). When it is spent the reference freezes until the owner acks
  (`anchorOf` returns `refUsed` and `refBudget`). This is what stops the same band from being reused forever.
- **Keeper reshape rules** (owner exempt; with `ref`, `tick`, `m` = tickSpacing, `d = max(1, minFee / 100)` ticks):
  1. Bids (ranges entirely below the price) end at or below `min(tick, ref)`; asks (entirely above) start at or
     above `max(tick + 1, ref)`. The vault never quotes better than the reference.
  2. A range holding the price is allowed only when `|tick - ref| <= d` (the mispricing is covered by the fee) and
     must hold `ref` too.
  3. Near (`|tick - ref| <= d`): narrow straddles (at most 8 spacings wide) holding the price carry at least 20% of
     each currency's weight. Away: one bid must end exactly at `bidEdge = floor(min(tick, ref))` and one ask start
     exactly at `askEdge = ceil(max(tick + 1, ref))` (aligned to m), each with at least 10% of its currency's weight
     (`EdgeGap` otherwise). Straddles and edge ranges count only if at most 8 spacings wide. Either way the vault is
     never gapped around the price: moving it trades against the vault.
  4. Every range within `MAX_TICK_DISTANCE` of `ref`; price inside the anchor band; at least 600 s between a keeper
     reshape and the previous reshape.
  `keeperBounds` returns everything needed. Owner reshapes skip all of this (60 s interval only).
  **Honest keeper policy:** send the recommended shape (INTERFACE.md) in every allowed 10-minute window, near or away.
  Never "wait while covered": a keeper that leaves stale ranges in place while the reference follows a pushed price
  loses (about 1% per cycle in the tests, until the budget is spent).
  Liveness: if a genuine move sweeps past all vault ranges, the price is uncovered and the reference stops until the
  price comes back into vault liquidity or the owner reshapes / acks.
  Gas: about 15k for the checks on an 8-range keeper reshape; about 6k extra on the first swap of each block.
- Beta caps: `betaCap0` / `betaCap1` (constructor, immutable) cap the total deposited per vault per side, in raw
  token units. Native ETH is always currency0, so `betaCap0` is the ETH cap on ETH pools. The counter resets on
  `withdraw`. Compounded fees do not count against the cap.
- `pause` blocks `reshape` and `setFee` (the fee stays as it is); it never blocks `withdraw`, `exit` or `claim`.
- `withdraw` is the convenience path: it moves both tokens in one transaction, so a token that cannot be
  transferred (blacklist, pause, max-wallet) makes it revert. Safe path: `exit(key)` removes all liquidity WITHOUT
  moving tokens (proceeds become PoolManager ERC6909 claims held by the hook, see `claimsOf`) and pauses the vault;
  `claim(key, currency, to)` then sends one currency: its claims straight from PoolManager (burn + take, so it works
  even if the token blocks the hook), plus the hook-held idle part if the token lets the hook transfer it
  (otherwise that part stays idle for later). A later `reshape` or `withdraw` folds remaining claims back in.
  Truth Card value = `positionAmounts` + idle (`vaultOf`) + `claimsOf`. For "vs holding what went in", value both
  at the reference price (`referenceOf`), not at the spot price, so a momentary push does not distort the card.
  `claim` resets `deposited` for the claimed currency only.
- `extendLock` can only increase `lockUntil`.

## Interface (what other packages code against)

Names and argument order from the plan are unchanged. Everything added (functions, events, errors, constants, the
constructor's new `admin` argument) is listed in `INTERFACE.md`, with the reshape reverts a keeper should treat as
"skip and wait".

- `vaultOf(key)` → `(owner, keeper, fee, minFee, maxFee, lockUntil, paused, idle0, idle1, deposited0, deposited1,
  feesEarned0, feesEarned1, lastReshape, lastFeeChange)`. `feesEarned*` counts fees already collected (on each
  reshape or withdraw).
- `rangesOf(key)` → `(Range[] ranges, uint128[] liquidity)`.
- `positionAmounts(key)` → `(amount0, amount1)`: what the positions return if removed now, **principal at the
  current price plus uncollected fees**, rounded down exactly like PoolManager. Idle is not included, so
  `positionAmounts + idle` is what `withdraw` pays (tested to ±1 wei).
- `setFee` also mirrors the fee into the pool's slot0 (`updateDynamicLPFee`) so StateView shows it.

ABI + bytecode: `artifacts/MorphHook.json`. The init code hash depends on the constructor args
(`poolManager, admin, defaultFee, betaCap0, betaCap1`), so the file carries `bytecodeHash` and `initCodeHash: null`; compute
it with `initCodeHash(bytecode, cfg)` from `scripts/hookminer.mjs`.

## Run the tests

```
cd evm-hook
npm install
npm test
```

`npm test` compiles with solc-js 0.8.26 (`evmVersion: cancun`, via-IR, optimizer runs 100 to stay under the 24,576-byte size limit, no metadata hash) the hook,
the real `@uniswap/v4-core` 1.0.2 `PoolManager`, v4-core's `PoolSwapTest` / `PoolModifyLiquidityTest` routers
and small test tokens, then runs `node --test` against an in-process Hardhat EDR chain (Cancun). The hook is
deployed exactly like production: the deterministic CREATE2 deployer at `0x4e59b448…956c`, a mined salt, a
flag-valid address. The gas report prints at the end of the run.

## How the owner deploys (nothing here sends a transaction)

1. `node scripts/deploy-plan.mjs --poolManager <PoolManager on that chain> --admin <owner wallet> --chainId <id> [--defaultFee 2500]
   [--cap0 <wei>] [--cap1 <raw units>]` prints the unsigned transaction: `to` = deterministic deployer,
   `data` = salt ++ init code, plus the expected hook address. The owner's wallet sends it.
2. Check there is code at the expected address.
3. During the beta the admin allow-lists the wallets that may create hook pools: `setAllowedInitializer(wallet, true)`.
   `openBeta()` later removes the list for good.
4. For each coin: the owner's wallet calls `PoolManager.initialize({currency0, currency1, fee: 0x800000,
   tickSpacing, hooks: <hook>}, sqrtPriceX96)` directly. That wallet becomes the vault owner.
5. Approve the hook for the ERC20 side(s), `deposit` (ETH as `msg.value`), `configure` the keeper, `extendLock`,
   then start the keeper.

`scripts/hookminer.mjs <initCodeHash> [deployer]` mines a salt on its own.

## Known risks (open)

- **Price manipulation: the bound.** The vault only quotes at or worse than its reference (or within d ticks, which
  the fee covers). The vault can only lose at the fair price when its reference is wrong, and every tick the reference
  moves away from fair needs the price to be held inside dense vault liquidity, at most 3.6% per hour, inside the
  anchor band, and within the movement budget. So between two owner acks the loss is at most about the budget's
  worth of mispricing on the vault's inventory: roughly `2 * maxAnchorDrift` bps of the vault value (about 6% at the
  default 300 ticks, about 1.2% at 60), after which the reference is frozen until the owner acks. Measured in the
  tests: with the honest keeper policy the attackers always lost (outsider walks, holds inside vault liquidity for 12 h,
  randomized 8 h runs); a compromised keeper with an attacker holding the price inside dense vault liquidity for hours
  cost the vault 1.3% at worst and then stopped (budget). Ordinary impermanent loss from genuine market moves is
  market risk, not covered by this bound.
- **Before acking.** `ackReference` moves the anchor to the current reference and resets the budget. Compare the
  reference with the outside market (other pools, CEX prices) first: someone who held the pool price off-market wants
  you to ack it. Keep maxAnchorDrift small.
- **Freezing the keeper.** Anyone can push the price outside the anchor band (through vault liquidity, about 0.3% of
  the vault's value in the honest dense shape, a loss to them); the keeper then waits (`AnchorDrift`) until the price
  comes back or the owner acks or reshapes. The vault keeps its positions meanwhile.
- **Extreme ticks.** Near MIN/MAX_TICK the recommended shape can fall outside the usable ticks (`BadRanges`); clipping
  it may then fail the edge/core rules. The keeper skips; the owner can reshape.
- **Pool squatting.** Anyone can initialize a pool for any pair with this hook; whoever initializes first owns that
  vault. If a key is taken, use another tickSpacing (new pool id).
- **Tokens.** Fee-on-transfer tokens are rejected at deposit. Rebasing, pausable, blacklisting or upgradeable tokens
  can still break accounting or block a withdraw for that token. ETH and plain ERC20s are the supported case.
- **Permanent locks.** `extendLock` cannot be undone; a far-future lock is effectively burned liquidity.
- Not externally audited. Keep deposits within the beta caps.
