/-
Shape math: how a shape's legs are filled.

1. netlify/lib/rebalance.mjs `buildRebalance` (step 3, "reopen"): every leg of the shape covers bins `lo..hi` and has a
   coin share `xValueShare` and a SOL share `yValueShare`. Coin can only sit at or above the active bin, SOL at or
   below it, so a leg wholly below the active bin gets no coin and a leg wholly above it gets no SOL:
     amountX = hi < active ? 0 : X × use × xValueShare / xs     (xs = the coin shares of the legs that can hold coin)
     amountY = lo > active ? 0 : Y × use × yValueShare / ys     (ys = the SOL shares of the legs that can hold SOL)
   `use` = keep × (1 − holdBack) ≤ 1, and each amount is rounded down to raw units when the transaction is built
   (`toUnits`). Here `budget` stands for X × use (or Y × use), already in raw units, and shares are whole numbers
   (any fixed scale: only their ratios matter).
2. The Liquidity Bond: netlify/lib/bond.mjs `shapeRanges` (where the client places each side) and the on-chain
   `check_side` in bond/programs/morph-bond/src/lib.rs (what the program accepts).
-/
import Proofs.Basic

namespace Morph.Shape

/-- One leg of a shape, in absolute bins, with its coin and SOL shares. -/
structure Leg where
  lo : Int
  hi : Int
  sx : Nat
  sy : Nat

/-- The coin share a leg can actually take: none when the whole leg is below the active bin. -/
def coinShare (active : Int) (l : Leg) : Nat := if l.hi < active then 0 else l.sx

/-- The SOL share a leg can actually take: none when the whole leg is above the active bin. -/
def solShare (active : Int) (l : Leg) : Nat := if active < l.lo then 0 else l.sy

/-- Coin put into one leg (raw units, rounded down). `xs` is the total coin share that can be placed. -/
def coinAmt (budget xs : Nat) (active : Int) (l : Leg) : Nat := budget * coinShare active l / xs

/-- SOL put into one leg (raw units, rounded down). `ys` is the total SOL share that can be placed. -/
def solAmt (budget ys : Nat) (active : Int) (l : Leg) : Nat := budget * solShare active l / ys

/-- All the coin the reopen puts in. -/
def totalCoin (budget : Nat) (active : Int) (legs : List Leg) : Nat :=
  sumMap (coinAmt budget (sumMap (coinShare active) legs) active) legs

/-- All the SOL the reopen puts in. -/
def totalSol (budget : Nat) (active : Int) (legs : List Leg) : Nat :=
  sumMap (solAmt budget (sumMap (solShare active) legs) active) legs

/-- **No coin below the price.** A leg wholly below the active bin gets no coin. -/
theorem coin_never_below_price (budget xs : Nat) (active : Int) (l : Leg) (h : l.hi < active) :
    coinAmt budget xs active l = 0 := by
  have e : coinShare active l = 0 := by
    unfold coinShare
    exact if_pos h
  unfold coinAmt
  rw [e, Nat.mul_zero, Nat.zero_div]

/-- **No SOL above the price.** A leg wholly above the active bin gets no SOL. -/
theorem sol_never_above_price (budget ys : Nat) (active : Int) (l : Leg) (h : active < l.lo) :
    solAmt budget ys active l = 0 := by
  have e : solShare active l = 0 := by
    unfold solShare
    exact if_pos h
  unfold solAmt
  rw [e, Nat.mul_zero, Nat.zero_div]

/-- **A shape never spends more coin than the deposit.** Whatever the legs and shares, the coin put into all the
    legs together is at most what is available (`budget` ≤ the coin held). -/
theorem coin_within_deposit (held budget : Nat) (hb : budget ≤ held) (active : Int) (legs : List Leg) :
    totalCoin budget active legs ≤ held := by
  have h1 := sumMap_div_le budget (sumMap (coinShare active) legs) (coinShare active) legs
  have h2 := mul_div_self_le budget (sumMap (coinShare active) legs)
  have h3 : totalCoin budget active legs
      = sumMap (fun x => budget * coinShare active x / sumMap (coinShare active) legs) legs := rfl
  omega

/-- **A shape never spends more SOL than the deposit.** -/
theorem sol_within_deposit (held budget : Nat) (hb : budget ≤ held) (active : Int) (legs : List Leg) :
    totalSol budget active legs ≤ held := by
  have h1 := sumMap_div_le budget (sumMap (solShare active) legs) (solShare active) legs
  have h2 := mul_div_self_le budget (sumMap (solShare active) legs)
  have h3 : totalSol budget active legs
      = sumMap (fun x => budget * solShare active x / sumMap (solShare active) legs) legs := rfl
  omega

/-! ## The Liquidity Bond's shape -/

/-- `shapeRanges(active, ...).y.hi`: the top of the SOL side, `SHAPE_GAP` bins under the price. -/
def bondSolHi (active : Int) (gap : Nat) : Int := active - gap - 1

/-- `shapeRanges(active, ...).x.lo`: the bottom of the coin side, `SHAPE_GAP` bins over the price. -/
def bondCoinLo (active : Int) (gap : Nat) : Int := active + gap + 1

/-- **The Bond places SOL strictly below the price and the coin strictly above it** (for any gap, including 0). -/
theorem bond_shape_strict_sides (active : Int) (gap : Nat) :
    bondSolHi active gap < active ∧ active < bondCoinLo active gap := by
  unfold bondSolHi bondCoinLo
  omega

/-- `check_side` in the Bond program: one side per add; coin only strictly above the active bin, SOL only strictly
    below it. -/
def CheckSide (ax ay : Nat) (minBin maxBin active : Int) : Prop :=
  minBin ≤ maxBin ∧
  ((0 < ax ∧ ay = 0 ∧ active < minBin) ∨ (ax = 0 ∧ 0 < ay ∧ maxBin < active))

/-- **A Bond add is never on the wrong side.** Coin goes only above the price and SOL only below it, never both in
    one add. -/
theorem bond_add_one_side (ax ay : Nat) (minBin maxBin active : Int) (h : CheckSide ax ay minBin maxBin active) :
    (0 < ax → active < minBin ∧ ay = 0) ∧ (0 < ay → maxBin < active ∧ ax = 0) := by
  unfold CheckSide at h
  constructor
  · intro hx
    omega
  · intro hy
    omega

/-- **A Bond add never touches the active bin.** -/
theorem bond_add_never_active_bin (ax ay : Nat) (minBin maxBin active : Int)
    (h : CheckSide ax ay minBin maxBin active) (b : Int) (h1 : minBin ≤ b) (h2 : b ≤ maxBin) : b ≠ active := by
  unfold CheckSide at h
  omega

end Morph.Shape
