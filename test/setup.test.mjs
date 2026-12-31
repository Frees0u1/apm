// test/setup.mjs keeps the suite in a folder of its own (a provider's sandbox) and off the machine's git setup. CI does not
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

// The run's folder: in the system temporary folder (apm-test-*), or in the repository (test-*) when that is refused.
// A TMPDIR that is itself inside <repo>/.apm/tmp gives the apm-test- name there.
const inRepo = (dir) => dir.startsWith(TMP_BASE) && /^(apm-)?test-/.test(path.basename(dir));
const ownFolder = (dir) => inRepo(dir) || (!dir.startsWith(ROOT + path.sep) && path.basename(dir).startsWith("apm-test-"));

test("test setup: temporary files, git config and the APM homes are in the run's own folder", () => {
  const tmp = os.tmpdir();
  // Each process works in p<pid> inside the run folder, so files that run in parallel never see each other's folders.
  assert.match(path.basename(tmp), /^p[A-Za-z0-9]{6}$/);
  assert.ok(ownFolder(path.dirname(tmp)), tmp);
  assert.equal(process.env.APM_TEST_TMP, path.dirname(tmp));
  for (const v of ["TMPDIR", "TMP", "TEMP"]) assert.equal(process.env[v], tmp, v);
  assert.ok(process.env.GIT_CONFIG_GLOBAL.startsWith(tmp + path.sep), process.env.GIT_CONFIG_GLOBAL);
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.ok(process.env.APM_CONFIG_HOME.startsWith(tmp + path.sep) && process.env.XDG_STATE_HOME.startsWith(tmp + path.sep));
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

test("test setup: git init and git clone copy no sample hooks (empty init.templateDir, #2265)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "template-"));
  const run = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  assert.equal(run(origin, "init", "-q").status, 0);
  assert.equal(run(origin, "commit", "-q", "--allow-empty", "-m", "x").status, 0);
  assert.equal(run(dir, "clone", "-q", origin, "copy").status, 0);
  for (const repo of [origin, path.join(dir, "copy")]) {
    const hooks = path.join(repo, ".git", "hooks");
    const samples = fs.existsSync(hooks) ? fs.readdirSync(hooks).filter((f) => f.endsWith(".sample")) : [];
    assert.deepEqual(samples, [], repo);
  }
});

// The setup of a direct run sweeps the temporary folder, so these children keep this run's own TMPDIR: the sweep lists the
// run's folder and never the host's system temporary folder.
for (const signal of ["SIGTERM", "SIGHUP"])
test(`test setup: each run gets a folder of its own, removed when the run is interrupted (${signal})`, () => {
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(os.tmpdir(), "repo-tmp") };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[v];
  const script = `console.log(process.env.APM_TEST_TMP); process.kill(process.pid, '${signal}'); setTimeout(() => {}, 5000);`;
  const runs = [0, 1].map(() => spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", script], { cwd: ROOT, env, encoding: "utf8" }));
  const dirs = runs.map((r) => r.stdout.trim());
  for (const [i, r] of runs.entries()) {
    assert.equal(r.signal, signal, r.stderr);
    assert.ok(ownFolder(dirs[i]), dirs[i]);
    assert.ok(!fs.existsSync(dirs[i]), `${dirs[i]} is left behind`);
  }
  assert.notEqual(dirs[0], dirs[1]);
});

test("test setup: a given APM_TEST_TMP is used as it is: no sweep, no cleanup, and the engine-state leak guard still runs", () => {
  const own = fs.mkdtempSync(path.join(os.tmpdir(), "given-"));
  const dead = path.join(own, "apm-test-dead00");
  fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, "owner.json"), JSON.stringify({ pid: 2_000_000_000, child: null, startedAt: 0 })); // no such process
  const env = { ...process.env, APM_TEST_TMP: own, TMPDIR: own, APM_TEST_REPO_TMP: path.join(own, "repo-tmp") };
  const script = "console.log(process.env.APM_TEST_TMP, process.listenerCount('exit'));";
  const run = () => spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", script], { cwd: ROOT, env, encoding: "utf8" });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split(" ")[0], own);
  assert.equal(r.stdout.trim().split(" ")[1], "2", "the two guards (engine state, real registry) are the only exit handlers (no cleanup of a folder that is not the setup's)");
  assert.ok(fs.existsSync(dead), "no sweep when the folder is given");
  assert.ok(fs.existsSync(own), "a given folder is not removed");
  // Without the variable the same setup sweeps the dead folder of the base it lists.
  delete env.APM_TEST_TMP;
  assert.equal(run().status, 0);
  assert.ok(!fs.existsSync(dead), "a direct run sweeps the folders of dead runs");
});

test("test setup: in a provider session folder, the sweep also lists the host temporary folder above it (#2664)", () => {
  const host = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-")));
  const session = path.join(host, "muse-0123456789ab");
  const dead = path.join(host, "apm-test-dead00");
  fs.mkdirSync(session);
  fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, "owner.json"), JSON.stringify({ pid: 2_000_000_000, child: null, startedAt: 0 })); // no such process
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(session, "repo-tmp"), TMPDIR: session };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME", "NODE_COMPILE_CACHE"]) delete env[v];
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "0"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(dead), "the dead run folder of an earlier session is swept");
});

test("test setup: in a provider session folder, the run folder is made in the host folder so the next session's sweep finds it", () => {
  const host = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-")));
  const session = path.join(host, "muse-0123456789ab");
  fs.mkdirSync(session);
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(session, "repo-tmp"), TMPDIR: session };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME", "NODE_COMPILE_CACHE"]) delete env[v];
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "console.log(process.env.APM_TEST_TMP)"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(path.dirname(r.stdout.trim()), host);
});

const cacheName = `apm-test-compile-cache-${process.getuid?.() ?? os.userInfo().username}`;
const cacheRun = (extra) => {
  const sys = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cache-sys-")));
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(sys, "repo-tmp"), TMPDIR: sys, ...extra };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[v];
  if (extra.NODE_COMPILE_CACHE === undefined) delete env.NODE_COMPILE_CACHE;
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "console.log(process.env.NODE_COMPILE_CACHE ?? '')"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { sys, value: r.stdout.trim() };
};

test("test setup: NODE_COMPILE_CACHE is the folder in the system temporary folder, outside the repository and the run folder", () => {
  const { sys, value } = cacheRun({});
  assert.equal(value, path.join(sys, cacheName));
  assert.ok(!value.startsWith(ROOT + path.sep));
  assert.equal(fs.statSync(value).mode & 0o777, 0o700);
});

test("test setup: the compile cache is on in the process that loads the setup, not only in its children", () => {
  const sys = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cache-on-")));
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(sys, "repo-tmp"), TMPDIR: sys };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "NODE_COMPILE_CACHE"]) delete env[v];
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "console.log(require('node:module').getCompileCacheDir?.() ?? '')"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trim().startsWith(path.join(sys, cacheName) + path.sep), "Node adds a folder for its version below the cache folder");
});

test("test setup: a NODE_COMPILE_CACHE that is already set is kept; a cache folder that cannot be used leaves it unset", () => {
  assert.equal(cacheRun({ NODE_COMPILE_CACHE: "/given/cache" }).value, "/given/cache");
  const sys = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cache-link-")));
  const target = path.join(sys, "elsewhere");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(sys, cacheName));
  const env = { ...process.env, APM_TEST_REPO_TMP: path.join(sys, "repo-tmp"), TMPDIR: sys };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "NODE_COMPILE_CACHE"]) delete env[v];
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "console.log(process.env.NODE_COMPILE_CACHE ?? '')"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "");
  assert.deepEqual(fs.readdirSync(target), []);
  assert.ok(!fs.existsSync(path.join(ROOT, ".apm", "tmp", cacheName)));
});

test("test setup: a system temporary folder that cannot be used leaves the run in <repo>/.apm/tmp", () => {
  const base = path.join(os.tmpdir(), "repo-tmp");
  const env = { ...process.env, APM_TEST_REPO_TMP: base };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP", "APM_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[v];
  env.TMPDIR = path.join(os.tmpdir(), "no-such-folder");
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", "console.log(process.env.APM_TEST_TMP)"], { cwd: ROOT, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const dir = r.stdout.trim();
  // The repository base is the redirected one here, so the test never touches the checkout's real .apm/tmp.
  assert.equal(path.dirname(dir), base);
  assert.match(path.basename(dir), /^test-[A-Za-z0-9]{6}$/);
  assert.ok(!fs.existsSync(dir), `${dir} is left behind`);
});

// A caller that exports APM_CONFIG_HOME (a developer, a CI job) must not make the suite write there. Both child runs get a
// registry of their own as the "real" one, so the machine's registry is never touched.
const withRealRegistry = (script) => {
  const sys = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "real-reg-")));
  const home = path.join(sys, "caller-config");
  fs.mkdirSync(home);
  const env = { ...process.env, APM_CONFIG_HOME: home, REAL_HOME: home, XDG_STATE_HOME: path.join(sys, "caller-state"), APM_TEST_REPO_TMP: path.join(sys, "repo-tmp") };
  for (const v of ["APM_TEST_TMP", "TMP", "TEMP"]) delete env[v];
  const r = spawnSync(process.execPath, ["--import", path.join(ROOT, "test", "setup.mjs"), "-e", script], { cwd: ROOT, env, encoding: "utf8" });
  return { r, home };
};
// A child script that writes one entry into the caller's real registry (REAL_HOME is where the caller's APM_CONFIG_HOME points).
const writeEntry = (entryPath) => `const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  fs.writeFileSync(path.join(process.env.REAL_HOME, 'repositories.json'), JSON.stringify({ version: 1, repos: [{ slug: 'x/entry', path: ${entryPath}, lastSeen: null }] }));`;

test("test setup: APM_CONFIG_HOME and XDG_STATE_HOME of the caller are replaced by the run's own folders", () => {
  const { r, home } = withRealRegistry("console.log(process.env.APM_CONFIG_HOME, process.env.XDG_STATE_HOME, process.env.TMPDIR)");
  assert.equal(r.status, 0, r.stderr);
  const [config, state, tmp] = r.stdout.trim().split(" ");
  assert.notEqual(config, home);
  assert.ok(config.startsWith(tmp + path.sep), config);
  assert.ok(state.startsWith(tmp + path.sep), state);
});

test("test setup: the exit guard fails a run that adds a temporary checkout to the caller's real registry (#1963)", () => {
  const { r } = withRealRegistry(writeEntry("path.join(os.tmpdir(), 'leaked-checkout')"));
  assert.notEqual(r.status, 0, "the guard sets a non-zero exit");
  assert.match(r.stderr, /test guard: .*real registry/);
  assert.match(r.stderr, /leaked-checkout/);
  assert.match(r.stderr, /#1963/);
});

test("test setup: the exit guard ignores an entry of a real repository and a missing registry", () => {
  const missing = withRealRegistry("");
  assert.equal(missing.r.status, 0, missing.r.stderr);
  const real = withRealRegistry(writeEntry("'/opt/not-temporary/real'"));
  assert.equal(real.r.status, 0, real.r.stderr);
});
