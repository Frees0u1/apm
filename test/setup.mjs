// Loaded before every test file (package.json "test": node --import ./test/setup.mjs), in the runner and in each test
// file's own process. Keeps the suite in a folder of its own so it runs in a provider's sandbox (an implementer runs it in
// its worktree) and never touches the machine:
//   - temporary files go to a fresh apm-test-XXXXXX in the system temporary folder, or to <repo>/.apm/tmp/test-XXXXXX
//     when that folder cannot be used (TMPDIR, so every os.tmpdir() caller follows; .apm/ is git-ignored), made unique
//     by mkdtemp so a leftover folder is never reused, and removed when the process that made it exits or is
//     interrupted (SIGINT, SIGTERM); test file processes reuse the runner's directory;
//   - git reads an empty global config of its own and no system config, and commits with a fixed identity, so no test
//     depends on (or changes) the machine's git setup, and never looks above the temporary directory for a repository;
//   - APM_IDENTITY=human, so the git calls of the fixtures never go through the identity wrappers of an agent session;
//   - the personal config home and the state home are fresh directories there, so no test reads or writes the real
//     ~/.config/apm or ~/.local/state/apm. A test that sets either variable itself still wins;
//   - npm (a test that packs the kit) keeps its cache and logs there too, not in ~/.npm, which a sandbox refuses.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.APM_TEST_TMP) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // The system temporary folder first: a full run makes about 350 000 file events, and inside the repository each one
  // reaches every file watcher of the worktree (the Paseo workspace observer, an IDE) and fseventsd. A sandbox
  // that refuses that folder gets the folder in the repository, as before.
  const makeDir = () => {
    try {
      return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "apm-test-"));
    } catch {
      const base = path.join(root, ".apm", "tmp");
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, "test-"));
    }
  };
  const dir = makeDir();
  process.env.APM_TEST_TMP = dir;
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  process.on("exit", cleanup);
  // Engine state must never land in the repository root (an empty state folder once made a test write there). Note which
  // of these files exist now; a new one at exit fails the run and is named. A developer's old leftover does not. Each test
  // file's process gets here (the runner does not load this file), so a leak fails the file that sees it at exit.
  const LEAKS = ["engine.json", "engine.lease", "queue.json"];
  const before = new Set(LEAKS.filter((f) => fs.existsSync(path.join(root, f))));
  process.on("exit", () => {
    const leaked = LEAKS.filter((f) => !before.has(f) && fs.existsSync(path.join(root, f)));
    if (!leaked.length) return;
    console.error(`test guard: the run left engine state in the repository root: ${leaked.join(", ")} (a test wrote to the working folder; #1124)`);
    process.exitCode = 1;
  });
  // Node skips "exit" handlers when a signal kills the process: clean up, then die of the same signal.
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      cleanup();
      process.kill(process.pid, signal);
    });
}
const tmp = process.env.APM_TEST_TMP;
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;

const gitconfig = path.join(tmp, "gitconfig");
if (!fs.existsSync(gitconfig)) fs.writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n");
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

process.env.APM_CONFIG_HOME ??= path.join(tmp, "config");
process.env.XDG_STATE_HOME ??= path.join(tmp, "state");
process.env.npm_config_cache = path.join(tmp, "npm-cache");
process.env.npm_config_logs_dir = path.join(tmp, "npm-logs");
process.env.npm_config_update_notifier = "false";
// kitReadPaths would run `npm root -g`: no test spawns npm for that (a test passes the root it wants).
process.env.APM_GLOBAL_NPM_ROOT ??= "";
// skillsDrift reads user-scoped skills from the developer's home directory; isolate CLI/launcher tests from host skills.
process.env.APM_SKIP_SKILLS_DRIFT ??= "1";
