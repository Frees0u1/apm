// test/setup.mjs keeps the suite inside the repository (a provider's sandbox) and off the machine's git setup. CI does not
// run in a sandbox, so this file is what notices when it breaks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP_BASE = path.join(ROOT, ".apm", "tmp") + path.sep;

test("test setup: temporary files, git config and the APM homes are inside <repo>/.apm/tmp", () => {
  const tmp = os.tmpdir();
  assert.ok(tmp.startsWith(TMP_BASE) && path.basename(tmp).startsWith("test-"), tmp);
  for (const v of ["TMPDIR", "TMP", "TEMP"]) assert.equal(process.env[v], tmp, v);
  assert.ok(process.env.GIT_CONFIG_GLOBAL.startsWith(tmp + path.sep), process.env.GIT_CONFIG_GLOBAL);
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.ok(process.env.APM_CONFIG_HOME.startsWith(TMP_BASE) && process.env.XDG_STATE_HOME.startsWith(TMP_BASE));
});

test("test setup: git commits with the fixed identity and finds no repository above a temporary folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ceiling-"));
  const git = (...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  // The ceiling stops discovery before the enclosing worktree.
  assert.notEqual(git("rev-parse", "--is-inside-work-tree").status, 0);
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("commit", "-q", "--allow-empty", "-m", "x").status, 0);
  assert.equal(git("log", "-1", "--format=%an <%ae> %cn <%ce>").stdout.trim(), "APM Test <apm-test@example.invalid> APM Test <apm-test@example.invalid>");
  assert.equal(git("symbolic-ref", "--short", "HEAD").stdout.trim(), "main");
});

test("test setup: each run gets a folder of its own, removed when the run is interrupted", () => {
  const env = { ...process.env };
  for (const v of ["APM_TEST_TMP", "TMPDIR", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[v];
  const script = "console.log(process.env.APM_TEST_TMP); process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000);";
  const runs = [0, 1].map(() => spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", script], { cwd: ROOT, env, encoding: "utf8" }));
  const dirs = runs.map((r) => r.stdout.trim());
  for (const [i, r] of runs.entries()) {
    assert.equal(r.signal, "SIGTERM", r.stderr);
    assert.ok(dirs[i].startsWith(TMP_BASE), dirs[i]);
    assert.ok(!fs.existsSync(dirs[i]), `${dirs[i]} is left behind`);
  }
  assert.notEqual(dirs[0], dirs[1]);
});
