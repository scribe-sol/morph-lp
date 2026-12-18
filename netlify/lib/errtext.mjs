// Error text that is safe to show to anyone: an outside service's error can quote its URL, and RPC URLs often carry an
// API key in the path or the query. Every URL is replaced with a plain phrase (a Helius URL with "the RPC"), and any
// key=, token= or secret= style parameter left over is cut. Used by handle() in dlmm.mjs and by the MCP server.
const KEYISH = /\b(api[-_]?key|apikey|access[-_]?token|token|secret|key|auth|password|sig|signature)=[^&\s"'<>]+/gi;
const URLISH = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;

export function cleanErrorText(s, max = 300) {
  return String(s ?? "")
    .replace(KEYISH, "$1=…")
    .replace(URLISH, (u) => (/helius/i.test(u) ? "the RPC" : "an outside service"))
    .slice(0, max);
}
