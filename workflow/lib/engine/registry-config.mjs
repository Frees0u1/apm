// What the broker needs to allow read-only `go` and `uv` registry queries when the branch did not change their
// configuration files (ctx.registryConfig, spec: permissions.md). Mirrors engine/npm-scripts.mjs: the default branch
// side comes from the commit the engine recorded in the state directory (readRepoBase, read with --no-replace-objects),
// and the worktree side is the file on disk. Read only when the command names `go` or `uv`; null when anything cannot
// be read or is not trusted, so the command keeps its previous decision.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { readRepoBase } from "../config/repo-base.mjs";

const GO_CMD = /\bgo\b/;
const UV_CMD = /\buv\b/;
const GO_BASE_FILE = /(?:^|\/)go\.(?:mod|work)$/;
const UV_BASE_FILE = /(?:^|\/)(?:uv\.toml|pyproject\.toml)$/;

const readOrNull = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return null;
  }
};

function filesUnchanged({ worktree, repo, sha, globs, baseRe, show }) {
  const listed = spawnSync("git", ["-C", worktree, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...globs], { encoding: "utf8" });
  const ignored = spawnSync("git", ["-C", worktree, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...globs], { encoding: "utf8" });
  const baseTree = spawnSync("git", ["--no-replace-objects", "-C", repo, "ls-tree", "-r", "-z", "--name-only", sha], { encoding: "utf8" });
  if (listed.status !== 0 || ignored.status !== 0 || baseTree.status !== 0) return false;
  const files = new Set([
    ...listed.stdout.split("\0"),
    ...ignored.stdout.split("\0"),
    ...baseTree.stdout.split("\0").filter((f) => baseRe.test(f)),
  ].filter(Boolean));
  for (const file of files) {
    if (readOrNull(path.join(worktree, file)) !== show(file)) return false;
  }
  return true;
}

export function registryConfigContext({ worktree, repo, defaultBranch, state, command }) {
  const needGo = GO_CMD.test(command ?? "");
  const needUv = UV_CMD.test(command ?? "");
  if (!worktree || !repo || !defaultBranch || !state || (!needGo && !needUv)) return null;
  const recorded = readRepoBase(state);
  if (!recorded || recorded.branch !== defaultBranch) return null;
  const known = spawnSync("git", ["--no-replace-objects", "-C", repo, "cat-file", "-e", `${recorded.sha}^{commit}`], { encoding: "utf8" });
  if (known.status !== 0) return null;
  const show = (file) => {
    const r = spawnSync("git", ["--no-replace-objects", "-C", repo, "show", `${recorded.sha}:${file}`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  };
  try {
    const goSame = needGo ? filesUnchanged({ worktree, repo, sha: recorded.sha, globs: [":(glob)**/go.mod", ":(glob)**/go.work"], baseRe: GO_BASE_FILE, show }) : null;
    const uvSame = needUv ? filesUnchanged({ worktree, repo, sha: recorded.sha, globs: [":(glob)**/uv.toml", ":(glob)**/pyproject.toml"], baseRe: UV_BASE_FILE, show }) : null;
    return { goSame, uvSame };
  } catch (e) {
    ignore("an unreadable registry config file: nothing is known to be unchanged", e);
    return null;
  }
}
