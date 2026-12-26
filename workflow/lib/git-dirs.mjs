// The git directories of a run in `cwd`. A small module of its own, so that permissions.mjs (the local profile) and
// agysettings.mjs (which imports permissions.mjs) both use it without a circular import.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { realPath } from "./paths.mjs";

// { gitdir, gitcommon } as real absolute paths. In a linked worktree gitdir is <primary>/.git/worktrees/<name> (index,
// HEAD, per-worktree state) and gitcommon is <primary>/.git (objects, refs). Both are "" outside a git checkout, and
// gitdir is "" in the primary checkout (see below): rules that use an empty value are left out.
export function gitDirs(cwd) {
  const none = { gitdir: "", gitcommon: "" };
  if (!fs.existsSync(cwd)) return none;
  try {
    // One call; relative answers (git before 2.31 has no --path-format) are resolved against cwd.
    const [dir, common] = execFileSync("git", ["rev-parse", "--git-dir", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
    const gitdir = realPath(path.resolve(cwd, dir));
    const gitcommon = realPath(path.resolve(cwd, common));
    // In the primary checkout both are <repo>/.git: granting {gitdir} would open config and hooks, so only the
    // {gitcommon} subpaths (objects, refs, logs, packed-refs) apply there, and git's per-checkout files need a local rule.
    return { gitdir: gitdir === gitcommon ? "" : gitdir, gitcommon };
  } catch {
    return none;
  }
}
