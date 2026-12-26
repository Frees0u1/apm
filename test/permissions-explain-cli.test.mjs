import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// Every apm-flow here runs with its own config and state homes, never the real ones.
const HOMES = { APM_CONFIG_HOME: tmp("apm-explain-home-"), XDG_STATE_HOME: tmp("apm-explain-state-"), APM_ACTOR: "alice" };
const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
// migrate asks GitHub about the label; a stub gh answers an empty list, so no test reaches the network.
const stubBin = tmp("apm-explain-gh-");
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
const NO_NETWORK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///apm-test-no-such-origin/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" };
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });

const root = tmp("apm-explain-repo-");
execFileSync("git", ["init", "-q"], { cwd: root });
execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/explain.git"], { cwd: root });
fs.mkdirSync(path.join(root, ".github"), { recursive: true });
fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
fs.writeFileSync(path.join(root, ".github", "apm.yml"), "identity: app\nappSlug: acme-bot\n");
const migrated = cli(root, "migrate", "--apply");
assert.equal(migrated.status, 0, `${migrated.stdout}\n${migrated.stderr}`);

const explainJson = (...args) => {
  const r = cli(root, "permissions", "explain", ...args, "--json");
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return JSON.parse(r.stdout);
};

test("permissions explain --tool returns a decision, not the usage text", () => {
  const e = explainJson("supervisor", "--tool", "mcp__paseo__list_providers");
  assert.equal(e.decision, "allow");
  assert.equal(e.rule, "rule:mcp paseo/list_*");
  const edit = explainJson("implementer", "--tool", "Edit", "--input", '{"file_path":"x"}');
  assert.ok(edit.decision);
  // Options before the role work too.
  assert.equal(explainJson("--tool", "mcp__paseo__get_agent_status", "supervisor").decision, "allow");
});

test("permissions explain '<command>' still works, and both forms together are refused", () => {
  const r = cli(root, "permissions", "explain", "planner", "git status", "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).decision);
  const both = cli(root, "permissions", "explain", "planner", "git status", "--tool", "Edit");
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /permissions explain <role>/);
});

test("permissions explain shows why a wait is held: unreadable names the construct, escapes-worktree stays for a real escape (#2007)", () => {
  const loop = 'for k in $(grep -o x f | tr -d " "); do grep -rqF "$k" client || echo "$k"; done';
  const held = explainJson("implementer", loop);
  assert.equal(held.decision, "ask");
  assert.equal(held.held, "unreadable");
  assert.match(held.heldWhy, /for loop over a command substitution/);
  const text = cli(root, "permissions", "explain", "implementer", loop);
  assert.match(text.stdout, /held: +unreadable/);
  assert.match(text.stdout, /held why: +a for loop over a command substitution/);
  const safe = explainJson("implementer", loop.replace('-rqF "$k"', '-rqF -- "$k"'));
  assert.equal(safe.decision, "allow");
  assert.equal(safe.held, null);
  assert.equal(explainJson("setup", "touch /elsewhere/file").held, "escapes-worktree");
});
