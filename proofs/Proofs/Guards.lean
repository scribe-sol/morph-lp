/-
Transaction guards: what a keeper wallet will sign.

Three guards are modelled. Accounts are numbers (addresses); amounts are raw units.

1. keeper-src/txguard.mjs `checkTx`: the keeper's own check of every transaction a website built. It goes through
   every instruction and refuses the whole transaction at the first one that isn't allowed, so a transaction passes
   exactly when every instruction is allowed (`TxOk`). `mine` stands for the JS set `mine`: the wallet and its own
   associated token accounts.
2. guardian-src/policy.mjs `condition`: the Turnkey policy a hosted keeper ("Run it here") signs under. Turnkey checks
   it inside its enclave; every rule is a `.all(...)` over the transaction's transfers / instructions, so again a
   transaction passes exactly when every item is allowed.
3. keeper-src/feesplit.mjs `treasuryTxOk`: the fee-split guard for the keeper's payment to the treasury (and an
   optional referrer). Destinations are checked per instruction; the caps are on the totals of the whole transaction.
-/
import Proofs.Basic

namespace Morph.Guards

/-! ## 1. The keeper's transaction guard (keeper-src/txguard.mjs `checkTx`) -/

/-- One instruction, as far as where money can go. -/
inductive Ix where
  /-- compute budget (its priority fee is capped separately) -/
  | budget
  | memo
  /-- System Program transfer -/
  | sysTransfer (src dst : Nat)
  /-- SyncNative (token instruction 17) -/
  | tokenSync
  /-- CloseAccount (token instruction 9): the account's lamports go to `dst` -/
  | tokenClose (acct dst owner : Nat)
  /-- any other token instruction (transfer, approve, set authority, ...) -/
  | tokenOther (dst : Nat)
  /-- create an associated token account owned by `owner`, paid by `payer` -/
  | ataCreate (payer owner : Nat)
  /-- a Meteora DLMM instruction: `known` = in `DLMM_ALLOWED`; `user` = its "user token" accounts (where tokens go),
      `signers` = its signer accounts, `rent` = where a closed position's rent goes (empty if none) -/
  | dlmm (known : Bool) (user signers rent : List Nat)
  /-- pump.fun / PumpSwap creator-fee claim: `known` = the claim instruction; fees go to `dst` -/
  | pumpCollect (known : Bool) (creator dst : Nat)
  /-- any other program -/
  | other (dst : List Nat)

/-- What `checkTx` allows, instruction by instruction. -/
def Allowed (me myWsol : Nat) (mine : Nat → Prop) : Ix → Prop
  | .budget => True
  | .memo => True
  | .sysTransfer s d => s = me ∧ d = myWsol
  | .tokenSync => True
  | .tokenClose acct d owner => owner = me ∧ d = me ∧ mine acct
  | .tokenOther _ => False
  | .ataCreate p o => p = me ∧ o = me
  | .dlmm known user signers rent =>
      known = true ∧ (∀ u ∈ user, mine u) ∧ (∀ s ∈ signers, s = me) ∧ (∀ r ∈ rent, r = me)
  | .pumpCollect known creator d => known = true ∧ creator = me ∧ mine d
  | .other _ => False

/-- Every account an instruction can move money (SOL, tokens, rent) into. -/
def moneyTo : Ix → List Nat
  | .budget => []
  | .memo => []
  | .sysTransfer _ d => [d]
  | .tokenSync => []
  | .tokenClose _ d _ => [d]
  | .tokenOther d => [d]
  | .ataCreate _ o => [o]
  | .dlmm _ user _ rent => user ++ rent
  | .pumpCollect _ _ d => [d]
  | .other d => d

/-- `checkTx(tx) === null`: every instruction is allowed. -/
def TxOk (me myWsol : Nat) (mine : Nat → Prop) (tx : List Ix) : Prop :=
  ∀ ix ∈ tx, Allowed me myWsol mine ix

/-- **The keeper never signs money out to someone else.** In a transaction its guard passes, every account any
    instruction can send money to is the wallet itself or one of its own token accounts. -/
theorem keeper_money_stays_own (me myWsol : Nat) (mine : Nat → Prop) (hme : mine me) (hw : mine myWsol)
    (tx : List Ix) (h : TxOk me myWsol mine tx) (ix : Ix) (hix : ix ∈ tx)
    (d : Nat) (hd : d ∈ moneyTo ix) : mine d := by
  have ha := h ix hix
  cases ix with
  | budget =>
    have hd' : d ∈ ([] : List Nat) := hd
    cases hd'
  | memo =>
    have hd' : d ∈ ([] : List Nat) := hd
    cases hd'
  | tokenSync =>
    have hd' : d ∈ ([] : List Nat) := hd
    cases hd'
  | sysTransfer s d' =>
    have e : d = d' := mem_single hd
    have ha' : s = me ∧ d' = myWsol := ha
    rw [e, ha'.2]
    exact hw
  | tokenClose acct d' owner =>
    have e : d = d' := mem_single hd
    have ha' : owner = me ∧ d' = me ∧ mine acct := ha
    rw [e, ha'.2.1]
    exact hme
  | tokenOther d' => exact (ha : False).elim
  | ataCreate p o =>
    have e : d = o := mem_single hd
    have ha' : p = me ∧ o = me := ha
    rw [e, ha'.2]
    exact hme
  | dlmm known user signers rent =>
    have ha' : known = true ∧ (∀ u ∈ user, mine u) ∧ (∀ s ∈ signers, s = me) ∧ (∀ r ∈ rent, r = me) := ha
    have hd' : d ∈ user ++ rent := hd
    cases List.mem_append.mp hd' with
    | inl hu => exact ha'.2.1 d hu
    | inr hr =>
      rw [ha'.2.2.2 d hr]
      exact hme
  | pumpCollect known creator d' =>
    have e : d = d' := mem_single hd
    have ha' : known = true ∧ creator = me ∧ mine d' := ha
    rw [e]
    exact ha'.2.2
  | other ds => exact (ha : False).elim

/-- **No token transfers at all.** The keeper's guard never passes a transaction with a token transfer, approval or
    authority change in it. -/
theorem keeper_never_signs_token_transfer (me myWsol : Nat) (mine : Nat → Prop) (tx : List Ix)
    (h : TxOk me myWsol mine tx) (d : Nat) : Ix.tokenOther d ∉ tx := by
  intro hm
  exact (h (Ix.tokenOther d) hm : False)

/-! ## 2. The hosted keeper's Turnkey policy (guardian-src/policy.mjs `condition`) -/

/-- The addresses the policy names (`addresses`): the keeper wallet, the owner's Phantom wallet, the keeper's
    wrapped-SOL account, the owner's coin account and the keeper's two pool token accounts. -/
structure Addrs where
  keeper : Nat
  owner : Nat
  keeperWsol : Nat
  ownerCoin : Nat
  keeperX : Nat
  keeperY : Nat

/-- One item the policy rules range over. -/
inductive PIx where
  /-- an entry of `solana.tx.transfers` -/
  | solTransfer (src dst : Nat)
  /-- an entry of `solana.tx.spl_transfers` -/
  | coinTransfer (owner dst : Nat)
  /-- Meteora add / remove / claim: tokens move between the pool and `userX` / `userY` -/
  | dlmmTokens (sender userX userY : Nat)
  /-- Meteora close position: rent to `rentTo` -/
  | dlmmClose (sender rentTo : Nat)
  /-- Meteora initialize_position: the new position's owner and payer -/
  | dlmmOpen (owner payer : Nat)
  /-- token CloseAccount ('09'): lamports to `dst` -/
  | tokenClose (dst : Nat)
  /-- create an associated token account for `owner` -/
  | ataCreate (owner : Nat)
  /-- compute budget at the listed limits and prices -/
  | budget

/-- What the policy allows, item by item (the rules in `condition`). -/
def PolicyAllows (a : Addrs) : PIx → Prop
  | .solTransfer s d => s = a.keeper ∧ (d = a.keeperWsol ∨ d = a.owner)
  | .coinTransfer o d => o = a.keeper ∧ d = a.ownerCoin
  | .dlmmTokens s x y => s = a.keeper ∧ x = a.keeperX ∧ y = a.keeperY
  | .dlmmClose s r => s = a.keeper ∧ r = a.keeper
  | .dlmmOpen o p => o = a.keeper ∧ p = a.keeper
  | .tokenClose d => d = a.keeper
  | .ataCreate o => o = a.keeper ∨ o = a.owner
  | .budget => True

/-- Every account an item can move money into (or hand ownership of something to). -/
def pMoneyTo : PIx → List Nat
  | .solTransfer _ d => [d]
  | .coinTransfer _ d => [d]
  | .dlmmTokens _ x y => [x, y]
  | .dlmmClose _ r => [r]
  | .dlmmOpen o _ => [o]
  | .tokenClose d => [d]
  | .ataCreate o => [o]
  | .budget => []

/-- The keeper's own accounts and the owner's own accounts. -/
def OwnSide (a : Addrs) (d : Nat) : Prop :=
  d = a.keeper ∨ d = a.keeperWsol ∨ d = a.keeperX ∨ d = a.keeperY ∨ d = a.owner ∨ d = a.ownerCoin

/-- **The hosted keeper never approves money leaving to an outside account.** Under the policy, every account any
    item can move money into is the keeper wallet's own or the owner's own. -/
theorem hosted_money_only_to_keeper_or_owner (a : Addrs) (tx : List PIx) (h : ∀ ix ∈ tx, PolicyAllows a ix)
    (ix : PIx) (hix : ix ∈ tx) (d : Nat) (hd : d ∈ pMoneyTo ix) : OwnSide a d := by
  have ha := h ix hix
  unfold OwnSide
  cases ix with
  | solTransfer s d' =>
    have e : d = d' := mem_single hd
    have ha' : s = a.keeper ∧ (d' = a.keeperWsol ∨ d' = a.owner) := ha
    omega
  | coinTransfer o d' =>
    have e : d = d' := mem_single hd
    have ha' : o = a.keeper ∧ d' = a.ownerCoin := ha
    omega
  | dlmmTokens s x y =>
    have hd' : d ∈ [x, y] := hd
    have e : d = x ∨ d = y := mem_pair hd'
    have ha' : s = a.keeper ∧ x = a.keeperX ∧ y = a.keeperY := ha
    omega
  | dlmmClose s r =>
    have e : d = r := mem_single hd
    have ha' : s = a.keeper ∧ r = a.keeper := ha
    omega
  | dlmmOpen o p =>
    have e : d = o := mem_single hd
    have ha' : o = a.keeper ∧ p = a.keeper := ha
    omega
  | tokenClose d' =>
    have e : d = d' := mem_single hd
    have ha' : d' = a.keeper := ha
    omega
  | ataCreate o =>
    have e : d = o := mem_single hd
    have ha' : o = a.keeper ∨ o = a.owner := ha
    omega
  | budget =>
    have hd' : d ∈ ([] : List Nat) := hd
    cases hd'

/-- **SOL from a hosted keeper goes only to its own wrapped-SOL account or to the owner.** -/
theorem hosted_sol_only_to_keeper_or_owner (a : Addrs) (tx : List PIx) (h : ∀ ix ∈ tx, PolicyAllows a ix)
    (s d : Nat) (hm : PIx.solTransfer s d ∈ tx) : s = a.keeper ∧ (d = a.keeperWsol ∨ d = a.owner) :=
  h (PIx.solTransfer s d) hm

/-- **The coin from a hosted keeper goes only to the owner's own coin account.** -/
theorem hosted_coin_only_to_owner (a : Addrs) (tx : List PIx) (h : ∀ ix ∈ tx, PolicyAllows a ix)
    (o d : Nat) (hm : PIx.coinTransfer o d ∈ tx) : d = a.ownerCoin := by
  have ha : o = a.keeper ∧ d = a.ownerCoin := h (PIx.coinTransfer o d) hm
  exact ha.2

/-! ## 3. The fee-split guard (keeper-src/feesplit.mjs `treasuryTxOk`) -/

/-- One instruction of a fee-split transaction. -/
inductive SIx where
  /-- SOL from the payer to `dst` -/
  | sol (dst amt : Nat)
  /-- coin (TransferChecked) into `dst`'s own token account -/
  | coin (dst amt : Nat)
  /-- create `who`'s token account for the coin -/
  | ata (who : Nat)
  /-- compute budget -/
  | budget

def solAmt : SIx → Nat
  | .sol _ a => a
  | .coin _ _ => 0
  | .ata _ => 0
  | .budget => 0

def coinAmt : SIx → Nat
  | .sol _ _ => 0
  | .coin _ a => a
  | .ata _ => 0
  | .budget => 0

def isMove : SIx → Nat
  | .sol _ _ => 1
  | .coin _ _ => 1
  | .ata _ => 0
  | .budget => 0

/-- An allowed destination: the treasury, or the referrer when one is passed (`dests`). -/
def DestOk (treasury : Nat) (referrer : Option Nat) (d : Nat) : Prop :=
  d = treasury ∨ referrer = some d

def SDestOk (treasury : Nat) (referrer : Option Nat) : SIx → Prop
  | .sol d _ => DestOk treasury referrer d
  | .coin d _ => DestOk treasury referrer d
  | .ata w => DestOk treasury referrer w
  | .budget => True

/-- `treasuryTxOk(...) === true` (raw units; `capCoin` = floor(maxCoin × 10^decimals), `capLam` = maxLamports). -/
def SplitOk (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat) (tx : List SIx) : Prop :=
  treasury ≠ me ∧ referrer ≠ some me ∧ referrer ≠ some treasury ∧
  (∀ ix ∈ tx, SDestOk treasury referrer ix) ∧
  sumMap solAmt tx ≤ capLam ∧ sumMap coinAmt tx ≤ capCoin ∧ 0 < sumMap isMove tx

/-- **A fee split never pays more than owed, in total.** All the SOL in the transaction together is at most the SOL
    owed, and all the coin together is at most the coin owed (treasury and referrer counted together). -/
theorem split_total_within_cap (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat) (tx : List SIx)
    (h : SplitOk me treasury referrer capLam capCoin tx) :
    sumMap solAmt tx ≤ capLam ∧ sumMap coinAmt tx ≤ capCoin :=
  ⟨h.2.2.2.2.1, h.2.2.2.2.2.1⟩

/-- **Each SOL transfer is within what is owed.** -/
theorem split_each_sol_within_cap (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat)
    (tx : List SIx) (h : SplitOk me treasury referrer capLam capCoin tx)
    (d amt : Nat) (hm : SIx.sol d amt ∈ tx) : amt ≤ capLam := by
  have hs : amt ≤ sumMap solAmt tx := le_sumMap solAmt tx (SIx.sol d amt) hm
  have ht : sumMap solAmt tx ≤ capLam := h.2.2.2.2.1
  omega

/-- **Each coin transfer is within what is owed.** -/
theorem split_each_coin_within_cap (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat)
    (tx : List SIx) (h : SplitOk me treasury referrer capLam capCoin tx)
    (d amt : Nat) (hm : SIx.coin d amt ∈ tx) : amt ≤ capCoin := by
  have hs : amt ≤ sumMap coinAmt tx := le_sumMap coinAmt tx (SIx.coin d amt) hm
  have ht : sumMap coinAmt tx ≤ capCoin := h.2.2.2.2.2.1
  omega

/-- **A fee split pays only the treasury or the referrer.** -/
theorem split_only_to_treasury_or_referrer (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat)
    (tx : List SIx) (h : SplitOk me treasury referrer capLam capCoin tx)
    (d amt : Nat) (hm : SIx.sol d amt ∈ tx ∨ SIx.coin d amt ∈ tx) : d = treasury ∨ referrer = some d := by
  cases hm with
  | inl hs => exact h.2.2.2.1 (SIx.sol d amt) hs
  | inr hc => exact h.2.2.2.1 (SIx.coin d amt) hc

/-- **A fee split never "pays" the paying wallet itself** (so it can't be dressed up as a payment). -/
theorem split_never_pays_itself (me treasury : Nat) (referrer : Option Nat) (capLam capCoin : Nat)
    (tx : List SIx) (h : SplitOk me treasury referrer capLam capCoin tx)
    (d amt : Nat) (hm : SIx.sol d amt ∈ tx ∨ SIx.coin d amt ∈ tx) : d ≠ me := by
  have hd := split_only_to_treasury_or_referrer me treasury referrer capLam capCoin tx h d amt hm
  intro hdm
  cases hd with
  | inl ht =>
    have hne : treasury ≠ me := h.1
    omega
  | inr hr =>
    have hne : referrer ≠ some me := h.2.1
    rw [hdm] at hr
    exact hne hr

end Morph.Guards
