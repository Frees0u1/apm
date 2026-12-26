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

test("permissions explain: a node apm-flow script outside the kit and the worktree is no manifest command (#2112)", () => {
  for (const role of ["reviewer", "verifier", "planner"]) {
    for (const line of ["node /path/x/bin/apm-flow.mjs version", "node /path/x/bin/apm-flow.mjs --help"]) {
      const e = explainJson(role, line);
      assert.notEqual(e.decision, "allow", `${role}: ${line}`);
      assert.notEqual(e.rule, "manifest:version", `${role}: ${line}`);
    }
  }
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

test("supervisor reads a decoded file through a pipe; every write or file form keeps its ask (#2072)", () => {
  const api = "gh api repos/o/r/contents/a.mjs --jq .content";
  for (const flag of ["-d", "-D", "--decode"]) {
    assert.equal(explainJson("supervisor", `${api} | base64 ${flag} | grep -n x`).decision, "allow", flag);
  }
  assert.equal(explainJson("supervisor", "gh pr diff 1 --repo o/r | grep -n x").decision, "allow");
  // The supervisor has no worktree, so a read saved to any file is denied with the pipe hint, not asked.
  for (const line of ["gh pr diff 1 --repo o/r > .apm/tmp/pr.diff", "gh pr diff 1 --repo o/r > /tmp/pr.diff", "base64 -d > x"]) {
    const d = explainJson("supervisor", line);
    assert.deepEqual([d.decision, d.rule], ["deny", "rule:redirect-outside"], line);
  }
  for (const line of [ "base64 -d -o x", "base64 --decode file", "base64 -i file -d"]) {
    assert.equal(explainJson("supervisor", line).decision, "ask", line);
  }
  assert.equal(explainJson("supervisor", "awk 1 /private/tmp/pr.diff").decision, "ask");
  // xargs adds stdin words to the decode command (`-o <path>`, a file operand), so it is no bare filter.
  for (const line of ["echo -o x | xargs base64 -d", "echo f | xargs base64 -d"]) {
    assert.equal(explainJson("supervisor", line).decision, "ask", line);
  }
});

test("the explain hint never holds the text null (#2072)", () => {
  const joined = explainJson("supervisor", "base64 -d -o x");
  assert.ok(joined.hint && !joined.hint.includes("null"), joined.hint);
  assert.match(joined.hint, /command base64 \*/);
  const bare = explainJson("supervisor", "$(echo base64) -d -o x");
  assert.ok(!String(bare.hint).includes("null"), bare.hint);
  assert.ok(!String(bare.hint).includes('match: "command'), bare.hint);
});

test("stdin fold and version reads", () => {
  const allowed = [
    "gh pr diff 1 --repo o/r | grep x | fold -w 200",
    "apm-flow --version", "node bin/apm-flow.mjs --version",
    ...["", " -b", " -s", " -w 200", " -w200", " -bsw 200", " --bytes",
      " --spaces", " --width=200", " --width 200"].map((option) => "fold" + option),
  ];
  const blocked = [
    "fold -w 200 /etc/passwd", "fold -w 200 < /etc/passwd", "echo x | fold > /etc/file",
    "echo /etc/passwd | xargs fold -w 200", "env fold", "env apm-flow --version",
    "npx apm-flow --version", "apm-flow --version extra",
    "node /outside/bin/apm-flow.mjs --version", "node ../bin/apm-flow.mjs --version",
    "node ~/bin/apm-flow.mjs --version",
  ];
  const readOnlyBlocked = ["fold file", "fold --", "echo x | fold > file", "apm-flow --version > file"];
  for (const role of ["supervisor", "implementer", "setup"]) {
    const decision = (line) => explainJson(role, line).decision;
    for (const line of allowed) assert.equal(decision(line), "allow", role + " " + line);
    const writer = role === "implementer" || role === "setup";
    for (const line of writer ? blocked : [...blocked, ...readOnlyBlocked]) assert.notEqual(decision(line), "allow", role + " " + line);
  }
});
