// Turnkey for hosted keepers: Morph Guardian's API key, making a user's keeper wallet, and signing with it.
//
// Guardian's Turnkey API key is a P-256 key pair made ON the guardian server ("node morph-guardian.mjs turnkey-key").
// Only its public half is ever shown: it goes into the Turnkey dashboard as an API key of Morph's organization.
// The same key is Guardian's (non-root) user inside every keeper wallet's sub-organization.
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { p256 } from "@noble/curves/p256";
import bs58 from "bs58";
import { client, run, hex, loadTurnkeyKey, signTx } from "./tk-sign.mjs";
import { keeperPolicy, P } from "./policy.mjs";
import dlmmPkg from "../netlify/lib/dlmm-sdk.cjs";

export { loadTurnkeyKey, signTx };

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
export async function createKeeperWallet({ key, orgId, owner, pool, mintX, mintY }) {
  const c = client(key);
  const ownerHex = hex(bs58.decode(owner));
  const sub = await run(c, "createSubOrganization", "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7", orgId, {
    subOrganizationName: `Morph keeper ${owner.slice(0, 4)}…${owner.slice(-4)} ${pool.slice(0, 4)}`,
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
  const [ownerUserId, daUserId] = r.rootUserIds || [];
  if (!subOrgId || !keeper || !ownerUserId || !daUserId) throw new Error("Turnkey didn't return the new keeper wallet");
  const IDL = (dlmmPkg.default ?? dlmmPkg).IDL ?? dlmmPkg.IDL;
  await run(c, "createSmartContractInterface", "ACTIVITY_TYPE_CREATE_SMART_CONTRACT_INTERFACE", subOrgId, {
    smartContractAddress: P.DLMM, smartContractInterface: JSON.stringify(IDL), type: "SMART_CONTRACT_INTERFACE_TYPE_SOLANA", label: "Meteora DLMM", notes: "Lets the keeper policy read Meteora instruction names.",
  });
  const pol = await run(c, "createPolicy", "ACTIVITY_TYPE_CREATE_POLICY_V3", subOrgId, keeperPolicy({ keeper, owner, pool, mintX, mintY }, daUserId));
  await run(c, "updateRootQuorum", "ACTIVITY_TYPE_UPDATE_ROOT_QUORUM", subOrgId, { threshold: 1, userIds: [ownerUserId] });
  return { subOrgId, keeper, ownerUserId, daUserId, policyId: pol.result?.createPolicyResult?.policyId || null };
}

/** Read back a keeper wallet's root quorum and policies (to check the lock-down took). */
export async function readKeeperWallet({ key, subOrgId }) {
  const c = client(key);
  const org = await c.getOrganization({ organizationId: subOrgId });
  const pols = await c.getPolicies({ organizationId: subOrgId });
  return { rootQuorum: org.organizationData?.rootQuorum, policies: pols.policies };
}
