// What the broker needs to allow `npm run <script>` the branch did not change (ctx.npmScripts, spec: permissions.md 1a).
// The default branch side comes from the commit the engine recorded in the state directory (readRepoBase: outside every
// checkout, so an agent cannot move it as it could a remote-tracking ref or a replace ref), read with
// `--no-replace-objects`. The worktree side is the file on disk. Read only when the command runs an npm script; null when
// anything cannot be read or is not trusted, so the command keeps the decision it had.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { readRepoBase } from "../config/repo-base.mjs";

const scriptsOf = (text) => {
  const s = JSON.parse(text)?.scripts;
  if (!s || typeof s !== "object" || Array.isArray(s)) return {};
  return Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === "string"));
};
const readOrNull = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    ignore("a missing file has no content to compare", e);
    return null;
  }
};

export function npmScriptsContext({ worktree, repo, defaultBranch, state, command }) {
  if (!worktree || !repo || !defaultBranch || !state || !/\bnpm (?:run|view|pack)\b/.test(command ?? "")) return null;
  const recorded = readRepoBase(state);
  if (!recorded || recorded.branch !== defaultBranch) return null;
  const show = (file) => {
    const r = spawnSync("git", ["--no-replace-objects", "-C", repo, "show", `${recorded.sha}:${file}`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  };
  try {
    const base = show("package.json");
    if (base === null) return null;
    // npm uses the nearest package.json and .npmrc of the directory it runs in, and a `cd` of an earlier call may have
    // moved it below the root: any other one the tree has (tracked or not ignored) must equal the default branch's.
    const listed = spawnSync("git", ["-C", worktree, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/package.json", ":(glob)**/.npmrc"], { encoding: "utf8" });
    if (listed.status !== 0) return null;
    for (const file of listed.stdout.split("\0").filter((f) => f && f !== "package.json" && f !== ".npmrc")) {
      if (readOrNull(path.join(worktree, file)) !== show(file)) return null;
    }
    return { tree: scriptsOf(fs.readFileSync(path.join(worktree, "package.json"), "utf8")), base: scriptsOf(base), npmrcSame: readOrNull(path.join(worktree, ".npmrc")) === show(".npmrc") };
  } catch (e) {
    ignore("an unreadable or invalid package.json: no npm script is known to be unchanged", e);
    return null;
  }
}
