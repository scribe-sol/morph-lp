# Morph proofs

The money rules in Morph's code, written as small models in [Lean 4](https://lean-lang.org) and proved.

- Plain Lean 4 core (no Mathlib), toolchain pinned in `lean-toolchain`.
- Numbers are whole raw units: lamports, raw coin units, minutes, unix seconds, bins.
- No `sorry`, no `admit`, no `axiom`, no `native_decide`. CI (`.github/workflows/proofs.yml`) builds everything on
  every push (GitHub skips it for commits marked `[skip ci]`), prints the axioms each property rests on
  (`Axioms.lean`) and fails on anything but Lean's three standard axioms (propext, Classical.choice, Quot.sound).
- `test/proofs-models.test.mjs` runs the real JavaScript on many generated cases and checks it gives the same answer as
  each model's formula. For the rules that run elsewhere (the Bond program in Rust, the Turnkey policy) it checks the
  source still reads the way the model says.

**What this is and isn't.** The proofs cover the rules as written, under the assumptions below. They show that the
models have these properties; they don't show the models are the whole program, that the libraries, the chain or
Turnkey behave as documented, or that the code is free of other bugs. They are not an audit. We say "proved", never
"verified secure".

Many of the properties are direct readings of a single rule (for example `withdraw_locked`, `reoffer_off_holds`,
`hosted_coin_only_to_owner`): the value there is that the rule is written down exactly and the test keeps the code
matching it. The ones that take real reasoning are the totals and roundings (`coin_within_deposit`,
`sol_within_deposit`, `split_each_*_within_cap`), the case-by-case guard results (`keeper_money_stays_own`,
`hosted_money_only_to_keeper_or_owner`) and the lock over any sequence of instructions (`unlock_never_earlier`).

Build locally: `cd proofs && lake build && lake env lean Axioms.lean`.

## 1. Keeper brakes (`Proofs/Brakes.lean`)

Models `remorphGate` in `keeper-src/remorph.mjs` (with the "rescue" reason that `gateWithRescue` asks with).

| Theorem | In plain words |
|---|---|
| `daily_cap` | Once `maxPerDay` re-morphs happened in the last 24 hours, the only ones that still pass are hard-safety moves (putting funds back, withdrawals, Last Stand) and a Range Rescue while price is outside the shape. |
| `count_after_within_cap` | Any other re-morph that passes is at most the `maxPerDay`-th in 24 hours. |
| `backoff_holds` | While a failed attempt's back-off runs, only hard-safety moves pass. |
| `optional_pays_for_itself` | A re-morph that isn't a hard-safety move or a one-off, with price inside the shape, waits `minMinutes` since the last one AND until the LP fees since then are at least `payback` × its cost. |
| `optional_fees_cover_cost` | With payback at least 1 (default 1.5), such a re-morph only happens when the fees earned since the last one are at least its cost. |

Assumptions: whole minutes and lamports (the JS uses SOL as decimals; the test skips cases within 2 lamports of the
fee boundary). `today` is the number of re-morphs recorded in the last 24 hours (`within(st, DAY, now)`); the keeper
records every re-morph that sent something. Payback is stored as `paybackBp` = payback × 10000. The estimated cost is
the keeper's estimate; a built batch is checked again against its exact cost (not modelled).

## 2. Transaction guards (`Proofs/Guards.lean`)

Models `checkTx` in `keeper-src/txguard.mjs`, the Turnkey policy `condition` in `guardian-src/policy.mjs` and
`treasuryTxOk` in `keeper-src/feesplit.mjs`.

| Theorem | In plain words |
|---|---|
| `keeper_money_stays_own` | In any transaction the keeper's guard passes, every place an instruction pays out to (SOL transfers, closed-account refunds, Meteora withdrawals and fee claims, closed-position rent, creator-fee claims) is the wallet itself or one of its own token accounts. |
| `keeper_never_signs_token_transfer` | The keeper's guard never passes a token transfer, approval or authority change. |
| `hosted_money_only_to_keeper_or_owner` | Under the hosted keeper's Turnkey policy, every place a transfer, Meteora withdrawal or fee claim, closed-account refund or new account goes to is the keeper wallet's own or the owner's own. |
| `hosted_sol_only_to_keeper_or_owner` | SOL from a hosted keeper goes only to its own wrapped-SOL account or to the owner's wallet. |
| `hosted_coin_only_to_owner` | The coin from a hosted keeper goes only to the owner's own coin account. |
| `split_total_within_cap` | A fee split never pays more than the caps the keeper passes in (what it worked out is owed): all SOL transfers together are at most the SOL cap, all coin transfers together at most the coin cap (treasury and referrer counted together). |
| `split_each_sol_within_cap` | Each SOL transfer in a fee split is within the SOL cap. |
| `split_each_coin_within_cap` | Each coin transfer in a fee split is within the coin cap. |
| `split_only_to_treasury_or_referrer` | A fee split pays only the treasury, or the referrer when one is set. |
| `split_never_pays_itself` | A fee split never "pays" the paying wallet itself. |

Assumptions: accounts are compared by address. For `checkTx`, `mine` is the wallet and its own token accounts; the
model takes "the wallet's wrapped-SOL account is its own" as given (`hw`). `checkTx`'s own set is built from the accounts
the transaction mentions, so it is the same or smaller (it only refuses more). Each Meteora instruction's account
layout (which accounts are "user token", signer, rent receiver) is taken from `DLMM_ALLOWED` as written; the
priority-fee cap and the "only this keeper's pools" rule are further restrictions that aren't needed for these
properties. Not modelled: adding liquidity moves tokens from the wallet's own token accounts into its own position (the
signer must be the wallet, and the keeper passes its own pools); rent for new accounts (positions, bin arrays, token
accounts) isn't counted as a payout; the Associated Token program puts a new account at the owner's own address; and
`update_position_operator` may set a position's operator only to the wallet itself or Morph Guardian. For the policy: Turnkey evaluates the condition as written and its parser reports every SOL and token
transfer in `solana.tx.transfers` / `solana.tx.spl_transfers` (the policy also requires that every System Program
instruction and every other token instruction is one of those transfers). For the fee split: amounts are raw units
and the coin cap is `floor(maxCoin × 10^decimals)`, as `coinCapRaw` computes it. Whether the caps themselves are
what is owed is up to the code that works them out (not modelled). For the policy, adding liquidity (only into a
position opened in the same transaction, owned by the keeper) and rent for new bin arrays aren't counted as payouts.

## 3. Shape math (`Proofs/Shape.lean`)

Models the reopen step of `buildRebalance` in `netlify/lib/rebalance.mjs`, the Bond client's `shapeRanges` in
`netlify/lib/bond.mjs` and the Bond program's `check_side` in `bond/programs/morph-bond/src/lib.rs`.

| Theorem | In plain words |
|---|---|
| `coin_never_below_price` | A leg wholly below the active bin gets no coin. |
| `sol_never_above_price` | A leg wholly above the active bin gets no SOL. |
| `coin_within_deposit` | Whatever the legs and their shares, the coin put into all of them together (each rounded down) is at most the coin the reopen has to place. |
| `sol_within_deposit` | The same for SOL. |
| `bond_shape_strict_sides` | The Bond places SOL strictly below the price and the coin strictly above it. |
| `bond_add_one_side` | The Bond program accepts an add only with one side: coin only above the price, SOL only below it. |
| `bond_add_never_active_bin` | A Bond add never touches the active bin. |

Assumptions: `budget` is what the reopen may use (what was withdrawn, plus fees not kept, plus additions) times
`use` = keep × (1 − holdBack), with keep ≤ 1 (the API never passes it; the default is 0.995) and holdBack in 0..0.5.
Amounts are rounded down to raw units (`toUnits`). Shares are whole numbers on any fixed scale (only ratios matter).
The JS does this in floating point before rounding down; the model does it in whole numbers (the test checks the two
agree to within a millionth, well inside the 0.5% `keep` leaves).
The active bin is the one read when the batch is built. DLMM lets both sides sit in the active bin itself; the
Bond's rules are stricter and keep it empty.

## 4. Liquidity Bond (`Proofs/Bond.lean`)

Models the instructions of `bond/programs/morph-bond/src/lib.rs` as steps on a bond's state.

| Theorem | In plain words |
|---|---|
| `withdraw_locked` | Nothing can be withdrawn from the vault before the unlock time. |
| `remove_locked` | No liquidity can be removed from the bond's positions before the unlock time. |
| `nothing_leaves_before_unlock` | Any instruction the program accepts before the unlock moves none of the locked liquidity out of the bond's positions or vault. |
| `extend_only_later` | An accepted lock extension always moves the unlock strictly later. |
| `unlock_never_earlier` | Over any sequence of instructions, the unlock time never moves earlier. |

Assumptions: the Solana runtime, Anchor's account checks and Meteora's DLMM program behave as documented (the bond's
positions and vault are owned by the bond's program address, which only this program can sign for). Time is the
cluster clock. The model has a step for every instruction the program has (the test checks the list): `open_position`
and `close_position` (an empty position, rent to the dev) move no locked liquidity. `claim_fees` sends swap fees, not the locked liquidity, to the dev. Placing liquidity (add) moves it
from the vault into the bond's own positions, so it stays locked. A refused instruction changes nothing.

## 5. SOL-only wall (`Proofs/SolWall.lean`)

Models `offerPlan` and the pool part `commitOpen` writes, in `keeper-src/solbelow.mjs`.

| Theorem | In plain words |
|---|---|
| `offer_at_or_above_cost` | Bought coin is offered again only when the price is at or above its average cost. |
| `sale_never_below_cost` | At the price it is offered at, any amount of the offered coin fetches at least what it cost on average. |
| `wallet_part_within_bought` | The coin taken from the wallet for an offer is never more than the wallet holds, than the bought coin not already in the pool, or than the bought coin proven to be in the wallet, so the rest of the wallet's coin (dev bag, parked coin) is left alone. |
| `offer_within_bought` | The re-offer never offers more coin than was bought (wallet part plus the ledger coin already in the pool). |
| `reoffer_off_holds` | With reoffer off, nothing is ever offered. |
| `commit_pool_part_within_ledger` | After an open, the ledger's pool part is never more than the ledger (the assumption `offer_within_bought` uses). |

Assumptions: the ledger (`state.solBelow`) is read the way `initLedger` reads it (`wal`, the bought coin proven to be
in the wallet, included); prices are SOL per coin as a
fraction with a positive denominator; the coin in a clean pool is ledger coin (that is what `isClean` checks, within
its rounding tolerance). The ledger's numbers are the keeper's own measurements of what the wall bought (`absorb`);
the proofs don't cover that measuring.
