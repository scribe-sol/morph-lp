# Writes idls/dlmm_lock.json: Meteora's DLMM idl cut down to what the Evolving Lock calls and reads.
# declare_program! generates code for every instruction, account and type in an idl; the parts kept here are copied
# unchanged (same discriminators and layouts), so the lock behaves the same in a smaller program, which costs less
# rent to deploy.
import json

def refs(node, out):
    if isinstance(node, dict):
        d = node.get("defined")
        if d is not None:
            out.add(d["name"] if isinstance(d, dict) else d)
        for v in node.values():
            refs(v, out)
    elif isinstance(node, list):
        for v in node:
            refs(v, out)

def cut(src, dst, keep_ix, keep_accounts):
    idl = json.load(open(f"idls/{src}.json"))
    types = {t["name"]: t for t in idl["types"]}
    ix = [i for i in idl["instructions"] if i["name"] in keep_ix]
    assert {i["name"] for i in ix} == keep_ix, "an instruction the program calls is missing from the idl"
    need = set(keep_accounts)
    refs(ix, need)
    todo = list(need)
    while todo:
        found = set()
        refs(types[todo.pop()], found)
        todo += [n for n in found - need]
        need |= found
    idl["instructions"] = ix
    idl["accounts"] = [a for a in idl["accounts"] if a["name"] in keep_accounts]
    idl["events"] = []
    idl["types"] = [t for t in idl["types"] if t["name"] in need]
    json.dump(idl, open(f"idls/{dst}.json", "w"), indent=1)
    print(f"idls/{dst}.json: {len(ix)} instructions, {len(idl['accounts'])} accounts, {len(idl['types'])} types")

cut("dlmm", "dlmm_lock",
    {"initialize_position", "add_liquidity_by_strategy2", "remove_liquidity_by_range2",
     "claim_fee2", "claim_reward2", "close_position2"},
    {"LbPair", "PositionV2"})
# what morph-grad calls and reads in Meteora's bonding curve and DAMM v2
cut("dbc", "dbc_grad", {"claim_trading_fee", "partner_withdraw_surplus"}, {"VirtualPool", "PoolConfig"})
cut("cp_amm", "damm_grad", {"remove_liquidity", "claim_position_fee", "permanent_lock_position"},
    {"Pool", "Position", "Config"})
