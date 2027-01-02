// `run` of bin/cli.mjs: the CLI in this process, with its own argv, env and cwd. Temporary folders only, no
// network: the repositories have a fake origin, and every command here reads and writes local files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stateDirOf, configHome } from "../workflow/lib/config/paths.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { runCli } from "./cli-run-helper.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");

function repo(name) {
  const root = tmp(`apm-run-${name}-`);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${name}.git`], { cwd: root });
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), example);
  return root;
}
// An environment of its own: the two homes differ from the test process's.
const homes = (name) => ({ ...process.env, APM_CONFIG_HOME: tmp(`apm-run-cfg-${name}-`), XDG_STATE_HOME: tmp(`apm-run-state-${name}-`), APM_ACTOR: "alice" });
const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);
const profileFile = (env, profile = "alt") => path.join(configHome(env), "profiles", `${profile}.yml`);

test("run: config and state go to the env it was given, never to the env of the process", async () => {
  const root = repo("iso");
  const env = homes("iso");
  assert.notEqual(env.APM_CONFIG_HOME, process.env.APM_CONFIG_HOME);
  const beforeConfig = files(process.env.APM_CONFIG_HOME);
  const beforeState = files(process.env.XDG_STATE_HOME);
  const made = await runCli(["profile", "new", "alt"], { env, cwd: root });
  assert.equal(made.code, 0, made.stderr);
  assert.ok(fs.existsSync(profileFile(env)), "the profile file is in the given config home");
  const used = await runCli(["profile", "use", "alt"], { env, cwd: root });
  assert.equal(used.code, 0, used.stderr);
  // A command that loads the repository config also registers the repository in the config home of its env.
  const checked = await runCli(["config"], { env, cwd: root });
  assert.equal(checked.code, 0, checked.stdout + checked.stderr);
  assert.ok(fs.existsSync(path.join(configHome(env), "repositories.json")), "the repository list is in the given config home");
  const state = await runCli(["state"], { env, cwd: root });
  assert.equal(state.code, 0, state.stderr);
  assert.equal(state.stdout.trim(), stateDirOf("acme/iso", env), "the state folder is in the given state home");
  assert.ok(fs.existsSync(state.stdout.trim()));
  assert.deepEqual(files(process.env.APM_CONFIG_HOME), beforeConfig, "the config home of the process is unchanged");
  assert.deepEqual(files(process.env.XDG_STATE_HOME), beforeState, "the state home of the process is unchanged");
  assert.equal(fs.existsSync(profileFile(process.env)), false);
});

test("run: two calls in a row each see only their own argv, env and cwd", async () => {
  const [a, b] = [repo("one"), repo("two")];
  const [envA, envB] = [homes("a"), homes("b")];
  const first = await runCli(["profile", "new", "alt"], { env: envA, cwd: a });
  const second = await runCli(["profile", "new", "beta"], { env: envB, cwd: b });
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  assert.ok(fs.existsSync(profileFile(envA, "alt")));
  assert.ok(fs.existsSync(profileFile(envB, "beta")));
  assert.equal(fs.existsSync(profileFile(envA, "beta")), false, "the second call did not write into the first env");
  assert.equal(fs.existsSync(profileFile(envB, "alt")), false, "the first call did not write into the second env");
  const [stateA, stateB] = [await runCli(["state"], { env: envA, cwd: a }), await runCli(["state"], { env: envB, cwd: b })];
  assert.equal(stateA.stdout.trim(), stateDirOf("acme/one", envA));
  assert.equal(stateB.stdout.trim(), stateDirOf("acme/two", envB));
  // The same env asked from another repository answers for that repository.
  const crossed = await runCli(["state"], { env: envA, cwd: b });
  assert.equal(crossed.stdout.trim(), stateDirOf("acme/two", envA));
});

test("run: exit codes and output", async () => {
  const root = repo("codes");
  const env = homes("codes");
  const help = await runCli(["labels", "sync", "--help"], { env, cwd: root });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /labels sync \[--prune\] \[--dry-run\]/);
  assert.equal(help.stderr, "");
  const version = await runCli(["version"], { env, cwd: root });
  assert.equal(version.code, 0);
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
  // --root: the kit copy that shipped text cites as <kit>.
  const kitRoot = await runCli(["version", "--root"], { env, cwd: root });
  assert.equal(kitRoot.code, 0);
  assert.ok(fs.existsSync(path.join(kitRoot.stdout.trim(), "workflow", "spec", "report.md")));
  const bare = await runCli([], { env, cwd: root });
  assert.equal(bare.code, 0);
  assert.match(bare.stdout, /apm-flow/);
  const unknownFlag =await runCli(["labels", "sync", "--bogus"], { env, cwd: root });
  assert.equal(unknownFlag.code, 2);
  assert.match(unknownFlag.stderr, /unknown flag --bogus/);
  assert.equal(unknownFlag.stdout, "");
  const unknownCommand = await runCli(["bogus"], { env, cwd: root });
  assert.equal(unknownCommand.code, 2);
  assert.match(unknownCommand.stderr, /Unknown command "bogus"/);
  const usage = await runCli(["engine", "serve"], { env, cwd: root });
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /engine serve --stdio/);
  const outside = await runCli(["state"], { env, cwd: tmp("apm-run-nogit-") });
  assert.equal(outside.code, 1);
  assert.match(outside.stderr, /Not inside a git repository/);
  // A handler that returns its exit code, and one that ends through emit: both give that code, with their output.
  const noProfile = await runCli(["config", "check"], { env, cwd: root });
  assert.equal(noProfile.code, 1);
  assert.match(noProfile.stdout, /no active local profile/);
  const refused = await runCli(["profile", "use", "nope"], { env, cwd: root });
  assert.equal(refused.code, 1);
  assert.notEqual(refused.stderr, "");
  assert.equal((await runCli(["profile", "new", "alt"], { env, cwd: root })).code, 0);
  assert.equal((await runCli(["profile", "use", "alt"], { env, cwd: root })).code, 0);
  assert.equal(process.exitCode, undefined, "no call set the exit code of the test process");
});
