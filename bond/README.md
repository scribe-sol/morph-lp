# Morph Liquidity Bond

**Status: on devnet at `6PuQGaJnyR68DGFKrPVqjEHRhtmzikGvL3uM9v6NyBvP` (immutable). Not audited. Not deployed to mainnet.** It goes to mainnet only after an outside audit passes.

A dev locks liquidity in a Meteora DLMM pool for **as long as they choose: any whole number of days from 1 to 3,650** (10 years). The keeper can keep reshaping it the whole time. Nobody can take it out before the unlock date: not the keeper, not the dev.

## How it works

The coins, the SOL and the DLMM positions all belong to the bond account. That's a program address, so no private key controls it. Only this program can sign for it, and the program only signs for these moves:

| Instruction | Who can call it | What it can do |
|---|---|---|
| `create_bond` | dev | Lock coin + SOL for 1 to 3,650 days, the dev's choice |
| `top_up` | dev | Add more to the same bond |
| `extend_lock` | dev | Set the unlock to N days from now (up to 3,650). It can only move later, never earlier |
| `set_keeper` | dev | Change who reshapes |
| `open_position` | keeper or dev | Open a DLMM position owned by the bond, in the bond's pool only |
| `add_liquidity` | keeper or dev | Move vault tokens into a bond-owned position |
| `remove_liquidity` | keeper or dev | Move liquidity back into the vault, and only the vault |
| `claim_fees` | keeper or dev | Claim swap fees. They can only go to the dev's own token accounts |
| `close_position` | keeper or dev | Close an empty position and get its rent back |
| `withdraw` | dev, after unlock | Take the vault tokens back |

### Price fence

A keeper could try this: push the price up, park the vault's SOL just under the pushed price, then sell into it. To block that, the bond keeps a slow **price anchor**.

- The anchor follows the pool's price by at most **20% an hour**.
- Liquidity can only be added while the price is within **15% of the anchor**.

After a fast move, the bond's liquidity stays where it is, or in the vault, until the anchor catches up. Removing is never fenced.

### Limits

- Coins with a Token-2022 **transfer hook** can't be bonded.
- Rent for a position goes to whoever closes it. If the dev opened it and the keeper closes it, the keeper gets that rent (about 0.06 SOL).
- The fence slows a keeper attack down. It does not make one impossible. An attacker who holds the price for hours can drag the anchor 20% an hour. This is the first thing the audit should look at.

## Tests

The tests run the program against **Meteora's own mainnet DLMM build** and a **real pump-coin/SOL pool snapshot**, taken from Meteora's public SDK.

```
bash fetch-deps.sh
cargo test -p morph-bond
```

| Test | What it checks |
|---|---|
| `full_life_of_a_bond` | Lock, open, add, claim, remove, close. Keeper can't route liquidity or fees to itself. No withdraw before unlock, one second before, or by the keeper. The dev gets everything back at unlock |
| `lock_rules` | Any length from 1 to 3,650 days; 0 and 3,651 refused. The lock can't be shortened. The keeper can't change the lock. Strangers can't reshape |
| `price_fence_blocks_adds_after_a_fast_move` | An add right after a 50% move is refused, and allowed once the anchor catches up |
| `anchor_math` | Band and speed arithmetic |

Every push builds the on-chain program in GitHub Actions (`.github/workflows/bond.yml`).
