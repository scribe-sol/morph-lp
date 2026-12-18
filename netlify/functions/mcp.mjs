// POST /api/mcp (also /mcp) → the Morph MCP server (Roadmap phase 9): AI agents can read Discover, genomes and Truth
// Cards, and hand you unsigned transactions. It never takes keys, never signs, never sends.
// MCP's Streamable HTTP transport, stateless: each POST is a JSON-RPC message (or a small batch) answered with JSON.
// GET answers 405 with a short description (no server-sent event stream). Every tool reads this site's own public API
// (this site's own origin only; see siteBase in netlify/lib/mcp.mjs).
import { handleHttp, makeLimiter } from "../lib/mcp.mjs";

// best effort, per warm instance: 60 reads and 10 transaction builds a minute per client
const limiter = makeLimiter({ readPerMin: 60, buildPerMin: 10 });

export default (req, context) => handleHttp(req, { limiter, siteName: context?.site?.name || process.env.SITE_NAME || "", siteUrl: context?.site?.url || "" });

export const config = { path: ["/api/mcp", "/mcp"] };
