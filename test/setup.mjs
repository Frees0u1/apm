// Loaded before every test file (package.json "test": node --import ./test/setup.mjs), in the runner and in each test
// file's own process. Keeps the suite inside the repository so it runs in a provider's sandbox (an implementer runs it in
// its worktree) and never touches the machine:
//   - temporary files go to <repo>/.apm/tmp/test-<pid> (TMPDIR, so every os.tmpdir() caller follows; .apm/ is
//     git-ignored), removed when the process that made it exits; test file processes reuse the runner's directory;
//   - git reads an empty global config of its own and no system config, and commits with a fixed identity, so no test
//     depends on (or changes) the machine's git setup, and never looks above the temporary directory for a repository;
//   - the personal config home and the state home are fresh directories there, so no test reads or writes the real
//     ~/.config/apm or ~/.local/state/apm. A test that sets either variable itself still wins.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.APM_TEST_TMP) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = path.join(root, ".apm", "tmp", `test-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.APM_TEST_TMP = dir;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
const tmp = process.env.APM_TEST_TMP;
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp;

const gitconfig = path.join(tmp, "gitconfig");
if (!fs.existsSync(gitconfig)) fs.writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: "1",
  // The temporary directory sits inside this repository: a test's "outside any git repository" folder must not find it.
  // (git still checks the starting folder itself when it is a ceiling, so the ceiling is the folder above).
  GIT_CEILING_DIRECTORIES: path.dirname(tmp),
  GIT_AUTHOR_NAME: "APM Test",
  GIT_AUTHOR_EMAIL: "apm-test@example.invalid",
  GIT_COMMITTER_NAME: "APM Test",
  GIT_COMMITTER_EMAIL: "apm-test@example.invalid",
});

process.env.APM_CONFIG_HOME ??= path.join(tmp, "config");
process.env.XDG_STATE_HOME ??= path.join(tmp, "state");
