// Runtime state per repository, outside any checkout: ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/.
// Files: the engine's (engine/store.mjs: runs/, events/, signals/, decisions/, queue.json, snapshot.json,
// engine.json, usage.json, merges.json), supervisor-session.json, preflight.json, report.json, logs/. Config and runtime
// entries live in the config directory instead (workflow/spec/config.md).
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// owner/name from the origin remote (https or ssh), without a network call.
export function repoSlug(root) {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
    if (m) return `${m[1]}/${m[2]}`;
  } catch (e) {
    ignore("no origin remote: the repository is named after its folder", e);
  }
  return `local/${path.basename(root)}`;
}

// The directory's path, without creating it (for readers such as `apm-flow stats`).
export function statePath(root) {
  const base = process.env.XDG_STATE_HOME || path.join(process.env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "apm", repoSlug(root).replace("/", "-"));
}

export function stateDir(root) {
  const dir = statePath(root);
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  return dir;
}

export const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
};
// Atomic: a temp file of its own per writer, then rename, so concurrent writers never collide on the temp file.
export const writeJson = (file, value) => {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};
