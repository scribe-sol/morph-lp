// One keeper per folder: two running on the same folder would both move the same liquidity. keeper.lock holds the running
// copy's process id and a counter it moves every 5 seconds. A lock left by a crash or a reboot never blocks a start: its
// process is gone, or (the id was given to another program) its counter doesn't move while the new copy watches it.
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

const BEAT = 5000, WATCH = 60_000; // watched this long, so a copy busy with one long step isn't taken for dead
const read = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** → { lost() } once this copy holds the folder, or null when another copy is running in it. */
export async function takeLock(file, { say = () => {}, beatMs = BEAT, watchMs = WATCH } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const old = read(file);
  if (old && !(old.host === hostname() && (old.pid === process.pid || !alive(old.pid)))) {
    say("Checking whether another copy of the keeper is running in this folder (up to a minute)...");
    for (const t0 = Date.now(); Date.now() - t0 < watchMs;) {
      await sleep(Math.min(1000, beatMs));
      const now = read(file);
      if (now && (now.id !== old.id || now.n !== old.n)) return null;
    }
  }
  const id = randomUUID(); let n = 0, lost = false;
  const beat = () => { try { writeFileSync(file, JSON.stringify({ pid: process.pid, host: hostname(), id, n: ++n })); return true; } catch { return false; } };
  // a folder that can't be written to (read-only) can't be locked: run as before
  if (!beat()) return { lost: () => false };
  // two copies started at the same moment: the last one to write keeps it
  await sleep(Math.min(500, beatMs));
  const taken = () => { const c = read(file); return !!c && c.id !== id; };
  if (taken()) return null;
  setInterval(() => { if (lost || (lost = taken())) return; beat(); }, beatMs).unref();
  return { lost: () => (lost ||= taken()) }; // looks now: after a PC slept, the last beat can be long ago
}
