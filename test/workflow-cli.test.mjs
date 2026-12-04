import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

// A stub gh on PATH that records every call, so a test can prove nothing was sent to GitHub.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-"));
const log = path.join(bin, "calls.txt");
fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\necho '[]'\n`, { mode: 0o755 });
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
  for (const args of [["labels", "sync", "--bogus"], ["promote", "5", "--dry-run"], ["report", "post", "--issue", "3", "--record"], ["dispatch", "--now"], ["init", "--forse"]]) {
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
  fs.writeFileSync(path.join(repo, ".github", "apm.yml"), template.replace("[octocat]", "[alice]"));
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
  const source = fs.readFileSync(path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "utf8");
  const table = source.slice(source.indexOf("const FLAGS = {"), source.indexOf("\n};", source.indexOf("const FLAGS = {")));
  const used = new Set([...source.matchAll(/\b(?:option|flag)\("(--[a-z-]+)"/g), ...source.matchAll(/argv\.includes\("(--[a-z-]+)"\)/g)].map((m) => m[1]));
  assert.ok(used.size > 10);
  for (const name of used) assert.ok(table.includes(`"${name}":`), `${name} is read but not in FLAGS`);
});
