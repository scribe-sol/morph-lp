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
  return Buffer.from(getSignedTransactionFromActivity(act), "hex");
}
