// Bundled CommonJS code (the Meteora SDK) uses require(), __filename and __dirname.
// ESM bundles have none of these, so provide them before anything else loads.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
if (typeof globalThis.require === "undefined") globalThis.require = createRequire(import.meta.url);
if (typeof globalThis.__filename === "undefined") globalThis.__filename = fileURLToPath(import.meta.url);
if (typeof globalThis.__dirname === "undefined") globalThis.__dirname = dirname(globalThis.__filename);
