// The commit of the default branch the engine last fetched, recorded in the state directory (outside every checkout).
// The primary checkout reads the repository config from this commit, not from a ref: remote-tracking refs live in the
// git directory every linked worktree shares, so an implementer's `git fetch . HEAD:refs/remotes/origin/main` could
// move one and make its own branch the trusted config. The state directory is not writable from a worktree.
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./store.mjs";

export const REPO_BASE_FILE = "repo-base.json";
const SHA = /^[0-9a-f]{40}$/;

// { branch, sha } or null (nothing recorded, or an unreadable or malformed file).
export function readRepoBase(stateDir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(stateDir, REPO_BASE_FILE), "utf8"));
    return typeof v?.branch === "string" && SHA.test(v?.sha) ? { branch: v.branch, sha: v.sha } : null;
  } catch {
    return null;
  }
}

export function writeRepoBase(stateDir, { branch, sha }) {
  atomicWrite(path.join(stateDir, REPO_BASE_FILE), `${JSON.stringify({ branch, sha, at: new Date().toISOString() })}\n`);
}
