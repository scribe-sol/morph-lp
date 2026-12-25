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

# Graduation (morph-grad)

**Status: live on mainnet, upgradeable (`grad-mainnet.json`). AI-reviewed; not reviewed by a human audit firm.**

When a launchpad coin's curve fills up, Meteora moves its liquidity into a DAMM v2 pool and gives the position to this program: 90% unlocked, 10% locked for good. The program moves the 90% into a permanent Evolving Lock, or, if that can't happen, locks it where it is. The steps are at the top of `programs/morph-grad/src/lib.rs`.

## What each key can do

| Key | Can | Can't |
|---|---|---|
| Upgrade key | Replace the whole program, at once unless a time lock is set up (below). A bad version could take every coin's 90% that isn't in a lock yet, and fees that haven't been paid out | Withdraw from a lock, or touch the 10% locked in Meteora's pool |
| Keeper | Read the price, open locks, choose when the liquidity moves and reshape locks (SOL only lower, coin only higher). By opening a lock every hour it can hold off the fallback | Send liquidity anywhere but a permanent lock, or touch fees |
| Owner | Replace the keeper of an existing lock | Anything else |
| Treasury | Nothing. It is paid Morph's half of the fees | |
| Anyone | Register a coin, collect and split fees, lock the rest in place 7 days after the migration | Choose where any of it goes |

The keeper has a wallet of its own, made by the graduation bot (`keeper-src/gradbot.mjs`) on its first run; the deploy refuses a keeper that is also the treasury, owner or upgrade key. It is fixed in the program: the owner can change it for existing locks, new coins need an upgrade.

## First test, then upgrade

`bond-mainnet.yml` has two inputs for this:

- `min_raise_sol`: the smallest raise that build accepts. 20 for the public. The first deploy can use 1, so one small coin can go all the way for little money. It is a constant in the program, so only an upgrade changes it. Until then anybody who writes his own config can register a 1 SOL coin too, but the bot only gives a lock to coins the site lists or that are named in its `coins`.
- `upgrade_program`: the address of the program that is already deployed. The run then doesn't deploy: it writes the new version to a buffer, checks it byte for byte, hands the buffer to `upgrade_authority` and prints an unsigned upgrade transaction. The upgrade key is never needed in the run. The buffer costs about as much SOL as the first deploy, and all of that goes back to `refund_to` when the wallet signs.

An upgrade run stops when `keeper`, `treasury`, `owner` or `upgrade_authority` isn't the one in `grad-mainnet.json`, unless its name is in the `changes` input. The program has to be the one in that file, always. Once a new version is signed, move the values under `nextVersion` up in that file: the next upgrade is compared with them.

So: deploy with 1, launch one coin through the site's private test mode, name it in the bot's `coins`, and wait until its lock is sealed. Then run it again with 20 and `upgrade_program`, sign, and only then open the site.

The transaction holds a blockhash that lasts about a minute, so it is made again when it gets signed: `node bond/upgrade-tx.mjs <program> <buffer> <upgrade authority> <refund_to> <sha256>`, or `upgradeTx` in that file from a page that asks the wallet to sign. It checks on chain that the wallet holds both the program and the buffer, refuses a buffer whose sha256 isn't the one given (the run prints it) and simulates the upgrade. With a Squads multisig, use its Programs page with the same buffer.

## Upgrade key

The program starts out upgradeable by the address given as `upgrade_authority` when it is deployed (`grad-mainnet.json` records it). **Until the steps below are done there is no waiting period: whoever holds that key can change the program at any moment.**

To hand it to a [Squads](https://app.squads.so) multisig with a time lock:

1. Make a Squad with at least two members on separate devices and a threshold of two or more. Leave its config authority empty: with one set, that single key could remove the time lock at once.
2. In its settings set the time lock, for example 172,800 seconds (2 days). Squads allows up to 3 months. After that, changing the members or the time lock itself also has to wait it out.
3. Copy the **vault** address, not the multisig account's address: an authority given to the multisig account can't be used again.
4. From the wallet that holds the upgrade key, use the Squads app's Programs page to add the program and transfer its authority, or run `solana program set-upgrade-authority <program> --new-upgrade-authority <vault> --skip-new-upgrade-authority-signer-check --upgrade-authority <key file>`. Check the address twice: a wrong one can't be undone.
5. Rehearse one upgrade through the Squad, to see that it waits.

Anyone can check it:

- `solana program show <program>`: `Authority` is the vault.
- The multisig account (owner `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`) shows `config_authority` = 11111111111111111111111111111111, the `threshold`, and `time_lock` in seconds.
- The vault belongs to it: it is the address of `["multisig", <multisig account>, "vault", 0]` under that program.

Only say there is a waiting period once these three check out.

## The bot

`node scripts/gradbot-pack.mjs <folder>` makes a folder for a PC: the bot in one file and `Start Morph Graduation Bot.bat`, which starts it again when it stops by itself. All settings are explained at the top of `keeper-src/gradbot.mjs`.

- Run one copy only, and never copy its folder: two copies would each keep their own daily limit.
- Use your own RPC. The daily limit is counted from what the RPC says a transaction costs.
- It takes the coins the site lists and the ones named in `coins`, no others. If `gradbot-state.json` is lost while the site can't be reached or the launchpad is closed, it says so in its log and takes only the named ones until the site answers.
- Keep a copy of `keeper-key.txt` somewhere safe. If it is lost, the program has to be upgraded to a new keeper.

## Known limits

- **A lock is likely, not promised.** Anybody can block one for a few cents by keeping liquidity or trades between the lock pool's price and the coin's. The bot puts an empty pool back by itself and keeps trying, once a day after three locks in a row. If it never gets through, after 7 days anyone can lock all of the liquidity in Meteora's pool. The bot does that by itself, as long as it runs and has SOL.
- Somebody who holds a lot of a coin can hold its price up for an hour, let it get its lock, and sell into it. With up to 150M coins that never pays more than selling to Meteora's pool. With 300M it can pay up to about 10% of what the curve raised, with 500M or more about 20%, and later holders lose it. Nobody else may sell during that hour. `attack_table_*` in the tests measures this.
- A coin whose price stays above 2.5x its graduation price gets no lock while it does. After 7 days anyone can lock all of it in Meteora's pool instead.
- The lock needs somebody else's trade in the coin's lock pool, and at most one 4% step between that pool's price and where its last run of trades began.

## Launch terms

Every coin has its own DBC config and anyone can write one that names this program, so `register` checks its contents (`check_config`). Exact values and bounds are in the code. The opening fee must fall every second: one long step would hold it at the top. These fields are left alone:

| Field | Why it can't hurt |
|---|---|
| `padding_*`, `legacy` bytes | Unused by DBC in config versions 0 and 1, and only those are accepted |
| `transfer_fee_basis_points`, `transfer_fee_withheld_authority`, `migrated_transfer_fee_authority_option` | Only read when `transfer_fee_flag` is 1, which is refused |
| other `dynamic_fee` fields | Only read when it is on, which is refused |
| `quote_token_flag` | DBC sets it from the quote mint, which must be wrapped SOL |
| `swap_base_amount`, `migration_base_threshold` | DBC works them out; their sum must be the whole supply |
| `curve[0]`, `migration_sqrt_price`, `sqrt_start_price` | With one piece, the full supply and the bounds on raise and climb, nothing else is free |
| `curve[2..]` | DBC fills the curve in order, so they are empty when `curve[1]` is |
| `enable_first_swap_with_min_fee` | Only decides whether the creator's own first buy skips the opening fee; the site requires it |

A transfer hook needs a different DBC account type, which `register` can't read.
