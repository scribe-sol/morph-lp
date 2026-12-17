/-
SOL-only wall: when bought coin is offered again.

Models `offerPlan` and the pool part written by `commitOpen` in keeper-src/solbelow.mjs. The ledger (state.solBelow)
holds the coin the wall bought (`coin`), what it cost in SOL (`cost`), and how much of that coin already sits in the
pool (`snap.ledger`, here `poolPart`), how much of it is proven to be in the wallet (`wal`); `clean` is `isClean(snap)`. Raw units: lamports and raw coin units.
The price is SOL per coin as a fraction `num / den` (den > 0), so `price < avg cost` (cost / coin) reads
`num × coin < cost × den`.

offerPlan offers only when: reoffer is on, there is bought coin with a cost on record, the pool holds nothing but
ledger coin, there is a price, the price is not below the average cost, and there is some coin to hand. The coin it
takes from the wallet is min(bought coin not in the pool, bought coin proven in the wallet, the wallet's coin), rounded
down.
-/
import Proofs.Basic

namespace Morph.SolWall

structure Ledger where
  /-- bought coin held (wallet + pool) -/
  coin : Nat
  /-- what it cost, in lamports -/
  cost : Nat
  /-- of it, already in the pool (`snap.ledger`) -/
  poolPart : Nat
  /-- of it, proven to be in the wallet (`wal`) -/
  wal : Nat
  /-- `isClean(snap)` -/
  clean : Bool

/-- SOL per coin, as `num / den`. -/
structure Price where
  num : Nat
  den : Nat

/-- The coin offerPlan takes from the wallet: min(bought coin not already in the pool, bought coin proven in the wallet,
    the wallet's coin). -/
def walletPart (L : Ledger) (walletCoin : Nat) : Nat :=
  min (min (L.coin - L.poolPart) L.wal) walletCoin

/-- `offerPlan(...).offer === true`. -/
def Offers (reoffer : Bool) (L : Ledger) (p : Price) (walletCoin : Nat) : Prop :=
  reoffer = true ∧ 0 < L.coin ∧ 0 < L.cost ∧ L.clean = true ∧ 0 < p.num ∧
  L.cost * p.den ≤ p.num * L.coin ∧
  (0 < walletPart L walletCoin ∨ 0 < L.poolPart)

/-- **Bought coin is offered only at or above its average cost** (price ≥ cost / coin). -/
theorem offer_at_or_above_cost (reoffer : Bool) (L : Ledger) (p : Price) (w : Nat) (h : Offers reoffer L p w) :
    L.cost * p.den ≤ p.num * L.coin := by
  unfold Offers at h
  exact h.2.2.2.2.2.1

/-- **No sale below cost.** For any amount `q` of the offered coin, what it fetches at the offer price
    (q × num / den) is at least what it cost on average (q × cost / coin). -/
theorem sale_never_below_cost (reoffer : Bool) (L : Ledger) (p : Price) (w : Nat) (h : Offers reoffer L p w)
    (q : Nat) : q * (L.cost * p.den) ≤ q * (p.num * L.coin) :=
  mul_mono q (L.cost * p.den) (p.num * L.coin) (offer_at_or_above_cost reoffer L p w h)

/-- **Only bought coin comes out of the wallet.** The coin offerPlan adds from the wallet is never more than the
    wallet holds, never more than the bought coin that isn't already in the pool, and never more than the bought coin
    proven to be in the wallet. -/
theorem wallet_part_within_bought (L : Ledger) (w : Nat) :
    walletPart L w ≤ w ∧ walletPart L w ≤ L.coin - L.poolPart ∧ walletPart L w ≤ L.wal := by
  have h1 : walletPart L w ≤ min (L.coin - L.poolPart) L.wal :=
    Nat.min_le_left (min (L.coin - L.poolPart) L.wal) w
  have h2 : walletPart L w ≤ w := Nat.min_le_right (min (L.coin - L.poolPart) L.wal) w
  have h3 : min (L.coin - L.poolPart) L.wal ≤ L.coin - L.poolPart := Nat.min_le_left (L.coin - L.poolPart) L.wal
  have h4 : min (L.coin - L.poolPart) L.wal ≤ L.wal := Nat.min_le_right (L.coin - L.poolPart) L.wal
  exact ⟨h2, Nat.le_trans h1 h3, Nat.le_trans h1 h4⟩

/-- **The re-offer never offers more coin than was bought.** With the ledger's pool part within the ledger (what
    `commitOpen` writes), the coin added from the wallet plus the ledger coin already in the pool is at most the
    bought coin. -/
theorem offer_within_bought (L : Ledger) (w : Nat) (hp : L.poolPart ≤ L.coin) :
    walletPart L w + L.poolPart ≤ L.coin := by
  have h : walletPart L w ≤ L.coin - L.poolPart := (wallet_part_within_bought L w).2.1
  omega

/-- **Reoffer off holds the coin.** With reoffer off, nothing is ever offered. -/
theorem reoffer_off_holds (L : Ledger) (p : Price) (w : Nat) : ¬ Offers false L p w := by
  intro h
  unfold Offers at h
  have e : false = true := h.1
  cases e

/-- The ledger part of the pool written after an open: `Math.min(inX, L.coin)`. -/
def commitPoolPart (inX coin : Nat) : Nat := if inX ≤ coin then inX else coin

/-- **After an open, the pool's ledger part is never more than the ledger.** (This is the assumption
    `offer_within_bought` uses, for the snap `commitOpen` writes.) -/
theorem commit_pool_part_within_ledger (inX coin : Nat) : commitPoolPart inX coin ≤ coin := by
  by_cases hc : inX ≤ coin
  · have e : commitPoolPart inX coin = inX := by
      unfold commitPoolPart
      exact if_pos hc
    rw [e]
    exact hc
  · have e : commitPoolPart inX coin = coin := by
      unfold commitPoolPart
      exact if_neg hc
    exact Nat.le_of_eq e

end Morph.SolWall
