/-
Small arithmetic helpers used by the other files. Plain Lean 4 core, no Mathlib.
Everything is on natural numbers (raw token units: lamports, raw coin units, minutes).
-/
namespace Morph

/-- The sum of `f` over a list. -/
def sumMap {α : Type} (f : α → Nat) : List α → Nat
  | [] => 0
  | x :: xs => f x + sumMap f xs

/-- Multiplying both sides by the same number keeps `≤`. -/
theorem mul_mono (c x y : Nat) (h : x ≤ y) : c * x ≤ c * y :=
  Nat.mul_le_mul_left c h

/-- Rounding down each part separately never gives more than rounding down the whole. -/
theorem div_add_div_le (a b c : Nat) : a / c + b / c ≤ (a + b) / c := by
  cases Nat.eq_zero_or_pos c with
  | inl h => subst h; simp
  | inr hc =>
    cases Nat.lt_or_ge ((a + b) / c) (a / c + b / c) with
    | inr hge => exact hge
    | inl hlt =>
      exfalso
      have h1 : c * (a / c) + a % c = a := Nat.div_add_mod a c
      have h2 : c * (b / c) + b % c = b := Nat.div_add_mod b c
      have h3 : c * ((a + b) / c) + (a + b) % c = a + b := Nat.div_add_mod (a + b) c
      have r3 : (a + b) % c < c := Nat.mod_lt (a + b) hc
      have m := mul_mono c ((a + b) / c + 1) (a / c + b / c) (by omega)
      simp only [Nat.mul_add, Nat.mul_one] at m
      omega

/-- `B * n / n` is at most `B` (it is exactly `B` when `n > 0`, and `0` when `n = 0`). -/
theorem mul_div_self_le (B n : Nat) : B * n / n ≤ B := by
  cases Nat.eq_zero_or_pos n with
  | inl h => subst h; simp
  | inr hn => exact Nat.le_of_eq (Nat.mul_div_cancel B hn)

/-- Splitting a budget by shares and rounding each part down never hands out more than
    the budget times the total share, rounded down. -/
theorem sumMap_div_le {α : Type} (B c : Nat) (s : α → Nat) (l : List α) :
    sumMap (fun x => B * s x / c) l ≤ B * sumMap s l / c := by
  induction l with
  | nil => simp [sumMap]
  | cons x xs ih =>
    have h := div_add_div_le (B * s x) (B * sumMap s xs) c
    have e : B * sumMap s (x :: xs) = B * s x + B * sumMap s xs := by
      show B * (s x + sumMap s xs) = B * s x + B * sumMap s xs
      exact Nat.mul_add B (s x) (sumMap s xs)
    have g : sumMap (fun x => B * s x / c) (x :: xs) = B * s x / c + sumMap (fun x => B * s x / c) xs := rfl
    rw [g, e]
    omega

/-- One element of a list is at most the sum over the list. -/
theorem le_sumMap {α : Type} (f : α → Nat) (l : List α) (x : α) (h : x ∈ l) : f x ≤ sumMap f l := by
  induction l with
  | nil => cases h
  | cons y ys ih =>
    have g : sumMap f (y :: ys) = f y + sumMap f ys := rfl
    rw [g]
    cases List.mem_cons.mp h with
    | inl e => rw [e]; omega
    | inr hm => have := ih hm; omega

/-- Membership in a one-element list. -/
theorem mem_single {d e : Nat} (h : d ∈ [e]) : d = e :=
  List.mem_singleton.mp h

/-- Membership in a two-element list. -/
theorem mem_pair {d x y : Nat} (h : d ∈ [x, y]) : d = x ∨ d = y := by
  cases List.mem_cons.mp h with
  | inl e => exact Or.inl e
  | inr hm => exact Or.inr (mem_single hm)

end Morph
