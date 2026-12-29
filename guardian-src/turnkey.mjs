// Turnkey for hosted keepers: Morph Guardian's API key, making a user's keeper wallet, and signing with it.
//
// Guardian's Turnkey API key is a P-256 key pair made ON the guardian server ("node morph-guardian.mjs turnkey-key").
// Only its public half is ever shown: it goes into the Turnkey dashboard as an API key of Morph's organization.
// The same key is Guardian's (non-root) user inside every keeper wallet's sub-organization.
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { p256 } from "@noble/curves/p256";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { client, run, hex, loadTurnkeyKey, signTx, refusedByTurnkey } from "./tk-sign.mjs";
import { keeperPolicy, P, DLMM_PRO } from "./policy.mjs";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";
import proPkg from "../netlify/lib/dlmmpro-sdk.cjs";

// DLMM Pro's program interface (only registered in a keeper wallet made with dlmmPro: true)
const proIdl = () => (proPkg.default && proPkg.DlmmProClient === undefined ? proPkg.default : proPkg).DlmmProIDL;
// which DLMM Pro interface a keeper wallet registered (saved with it): Turnkey reads instructions with that IDL forever,
// so a wallet made with SDK 0.1.4's interface (the program's old layout) can't sign the new layout and gets no DLMM Pro
export const proIdlTag = () => idlHash(JSON.stringify(proIdl())).slice(0, 16);

export { loadTurnkeyKey, signTx, refusedByTurnkey };

export function tkKeyFile(dir) { return join(dir, "turnkey-key.json"); }

/** Make Guardian's Turnkey API key on this server (once). Returns the public key to paste into Turnkey. */
export function initTurnkeyKey(dir) {
  const f = tkKeyFile(dir);
  if (!existsSync(f)) {
    let priv; do { priv = randomBytes(32); } while (!p256.utils.isValidPrivateKey(priv));
    const pub = p256.getPublicKey(priv, true);
    writeFileSync(f, JSON.stringify({ publicKey: hex(pub), privateKey: hex(priv) }), { mode: 0o600 });
    try { chmodSync(f, 0o600); } catch {}
  }
  return JSON.parse(readFileSync(f, "utf8")).publicKey;
}

/**
 * Make a keeper wallet for one user and lock it down. Steps (all as Guardian):
 *  1. a sub-organization whose root users are the owner (their Phantom key, ed25519) and Guardian, with one Solana wallet;
 *  2. Meteora's program interface (so the policy can read instruction names) and the keeper policy;
 *  3. the root quorum set to the owner alone: from then on Guardian can do only what the policy allows.
 * Returns what Guardian needs to remember. The owner can check all of it on Turnkey with their own wallet.
 */
export async function createKeeperWallet({ key, orgId, owner, pool, mintX, mintY, coinProgram, limitOrders = false, dlmmPro = false, proPool = null, routerPools = null, basket = null, onSubOrg }) {
  const c = client(key);
  const ownerHex = hex(bs58.decode(owner));
  const sub = await run(c, "createSubOrganization", "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7", orgId, {
    subOrganizationName: `Morph keeper ${owner.slice(0, 4)}-${owner.slice(-4)} ${basket ? "One" : pool.slice(0, 4)}`,
    rootUsers: [
      { userName: `Owner ${owner}`, apiKeys: [{ apiKeyName: "Owner's Solana wallet", publicKey: ownerHex, curveType: "API_KEY_CURVE_ED25519" }], authenticators: [], oauthProviders: [] },
      { userName: "Morph Guardian", apiKeys: [{ apiKeyName: "Morph Guardian", publicKey: key.publicKey, curveType: "API_KEY_CURVE_P256" }], authenticators: [], oauthProviders: [] },
    ],
    rootQuorumThreshold: 1,
    wallet: { walletName: "Morph keeper", accounts: [{ curve: "CURVE_ED25519", pathFormat: "PATH_FORMAT_BIP32", path: "m/44'/501'/0'/0'", addressFormat: "ADDRESS_FORMAT_SOLANA" }] },
    disableEmailRecovery: true, disableEmailAuth: true, disableSmsAuth: true, disableOtpEmailAuth: true,
  });
  const r = sub.result.createSubOrganizationResultV7 || sub.result.createSubOrganizationResultV8 || sub.result.createSubOrganizationResult || {};
  const subOrgId = r.subOrganizationId, keeper = r.wallet?.addresses?.[0];
  if (!subOrgId || !keeper) throw new Error("Turnkey didn't return the new keeper wallet");
  try { onSubOrg?.(subOrgId, keeper); } catch {}
  try { return await lockDown({ c, key, subOrgId, keeper, owner, ownerHex, pool, mintX, mintY, coinProgram, limitOrders, dlmmPro, proPool, routerPools, basket }); }
  catch (e) { e.subOrgId = subOrgId; e.keeper = keeper; throw e; }
}

async function lockDown({ c, key, subOrgId, keeper, owner, ownerHex, pool, mintX, mintY, coinProgram, limitOrders = false, dlmmPro = false, proPool = null, routerPools = null, basket = null }) {
  // Who is who: matched by each user's own key, never by the order Turnkey lists them in.
  const { ownerUserId, daUserId } = await mapUsers(c, subOrgId, ownerHex, key.publicKey);
  const IDL = (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL;
  await run(c, "createSmartContractInterface", "ACTIVITY_TYPE_CREATE_SMART_CONTRACT_INTERFACE", subOrgId, {
    smartContractAddress: P.DLMM, smartContractInterface: JSON.stringify(IDL), type: "SMART_CONTRACT_INTERFACE_TYPE_SOLANA", label: "Meteora DLMM", notes: "Lets the keeper policy read Meteora instruction names.",
  });
  // DLMM Pro (beta): its program interface too, so the policy can read DLMM Pro instruction names
  if (dlmmPro === true) await run(c, "createSmartContractInterface", "ACTIVITY_TYPE_CREATE_SMART_CONTRACT_INTERFACE", subOrgId, {
    smartContractAddress: DLMM_PRO, smartContractInterface: JSON.stringify(proIdl()), type: "SMART_CONTRACT_INTERFACE_TYPE_SOLANA", label: "Meteora DLMM Pro", notes: "Lets the keeper policy read Meteora DLMM Pro instruction names.",
  });
  // limitOrders (the Sniper, beta) / dlmmPro (DLMM Pro, beta): only when asked for; otherwise exactly the policy every
  // keeper wallet always had
  const pol = await run(c, "createPolicy", "ACTIVITY_TYPE_CREATE_POLICY_V3", subOrgId, keeperPolicy({ keeper, owner, pool, mintX, mintY, coinProgram, limitOrders, dlmmPro, proPool, routerPools, basket }, daUserId));
  await run(c, "updateRootQuorum", "ACTIVITY_TYPE_UPDATE_ROOT_QUORUM", subOrgId, { threshold: 1, userIds: [ownerUserId] });
  const out = { subOrgId, keeper, ownerUserId, daUserId, policyId: pol.result?.createPolicyResult?.policyId || null, ...(dlmmPro === true ? { proIdl: proIdlTag() } : {}) };
  // Read everything back from Turnkey and refuse to use the wallet unless it is exactly what was asked for.
  await verifyKeeperWallet({ key, ...out, owner, pool, mintX, mintY, coinProgram, limitOrders, dlmmPro, proPool, routerPools, basket });
  // and a behaviour check whatever Turnkey does to the policy text: a 1-lamport theft must be refused
  await canary({ key, subOrgId, keeper });
  return out;
}

/** Ask Turnkey to sign a tiny transfer to a random wallet; throws unless it is refused. Nothing is ever sent. */
export async function canary({ key, subOrgId, keeper }) {
  const t = new Transaction().add(SystemProgram.transfer({ fromPubkey: new PublicKey(keeper), toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  t.recentBlockhash = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi"; t.feePayer = new PublicKey(keeper);
  let signed = false, why = null;
  try { await signTx({ key, subOrgId, keeper, tx: t.serialize({ requireAllSignatures: false, verifySignatures: false }) }); signed = true; }
  catch (e) { if (!refusedByTurnkey(e)) { signed = !!e?.turnkeySigned; why = e; } }
  if (signed) throw new Error("keeper wallet check failed: Turnkey signed a transfer to a stranger");
  // couldn't tell (Turnkey unreachable, rate limited, ...): fail closed rather than trust an unchecked wallet
  if (why) throw new Error(`keeper wallet check couldn't run: ${String(why.message || why).slice(0, 160)}`);
  return true;
}

const low = (x) => String(x || "").toLowerCase();
// the program interface compared by content (keys sorted), not by how Turnkey happens to format the JSON
const canon = (v) => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
export const idlHash = (s) => { try { return createHash("sha256").update(JSON.stringify(canon(JSON.parse(s)))).digest("hex"); } catch { return "bad"; } };
const keysOf = (u) => (u.apiKeys || []).map((k) => low(k.credential?.publicKey));

/** Find the owner's and Guardian's user ids in a sub-organization by their API keys. */
export async function mapUsers(c, subOrgId, ownerHex, guardianHex) {
  const { users = [] } = await c.getUsers({ organizationId: subOrgId });
  const owner = users.filter((u) => keysOf(u).includes(low(ownerHex)));
  const da = users.filter((u) => keysOf(u).includes(low(guardianHex)));
  if (users.length !== 2 || owner.length !== 1 || da.length !== 1 || owner[0].userId === da[0].userId)
    throw new Error("keeper wallet users aren't exactly the owner and Morph Guardian");
  return { ownerUserId: owner[0].userId, daUserId: da[0].userId };
}

/** Problems with a keeper wallet compared with what it should be (empty list = all good). */
export function checkKeeperWallet(got, want) {
  const bad = [];
  const q = got.rootQuorum || {};
  if (Number(q.threshold) !== 1 || (q.userIds || []).length !== 1 || q.userIds[0] !== want.ownerUserId) bad.push("root quorum isn't the owner alone");
  const users = got.users || [];
  if (users.length !== 2) bad.push("wallet has other users");
  const ownerU = users.find((u) => u.userId === want.ownerUserId), daU = users.find((u) => u.userId === want.daUserId);
  if (!ownerU || keysOf(ownerU).length !== 1 || keysOf(ownerU)[0] !== low(want.ownerHex) || (ownerU.authenticators || []).length || (ownerU.oauthProviders || []).length) bad.push("owner user has the wrong sign-in");
  if (!daU || keysOf(daU).length !== 1 || keysOf(daU)[0] !== low(want.guardianHex) || (daU.authenticators || []).length || (daU.oauthProviders || []).length) bad.push("Guardian user has the wrong sign-in");
  const pols = got.policies || [];
  if (pols.length !== 1) bad.push("wallet has other policies");
  else {
    const p = pols[0];
    const sq = (x) => String(x || "").replace(/\s+/g, "");
    if (want.policyId && p.policyId && p.policyId !== want.policyId) bad.push("keeper policy was replaced");
    if (p.effect !== want.policy.effect || sq(p.condition) !== sq(want.policy.condition) || sq(p.consensus) !== sq(want.policy.consensus)) bad.push("keeper policy was changed");
  }
  const wallets = got.wallets || [];
  if (wallets.length !== 1) bad.push("sub-organization has other wallets");
  const accts = got.accounts || [];
  if (accts.length !== 1 || accts[0].address !== want.keeper || accts[0].addressFormat !== "ADDRESS_FORMAT_SOLANA") bad.push("keeper wallet address doesn't match");
  const ifs = got.interfaces || [];
  if (!want.pro) {
    if (ifs.length !== 1 || ifs[0].smartContractAddress !== want.dlmm || idlHash(ifs[0].smartContractInterface) !== idlHash(want.idl)) bad.push("Meteora program interface doesn't match");
  } else {
    // a DLMM Pro wallet: exactly the two interfaces, DLMM and DLMM Pro, each with its own pinned IDL
    const one = (addr, idl) => ifs.filter((f) => f.smartContractAddress === addr && idlHash(f.smartContractInterface) === idlHash(idl)).length === 1;
    if (ifs.length !== 2 || !one(want.dlmm, want.idl) || !one(want.pro.address, want.pro.idl)) bad.push("Meteora program interfaces don't match");
  }
  if ((got.privateKeys || []).length) bad.push("sub-organization has loose private keys");
  return bad;
}

async function fetchKeeperWallet(c, subOrgId) {
  const org = await c.getOrganization({ organizationId: subOrgId });
  const { users = [] } = await c.getUsers({ organizationId: subOrgId });
  const { policies = [] } = await c.getPolicies({ organizationId: subOrgId });
  const { wallets = [] } = await c.getWallets({ organizationId: subOrgId });
  const accounts = [];
  for (const w of wallets) accounts.push(...((await c.getWalletAccounts({ organizationId: subOrgId, walletId: w.walletId })).accounts || []));
  const ifs = await c.getSmartContractInterfaces({ organizationId: subOrgId }).catch(() => ({}));
  const pk = await c.getPrivateKeys({ organizationId: subOrgId }).catch(() => ({}));
  return { rootQuorum: org.organizationData?.rootQuorum, users, policies, wallets, accounts, interfaces: ifs.smartContractInterfaces || [], privateKeys: pk.privateKeys || [] };
}

/** Read a keeper wallet back from Turnkey and throw if anything about it is off. */
export async function verifyKeeperWallet({ key, subOrgId, keeper, ownerUserId, daUserId, policyId, owner, pool, mintX, mintY, coinProgram, limitOrders = false, dlmmPro = false, proPool = null, routerPools = null, basket = null }) {
  const c = client(key);
  const IDL = (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL;
  const got = await fetchKeeperWallet(c, subOrgId);
  const bad = checkKeeperWallet(got, {
    ownerUserId, daUserId, policyId, keeper, ownerHex: hex(bs58.decode(owner)), guardianHex: key.publicKey,
    policy: keeperPolicy({ keeper, owner, pool, mintX, mintY, coinProgram, limitOrders, dlmmPro, proPool, routerPools, basket }, daUserId), dlmm: P.DLMM, idl: JSON.stringify(IDL),
    ...(dlmmPro === true ? { pro: { address: DLMM_PRO, idl: JSON.stringify(proIdl()) } } : {}),
  });
  if (bad.length) throw new Error("keeper wallet check failed: " + bad.join("; "));
  return true;
}

/** Read back a keeper wallet's root quorum and policies (to check the lock-down took). */
export async function readKeeperWallet({ key, subOrgId }) {
  const c = client(key);
  const org = await c.getOrganization({ organizationId: subOrgId });
  const pols = await c.getPolicies({ organizationId: subOrgId });
  return { rootQuorum: org.organizationData?.rootQuorum, policies: pols.policies };
}
