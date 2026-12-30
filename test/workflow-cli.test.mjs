import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { usage } from "../workflow/lib/help.mjs";
import { COMMANDS } from "../workflow/lib/manifest.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { PACKAGE_ROOT, cli, cliIn } from "./workflow-cli-helper.mjs";

test("follow-up edit validates before writing and applies hints in order", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  const run = (...args) => cliIn(repo, "follow-up", ...args, { XDG_STATE_HOME: repo });
  const added = run("add", "--title", "Old", "--question", "Q", "--hint", "old");
  assert.equal(added.status, 0, added.stderr);
  const edit = (...args) => run("edit", "fu-1", ...args, "--json");
  const saved = edit("--title", "New", "--question", "When?", "--subject", "5", "--until", "2027-01-01",
    "--add-hint", "c", "--hint", "a", "--hint", "b", "--by", "editor");
  assert.equal(saved.status, 0, saved.stderr);
  const record = JSON.parse(saved.stdout);
  assert.deepEqual(record.hints, ["a", "b", "c"]);
  assert.equal(record.updatedBy, "editor");
  assert.equal(record.subject, 5);
  assert.equal(record.until, "2027-01-01");
  assert.match(run("show", "fu-1").stdout, /updated: .* by editor/);
  assert.deepEqual(JSON.parse(run("list", "--json").stdout), [record]);
  assert.equal(edit("--by", "other").stdout, saved.stdout);
  const file = path.join(repo, "apm", "local-" + path.basename(repo), "follow-ups.json");
  const before = fs.statSync(file, { bigint: true }).mtimeNs;
  assert.equal(run("edit", "fu-99", "--title", "missing").status, 1);
  for (const args of [
    ["--title", ""], ["--question", " "], ["--hint", ""], ["--add-hint", " "], ["--by", ""],
    ["--title", "Valid", "--title", ""],
    ["--subject", "0"], ["--until", "2027-02-29"], ["--subject", "1", "--no-subject"],
    ["--until", "2027-01-01", "--no-until"], ["--hint", "x", "--clear-hints"], ["--title"],
  ]) assert.equal(edit(...args).status, 1, args.join(" "));
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before);
  assert.deepEqual(JSON.parse(edit("--add-hint", "d").stdout).hints, ["a", "b", "c", "d"]);
  const cleared = JSON.parse(edit("--no-subject", "--no-until", "--clear-hints", "--add-hint", "x").stdout);
  assert.deepEqual(cleared.hints, ["x"]);
  assert.equal(cleared.subject, null);
  assert.equal(cleared.until, null);
  assert.deepEqual(JSON.parse(edit("--clear-hints").stdout).hints, []);
});

test("cli: --help prints usage and writes nothing", () => {
  const r = cli("labels", "sync", "--help");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /labels sync \[--prune\] \[--dry-run\]/);
  assert.equal(r.calls, "");
  // One command's -h starts the real command line; the walk over every command reads the usage text it prints.
  const h = cli("profile", "-h");
  assert.equal(h.status, 0);
  assert.equal(h.stdout.trimEnd(), usage("profile"));
  assert.equal(h.calls, "");
  for (const cmd of COMMANDS.filter((c) => !["help", "version"].includes(c))) {
    const text = usage(cmd);
    assert.match(text, /^Usage:\n/, cmd);
    assert.match(text, new RegExp(`^  ${cmd}\\b`, "m"), cmd);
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
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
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
