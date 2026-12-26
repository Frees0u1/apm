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
// Only a missing file counts as "no content"; any other error (unreadable file) throws, so the caller returns null.
const readOrNull = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    return null;
  }
};
// Valid scripts of a package.json text, or null when it is absent or not JSON: no npm script is then known.
const scriptsOrNull = (text) => {
  if (text === null) return null;
  try {
    return scriptsOf(text);
  } catch (e) {
    ignore("an invalid package.json: no npm script is known to be unchanged", e);
    return null;
  }
};
// `npm run`, `npm view`, `npm pack` and the help or version forms (`npm help x`, `npm -h`, `npm x --help`) read the .npmrc fact.
const NPM_FORM = /\bnpm (?:(?:run|view|pack|help|--help|-h|--version|-v)\b|\S+ (?:--help|-h)\b)/;

export function npmScriptsContext({ worktree, repo, defaultBranch, state, command }) {
  if (!worktree || !repo || !defaultBranch || !state || !NPM_FORM.test(command ?? "")) return null;
  const recorded = readRepoBase(state);
  if (!recorded || recorded.branch !== defaultBranch) return null;
  // An unknown commit would make every `show` fail like a missing file: refuse it before comparing.
  const known = spawnSync("git", ["--no-replace-objects", "-C", repo, "cat-file", "-e", `${recorded.sha}^{commit}`], { encoding: "utf8" });
  if (known.status !== 0) return null;
  const show = (file) => {
    const r = spawnSync("git", ["--no-replace-objects", "-C", repo, "show", `${recorded.sha}:${file}`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  };
  try {
    // npm uses the nearest package.json and .npmrc of the directory it runs in, and a `cd` of an earlier call may have
    // moved it below the root: any other one the tree has (tracked or not ignored) must equal the default branch's.
    // An ignored .npmrc counts too: the implementer can ignore a directory, put a registry in it and `cd` there. An ignored
    // package.json does not (`node_modules` holds many, and only `npm run` reads one).
    const listed = spawnSync("git", ["-C", worktree, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/package.json", ":(glob)**/.npmrc"], { encoding: "utf8" });
    const ignored = spawnSync("git", ["-C", worktree, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ":(glob)**/.npmrc"], { encoding: "utf8" });
    if (listed.status !== 0 || ignored.status !== 0) return null;
    for (const file of [...listed.stdout.split("\0"), ...ignored.stdout.split("\0")].filter((f) => f && f !== "package.json" && f !== ".npmrc")) {
      if (readOrNull(path.join(worktree, file)) !== show(file)) return null;
    }
    const npmrcSame = readOrNull(path.join(worktree, ".npmrc")) === show(".npmrc");
    // Without a valid root package.json on both sides no script is known: `npm run` keeps its decision.
    const tree = scriptsOrNull(readOrNull(path.join(worktree, "package.json")));
    const base = scriptsOrNull(show("package.json"));
    return tree && base ? { tree, base, npmrcSame } : { tree: null, base: null, npmrcSame };
  } catch (e) {
    ignore("an unreadable file: nothing is known to be unchanged", e);
    return null;
  }
}
