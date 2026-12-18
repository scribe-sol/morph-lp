// Test helper (not a test): the mocked DLMM Pro chain from test/dlmmpro.test.mjs (account reads and a blockhash only;
// anything else throws), for tests that build real DLMM Pro transactions offline. Nothing is signed or sent here.
import { Keypair, PublicKey } from "@solana/web3.js";
import { AccountLayout, MintLayout, NATIVE_MINT, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import sdkPkg from "../netlify/lib/dlmmpro-sdk.cjs";
import { proClient, DLMM_PRO_PROGRAM_ID } from "../netlify/lib/dlmmpro.mjs";

export const sdk = sdkPkg;
const R = 34;
const bell = Array.from({ length: 2 * R + 1 }, (_, i) => Math.exp(-(((i - R) / (R * 0.4)) ** 2)));
const seeded = (n) => Keypair.fromSeed(new Uint8Array(32).fill(n)).publicKey;

// ---------- mock chain ----------
function mockConn() {
  const accounts = new Map(), calls = [];
  const target = {
    rpcEndpoint: "mock://no-network", commitment: "confirmed",
    set(key, info) { accounts.set(key.toBase58(), info); },
    async getAccountInfo(key) { calls.push("getAccountInfo"); return accounts.get(key.toBase58()) ?? null; },
    async getMultipleAccountsInfo(keys) { calls.push("getMultipleAccountsInfo"); return keys.map((k) => accounts.get(k.toBase58()) ?? null); },
    async getLatestBlockhash() { calls.push("getLatestBlockhash"); return { blockhash: seeded(99).toBase58(), lastValidBlockHeight: 1234 }; },
    calls,
  };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t || typeof prop === "symbol" || prop === "then") return t[prop];
      return () => { throw new Error(`mock connection: ${String(prop)} is not allowed in tests`); };
    },
  });
}
const program = sdk.createDlmmProProgram(mockConn());
const coder = program.coder.accounts;
const acct = (owner, data) => ({ owner, data, lamports: 1_000_000, executable: false, rentEpoch: 0 });

function mintData(decimals) {
  const b = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 0, mintAuthority: PublicKey.default, supply: 10n ** 15n, decimals, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, b);
  return b;
}
function tokenAccountData(mint, owner, amount) {
  const b = Buffer.alloc(AccountLayout.span);
  AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, b);
  return b;
}
async function poolData({ tickSpacing, tickCurrentId, tokenXMint, tokenYMint, extensions = 0 }) {
  const buf = Buffer.alloc(coder.size("pool"));
  coder.accountDiscriminator("pool").copy(buf);
  const o = coder.decode("pool", buf);
  Object.assign(o, { tickSpacing, tickCurrentId, tokenXMint, tokenYMint, tokenXFlag: 0, tokenYFlag: 0, extensions, sqrtPrice: sdk.getSqrtPriceFromTickId(tickCurrentId).addn(1) });
  return coder.encode("pool", o);
}
// PositionArray header + one 128-byte slot per range (layout from the SDK's POSITION_LAYOUT)
async function positionData({ pool, nftMint, layoutVersion = 3, slots }) {
  const hb = Buffer.alloc(coder.size("positionArray"));
  coder.accountDiscriminator("positionArray").copy(hb);
  const h = coder.decode("positionArray", hb);
  Object.assign(h, { pool, nftMint, layoutVersion });
  const head = await coder.encode("positionArray", h);
  const body = Buffer.alloc(128 * slots.length);
  slots.forEach((s, i) => {
    const o = i * 128;
    body.set(new BN(s.liquidity ?? 0).toArrayLike(Buffer, "le", 16), o); // unlocked
    body.set(new BN(s.locked ?? 0).toArrayLike(Buffer, "le", 16), o + 16); // permanent locked
    body.writeBigUInt64LE(BigInt(s.feeX ?? 0), o + 96);
    body.writeBigUInt64LE(BigInt(s.feeY ?? 0), o + 104);
    body.writeInt32LE(s.lo, o + 112);
    body.writeInt32LE(s.hi, o + 116);
  });
  return Buffer.concat([head, body]);
}

async function world({ tickSpacing = 10, tickCurrentId = -1234, extensions = 0 } = {}) {
  const conn = mockConn();
  const pool = seeded(1), owner = seeded(2), tokenX = seeded(3);
  conn.set(pool, acct(DLMM_PRO_PROGRAM_ID, await poolData({ tickSpacing, tickCurrentId, tokenXMint: tokenX, tokenYMint: NATIVE_MINT, extensions })));
  conn.set(tokenX, acct(TOKEN_PROGRAM_ID, mintData(6)));
  conn.set(NATIVE_MINT, acct(TOKEN_PROGRAM_ID, mintData(9)));
  return { conn, client: proClient(conn), pool, owner, tokenX, tickSpacing, tickCurrentId };
}

export async function withPosition(w, slots, { nftMint = seeded(4) } = {}) {
  w.conn.set(sdk.derivePosition(nftMint), acct(DLMM_PRO_PROGRAM_ID, await positionData({ pool: w.pool, nftMint, slots })));
  w.conn.set(sdk.findNftAccount(nftMint, w.owner), acct(TOKEN_2022_PROGRAM_ID, tokenAccountData(nftMint, w.owner, 1n)));
  return nftMint;
}
export { R, bell, seeded, mockConn, program, acct, world, positionData, tokenAccountData };
