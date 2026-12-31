// Loaded before every test file (package.json "test": node --import ./test/setup.mjs), in each test file's own process (the
// `node --test` runner does not load it). Keeps the suite in a folder of its own so it runs in a provider's sandbox (an
// implementer runs it in its worktree) and never touches the machine:
//   - temporary files go to a fresh apm-test-XXXXXX in the system temporary folder, or to <repo>/.apm/tmp/test-XXXXXX
//     when that folder cannot be used (TMPDIR, so every os.tmpdir() caller follows; .apm/ is git-ignored), made unique
//     by mkdtemp so a leftover folder is never reused. Each test file process makes its own folder here (a caller that sets
//     APM_TEST_TMP shares one), and removes it when the process exits or is interrupted (SIGINT, SIGTERM, SIGHUP). Each folder holds an owner record,
//     and a run first removes the folders of dead runs (scripts/test-tmp.mjs), so a run killed with SIGKILL leaves a
//     folder only until the next run;
//   - git reads an empty global config of its own and no system config, and commits with a fixed identity, so no test
//     depends on (or changes) the machine's git setup, and never looks above the temporary directory for a repository;
//   - the identity wrapper folders are removed from PATH, so no git or gh call of a fixture goes through a wrapper, and
//     APM_IDENTITY=human is a second guard for a test that puts a wrapper back on PATH;
//   - the personal config home and the state home are fresh directories there, so no test reads or writes the real
//     ~/.config/apm or ~/.local/state/apm. The caller's own APM_CONFIG_HOME or XDG_STATE_HOME does not count: the setup
//     replaces it. A test that sets either variable itself later still wins. At exit, a guard reads the caller's real
//     registry (repositories.json) again and fails the run when an entry under a temporary folder appeared. A write guard
//     in workflow/lib/repos.mjs (writeRegistry) also refuses registry writes outside APM_TEST_TMP when NODE_TEST_CONTEXT
//     is set, so a test run without this setup file cannot write to the real registry;
//   - npm (a test that packs the kit) keeps its cache and logs there too, not in ~/.npm, which a sandbox refuses.
import fs from "node:fs";
import nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registryPath } from "../server/apm-paths.mjs";
import { ignore } from "../shared/ignore.mjs";
import { hostTmp } from "../workflow/lib/session-tmp.mjs";
import { compileCacheDir, makeRunDir, pruneCompileCache, REPO_PATTERN, repoBase, SYSTEM_PATTERN, sweepRunDirs } from "../scripts/test-tmp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Engine state must never land in the repository root (an empty state folder once made a test write there). Note which of
// these files exist now; a new one at exit fails the run and is named. A developer's old leftover does not. Every test file's
// process gets here (the runner does not load this file), so a leak fails the file that sees it at exit. It runs when
// a caller gave the run its folder too.
const LEAKS = ["engine.json", "engine.lease", "queue.json"];
const before = new Set(LEAKS.filter((f) => fs.existsSync(path.join(root, f))));
process.on("exit", () => {
  const leaked = LEAKS.filter((f) => !before.has(f) && fs.existsSync(path.join(root, f)));
  if (!leaked.length) return;
  console.error(`test guard: the run left engine state in the repository root: ${leaked.join(", ")} (a test wrote to the working folder; #1124)`);
  process.exitCode = 1;
});
// The registry of the caller (before this file changes any variable). A test must never add a temporary checkout to it: a
// CLI call without the isolated APM_CONFIG_HOME registers its folder there, and the entry stays after the folder is gone.
// Note the temporary entries now; a new one at exit fails the run and is named. Entries of real repositories do not count
// (the engine may refresh lastSeen during a run). A missing or unreadable registry is no leak.
const realRegistry = registryPath({ ...process.env });
const realOf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const systemTmp = realOf(os.tmpdir());
const tempEntries = () => {
  try {
    const parsed = JSON.parse(fs.readFileSync(realRegistry, "utf8"));
    const roots = [systemTmp, process.env.APM_TEST_TMP && realOf(process.env.APM_TEST_TMP)].filter(Boolean);
    return (Array.isArray(parsed?.repos) ? parsed.repos : [])
      .filter((r) => r && typeof r.path === "string")
      .map((r) => r.path)
      .filter((p) => roots.some((root) => [p, realOf(p)].some((q) => q === root || q.startsWith(root + path.sep))));
  } catch {
    return [];
  }
};
const registryBefore = new Set(tempEntries());
process.on("exit", () => {
  const added = tempEntries().filter((p) => !registryBefore.has(p));
  if (!added.length) return;
  console.error(`test guard: the run added temporary checkouts to the real registry ${realRegistry}: ${added.join(", ")} (a test ran a CLI command without the isolated APM_CONFIG_HOME; #1963)`);
  process.exitCode = 1;
});
// A compile cache that stays between runs, for the processes this file starts (mostly `node bin/apm-flow.mjs`). It comes
// from the real system temporary folder, before TMPDIR changes below. The variable is read at start-up, so for this process
// itself the cache is turned on here too: the test file and its imports load after this file.
// No usable folder: no cache. A value that is already set wins.
if (!process.env.NODE_COMPILE_CACHE) {
  const cache = compileCacheDir();
  if (cache) {
    process.env.NODE_COMPILE_CACHE = cache;
    // Only the folder that this file chose: a NODE_COMPILE_CACHE from the caller is the caller's. At most once an hour.
    pruneCompileCache({ dir: cache });
  }
}
if (process.env.NODE_COMPILE_CACHE) nodeModule.enableCompileCache?.(process.env.NODE_COMPILE_CACHE);
if (!process.env.APM_TEST_TMP) {
  // No folder given by a caller: first remove the folders of dead runs, then make one with an owner record.
  // The system temporary folder first: a full run makes many file events, and inside the repository each one
  // reaches every file watcher of the worktree (the Paseo workspace observer, an IDE). The system folder keeps them
  // from those watchers only: fseventsd processes every event on the volume, so the empty git template below
  // (and fewer fixtures) is what cuts that load. A sandbox that refuses that folder gets the folder in the
  // repository, as before.
  const system = (() => {
    try {
      return fs.realpathSync(os.tmpdir());
    } catch {
      return null;
    }
  })();
  const inRepo = repoBase(root);
  // In a provider session folder (muse-<12 hex>), the run folders of earlier sessions are in the host temporary folder, the
  // parent of it: sweep that one too.
  const host = hostTmp();
  const systemBases = [...new Set([system, host].filter(Boolean))].map((dir) => ({ dir, pattern: SYSTEM_PATTERN }));
  sweepRunDirs({ bases: [...systemBases, { dir: inRepo, pattern: REPO_PATTERN }] });
  // The host folder first, so the sweep of the next session finds the folder; then the folder of the process.
  const makeDir = () => {
    for (const base of new Set([host, system].filter(Boolean))) {
      try {
        return makeRunDir(base, "apm-test-");
      } catch (e) {
        ignore("this base is refused: try the next one", e);
      }
    }
    fs.mkdirSync(inRepo, { recursive: true });
    return makeRunDir(inRepo, "test-");
  };
  const dir = makeDir();
  process.env.APM_TEST_TMP = dir;
  // The folder of a run made here goes when the process that made it ends. A folder from the caller is the caller's.
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  process.on("exit", cleanup);
  // Node skips "exit" handlers when a signal kills the process: clean up, then die of the same signal.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(signal, () => {
      cleanup();
      process.kill(process.pid, signal);
    });
}
// The run folder can be shared by every test file process of a run (a caller that sets APM_TEST_TMP), and files run in parallel. Each
// process works in a folder of its own inside it, so one file never sees the folders, config or state another file made
// (a test that lists the siblings of its fixture folder would find them).
const run = process.env.APM_TEST_TMP;
// mkdtemp, not a pid name: the pids wrap during a long run, and a process must never reuse a finished process's folder.
const tmp = fs.mkdtempSync(path.join(run, "p"));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;

const gitconfig = path.join(tmp, "gitconfig");
// An empty template folder: `git init` and `git clone` then copy no hooks/*.sample, info/exclude or description into each
// fixture repository. Those copies are one of the largest groups of the file events of a full run. It sits in the
// process's own folder, so the cleanup removes it and parallel test files never share it.
const gitTemplate = path.join(tmp, "git-template");
fs.mkdirSync(gitTemplate);
fs.writeFileSync(gitconfig, `[init]\n\tdefaultBranch = main\n\ttemplateDir = ${gitTemplate}\n`);
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: "1",
  // The temporary directory can sit inside this repository: a test's "outside any git repository" folder must not find it.
  // (git still checks the starting folder itself when it is a ceiling, so the ceiling is the folder above).
  GIT_CEILING_DIRECTORIES: path.dirname(tmp),
  GIT_AUTHOR_NAME: "APM Test",
  GIT_AUTHOR_EMAIL: "apm-test@example.invalid",
  GIT_COMMITTER_NAME: "APM Test",
  GIT_COMMITTER_EMAIL: "apm-test@example.invalid",
  // An agent session puts the identity wrappers first on PATH. Without this, each remote git call of a fixture (clone,
  // ls-remote, push to a temporary remote) starts an `apm-flow identity token` Node process. Set, not defaulted:
  // `apm-flow identity run` sets app. A test that needs app or an agent session sets it in the child's own env.
  APM_IDENTITY: "human",
});

// No test process, and no child of one, goes through an identity wrapper: each wrapper call is a shell with extra work, and a
// full run makes thousands of git calls. A test of the wrappers builds the PATH it needs (it names WRAPPER_DIR itself).
process.env.PATH = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter((entry) => !/\/workflow\/identity\/bin\/*$/.test(entry))
  .join(path.delimiter);

process.env.APM_CONFIG_HOME = path.join(tmp, "config");
process.env.XDG_STATE_HOME = path.join(tmp, "state");
process.env.npm_config_cache = path.join(tmp, "npm-cache");
process.env.npm_config_logs_dir = path.join(tmp, "npm-logs");
process.env.npm_config_update_notifier = "false";
// kitReadPaths would run `npm root -g`: no test spawns npm for that (a test passes the root it wants).
process.env.APM_GLOBAL_NPM_ROOT ??= "";
// skillsDrift reads user-scoped skills from the developer's home directory; isolate CLI/launcher tests from host skills.
process.env.APM_SKIP_SKILLS_DRIFT ??= "1";
