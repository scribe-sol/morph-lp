// Which coins hosted keepers can run: classic SPL coins, and Token-2022 coins whose only extensions are metadata
// (what pump.fun coins use). Anything that can take a fee, run code or move tokens on a transfer is refused
// (transfer fees, transfer hooks, permanent delegates, confidential or non-transferable tokens, frozen accounts by default).
import { ExtensionType, getExtensionTypes } from "@solana/spl-token";

export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const SAFE_EXTENSIONS = [ExtensionType.MetadataPointer, ExtensionType.TokenMetadata];

/** null if hosted keepers can run this coin, otherwise the reason they can't. tlvData: the mint's extension data. */
export function coinRefusal(programId, tlvData) {
  if (programId === TOKEN) return null;
  if (programId !== TOKEN22) return "This coin isn't an SPL token.";
  let types;
  try { types = getExtensionTypes(Buffer.from(tlvData || [])); } catch { return "Couldn't read this Token-2022 coin's extensions."; }
  const bad = types.filter((t) => !SAFE_EXTENSIONS.includes(t));
  return bad.length ? `This Token-2022 coin has extensions hosted keepers don't run (${bad.map((t) => ExtensionType[t] ?? t).join(", ")}).` : null;
}
