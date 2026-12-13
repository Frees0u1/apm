// The commit of the default branch the engine last fetched, recorded in the state directory (outside every checkout).
// The primary checkout reads the repository config from this commit, not from a ref: remote-tracking refs live in the
// git directory every linked worktree shares, so an implementer's `git fetch . HEAD:refs/remotes/origin/main` could
// move one and make its own branch the trusted config. The state directory is not writable from a worktree.
import { stateOf } from "../engine/state/index.mjs";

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
