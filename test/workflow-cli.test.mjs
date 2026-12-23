import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { stateDirFrom } from "./state-dir-helper.mjs";

// A stub gh on PATH that records every call, so a test can prove nothing was sent to GitHub.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-"));
const log = path.join(bin, "calls.txt");
// `gh api user` answers STUB_GH_LOGIN (fails when unset); anything else answers `[]`.
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nif [ "$1 $2" = "api user" ]; then\n  [ -n "$STUB_GH_LOGIN" ] && echo "$STUB_GH_LOGIN" && exit 0\n  exit 1\nfi\necho '[]'\n`, { mode: 0o755 });
const cliIn = (cwd, ...args) => {
  fs.rmSync(log, { force: true });
  const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
};
const cli = (...args) => cliIn(PACKAGE_ROOT, ...args);

test("cli: --help prints usage and writes nothing", () => {
  const r = cli("labels", "sync", "--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /labels sync \[--prune\] \[--dry-run\]/);
  assert.equal(r.calls, "");
  for (const cmd of CLI_COMMANDS.filter((c) => !["help", "version"].includes(c))) {
    const h = cli(cmd, "-h");
    assert.equal(h.status, 0, cmd);
    assert.match(h.stdout, new RegExp(`^  ${cmd}\\b`, "m"), cmd);
  }
});

test("cli: an unknown flag is a usage error (exit 2) before anything runs", () => {
  for (const args of [["labels", "sync", "--bogus"], ["promote", "5", "--dry-run"], ["report", "parse", "--record"], ["status", "--now"], ["init", "--forse"]]) {
    const r = cli(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.match(r.stderr, /unknown flag/);
    assert.equal(r.calls, "", args.join(" "));
  }
  // An option's value is not mistaken for a flag, and known flags pass.
  const t = cli("report", "template", "--role", "implementer", "--status", "failed", "--issue", "3");
  assert.equal(t.status, 0);
  assert.match(t.stdout, /"next": "retry"/);
});

test("cli: after `--` everything is positional, so an entry may start with a dash", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"));
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), template.replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  fs.mkdirSync(path.join(repo, ".github", "apm"));
  fs.writeFileSync(path.join(repo, ".github", "apm", "verifier-memory.md"), MEMORY_TEMPLATE);
  const r = cliIn(repo, "memory", "add", "--section", "pitfalls", "--", "- a rule --json");
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(repo, ".github", "apm", "verifier-memory.md"), "utf8"), /a rule --json/);
  // Without `--`: "- b rule" is not flag-shaped, so it is a value; "-x" is, and the error says how to pass it.
  assert.equal(cliIn(repo, "memory", "add", "--section", "pitfalls", "- b rule").status, 0);
  const flagLike = cliIn(repo, "memory", "add", "--section", "pitfalls", "-x");
  assert.equal(flagLike.status, 2);
  assert.match(flagLike.stderr, /put `--` before a value that starts with -/);
});

test("cli: every flag the commands read is in FLAGS", () => {
  // bin/cli.mjs and the handler modules it dispatches to (workflow/lib/cli/).
  const handlers = path.join(PACKAGE_ROOT, "workflow", "lib", "cli");
  const files = [path.join(PACKAGE_ROOT, "bin", "cli.mjs"), ...fs.readdirSync(handlers).filter((f) => f.endsWith(".mjs")).map((f) => path.join(handlers, f))];
  assert.ok(files.length >= 5, "the scan reads bin/cli.mjs and the handler modules");
  const source = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const flagsSource = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "cli-flags.mjs"), "utf8");
  const table = flagsSource.slice(flagsSource.indexOf("export const FLAGS = {"));
  const used = new Set([...source.matchAll(/\b(?:option|flag)\("(--[a-z-]+)"/g), ...source.matchAll(/argv\.includes\("(--[a-z-]+)"\)/g)].map((m) => m[1]));
  assert.ok(used.size > 10);
  for (const name of used) assert.ok(table.includes(`"${name}":`), `${name} is read but not in FLAGS`);
});

test("cli: work handback takes every flag its command line reads (the board passes them, #944)", () => {
  const source = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "cli-flags.mjs"), "utf8");
  const line = source.split("\n").find((l) => l.includes('"work handback": {'));
  assert.ok(line, "FLAGS has a work handback entry");
  for (const flag of ["--agent", "--no-agent", "--anyway", "--check", "--json", "--by"]) assert.ok(line.includes(`"${flag}":`), `${flag} is allowed`);
});

test("cli: supervisor start claims and prints the session's facts in one call; checkpoint fails while a decision is open", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
    useLocalProfile(repo);
    const env = { ...process.env, PASEO_AGENT_ID: "paseo-ov", PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    const dir = stateDirFrom(run("state"));
    assert.equal(run("rules", "add", "Land docs-only PRs without asking").status, 0);
    const started = Date.now();
    const r = run("supervisor", "start");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - started < 10_000, "supervisor start returns within 10 s");
    for (const part of [/^supervisor [0-9a-f]{8} online/, /^Profile +default/m, /^Briefs +to this session's agent paseo-ov/m, /^Quota/m, /^Rules\n {2}rule-\S+ +rule: Land docs-only PRs/m, /^Open decisions +none/m, /^Runs +none running/m, /^Summary +no snapshot yet/m]) assert.match(r.stdout, part);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "supervisor-session.json"), "utf8")).paseoAgentId, "paseo-ov");
    const again = run("supervisor", "start");
    assert.equal(again.status, 0, "the same Paseo session starting again resumes its claim");
    assert.match(again.stdout, /online \(claim refreshed\)/);
    const other = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "start"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-other" } });
    assert.equal(other.status, 1, "a second session is refused while the first is online");
    assert.equal(run("supervisor", "checkpoint").status, 0);
    const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
    requestDecision(dir, { kind: "stalled", key: "stall:x", ref: { pr: 5 }, question: "Run x was lost twice.", options: [{ id: "retry", label: "Run the verifier again", effect: "a fresh run" }, { id: "hold", label: "Hold PR #5", effect: "a runtime hold" }] });
    const c = run("supervisor", "checkpoint");
    assert.equal(c.status, 1);
    assert.match(c.stdout, /1 decision\(s\) unanswered[\s\S]*apm-flow decide d-1 <retry\|hold>/);
    assert.equal(run("supervisor", "mode", "autopilot").status, 2, "an agent session cannot switch supervisor mode");
    const modeFile = path.join(dir, "supervisor-mode.json");
    const read = run("supervisor", "mode", "--json");
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(Object.keys(JSON.parse(read.stdout)).sort(), ["mode", "source"]);
    assert.equal(fs.existsSync(modeFile), false, "reading the mode writes nothing");
    for (const args of [["autopilot", "--json"], ["--json", "autopilot"], ["--by", "alice", "autopilot"]]) {
      assert.equal(run("supervisor", "mode", ...args).status, 2, `an agent session cannot switch the mode with ${args.join(" ")}`);
    }
    assert.equal(fs.existsSync(modeFile), false);
    const asMaintainer = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--by", "alice", "autopilot"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(asMaintainer.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).by, "alice");
    const maintainerRead = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--json"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(JSON.parse(maintainerRead.stdout).mode, "autopilot");
    const byOnly = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "supervisor", "mode", "--by", "idle"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "", APM_IDENTITY: "human" } });
    assert.equal(byOnly.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(modeFile, "utf8")).mode, "autopilot", "--by <value> alone changes nothing");
    assert.equal(run("decide", "d-1", "retry").status, 0);
    assert.equal(run("supervisor", "checkpoint").status, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("cli: decide answers a maintainer-only decision as the gh login when it is a listed maintainer, and refuses anyone else", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/gadgets.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
    useLocalProfile(repo);
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    for (const k of ["PASEO_AGENT_ID", "APM_ROLE", "ANTIGRAVITY_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "APM_IDENTITY"]) delete env[k];
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    const dir = stateDirFrom(run("state"));
    const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
    const ask = (issue) => requestDecision(dir, { kind: "implementer-handoff", key: `handoff:${issue}`, ref: { issue }, question: `Move #${issue}?`, options: [{ id: "model-1", label: `Move #${issue} to codex`, effect: "pinned to codex" }, { id: "wait", label: "Keep claude and wait", effect: "nothing changes" }], maintainerOnly: true });
    ask(12);
    env.STUB_GH_LOGIN = "alice";
    const ok = run("decide", "d-1", "model-1");
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /d-1: model-1/);
    ask(13);
    env.STUB_GH_LOGIN = "mallory";
    const refused = run("decide", "d-2", "model-1", "--by", "alice");
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /not in configured maintainers/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
