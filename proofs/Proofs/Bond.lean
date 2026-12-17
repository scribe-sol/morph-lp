/-
The Liquidity Bond: the lock.

Models the instructions of bond/programs/morph-bond/src/lib.rs as steps on a bond's state. Times are unix seconds
(`Clock::get()?.unix_timestamp`); `DAY` = 86,400.
  extend_lock      lock_days in 1..=3650; new_unlock = now + DAY × lock_days; require new_unlock > unlock_at
  seal             require !sealed
  open_position    a new empty position owned by the bond (the dev pays its rent); require !sealed (plus window)
  add_liquidity    vault → the bond's own positions (still the bond's); require !sealed (plus window, price, side checks)
  claim_fees       swap fees to the dev; the locked liquidity stays put
  close_position   close an empty position, its rent to the dev (DLMM refuses to close a position that holds liquidity)
  remove_liquidity require now >= unlock_at; the bond's positions → the vault
  withdraw         require now >= unlock_at; the vault → the dev
A refused instruction fails its transaction and changes nothing (`step` returns `none`).
`create_bond` sets the first unlock_at; the steps below are everything that can happen to a bond after that.
-/
namespace Morph.Bond

structure Bond where
  unlockAt : Int
  sealed : Bool

inductive Op where
  | extend (now : Int) (days : Nat)
  | sealBond
  | openPosition
  | add
  | claimFees
  | closePosition
  /-- take `amount` of liquidity out of the bond's positions into its vault -/
  | removeLiquidity (now : Int) (amount : Nat)
  /-- send `ax` coin and `ay` SOL from the vault to the dev -/
  | withdraw (now : Int) (ax ay : Nat)

/-- One instruction: `some` the new state, or `none` when the program refuses it. -/
def step (b : Bond) : Op → Option Bond
  | .extend now days =>
      if 1 ≤ days ∧ days ≤ 3650 ∧ b.unlockAt < now + 86400 * (days : Int) then
        some { unlockAt := now + 86400 * (days : Int), sealed := b.sealed }
      else none
  | .sealBond => if b.sealed = true then none else some { unlockAt := b.unlockAt, sealed := true }
  | .openPosition => if b.sealed = true then none else some b
  | .add => if b.sealed = true then none else some b
  | .claimFees => some b
  | .closePosition => some b
  | .removeLiquidity now _ => if b.unlockAt ≤ now then some b else none
  | .withdraw now _ _ => if b.unlockAt ≤ now then some b else none

/-- The locked liquidity an instruction moves out of the bond's positions or out of its vault. -/
def moved : Op → Nat
  | .removeLiquidity _ a => a
  | .withdraw _ ax ay => ax + ay
  | _ => 0

/-- The time an instruction runs at, for the instructions whose rule reads the clock. -/
def opNow : Op → Option Int
  | .extend now _ => some now
  | .removeLiquidity now _ => some now
  | .withdraw now _ _ => some now
  | _ => none

/-- **Nothing can be withdrawn before unlock.** -/
theorem withdraw_locked (b : Bond) (now : Int) (ax ay : Nat) (h : now < b.unlockAt) :
    step b (Op.withdraw now ax ay) = none := by
  have hc : ¬ b.unlockAt ≤ now := by omega
  show (if b.unlockAt ≤ now then some b else none) = none
  rw [if_neg hc]

/-- **No liquidity can be removed before unlock.** -/
theorem remove_locked (b : Bond) (now : Int) (amount : Nat) (h : now < b.unlockAt) :
    step b (Op.removeLiquidity now amount) = none := by
  have hc : ¬ b.unlockAt ≤ now := by omega
  show (if b.unlockAt ≤ now then some b else none) = none
  rw [if_neg hc]

/-- **Nothing leaves before unlock.** Any instruction the program accepts at a time before the unlock moves none of
    the locked liquidity out of the bond's positions or vault. -/
theorem nothing_leaves_before_unlock (b b' : Bond) (op : Op) (h : step b op = some b')
    (now : Int) (hat : opNow op = some now ∨ opNow op = none) (hlocked : now < b.unlockAt) : moved op = 0 := by
  cases op with
  | extend t days => rfl
  | sealBond => rfl
  | openPosition => rfl
  | add => rfl
  | claimFees => rfl
  | closePosition => rfl
  | removeLiquidity t amount =>
    have ht : some t = some now ∨ (some t : Option Int) = none := hat
    have e : t = now := by
      cases ht with
      | inl hs => exact Option.some.inj hs
      | inr hn => cases hn
    have hs : (if b.unlockAt ≤ t then some b else none) = some b' := h
    by_cases hc : b.unlockAt ≤ t
    · exfalso
      omega
    · rw [if_neg hc] at hs
      cases hs
  | withdraw t ax ay =>
    have ht : some t = some now ∨ (some t : Option Int) = none := hat
    have e : t = now := by
      cases ht with
      | inl hs => exact Option.some.inj hs
      | inr hn => cases hn
    have hs : (if b.unlockAt ≤ t then some b else none) = some b' := h
    by_cases hc : b.unlockAt ≤ t
    · exfalso
      omega
    · rw [if_neg hc] at hs
      cases hs

/-- **The lock only gets longer.** An accepted extend_lock always moves the unlock strictly later. -/
theorem extend_only_later (b b' : Bond) (now : Int) (days : Nat) (h : step b (Op.extend now days) = some b') :
    b.unlockAt < b'.unlockAt := by
  have hs : (if 1 ≤ days ∧ days ≤ 3650 ∧ b.unlockAt < now + 86400 * (days : Int) then
      some ({ unlockAt := now + 86400 * (days : Int), sealed := b.sealed } : Bond) else none) = some b' := h
  by_cases hc : 1 ≤ days ∧ days ≤ 3650 ∧ b.unlockAt < now + 86400 * (days : Int)
  · rw [if_pos hc] at hs
    cases hs
    exact hc.2.2
  · rw [if_neg hc] at hs
    cases hs

/-- No single accepted instruction moves the unlock earlier. -/
theorem step_unlock_mono (b b' : Bond) (op : Op) (h : step b op = some b') : b.unlockAt ≤ b'.unlockAt := by
  cases op with
  | extend now days =>
    have := extend_only_later b b' now days h
    omega
  | sealBond =>
    have hs : (if b.sealed = true then none else some ({ unlockAt := b.unlockAt, sealed := true } : Bond)) = some b' := h
    by_cases hc : b.sealed = true
    · rw [if_pos hc] at hs
      cases hs
    · rw [if_neg hc] at hs
      cases hs
      exact Int.le_refl _
  | openPosition =>
    have hs : (if b.sealed = true then none else some b) = some b' := h
    by_cases hc : b.sealed = true
    · rw [if_pos hc] at hs
      cases hs
    · rw [if_neg hc] at hs
      cases hs
      exact Int.le_refl _
  | add =>
    have hs : (if b.sealed = true then none else some b) = some b' := h
    by_cases hc : b.sealed = true
    · rw [if_pos hc] at hs
      cases hs
    · rw [if_neg hc] at hs
      cases hs
      exact Int.le_refl _
  | claimFees =>
    have hs : some b = some b' := h
    cases hs
    exact Int.le_refl _
  | closePosition =>
    have hs : some b = some b' := h
    cases hs
    exact Int.le_refl _
  | removeLiquidity now amount =>
    have hs : (if b.unlockAt ≤ now then some b else none) = some b' := h
    by_cases hc : b.unlockAt ≤ now
    · rw [if_pos hc] at hs
      cases hs
      exact Int.le_refl _
    · rw [if_neg hc] at hs
      cases hs
  | withdraw now ax ay =>
    have hs : (if b.unlockAt ≤ now then some b else none) = some b' := h
    by_cases hc : b.unlockAt ≤ now
    · rw [if_pos hc] at hs
      cases hs
      exact Int.le_refl _
    · rw [if_neg hc] at hs
      cases hs

/-- A run of instructions, each either accepted (state updated) or refused (nothing changes). -/
def run : Bond → List Op → Bond
  | b, [] => b
  | b, op :: ops => run ((step b op).getD b) ops

/-- **The unlock never moves earlier, over any sequence of instructions.** -/
theorem unlock_never_earlier (b : Bond) (ops : List Op) : b.unlockAt ≤ (run b ops).unlockAt := by
  induction ops generalizing b with
  | nil => exact Int.le_refl _
  | cons op ops ih =>
    have h1 : b.unlockAt ≤ ((step b op).getD b).unlockAt := by
      cases hs : step b op with
      | none => exact Int.le_refl _
      | some b' => exact step_unlock_mono b b' op hs
    have h2 := ih ((step b op).getD b)
    have e : run b (op :: ops) = run ((step b op).getD b) ops := rfl
    rw [e]
    omega

end Morph.Bond
