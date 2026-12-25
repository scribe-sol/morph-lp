// For the launchpad's tests: the real functions against a small stand-in for Solana's RPC, with a test address in place of the
// program's. Nothing leaves this machine. Set MORPH_PAD_* before importing this.
import { after } from "node:test";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { Keypair, PublicKey, VersionedTransaction, AddressLookupTableAccount } from "@solana/web3.js";
import bs58 from "bs58";
import * as D from "@meteora-ag/dynamic-bonding-curve-sdk";

const PROGRAM = Keypair.generate().publicKey.toBase58(), PDA = PublicKey.findProgramAddressSync([Buffer.from("authority")], new PublicKey(PROGRAM))[0].toBase58(), PRESET = "Ak1mPM231mXP9e7GKNBdoSpyZRQ5nSpWuA2LH5xZKop2", TABLE = Keypair.generate().publicKey.toBase58();
const m = (globalThis.__blobs = new Map());
registerHooks({
  resolve: (s, c, next) => s === "@netlify/blobs" ? { url: "test:blobs", shortCircuit: true } : next(s, c),
  load: (u, c, next) => {
    if (u === "test:blobs") return { format: "module", shortCircuit: true, source: `const m = globalThis.__blobs; let n = 0;
      export const getStore = () => ({ async get(k, o) { const x = m.get(k); return x ? (o?.type === "json" ? JSON.parse(x.v) : x.v) : null; }, async getWithMetadata(k, o) { const x = m.get(k); return x ? { data: o?.type === "json" ? JSON.parse(x.v) : x.v, etag: x.e, metadata: x.md } : null; },
        async set(k, v, o) { m.set(k, { v, e: "e" + ++n, md: o?.metadata }); }, async setJSON(k, v, o = {}) { const x = m.get(k); if ((o.onlyIfNew && x) || (o.onlyIfMatch && x?.e !== o.onlyIfMatch)) return { modified: false }; m.set(k, { v: JSON.stringify(v), e: "e" + ++n, md: o.metadata }); return { modified: true }; },
        async delete(k) { m.delete(k); }, async list({ prefix }) { return { blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }; } });` };
    const r = next(u, c);
    return u.endsWith("/morphterms.mjs") ? { ...r, source: String(r.source).replace(/GRAD_PROGRAM = "[^"]*"/, `GRAD_PROGRAM = "${PROGRAM}"`).replace(/GRAD_PDA = "[^"]*"/, `GRAD_PDA = "${PDA}"`).replace(/LOOKUP_TABLE = "[^"]*"/, `LOOKUP_TABLE = "${TABLE}"`) } : r;
  },
});

// ---- the stand-in chain ----
const chain = new Map(), sent = [], SYS = "11111111111111111111111111111111", TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", SOL = "So11111111111111111111111111111111111111112";
/** What a test may change: the wallet's balance, whether a send is refused, what the creator holds (null: can't be read). */
const sim = { lamports: 10e9, failSend: false, held: [] };
const wire = (a) => (a ? { owner: a.owner, lamports: a.lamports ?? 1e6, executable: false, rentEpoch: 0, data: [a.data.toString("base64"), "base64"] } : null), ctx = (value) => ({ context: { slot: 5 }, value });
const CLOCK = Buffer.alloc(40); CLOCK.writeBigInt64LE(1_000n, 32); chain.set("SysvarC1ock11111111111111111111111111111111", { owner: "Sysvar1111111111111111111111111111111111111", data: CLOCK });
const RPC = {
  getLatestBlockhash: () => ctx({ blockhash: SYS, lastValidBlockHeight: 9 }), getBalance: () => ctx(sim.lamports), getEpochInfo: () => ({ epoch: 1, slotIndex: 0, slotsInEpoch: 1, absoluteSlot: 1 }), getRecentPrioritizationFees: () => [], getSlot: () => 5, getTokenAccountsByOwner: () => { if (!sim.held) throw new Error("busy"); return ctx(sim.held.map((h) => ({ pubkey: SYS, account: wire({ owner: TOKEN, data: Buffer.concat([Buffer.alloc(64), Buffer.from(new BigUint64Array([h]).buffer), Buffer.alloc(93)]) }) }))); }, getBlockTime: ([n]) => { throw new Error(`Block not available for slot ${n}`); }, // (as mainnet often answers for the newest one)
  getAccountInfo: ([k]) => ctx(wire(chain.get(k))), getMultipleAccounts: ([ks]) => ctx(ks.map((k) => wire(chain.get(k)))),
  getProgramAccounts: ([p, o]) => [...chain].filter(([, a]) => a.owner === p && o.filters.every((f) => f.dataSize ? a.data.length === f.dataSize : Buffer.from(bs(f.memcmp)).equals(a.data.subarray(f.memcmp.offset, f.memcmp.offset + bs(f.memcmp).length)))).map(([pubkey, a]) => ({ pubkey, account: wire(a) })),
  simulateTransaction: ([b64, o]) => { const t = VersionedTransaction.deserialize(Buffer.from(b64, "base64")); return ctx({ err: null, logs: [], accounts: o.accounts && o.accounts.addresses.map((k, i) => wire(i ? configFrom(t) : { owner: SYS, lamports: sim.lamports - 5e7, data: Buffer.alloc(0) })) }); },
  sendTransaction: ([b64]) => { if (sim.failSend) throw new Error("Transaction simulation failed: test"); sent.push(b64); return "1".repeat(64); },
};
const bs = (f) => (f.encoding === "base64" ? Buffer.from(f.bytes, "base64") : bs58.decode(f.bytes));
const srv = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { const one = (x) => { try { if (!RPC[x.method]) throw new Error(`no ${x.method}`); return { jsonrpc: "2.0", id: x.id, result: RPC[x.method](x.params ?? []) }; } catch (e) { return { jsonrpc: "2.0", id: x.id, error: { code: -32002, message: e.message } }; } }; const j = JSON.parse(b); r.setHeader("content-type", "application/json"); r.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j))); }); });
await new Promise((ok) => srv.listen(0, ok)); after(() => srv.close());
process.env.SOLANA_RPC_URL = `http://localhost:${srv.address().port}`; process.env.MORPH_PAD_OPEN ??= "1";

const pad = await import("../netlify/lib/morphpad.mjs"), mt = await import("../netlify/lib/morphterms.mjs"), mm = await import("../netlify/lib/morphmints.mjs"), dl = await import("../netlify/lib/dlmm.mjs");
const fn = async (f, req) => { const { default: h } = await import(`../netlify/functions/${f}.mjs`); const r = await h(req); return { status: r.status, ...(await r.json()) }; };
let ip = 0;
const post = (b, f = "morph-launch") => fn(f, new Request("https://x/api", { method: "POST", headers: { "x-nf-client-connection-ip": `9.9.9.${++ip}` }, body: JSON.stringify(b) }));
const rq = createRequire(import.meta.url), { BorshAccountsCoder } = rq("@coral-xyz/anchor"), conn = await dl.connection(), dbc = pad.client(conn).state.program;
/** An account as its program stores it. fill: every field we don't name is zero. */
const encode = (coder, name, obj, size = 4000) => { const x = coder.accountLayouts.get(name), b = Buffer.alloc(size), n = x.layout.encode(obj, b); return Buffer.concat([Buffer.from(x.discriminator), b.subarray(0, n)]); };
const blank = (coder, name, size) => { const d = Buffer.alloc(size); Buffer.from(coder.accountLayouts.get(name).discriminator).copy(d); return coder.decode(name, d); };
const C = dbc.coder.accounts;
/** What the curve program stores for a config made with these parameters. */
function configData(p, claimer, mut = {}) {
  const c = blank(C, "poolConfig", 2000), end = D.getMigrationThresholdPrice(p.migrationQuoteThreshold, p.sqrtStartPrice, p.curve);
  Object.assign(c, { quoteMint: new PublicKey(SOL), feeClaimer: new PublicKey(claimer), leftoverReceiver: new PublicKey(claimer), fixedTokenSupplyFlag: 1, preMigrationTokenSupply: p.tokenSupply.preMigrationTokenSupply, postMigrationTokenSupply: p.tokenSupply.postMigrationTokenSupply,
    migrationFeePercentage: p.migrationFee.feePercentage, creatorMigrationFeePercentage: p.migrationFee.creatorFeePercentage, migratedCollectFeeMode: p.migratedPoolFee.collectFeeMode, migratedDynamicFee: p.migratedPoolFee.dynamicFee, migratedPoolFeeBps: p.migratedPoolFee.poolFeeBps, enableFirstSwapWithMinFee: 1,
    swapBaseAmount: D.getBaseTokenForSwap(p.sqrtStartPrice, end, p.curve), migrationBaseThreshold: D.getMigrationBaseToken(p.migrationQuoteThreshold, end, 1, 0), migrationSqrtPrice: end });
  for (const k of ["collectFeeMode", "migrationOption", "activationType", "tokenDecimal", "tokenType", "partnerLiquidityPercentage", "partnerPermanentLockedLiquidityPercentage", "creatorLiquidityPercentage", "creatorPermanentLockedLiquidityPercentage", "migrationFeeOption", "creatorTradingFeePercentage", "tokenUpdateAuthority", "migrationQuoteThreshold", "sqrtStartPrice"]) c[k] = p[k];
  Object.assign(c.poolFees.baseFee, p.poolFees.baseFee); p.curve.forEach((x, i) => { c.curve[i] = { ...c.curve[i], ...x }; });
  for (const [k, v] of Object.entries(mut)) { const path = k.split("."), last = path.pop(); path.reduce((o, x) => o[x], c)[last] = v; }
  return { owner: pad.DBC, data: encode(C, "poolConfig", c) };
}
function configFrom(t) { for (const ix of t.message.compiledInstructions) { const d = dbc.coder.instruction.decode(Buffer.from(ix.data)); if (d?.name === "createConfig") return configData(d.data.configParameters, PDA); } return null; }
const dlmmC = new BorshAccountsCoder(dl.createProgram(conn).idl);
chain.set(PRESET, { owner: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", data: encode(dlmmC, "presetParameter2", { ...blank(dlmmC, "presetParameter2", 200), binStep: 400, baseFactor: 2500, filterPeriod: 300 }) });
chain.set(SOL, { owner: TOKEN, data: Buffer.alloc(82).fill(1, 45, 46) });
const scalar = (i) => i.toString(16).padStart(64, "0"), stock = (i) => { const a = mm.addressOf(scalar(i)).toBase58(); m.set(`free/${a}`, { v: JSON.stringify({ scalar: scalar(i) }), e: "s" }); return a; };
const me = Keypair.generate(), PIC = `data:image/png;base64,${"A".repeat(40)}`, coin = { publicKey: me.publicKey.toBase58(), name: "N".repeat(32), symbol: "TICKERTICK", image: PIC };
const newConfig = (terms = {}, mut) => { const k = Keypair.generate().publicKey.toBase58(); chain.set(k, configData(pad.curveConfig({ ...mt.TERMS, ...terms }), PDA, mut)); return k; };
const poolAt = (mint, config, more = {}) => { const v = blank(C, "virtualPool", 600); Object.assign(v.poolState, { config: new PublicKey(config), baseMint: new PublicKey(mint), creator: me.publicKey, sqrtPrice: pad.curveConfig().sqrtStartPrice, activationPoint: new pad.BN(1000), ...more }); chain.set(String(pad.poolOf(mint, config)), { owner: pad.DBC, data: encode(C, "virtualPool", v) }); };

export { PROGRAM, PDA, PRESET, TABLE, m, chain, sent, SYS, TOKEN, SOL, sim, pad, mt, mm, dl, fn, post, conn, dbc, encode, blank, C, configData, configFrom, dlmmC, scalar, stock, me, PIC, coin, newConfig, poolAt };
