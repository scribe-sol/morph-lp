# Morph Liquidity Bond

**Status: AI-reviewed, all four findings fixed and tested. The first devnet deploy, `6PuQGaJnyR68DGFKrPVqjEHRhtmzikGvL3uM9v6NyBvP`, has the critical bug (C-01 below) and is retired; it is immutable, so the fixed program gets a new address. Not deployed to mainnet.**

A dev locks liquidity in a Meteora DLMM pool for **as long as they choose: any whole number of days from 1 to 3,650** (10 years). The keeper can keep reshaping it the whole time. It is built so nobody can take it out before the unlock date: not the keeper, not the dev.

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
| `poke_anchor` | keeper or dev | Let the price anchor follow the price without adding liquidity |
| `close_position` | keeper or dev | Close an empty position and get its rent back |
| `withdraw` | dev, after unlock | Take the vault tokens back |

Every instruction that touches a position first checks that it is a Meteora `PositionV2` **owned by the bond, on the bond's own pair** (`check_position`).

### Price fence

A keeper could try this: push the price up, park the vault's SOL just under the pushed price, then sell into it. To block that, the bond keeps a slow **price anchor**.

- The anchor follows the pool's price by at most **20% an hour**, with at most **one hour** of unused speed banked, and moves at most once every **5 minutes**.
- Adds are checked against the **reference**: the anchor as it stood at least 5 minutes earlier. A same-block pump can't move it.
- Liquidity can only be added while the price is within **15% of the reference**.
- **SOL only at or below the reference, the coin only at or above it**, so the vault never buys high or sells low.

After a fast move, the bond's liquidity stays where it is, or in the vault, until the reference catches up. Removing is never fenced.

### Limits

- Coins with a live **mint or freeze authority** (USDC and USDT excepted), a Token-2022 **permanent delegate** or any **transfer hook** can't be bonded.
- Rent for a position goes to whoever closes it. If the dev opened it and the keeper closes it, the keeper gets that rent (about 0.06 SOL).
- A keeper that can hold a pumped price against the market for 5 minutes or more can still drag the reference, at most 20% an hour.
- Farming rewards on a bond's positions can't be claimed (L-02). The bond and vault accounts are never closed.
- The program depends on Meteora DLMM's account layout and on Meteora's upgrade authority.

## AI security review (December 2026)

Reviewed by an AI auditor working separately from the code's author, with runnable attack tests.

| ID | Severity | Finding | Fix |
|---|---|---|---|
| C-01 | Critical | `add_liquidity` never checked who owned the position. The keeper or dev could name the bond as DLMM operator of their own position, deposit the vault into it and withdraw it, in one transaction, before unlock | `check_position` on add, remove, claim and close |
| H-01 | High | Idle time built up without limit, so after a day the anchor could jump ~190 bins | At most 1 hour banked; anchor moves at most once per 5 minutes; adds checked against the 5-minute-old reference |
| H-02 | High | Inside the band there was no rule on which side could be added: a band-edge cycle cost 11.4% | SOL only at or below the reference, coin only at or above |
| M-01 | Medium | Mint authorities never checked | Refuse live mint/freeze authority, permanent delegate, any transfer hook |
| L-01 | Low | Frequent adds could freeze the anchor through rounding | The speed clock only advances by the time actually used |

All of the auditor's attack tests fail against the fixed code (C-01 both variants, H-01 idle jump, H-02 band cycle).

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
| `price_fence_blocks_adds_after_a_fast_move` | An add right after a 50% move is refused; two idle hours bank only one; adds use the 5-minute-old reference; above the reference only the coin may go in; strangers can't poke |
| `refuses_foreign_positions_and_live_mints` | The audit's C-01 attack (own position, bond as operator) and a non-position account are refused; the vault is untouched; a coin with a live mint authority is refused |
| `anchor_math` | Band, speed, one-hour bank and no-freeze rounding |

Every push builds the on-chain program in GitHub Actions (`.github/workflows/bond.yml`).
