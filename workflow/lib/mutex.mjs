// A named mutex file in a state directory: created exclusively, removed by its holder, taken over when an interrupted
// process left it behind. The engine's records (engine/store.mjs) and the supervisor claim use it.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MUTEX_STALE_MS = 30_000;

// Runs fn while holding the mutex file `name` (created exclusively), or returns {ok: false, busy: true} while another
// holds it. A mutex older than MUTEX_STALE_MS was left by an interrupted process and is taken over. The file holds
// "<time> <pid> <random>", so a holder removes only its own mutex.
export function withMutex(dir, now, fn, name) {
  const m = path.join(dir, name);
  const mine = `${now} ${process.pid} ${crypto.randomBytes(4).toString("hex")}`;
  const read = () => {
    try {
      return fs.readFileSync(m, "utf8");
    } catch {
      return null;
    }
  };
  const take = (flag) => {
    try {
      fs.writeFileSync(m, mine, { flag });
      return true;
    } catch {
      return false;
    }
  };
  // When the holder took it: the time it wrote, else (created but not written yet) the file's mtime, so a mutex being
  // written is never mistaken for a stale one.
  const since = (held) => {
    const t = Number(held.split(" ")[0]);
    if (t) return t;
    try {
      return fs.statSync(m).mtimeMs;
    } catch {
      return now;
    }
  };
  if (!take("wx")) {
    const held = read();
    // Released between our create and our read: try once more. Fresh: busy. Stale: take it over.
    if (held === null ? !take("wx") : now - since(held) < MUTEX_STALE_MS || !take("w") || read() !== mine) return { ok: false, busy: true };
  }
  try {
    return fn();
  } finally {
    if (read() === mine) fs.rmSync(m, { force: true });
  }
}
