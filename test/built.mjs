// Where a test puts a function it compiles, and how it loads it. (A plain "/tmp/..." is two different folders on Windows:
// esbuild writes under the project, import reads C:\tmp, so an old copy there was tested instead of today's code.)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** A new empty folder for this run, removed when it ends. */
export function outDir(name) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  process.on("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}
export const load = (file) => import(pathToFileURL(file).href);
