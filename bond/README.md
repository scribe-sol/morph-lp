# Morph Liquidity Bond (simple lock)

**Status: live on mainnet as `J1wYTPe4CkK2QDzFS9wRWaviXW2bpyTotMx8NpuAkyz8` (immutable, see `mainnet.json`). Deployed programs are immutable. AI-reviewed (see below); not reviewed by a human audit firm.**

A dev locks liquidity in a Meteora DLMM pool for **any whole number of days from 1 to 3,650** (10 years). The dev places the shape once and seals it. After that nothing can be added, moved or taken out until the unlock date, by anyone. Swap fees keep flowing to the dev.

## How it works

The coins, the SOL and the DLMM positions all belong to the bond account, a program address no private key controls.

| Instruction | Who | When | What it does |
|---|---|---|---|
| `create_bond` | dev | any time | Move coin + SOL into the bond's vault and set the lock (1 to 3,650 days) |
| `open_position` | dev | before seal, within 1 hour of creation | Open a DLMM position owned by the bond, in the bond's pool |
| `add_liquidity` | dev | before seal, within 1 hour of creation | Vault → bond position. One side per add: SOL strictly below the active bin, coin strictly above it. Only while the price is within 3% of where Meteora's current run of swaps began |
| `seal` | dev | once | Fix the shape: no more opens or adds, ever. The 1-hour placement window closing does the same |
| `extend_lock` | dev | any time | Set the unlock to N days from now (1 to 3,650). Only later, never earlier |
| `claim_fees` | anyone | any time | Claim swap fees. They can only go to the dev's own token accounts |
| `remove_liquidity` | dev | after unlock | Bond position → vault |
| `close_position` | dev | after unlock (or never-used positions) | Close an empty position; rent to the dev |
| `withdraw` | dev | after unlock | Vault → dev |

Every position the bond touches must be a Meteora `PositionV2` owned by the bond, on the bond's own pool (`check_position`). A position someone else owns can't receive vault tokens, even if it names the bond as its DLMM operator.

### What it doesn't promise

- The lock keeps liquidity **in the pool**, not its **value**. If the price falls the SOL side turns into coin; if it rises the coin side turns into SOL.
- Before sealing (at most 1 hour), the dev chooses where the liquidity goes. Each add must be within about 3% of Meteora's `index_reference` (at least 1 bin, so more than 3% on pools with bin steps over 300). That reference only moves when a swap comes after the pool's filter period with no swap crossing a bin, and then any swap, even dust, resets it. So a pump in the same transaction or block can't be used to place the SOL high. What remains: a dev who pumps and then holds the price for one filter period (at least 60 s, 300 s on typical pools) with nobody crossing a bin can reset the reference and place high. On a live pool that means holding a pump open to arbitrage; on a pool nobody trades it costs the dev almost nothing, so on such a pool a bond says little about where its SOL will end up. Observers should look at what the bond holds now, which the site shows.
- On a busy pool the reference may not reset for the whole hour. If the price drifts outside the band, adds fail and the vault is simply returned at unlock: nothing is lost, but nothing is placed.
- Only pools that are enabled, open to everyone (activated), can't be switched off by their creator, and have a filter period of at least 60 s can be bonded. Morph's own pools meet all four.
- It depends on Meteora's DLMM program and its upgrade authority.
- Farming rewards on a bond's positions are not claimed by this program.

### Refused coins

- A live **mint** or **freeze** authority (USDC and USDT allowed on the quote side only).
- Any Token-2022 extension outside an allow-list (metadata, token groups, mint-close authority). That rules out transfer fees, transfer hooks, permanent delegates, default-frozen accounts, interest/scaled display, pausable mints and anything this program can't parse.

## History and AI reviews

The first design let a keeper reshape the locked liquidity inside a price fence. It only ran on devnet (`6PuQGaJnyR68DGFKrPVqjEHRhtmzikGvL3uM9v6NyBvP`, retired).

- **Review 1** found a critical bug: the keeper or dev could make their own position name the bond as DLMM operator and have the bond deposit the vault into it, then withdraw it. Fixed with `check_position`.
- **Review 2** found two more critical paths in the reshaping design: the price reference could be dragged by an instant pump (confirmed by test: one pump moved it from bin 15 to 23), and lopsided adds into the active bin pay DLMM's composition fee to whoever holds that bin. Both need an operator who can add liquidity after the lock, so the design was replaced with this simple lock, where nobody can.
- **Review 3** covered this simple lock and ended with "READY FOR MAINNET" after two re-checks. No custody bug. It found one High: before sealing, with no time limit, the dev could pump the price, place the vault's SOL under it and sell into it in one transaction (its test took 41% of the bond's value). Fixed with a 1-hour placement window and the price check above; the auditor's attack now fails. Its re-check showed the check could still be beaten on a pool whose creator can switch trading off (pump, pause, wait, place) or that resets its reference instantly, so those pools are now refused. Also fixed: a Token-2022 mint-close authority is refused unless it is empty (L-1).

## Tests

The tests run the program against **Meteora's own mainnet DLMM build** and a **real pump-coin/SOL pool snapshot**.

```
bash fetch-deps.sh
cargo test -p morph-bond -- --test-threads=1
```

| Test | What it checks |
|---|---|
| `full_life_of_a_bond` | Lock, place, seal. Strangers can't place, seal, remove or withdraw. Two-sided and active-bin adds refused. Nothing comes out before unlock, or one second before. Anyone can claim fees, only to the dev. After unlock the dev removes, closes and withdraws everything |
| `lock_rules` | 1 to 3,650 days; 0 and 3,651 refused. The lock can't be shortened. Strangers can't extend. Ids can't be reused |
| `refuses_foreign_positions_and_risky_coins` | Review 1's attack (own position, bond as operator) and a non-position account are refused, vault untouched. Live mint authority, Token-2022 interest-bearing, transfer-fee and live mint-close-authority coins refused |
| `two_positions_then_seal` | The default two-sided shape places and seals |
| `no_placing_after_a_pump_or_after_the_window` | Review 3's attack: a pump then an add, separately or in one transaction, is refused and the vault keeps its SOL. After the 1-hour window nothing can be placed |
| `price_rule` | The 3% band against Meteora's swap-run reference |
| `refuses_pools_that_can_be_paused_or_held` | Pools a creator can switch off, disabled pools, pools not activated yet, and pools with a filter period under 60 s are refused |
| `side_rule` | One side per add, never the active bin |
| `encoding_vectors` | Byte and account-flag vectors for the JS client (`test/bond-client.test.mjs`) |

Every push builds the on-chain program in GitHub Actions (`.github/workflows/bond.yml`). Mainnet deploys go through `.github/workflows/bond-mainnet.yml`: a throwaway deploy key made inside the run, deployed `--final` (immutable), leftover SOL sent back.
