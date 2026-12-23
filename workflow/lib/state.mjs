// Runtime state per repository, outside any checkout: ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/.
// Files: the engine's (engine/store.mjs: runs/, events/, signals/, decisions/, queue.json, snapshot.json,
// engine.json, usage.json, merges.json), supervisor-session.json, preflight.json, report.json, logs/. Config and runtime
// entries live in the config directory instead (workflow/spec/config.md).
import { ignore } from "../../shared/ignore.mjs";
import { originUrl } from "./git-facts.mjs";
import { stateDirOf } from "../../server/apm-paths.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// owner/name from the origin remote (https or ssh), without a network call. The remote is asked once for each checkout
// and again when its git config file changes (git-facts.mjs).
export function originSlug(url) {
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url ?? "");
  return m ? `${m[1]}/${m[2]}` : null;
}

export function repoSlug(root) {
  try {
    const slug = originSlug(originUrl(root));
    if (slug) return slug;
  } catch (e) {
    ignore("no origin remote: the repository is named after its folder", e);
  }
  return `local/${path.basename(root)}`;
}

// The directory's path, without creating it (for readers such as `apm-flow stats`).
export function statePath(root) {
  return stateDirOf(repoSlug(root));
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
