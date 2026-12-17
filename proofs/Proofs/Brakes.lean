/-
Keeper brakes: the re-morph cost control.

Models `remorphGate` in keeper-src/remorph.mjs (with the "rescue" reason that `gateWithRescue` asks with).
The JS checks, in this order:
  1. a hard-safety reason (restore, redeploy, first-deploy, last-stand, withdraw) always passes;
  2. while a failed attempt's back-off runs, nothing else passes;
  3. `maxPerDay` re-morphs in the last 24 hours blocks everything except a Range Rescue
     (reason "rescue" while price is outside the shape);
  4. a one-off move (migrate) passes;
  5. price fully outside the shape for at least `outMinutes` passes;
  6. otherwise it needs at least `minMinutes` since the last re-morph AND the LP fees earned since then
     to be at least `payback` × the estimated cost.

Units: whole minutes, lamports. `paybackBp` is payback × 10000 (1.5 → 15000), so the fee rule
`fees ≥ payback × cost` reads `paybackBp × cost ≤ fees × 10000`.
-/
import Proofs.Basic

namespace Morph.Brakes

/-- How `remorphGate` sorts the reason a re-morph is asked for. -/
inductive Reason where
  /-- restore, redeploy, first-deploy, last-stand, withdraw (`HARD`): never blocked -/
  | hard
  /-- migrate (`CAP_ONLY`): only the daily limit applies -/
  | capOnly
  /-- Range Rescue, asked again as "rescue" while price is outside the shape -/
  | rescue
  /-- drift, out-of-range, optional, backstop, ladder -/
  | other
  deriving DecidableEq

/-- `remorphOpts` (after clamping). -/
structure Opts where
  maxPerDay : Nat
  minMinutes : Nat
  outMinutes : Nat
  paybackBp : Nat

/-- What one call of the gate sees. -/
structure Ask where
  reason : Reason
  /-- `failHoldUntil > now` -/
  failHold : Bool
  /-- re-morphs recorded in the last 24 hours -/
  today : Nat
  outOfRange : Bool
  minutesOut : Nat
  minutesSince : Nat
  /-- LP fees earned since the last re-morph, lamports -/
  fees : Nat
  /-- estimated cost of this re-morph, lamports -/
  cost : Nat

/-- The gate lets a re-morph go ahead (`remorphGate(...).ok === true`). -/
def GateOk (o : Opts) (a : Ask) : Prop :=
  a.reason = Reason.hard ∨
  (a.failHold = false ∧
   ((a.reason = Reason.rescue ∧ a.outOfRange = true) ∨ a.today < o.maxPerDay) ∧
   (a.reason = Reason.capOnly ∨
    (a.outOfRange = true ∧ o.outMinutes ≤ a.minutesOut) ∨
    (o.minMinutes ≤ a.minutesSince ∧ o.paybackBp * a.cost ≤ a.fees * 10000)))

/-- **Daily cap.** Once `maxPerDay` re-morphs happened in the last 24 hours, the only re-morphs that still pass are
    hard-safety moves (putting funds back, withdrawals) and a Range Rescue while price is outside the shape. -/
theorem daily_cap (o : Opts) (a : Ask) (h : GateOk o a) (hcap : o.maxPerDay ≤ a.today) :
    a.reason = Reason.hard ∨ (a.reason = Reason.rescue ∧ a.outOfRange = true) := by
  unfold GateOk at h
  cases h with
  | inl hh => exact Or.inl hh
  | inr hr =>
    cases hr.2.1 with
    | inl hres => exact Or.inr hres
    | inr hlt => exfalso; omega

/-- **The count stays within the cap.** Any other re-morph the gate lets through is at most the `maxPerDay`-th one
    in the last 24 hours (the count after recording it is still within the limit). -/
theorem count_after_within_cap (o : Opts) (a : Ask) (h : GateOk o a)
    (h1 : a.reason ≠ Reason.hard) (h2 : a.reason ≠ Reason.rescue) : a.today + 1 ≤ o.maxPerDay := by
  unfold GateOk at h
  cases h with
  | inl hh => exact absurd hh h1
  | inr hr =>
    cases hr.2.1 with
    | inl hres => exact absurd hres.1 h2
    | inr hlt => omega

/-- **Back-off after a failure.** While a failed attempt's back-off runs, only hard-safety moves pass. -/
theorem backoff_holds (o : Opts) (a : Ask) (h : GateOk o a) (hf : a.failHold = true) :
    a.reason = Reason.hard := by
  unfold GateOk at h
  cases h with
  | inl hh => exact hh
  | inr hr =>
    have e : a.failHold = false := hr.1
    rw [hf] at e
    cases e

/-- **An optional re-morph pays for itself.** A re-morph that isn't a hard-safety move or a one-off, while price is
    inside the shape, goes ahead only after `minMinutes` since the last one AND with the LP fees earned since then at
    least `payback` × its estimated cost. -/
theorem optional_pays_for_itself (o : Opts) (a : Ask) (h : GateOk o a)
    (h1 : a.reason ≠ Reason.hard) (h2 : a.reason ≠ Reason.capOnly) (h3 : a.outOfRange = false) :
    o.minMinutes ≤ a.minutesSince ∧ o.paybackBp * a.cost ≤ a.fees * 10000 := by
  unfold GateOk at h
  cases h with
  | inl hh => exact absurd hh h1
  | inr hr =>
    cases hr.2.2 with
    | inl hc => exact absurd hc h2
    | inr hr2 =>
      cases hr2 with
      | inl ho =>
        have e : a.outOfRange = true := ho.1
        rw [h3] at e
        cases e
      | inr hp => exact hp

/-- **Fees cover the cost.** With payback at least 1 (the default is 1.5), such a re-morph only happens when the LP
    fees earned since the last one are at least its estimated cost. -/
theorem optional_fees_cover_cost (o : Opts) (a : Ask) (h : GateOk o a)
    (h1 : a.reason ≠ Reason.hard) (h2 : a.reason ≠ Reason.capOnly) (h3 : a.outOfRange = false)
    (hp : 10000 ≤ o.paybackBp) : a.cost ≤ a.fees := by
  have hpay := (optional_pays_for_itself o a h h1 h2 h3).2
  have m : a.cost * 10000 ≤ a.cost * o.paybackBp := mul_mono a.cost 10000 o.paybackBp hp
  have c : a.cost * o.paybackBp = o.paybackBp * a.cost := Nat.mul_comm a.cost o.paybackBp
  omega

end Morph.Brakes
