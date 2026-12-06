// Runtime state per repository, outside any checkout: ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<repo>/.
// Files: dispatch.json, quota.json, report.json, handled.txt, deferred.txt, agents.md, deployments.jsonl, overseer.json, watch.json,
// runs.jsonl (usage of dispatched runs whose CLI keeps no readable transcript), acks/, holds/, PAUSED, PAUSED_DISPATCH, merge-lock.json, logs/,
// previous/ (a former overseer's records).
import { execFileSync } from "node:child_process";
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
  } catch {}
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

// handled.txt / deferred.txt: one issue number per line, `# reason` comments allowed.
export const numbersIn = (file) => {
  try {
    return new Set(fs.readFileSync(file, "utf8").split("\n").map((l) => Number(l.replace(/#.*/, "").trim())).filter(Boolean));
  } catch {
    return new Set();
  }
};

export const appendLog = (dir, name, line) => {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  fs.appendFileSync(path.join(dir, "logs", `${name}.log`), text);
  return text;
};
