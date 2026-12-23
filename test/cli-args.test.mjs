import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseArgs } from "../workflow/lib/cli-args.mjs";
import { FLAGS } from "../workflow/lib/cli-flags.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const T = { cmd: { "--json": false, "--by": true, "--scan": true } };

test("parseArgs separates flags, option values and positionals without touching argv", () => {
  const argv = ["cmd", "sub", "--by", "bob", "one", "--json", "two"];
  const copy = [...argv];
  const p = parseArgs(argv, T);
  assert.deepEqual(argv, copy);
  assert.equal(p.cmd, "cmd");
  assert.equal(p.sub, "sub");
  assert.deepEqual(p.rest, ["--by", "bob", "one", "--json", "two"]);
  assert.deepEqual([...p.flags], ["--json"]);
  assert.deepEqual(p.values.get("--by"), ["bob"]);
  assert.deepEqual(p.positional, ["cmd", "sub", "one", "two"]); // the option value "bob" is not a positional
  assert.deepEqual(p.tail, []);
});

test("parseArgs keeps every value of a repeated option, in order", () => {
  const p = parseArgs(["cmd", "x", "--scan", "a", "--scan", "b", "last"], T);
  assert.deepEqual(p.values.get("--scan"), ["a", "b"]);
  assert.deepEqual(p.positional, ["cmd", "x", "last"]);
});

test("parseArgs treats everything after -- as positional, even a dash-leading value, and keeps the raw tail", () => {
  const p = parseArgs(["cmd", "x", "--json", "--", "--by", "-n", "--json"], T);
  assert.deepEqual([...p.flags], ["--json"]);
  assert.equal(p.values.has("--by"), false);
  assert.deepEqual(p.positional, ["cmd", "x", "--by", "-n", "--json"]);
  assert.deepEqual(p.tail, ["--", "--by", "-n", "--json"]);
});

test("parseArgs keeps the separator and the native command in the tail of permissions run", () => {
  const p = parseArgs(["permissions", "run", "claude", "--", "-p", "hi", "--json"], FLAGS);
  assert.deepEqual(p.rest, ["claude", "--", "-p", "hi", "--json"]);
  assert.deepEqual(p.tail, ["--", "-p", "hi", "--json"]);
  assert.deepEqual(p.positional, ["permissions", "run", "claude", "-p", "hi", "--json"]);
  assert.equal(p.flags.size, 0);
});

test("parseArgs takes arity from the sub-command table first, then the command table", () => {
  const table = { cmd: { "--a": true }, "cmd sub": { "--a": false } };
  assert.deepEqual([...parseArgs(["cmd", "sub", "--a", "v"], table).flags], ["--a"]);
  assert.deepEqual(parseArgs(["cmd", "sub", "--a", "v"], table).positional, ["cmd", "sub", "v"]);
  assert.deepEqual(parseArgs(["cmd", "other", "--a", "v"], table).values.get("--a"), ["v"]);
});

test("parseArgs leaves words that are not in the table positional, and does not throw for an unknown command", () => {
  const p = parseArgs(["nope", "- rule", "-5", "--other"], FLAGS);
  assert.deepEqual(p.positional, ["nope", "- rule", "-5", "--other"]);
  assert.deepEqual(parseArgs([], FLAGS).positional, []);
});

// The commands that used to read argv[n] after the helpers spliced it now read the parsed positionals: a flag before
// the positional must not move it.
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const HOMES = { APM_CONFIG_HOME: tmp("apm-args-home-"), XDG_STATE_HOME: tmp("apm-args-state-"), APM_ACTOR: "alice" };
const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const stubBin = tmp("apm-args-gh-");
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
const NO_NETWORK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///apm-test-no-such-origin/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" };
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });

const root = tmp("apm-args-repo-");
execFileSync("git", ["init", "-q"], { cwd: root });
execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/args.git"], { cwd: root });
fs.mkdirSync(path.join(root, ".github"), { recursive: true });
fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
fs.writeFileSync(path.join(root, ".github", "apm.yml"), "identity: app\nappSlug: acme-bot\n");
assert.equal(cli(root, "migrate", "--apply").status, 0);

test("config get reads its key whether --json comes before or after it", () => {
  const after = cli(root, "config", "get", "maintainers", "--json");
  const before = cli(root, "config", "get", "--json", "maintainers");
  assert.equal(after.status, 0, after.stderr);
  assert.equal(before.stdout, after.stdout);
});

test("override add and rm read their positionals after a leading option", () => {
  const add = cli(root, "override", "add", "--by", "alice", "--reason", "t", "dispatch.capacity.implementer", "5");
  assert.equal(add.status, 0, `${add.stdout}\n${add.stderr}`);
  const ls = cli(root, "override", "ls", "--json");
  const [entry] = JSON.parse(ls.stdout);
  assert.ok(entry, ls.stdout);
  const rm = cli(root, "override", "rm", "--by", "alice", entry.id);
  assert.equal(rm.status, 0, `${rm.stdout}\n${rm.stderr}`);
  assert.deepEqual(JSON.parse(cli(root, "override", "ls", "--json").stdout), []);
});

test("hold release reads its issue number after a leading --by", () => {
  const held = cli(root, "hold", "#41", "--by", "alice", "--reason", "t", "--for", "2h");
  assert.equal(held.status, 0, `${held.stdout}\n${held.stderr}`);
  const rel = cli(root, "hold", "release", "--by", "alice", "#41");
  assert.equal(rel.status, 0, `${rel.stdout}\n${rel.stderr}`);
  assert.match(rel.stdout, /#41 no longer held/);
});
