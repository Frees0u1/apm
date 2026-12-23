// The commit of the default branch the engine last fetched, recorded in the state directory (outside every checkout).
// The primary checkout reads the repository config from this commit, not from a ref: remote-tracking refs live in the
// git directory every linked worktree shares, so an implementer's `git fetch . HEAD:refs/remotes/origin/main` could
// move one and make its own branch the trusted config. The state directory is not writable from a worktree.
import { execFileSync } from "node:child_process";
import { firstLine, shortSha } from "../../../shared/helpers.mjs";
import { stateOf } from "../engine/state/index.mjs";
import { makeGh } from "../github.mjs";
import { repoSlug, stateDir } from "../state.mjs";

const SHA = /^[0-9a-f]{40}$/;

// { branch, sha } or null (nothing recorded, or an unreadable or malformed file). Takes the state directory or a state.
export function readRepoBase(dirOrState) {
  try {
    const v = stateOf(dirOrState).doc("repo-base").get(null);
    return typeof v?.branch === "string" && SHA.test(v?.sha) ? { branch: v.branch, sha: v.sha } : null;
  } catch {
    return null;
  }
}

export function writeRepoBase(dirOrState, { branch, sha }) {
  stateOf(dirOrState).doc("repo-base").set({ branch, sha, at: new Date().toISOString() });
}

// Record the current default-branch commit of `origin`, for the maintainer commands that run after a rename
// (migrate --apply, resume). Only the commit this fetch brings is recorded, never a remote-tracking ref (see above).
// `gh` names the default branch (default: the repository's own client; none without a GitHub origin, so "main").
// Never throws: { branch, sha } or { error }, and the previous record stays on an error.
export function refreshRepoBase(root, dirOrState = stateDir(root), { gh = repoSlug(root).startsWith("local/") ? null : makeGh(root) } = {}) {
  try {
    const branch = gh?.defaultBranch?.() || "main";
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    // The commit is named by `ls-remote` for the fully qualified branch (a tag of the same name cannot win), then fetched
    // by that id and read back by it: FETCH_HEAD is shared with the engine's own fetches in this checkout, so it is not read.
    const sha = git("ls-remote", "--exit-code", "origin", `refs/heads/${branch}`).split(/\s/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`origin has no branch ${branch}`);
    git("fetch", "--quiet", "origin", sha);
    git("rev-parse", "--verify", "--quiet", `${sha}^{commit}`);
    writeRepoBase(dirOrState, { branch, sha });
    return { branch, sha };
  } catch (e) {
    return { error: firstLine(e?.stderr || e?.message || e) };
  }
}

export const describeRefresh = (r) => (r.error ? `warning: the default branch could not be recorded (${r.error}); the engine keeps the previous record` : `recorded origin/${r.branch}@${shortSha(r.sha, 12)} as the base of the repository config`);
