# Writes idls/dlmm_lock.json: Meteora's DLMM idl cut down to what the Evolving Lock calls and reads.
# declare_program! generates code for every instruction, account and type in an idl; the parts kept here are copied
# unchanged (same discriminators and layouts), so the lock behaves the same in a smaller program, which costs less
# rent to deploy.
import json

KEEP_IX = {"initialize_position", "add_liquidity_by_strategy2", "remove_liquidity_by_range2",
           "claim_fee2", "claim_reward2", "close_position2"}
KEEP_ACCOUNTS = {"LbPair", "PositionV2"}

idl = json.load(open("idls/dlmm.json"))
types = {t["name"]: t for t in idl["types"]}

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

ix = [i for i in idl["instructions"] if i["name"] in KEEP_IX]
assert {i["name"] for i in ix} == KEEP_IX, "an instruction the lock calls is missing from the idl"
need = set(KEEP_ACCOUNTS)
refs(ix, need)
todo = list(need)
while todo:
    found = set()
    refs(types[todo.pop()], found)
    todo += [n for n in found - need]
    need |= found

idl["instructions"] = ix
idl["accounts"] = [a for a in idl["accounts"] if a["name"] in KEEP_ACCOUNTS]
idl["events"] = []
idl["types"] = [t for t in idl["types"] if t["name"] in need]
json.dump(idl, open("idls/dlmm_lock.json", "w"), indent=1)
print(f"idls/dlmm_lock.json: {len(ix)} instructions, {len(idl['accounts'])} accounts, {len(idl['types'])} types")
