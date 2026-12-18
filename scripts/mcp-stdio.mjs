#!/usr/bin/env node
// The Morph MCP server over stdio, for local MCP clients that don't speak HTTP. Same tools as
// https://morphliquidity.fun/mcp (netlify/lib/mcp.mjs); every tool reads the live site's public API.
// Never takes keys, never signs, never sends.
//   node scripts/mcp-stdio.mjs            (MORPH_URL=https://... to point at another deploy)
// One JSON-RPC message per line on stdin; one answer per line on stdout. Logs go to stderr.
import { createInterface } from "node:readline";
import { handleMessage, SITE } from "../netlify/lib/mcp.mjs";

const base = (process.env.MORPH_URL || SITE).replace(/\/+$/, "");
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let pending = 0, closed = false;
const done = () => { if (closed && pending === 0) process.exit(0); };

rl.on("line", async (line) => {
  if (!line.trim()) return;
  pending++;
  try {
    let msg;
    try { msg = JSON.parse(line); } catch { out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    const ctx = { base, fetchFn: fetch, now: () => Date.now(), deadline: Date.now() + 20_000, limit: null };
    const msgs = Array.isArray(msg) ? msg : [msg];
    const res = (await Promise.all(msgs.map((m) => handleMessage(m, ctx)))).filter(Boolean);
    if (res.length) out(Array.isArray(msg) ? res : res[0]);
  } catch (e) {
    process.stderr.write(`morph-mcp: ${e?.message || e}\n`);
  } finally { pending--; done(); }
});
rl.on("close", () => { closed = true; done(); });
process.stderr.write(`morph-mcp: stdio server reading ${base}\n`);
