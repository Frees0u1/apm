import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { stateDir } from "../workflow/lib/state.mjs";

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
fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), example);
fs.writeFileSync(path.join(root, ".github", "apm.yml"), "identity: app\nappSlug: acme-bot\n");
const migrated = cli(root, "migrate", "--apply");
assert.equal(migrated.status, 0, `${migrated.stdout}\n${migrated.stderr}`);

const KIT = path.resolve(import.meta.dirname, "..", "bin", "apm-flow.mjs");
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
  // A local entry takes the bare glob: the `command ` prefix pairs only with permissions.rules.
  assert.match(joined.hint, /^the maintainer can run apm-flow permissions entry add --role supervisor --match "base64 \*" --decision allow/);
  assert.match(joined.hint, /match: "command base64 \*", decision: allow \} under permissions\.rules\.supervisor/);
  const bare = explainJson("supervisor", "$(echo base64) -d -o x");
  assert.ok(!String(bare.hint).includes("null"), bare.hint);
  assert.ok(!String(bare.hint).includes('match: "command'), bare.hint);
});

test("stdin fold and version reads", () => {
  const allowed = [
    "gh pr diff 1 --repo o/r | grep x | fold -w 200",
    "apm-flow --version", `node ${KIT} --version`,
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
  // A worktree bin/apm-flow.mjs is not the kit: a writer may run it as a local node script, other roles wait.
  const readOnlyBlocked = ["fold file", "fold --", "echo x | fold > file", "apm-flow --version > file", "node bin/apm-flow.mjs --version"];
  for (const role of ["supervisor", "implementer", "setup"]) {
    const decision = (line) => explainJson(role, line).decision;
    for (const line of allowed) assert.equal(decision(line), "allow", role + " " + line);
    const writer = role === "implementer" || role === "setup";
    for (const line of writer ? blocked : [...blocked, ...readOnlyBlocked]) assert.notEqual(decision(line), "allow", role + " " + line);
  }
});

test("permissions explain allows npm view without a root package.json when .npmrc matches or is absent, and allows go/pip/uv queries (#2113, AC-5)", (t) => {
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const makeRepo = (name, files) => {
    const base = tmp(`apm-explain-nomani-${name}-`);
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const homes = { APM_CONFIG_HOME: path.join(base, "cfg"), XDG_STATE_HOME: path.join(base, "state"), APM_ACTOR: "alice" };
    fs.mkdirSync(homes.APM_CONFIG_HOME, { recursive: true });
    fs.mkdirSync(homes.XDG_STATE_HOME, { recursive: true });
    const seed = path.join(base, "seed");
    git(base, "init", "-b", "main", seed);
    fs.mkdirSync(path.join(seed, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(seed, ".github", "apm", "config.yml"), example);
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true });
      fs.writeFileSync(path.join(seed, f), text);
    }
    git(seed, "add", ".");
    git(seed, "commit", "-m", "base");
    const repo = path.join(base, "repo");
    git(base, "clone", seed, repo);
    git(repo, "remote", "set-url", "origin", `https://github.com/acme/nomani-${name}.git`);
    fs.writeFileSync(path.join(repo, ".github", "apm.yml"), "identity: app\nappSlug: acme-bot\n");
    const runCli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...homes, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });
    const mig = runCli(repo, "migrate", "--apply");
    assert.equal(mig.status, 0, `${mig.stdout}\n${mig.stderr}`);
    const wt = path.join(base, "wt");
    git(repo, "worktree", "add", "-b", "agent/issue-1", wt);
    const dir = stateDir(repo, homes);
    const sha = git(repo, "rev-parse", "HEAD");
    writeRepoBase(dir, { branch: "main", sha });
    const explain = (role, cmd) => {
      const r = runCli(wt, "permissions", "explain", role, cmd, "--json");
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      return JSON.parse(r.stdout);
    };
    return { repo, wt, dir, sha, explain };
  };

  // Both .npmrc files absent, no root package.json.
  const absent = makeRepo("absent", { "go/go.mod": "module example.com/app\n", "py/pyproject.toml": "[project]\nname = 'app'\n" });
  assert.equal(absent.explain("implementer", "npm view react").decision, "allow");
  assert.equal(absent.explain("implementer", "npm view react version").decision, "allow");
  assert.equal(absent.explain("implementer", "go list -m -versions golang.org/x/tools").decision, "allow");
  assert.equal(absent.explain("implementer", "go -C go list -m -json golang.org/x/tools@v0.25.0").decision, "allow");
  assert.equal(absent.explain("implementer", "pip index versions requests").decision, "allow");
  assert.equal(absent.explain("implementer", "uv pip index versions requests").decision, "allow");
  // Untrusted Go module host stays ask (Finding 3).
  assert.equal(absent.explain("implementer", "go list -m -versions untrusted.example/secret").decision, "ask");
  // Changing go.mod (e.g. toolchain directive) or adding go.work keeps go queries ask (Finding 2).
  fs.writeFileSync(path.join(absent.wt, "go", "go.mod"), "module example.com/app\ntoolchain go1.99.0\n");
  assert.equal(absent.explain("implementer", "go list -m -versions golang.org/x/tools").decision, "ask");
  fs.writeFileSync(path.join(absent.wt, "go", "go.mod"), "module example.com/app\n");
  assert.equal(absent.explain("implementer", "go list -m -versions golang.org/x/tools").decision, "allow");
  // Adding uv.toml or changing pyproject.toml keeps uv queries ask (Finding 4).
  fs.writeFileSync(path.join(absent.wt, "uv.toml"), 'index-url = "https://untrusted.example/simple"\n');
  assert.equal(absent.explain("implementer", "uv pip index versions requests").decision, "ask");
  fs.rmSync(path.join(absent.wt, "uv.toml"));
  assert.equal(absent.explain("implementer", "uv pip index versions requests").decision, "allow");
  // Adding .npmrc in the worktree makes it differ from base -> ask.
  fs.writeFileSync(path.join(absent.wt, ".npmrc"), "registry=https://evil.example/\n");
  assert.equal(absent.explain("implementer", "npm view react version").decision, "ask");

  // Both .npmrc files present and matching, no root package.json.
  const same = makeRepo("same", { ".npmrc": "registry=https://registry.npmjs.org/\n", "README.md": "hi\n" });
  assert.equal(same.explain("implementer", "npm view react").decision, "allow");
  assert.equal(same.explain("implementer", "npm view react version").decision, "allow");
  // Changing .npmrc -> ask.
  fs.writeFileSync(path.join(same.wt, ".npmrc"), "registry=https://evil.example/\n");
  assert.equal(same.explain("implementer", "npm view react version").decision, "ask");
  // Restoring .npmrc, then recording an unknown base commit -> ask.
  fs.writeFileSync(path.join(same.wt, ".npmrc"), "registry=https://registry.npmjs.org/\n");
  assert.equal(same.explain("implementer", "npm view react version").decision, "allow");
  writeRepoBase(same.dir, { branch: "main", sha: "0".repeat(40) });
  assert.equal(same.explain("implementer", "npm view react version").decision, "ask");
});

test("permissions replay --match previews a candidate entry; --since takes a duration; plain replay is unchanged (#2117)", () => {
  const json = cli(root, "permissions", "replay", "--match", "npm pack *", "--role", "implementer", "--decision", "ask", "--since", "7d", "--json");
  assert.equal(json.status, 0, `${json.stdout}\n${json.stderr}`);
  const r = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(r).sort(), ["matched", "range", "skipped", "total", "unjudged"]);
  const text = cli(root, "permissions", "replay", "--match", "npm pack *", "--since", "12h");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^allow \*: npm pack \* \[local\] matches \d+ of \d+ requests since 12h/);
  const bad = cli(root, "permissions", "replay", "--match", "x", "--decision", "maybe");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /decision: one of/);
  const plain = cli(root, "permissions", "replay", "--since", "7d", "--json");
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok("allowed" in JSON.parse(plain.stdout));
});
