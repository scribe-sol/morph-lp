// The graduation bot's folder for a PC: the bot in one file that runs with plain node, and its start file for Windows.
//   node scripts/gradbot-pack.mjs <folder>       run it again to update the bot; settings, key and state are never touched
import { buildSync } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchers } from "../site/keeper-pack.mjs";

const PROG = "morph-graduation-bot.mjs", NAME = "Morph Graduation Bot";
/** Morph Keeper's Windows start file (site/keeper-pack.mjs), but it starts the bot again when it stops by itself. */
export function startFile() {
  const swap = (s, a, b) => { if (!s.includes(a)) throw new Error("site/keeper-pack.mjs changed: look at scripts/gradbot-pack.mjs again"); return s.replaceAll(a, b); };
  let bat = new TextDecoder().decode(launchers("", PROG)[0].data).replaceAll("\r\n", "\n");
  bat = swap(bat, 'if not exist "settings.json" goto unzip\n', "");
  // 0: done, 2: needs something from you, 3: already running. Anything else, also a crash: again in 15 seconds
  bat = swap(bat, `node --no-deprecation ${PROG}\n`, `:run\nnode --no-deprecation ${PROG}\nif %errorlevel% equ 0 goto stopped\nif %errorlevel% equ 2 goto stopped\nif %errorlevel% equ 3 goto stopped\necho It stopped by itself. Starting again in 15 seconds.\nping -n 16 127.0.0.1 >nul\ngoto run\n:stopped\n`);
  return swap(bat, "Morph Keeper", NAME).replaceAll("\n", "\r\n");
}
export function pack(dir) {
  mkdirSync(dir, { recursive: true });
  buildSync({ entryPoints: ["keeper-src/gradbot.mjs"], bundle: true, platform: "node", format: "esm", target: "node20", outfile: join(dir, PROG), logLevel: "error",
    banner: { js: "import { createRequire as __cr } from 'module'; const require = __cr(import.meta.url);" } });
  writeFileSync(join(dir, `Start ${NAME}.bat`), startFile());
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) { console.error("which folder?"); process.exit(1); }
  pack(process.argv[2]); console.log(`${PROG} and "Start ${NAME}.bat" are in ${process.argv[2]}`);
}
