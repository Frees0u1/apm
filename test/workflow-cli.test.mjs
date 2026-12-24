import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { usage } from "../workflow/lib/help.mjs";
import { COMMANDS } from "../workflow/lib/manifest.mjs";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { PACKAGE_ROOT, cli, cliIn } from "./workflow-cli-helper.mjs";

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
  assert.deepEqual(CLI_COMMANDS, COMMANDS);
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
