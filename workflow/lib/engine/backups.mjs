// The backup of the user's files that confinement replaces in a worktree that was there before a run:
// `<worktree>/.apm/tmp/backup/<run>/` (seed.mjs, confine.mjs). It is the only copy of those files.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { defaultGit } from "./worktrees.mjs";

const DAY_MS = 24 * 60 * 60_000;
export const backupDir = (cwd, run) => path.join(cwd, ".apm", "tmp", "backup", run);

// The files under `dir` as paths relative to it. Throws when a folder cannot be read.
function filesUnder(dir, rel = "") {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...filesUnder(dir, next));
    else out.push(next);
  }
  return out;
}

// Whether every backed-up file equals the worktree file of the same relative path. A missing file, a different one or
// one that cannot be read gives false: the backup is then the only copy.
export function backupIsRestored(cwd, run) {
  const dir = backupDir(cwd, run);
  try {
    return filesUnder(dir).every((rel) => fs.readFileSync(path.join(dir, rel)).equals(fs.readFileSync(path.join(cwd, rel))));
  } catch {
    return false;
  }
}

// Removes the backup of `run` when it is restored. Never throws.
export function removeRestoredBackup(cwd, run) {
  try {
    if (fs.existsSync(backupDir(cwd, run)) && backupIsRestored(cwd, run)) fs.rmSync(backupDir(cwd, run), { recursive: true, force: true });
  } catch (e) {
    ignore("a backup that cannot be removed stays until the retention removes it", e);
  }
}

// Removes the backup folders older than `keepDays` in every worktree of the repository at `root` (a reused worktree can
// be anywhere, so git names them). Returns how many folders it removed. Never throws.
export function expireBackups(root, keepDays, at) {
  let removed = 0;
  let listing = "";
  try {
    listing = defaultGit(root, "worktree", "list", "--porcelain");
  } catch (e) {
    ignore("without the worktree list no backup is expired", e);
    return 0;
  }
  for (const line of listing.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const base = path.join(line.slice("worktree ".length).trim(), ".apm", "tmp", "backup");
    let names = [];
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const dir = path.join(base, name);
        if (at - fs.statSync(dir).mtimeMs <= keepDays * DAY_MS) continue;
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch (e) {
        ignore("a backup that cannot be removed stays for the next day", e);
      }
    }
  }
  return removed;
}
