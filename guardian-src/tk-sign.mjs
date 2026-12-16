// Signing with a hosted keeper wallet in Turnkey (used by the keeper program itself, so kept small).
import { readFileSync } from "node:fs";
import { TurnkeyClient, createActivityPoller, getSignedTransactionFromActivity } from "@turnkey/http";
import { ApiKeyStamper } from "@turnkey/api-key-stamper";

const BASE = process.env.TURNKEY_API_BASE || "https://api.turnkey.com"; // override only for local tests
export const hex = (b) => Buffer.from(b).toString("hex");

export function loadTurnkeyKey(file) {
  const k = JSON.parse(readFileSync(file, "utf8"));
  if (!/^[0-9a-f]{66}$/.test(k.publicKey) || !/^[0-9a-f]{64}$/.test(k.privateKey)) throw new Error("turnkey-key.json is not a Turnkey API key");
  return k;
}

export function client(key) {
  return new TurnkeyClient({ baseUrl: BASE }, new ApiKeyStamper({ apiPublicKey: key.publicKey, apiPrivateKey: key.privateKey }));
}

// Run one activity and wait for it to finish (Turnkey answers some activities asynchronously). A refusal throws.
export async function run(c, method, type, organizationId, parameters) {
  const poll = createActivityPoller({ client: c, requestFn: c[method].bind(c) });
  const act = await poll({ type, timestampMs: String(Date.now()), organizationId, parameters });
  if (act.status !== "ACTIVITY_STATUS_COMPLETED") throw new Error(`${type}: ${act.status}${act.failure?.message ? ` (${act.failure.message})` : ""}`);
  return act;
}

/** Sign a serialized Solana transaction (Uint8Array) with the keeper wallet. Turnkey refuses anything the policy doesn't allow. */
export async function signTx({ key, subOrgId, keeper, tx }) {
  const act = await run(client(key), "signTransaction", "ACTIVITY_TYPE_SIGN_TRANSACTION_V2", subOrgId, { signWith: keeper, unsignedTransaction: hex(tx), type: "TRANSACTION_TYPE_SOLANA" });
  // The helper returns "0x…"; Buffer.from stops at the first non-hex character, so strip the prefix or we get 0 bytes.
  const signed = Buffer.from(String(getSignedTransactionFromActivity(act)).replace(/^0x/i, ""), "hex");
  if (signed.length < 100) {
    // Turnkey DID sign (the activity completed); we just can't use the bytes. Never let this read as a refusal.
    const e = new Error(`Turnkey signed it but returned an unusable signed transaction (${signed.length} bytes)`);
    e.turnkeySigned = true; throw e;
  }
  return signed;
}

/**
 * True only when an error from signTx means Turnkey refused to sign. A completed signature, a network or timeout
 * problem, a rate limit, a bad API key, a Turnkey outage or an activity waiting for approval is NOT a refusal, so
 * safety checks that expect a refusal fail closed instead of passing when Turnkey can't be reached.
 */
export function refusedByTurnkey(e) {
  if (!e || e.turnkeySigned) return false;
  const name = String(e.name || ""), msg = String(e.message || e);
  if (e instanceof TypeError || /^(AbortError|TimeoutError|TurnkeyActivityConsensusNeededError|InvalidArgumentError)$/.test(name)) return false;
  if (/fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket|network|timed? ?out/i.test(msg)) return false;
  if (/^\d{3} /.test(msg)) return false; // HTTP error with no Turnkey body (outage, proxy)
  if (name === "TurnkeyRequestError" && [8, 13, 14, 16].includes(Number(e.code))) return false; // rate limit, internal, unavailable, bad key
  const st = String(e.activityStatus || (msg.match(/ACTIVITY_STATUS_[A-Z_]+/) || [""])[0]);
  if (/CONSENSUS_NEEDED|AUTHENTICATORS_NEEDED|PENDING|CREATED/.test(st)) return false;
  return true;
}
