-- CI prints the axioms every proved property rests on. Only Lean's three standard axioms
-- (propext, Classical.choice, Quot.sound) are accepted; sorryAx or anything else fails the build.
import Proofs

#print axioms Morph.Brakes.daily_cap
#print axioms Morph.Brakes.count_after_within_cap
#print axioms Morph.Brakes.backoff_holds
#print axioms Morph.Brakes.optional_pays_for_itself
#print axioms Morph.Brakes.optional_fees_cover_cost
#print axioms Morph.Guards.keeper_money_stays_own
#print axioms Morph.Guards.keeper_never_signs_token_transfer
#print axioms Morph.Guards.hosted_money_only_to_keeper_or_owner
#print axioms Morph.Guards.hosted_sol_only_to_keeper_or_owner
#print axioms Morph.Guards.hosted_coin_only_to_owner
#print axioms Morph.Guards.split_total_within_cap
#print axioms Morph.Guards.split_each_sol_within_cap
#print axioms Morph.Guards.split_each_coin_within_cap
#print axioms Morph.Guards.split_only_to_treasury_or_referrer
#print axioms Morph.Guards.split_never_pays_itself
#print axioms Morph.Shape.coin_never_below_price
#print axioms Morph.Shape.sol_never_above_price
#print axioms Morph.Shape.coin_within_deposit
#print axioms Morph.Shape.sol_within_deposit
#print axioms Morph.Shape.bond_shape_strict_sides
#print axioms Morph.Shape.bond_add_one_side
#print axioms Morph.Shape.bond_add_never_active_bin
#print axioms Morph.Bond.withdraw_locked
#print axioms Morph.Bond.remove_locked
#print axioms Morph.Bond.nothing_leaves_before_unlock
#print axioms Morph.Bond.extend_only_later
#print axioms Morph.Bond.unlock_never_earlier
#print axioms Morph.SolWall.offer_at_or_above_cost
#print axioms Morph.SolWall.sale_never_below_cost
#print axioms Morph.SolWall.wallet_part_within_bought
#print axioms Morph.SolWall.offer_within_bought
#print axioms Morph.SolWall.reoffer_off_holds
#print axioms Morph.SolWall.commit_pool_part_within_ledger
