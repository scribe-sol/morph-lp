// Test helper (not a test): a small offline evaluator for the subset of Turnkey's policy language that
// guardian-src/policy.mjs writes, over a model of a Solana transaction shaped the way the policy reads it
// (solana.tx.instructions / program_keys / transfers / spl_transfers / address_table_lookups, with Meteora instruction
// names and named accounts read from the IDL Turnkey is given). It is an approximation of Turnkey, used to show which
// transactions a policy text lets through; the live answer is guardian-src/selftest.mjs on Turnkey itself.
// Anything it can't read (a missing field, an unknown function) makes the rule false: it fails closed, like a refusal.
import { Transaction } from "@solana/web3.js";

const SYSTEM = "11111111111111111111111111111111";
const TOKENS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);

/** tx (legacy web3.js Transaction) → the policy's view of it. idls: { [programId]: anchor IDL with discriminators }. */
export function txModel(tx, idls = {}) {
  const t = Transaction.populate(tx.compileMessage()); // what would be signed, read back
  const ins = t.instructions.map((ix) => {
    const program_key = ix.programId.toBase58(), data = Buffer.from(ix.data), keys = ix.keys.map((k) => k.pubkey.toBase58());
    const out = { program_key, instruction_data_hex: data.toString("hex"), accounts: keys.map((k) => ({ account_key: k })) };
    const idl = idls[program_key];
    if (idl) {
      const def = idl.instructions.find((d) => Buffer.from(d.discriminator).equals(data.subarray(0, 8)));
      if (def) out.parsed_instruction_data = { instruction_name: def.name, named_accounts: Object.fromEntries(def.accounts.map((a, k) => [a.name, keys[k]])) };
    }
    return out;
  });
  const transfers = [], spl = [];
  for (const i of ins) {
    const d = Buffer.from(i.instruction_data_hex, "hex"), k = i.accounts.map((a) => a.account_key);
    if (i.program_key === SYSTEM && d.length === 12 && d.readUInt32LE(0) === 2) transfers.push({ from: k[0], to: k[1], amount: Number(d.readBigUInt64LE(4)) });
    if (TOKENS.has(i.program_key) && d[0] === 3) spl.push({ from: k[0], to: k[1], owner: k[2] });
    if (TOKENS.has(i.program_key) && d[0] === 12) spl.push({ from: k[0], to: k[2], owner: k[3] });
  }
  return { instructions: ins, program_keys: [...new Set(ins.map((i) => i.program_key))], transfers, spl_transfers: spl, address_table_lookups: [] };
}

// ---- the expression language ----
function lex(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") { const j = src.indexOf("'", i + 1); if (j < 0) throw new Error("unclosed string"); out.push({ t: "str", v: src.slice(i + 1, j) }); i = j + 1; continue; }
    const two = src.slice(i, i + 2);
    if (["&&", "||", "==", "!=", "<=", ">="].includes(two)) { out.push({ t: "op", v: two }); i += 2; continue; }
    if ("()[],.<>".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    const m = /^[0-9]+/.exec(src.slice(i)); if (m) { out.push({ t: "num", v: Number(m[0]) }); i += m[0].length; continue; }
    const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i)); if (w) { out.push({ t: w[0] === "in" ? "op" : "id", v: w[0] }); i += w[0].length; continue; }
    throw new Error(`can't read ${src.slice(i, i + 20)}`);
  }
  return out;
}
function parse(src) {
  const tk = lex(src); let p = 0;
  const peek = (v) => tk[p] && tk[p].t === "op" && tk[p].v === v;
  const eat = (v) => { if (!peek(v)) throw new Error(`expected ${v} at ${p}`); p++; };
  const or = () => { let l = and(); while (peek("||")) { p++; l = { k: "or", l, r: and() }; } return l; };
  const and = () => { let l = cmp(); while (peek("&&")) { p++; l = { k: "and", l, r: cmp() }; } return l; };
  const cmp = () => { const l = post(); for (const o of ["==", "!=", "<=", ">=", "<", ">", "in"]) if (peek(o)) { p++; return { k: "cmp", o, l, r: post() }; } return l; };
  const post = () => {
    let e = prim();
    for (;;) {
      if (peek(".")) {
        p++; const name = tk[p++].v;
        if (peek("(")) { p++; const args = []; while (!peek(")")) { args.push(or()); if (peek(",")) p++; } eat(")"); e = { k: "call", obj: e, name, args }; }
        else e = { k: "get", obj: e, name };
      } else if (peek("[")) { p++; const ix = or(); eat("]"); e = { k: "idx", obj: e, ix }; }
      else return e;
    }
  };
  const prim = () => {
    const x = tk[p];
    if (!x) throw new Error("unexpected end");
    if (x.t === "str" || x.t === "num") { p++; return { k: "lit", v: x.v }; }
    if (x.t === "id") { p++; return { k: "var", v: x.v }; }
    if (peek("(")) { p++; const e = or(); eat(")"); return e; }
    if (peek("[")) { p++; const items = []; while (!peek("]")) { items.push(or()); if (peek(",")) p++; } eat("]"); return { k: "list", items }; }
    throw new Error(`unexpected ${x.v}`);
  };
  const e = or();
  if (p !== tk.length) throw new Error(`trailing input at ${p}`);
  return e;
}
const FAIL = Symbol("fail");
function ev(e, env) {
  switch (e.k) {
    case "lit": return e.v;
    case "var": return e.v in env ? env[e.v] : FAIL;
    case "list": return e.items.map((x) => ev(x, env));
    case "get": { const o = ev(e.obj, env); return o && typeof o === "object" && e.name in o ? o[e.name] : FAIL; }
    case "idx": { const o = ev(e.obj, env), i = ev(e.ix, env); return o != null && o !== FAIL && i in Object(o) ? o[i] : FAIL; }
    case "and": return ev(e.l, env) === true && ev(e.r, env) === true;
    case "or": return ev(e.l, env) === true || ev(e.r, env) === true;
    case "cmp": {
      const l = ev(e.l, env), r = ev(e.r, env);
      if (l === FAIL || r === FAIL) return false;
      if (e.o === "in") return Array.isArray(r) && r.includes(l);
      if (e.o === "==") return l === r;
      if (e.o === "!=") return l !== r;
      if (typeof l !== "number" || typeof r !== "number") return false;
      return e.o === "<=" ? l <= r : e.o === ">=" ? l >= r : e.o === "<" ? l < r : l > r;
    }
    case "call": {
      const o = ev(e.obj, env);
      if (!Array.isArray(o)) return FAIL;
      if (e.name === "count") return o.length;
      const v = e.args[0]?.k === "var" ? e.args[0].v : null;
      if (!v || e.args.length !== 2) return FAIL;
      const test = (x) => ev(e.args[1], { ...env, [v]: x }) === true;
      if (e.name === "filter") return o.filter(test);
      if (e.name === "all") return o.every(test);
      if (e.name === "any") return o.some(test);
      return FAIL;
    }
  }
  return FAIL;
}

/** true when the policy condition lets the keeper wallet sign tx. */
export function allows(condition, tx, { keeper, idls }) {
  const env = { activity: { kind: "SIGN_TRANSACTION" }, wallet_account: { address: keeper }, solana: { tx: txModel(tx, idls) } };
  return ev(parse(condition), env) === true;
}
/** The policy's rules (one per bracketed part) that refuse tx: a reason a test can read. */
export function refusedBy(condition, tx, { keeper, idls }) {
  const env = { activity: { kind: "SIGN_TRANSACTION" }, wallet_account: { address: keeper }, solana: { tx: txModel(tx, idls) } };
  const parts = condition.slice(1, -1).split(") && (");
  return parts.filter((r) => ev(parse(r), env) !== true);
}
