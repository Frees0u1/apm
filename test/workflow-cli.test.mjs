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
  const used = new Set([...source.matchAll(/\b(?:options?|flag)\("(--[a-z-]+)"/g), ...source.matchAll(/argv\.includes\("(--[a-z-]+)"\)/g)].map((m) => m[1]));
  assert.ok(used.size > 10);
  for (const name of used) assert.ok(table.includes(`"${name}":`), `${name} is read but not in FLAGS`);
});

test("cli: one watch per repository, acks on disk, and a watch whose overseer was replaced ends", async () => {
  const { spawn } = await import("node:child_process");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"));
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm.yml"), template.replace("[octocat]", "[alice]"));
  // A temporary state directory: never the live one of an overseer running on this machine.
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
  const start = (...args) => {
    const p = spawn(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, env });
    const out = { stdout: "", stderr: "", code: null };
    p.stdout.on("data", (d) => (out.stdout += d));
    p.stderr.on("data", (d) => (out.stderr += d));
    out.done = new Promise((r) => p.on("exit", (code) => r((out.code = code))));
    return { p, out };
  };
  const dir = run("state").stdout.trim();
  assert.ok(dir.startsWith(state));
  const lock = path.join(dir, "watch.json");
  const until = async (cond, what) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(cond(), what);
  };

  const id = /overseer (\w+) online/.exec(run("overseer", "claim").stdout)[1];
  const first = start("watch", "--id", id, "--interval", "1");
  await until(() => fs.existsSync(lock), "the first watch takes the lock");
  // The second exits at once with "already watching" and its own exit code; the first keeps running.
  const second = run("watch", "--id", id);
  assert.equal(second.status, 4, second.stderr);
  assert.match(second.stderr, /already watching: pid \d+ on .* since .*\(overseer \w+\)/);
  assert.equal(first.out.code, null);
  // A watch for an id that is not the claim is refused before it touches the lock.
  const wrong = run("watch", "--id", "nope");
  assert.equal(wrong.status, 5);
  assert.match(wrong.stderr, new RegExp(`overseer nope does not hold the claim \\(overseer ${id} does\\)`));
  // While an overseer is online, a watch without its id is refused: it would hold the overseer's lock.
  const anonymous = run("watch");
  assert.equal(anonymous.status, 5);
  assert.match(anonymous.stderr, /owns the watch; run apm-flow watch --id/);
  // ack: checked syntax, recorded on disk, refused for an id that is not the claim.
  assert.equal(run("ack", "27").status, 2);
  assert.equal(run("ack", "--id", "nope", "27:land").status, 5);
  assert.equal(run("ack", "27:land").status, 5, "while an overseer is online, only it acks");
  const ack = run("ack", "--id", id, "#27:comment@2026-12-04T10:00:00Z 28:land");
  assert.equal(ack.status, 0, ack.stderr);
  assert.match(ack.stdout, /acked 27:comment@2026-12-04T10:00:00Z, 28:land/);
  // Another overseer takes over: the old watch ends at its next pass, without removing anything but its own lock.
  const other = /overseer (\w+) online/.exec(run("overseer", "claim", "--force").stdout)[1];
  await first.out.done;
  assert.equal(first.out.code, 5, first.out.stderr);
  assert.match(first.out.stderr, new RegExp(`overseer ${id} does not hold the claim \\(overseer ${other} does\\)`));
  assert.ok(!fs.existsSync(lock), "the ended watch released its lock");
  // An interrupted watch releases its lock; a lock left by a dead pid does not block the next watch.
  const third = start("watch", "--id", other, "--interval", "1");
  await until(() => fs.existsSync(lock), "the new overseer's watch takes the lock");
  third.p.kill("SIGTERM");
  await third.out.done;
  assert.ok(!fs.existsSync(lock), "released on SIGTERM");
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, id: other, host: os.hostname(), token: "x", since: new Date().toISOString(), seen: new Date().toISOString(), intervalMs: 1000 }));
  const fourth = start("watch", "--id", other, "--interval", "1");
  await until(() => /took over the watch lock from pid 999999/.test(fourth.out.stderr), "takes over a dead pid's lock");
  fourth.p.kill("SIGINT");
  await fourth.out.done;
  assert.ok(!fs.existsSync(lock));
});

test("cli: report start marks an agent running in agents.md; a claim inside Paseo records its agent id", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const env = { ...process.env, XDG_STATE_HOME: state, PASEO_AGENT_ID: "paseo-ov", PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    const dir = run("state").stdout.trim();
    const r = run("report", "start", "--issue", "28", "--role", "implementer", "--agent", "a1", "--provider", "agy:gemini");
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), /^#28 implementer running -> report · since \S+ · id:a1 · provider:agy:gemini · run:[0-9a-f]{12}\n$/);
    assert.notEqual(run("report", "start", "--issue", "28", "--role", "boss", "--agent", "a1").status, 0);
    assert.notEqual(run("report", "start", "--issue", "28", "--role", "implementer").status, 0);
    assert.equal(run("overseer", "claim").status, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "overseer.json"), "utf8")).paseoAgentId, "paseo-ov");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("cli: a verifier report on a PR replaces the running line of the issue --number names", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (args, input) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env, input });
    const dir = run(["state"]).stdout.trim();
    assert.equal(run(["report", "start", "--issue", "28", "--role", "verifier", "--agent", "v1", "--provider", "claude"]).status, 0);
    const msg = 'Verdict.\n\n```apm-report\n{"v":1,"role":"verifier","issue":null,"pr":30,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\n```\n';
    const r = run(["report", "parse", "--record", "--number", "28"], msg);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), /^#28 verifier pass -> maintainer · since \S+ · id:v1 · provider:claude\n$/);
    // A setup report names no PR: it stays on the setup line even with --number.
    const setup = '```apm-report\n{"v":1,"role":"setup","issue":null,"pr":null,"status":"ready","next":"none","needs":null,"summary":"ok"}\n```\n';
    assert.equal(run(["report", "parse", "--record", "--number", "5"], setup).status, 0);
    assert.match(fs.readFileSync(path.join(dir, "agents.md"), "utf8"), /^setup setup ready -> none/m);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("cli: report start after a missed report keeps it counted, so a second miss is stuck", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (args, input = "") => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env, input });
    run(["report", "start", "--issue", "9", "--role", "implementer", "--agent", "a1"]);
    assert.equal(run(["report", "parse", "--record", "--role", "implementer", "--number", "9"], "no block").status, 1);
    const again = run(["report", "start", "--issue", "9", "--role", "implementer", "--agent", "a1"]);
    assert.match(again.stdout, /stays invalid/);
    assert.equal(run(["report", "parse", "--record", "--role", "implementer", "--number", "9"], "still no block").status, 3);
    // A replacement agent starts a fresh line.
    assert.match(run(["report", "start", "--issue", "9", "--role", "implementer", "--agent", "a2"]).stdout, /running · id:a2/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("cli: status warns when an overseer is online without a live watch, and stays quiet with a live watch", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github"));
    const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
    fs.writeFileSync(path.join(repo, ".github", "apm.yml"), template.replace("[octocat]", "[alice]"));
    const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
    const dir = run("state").stdout.trim();
    const lock = path.join(dir, "watch.json");

    // No overseer online: no warning.
    const offline = run("status", "--fast");
    assert.equal(offline.status, 0, offline.stderr);
    assert.doesNotMatch(offline.stdout, /No watch is running/);

    // Overseer online and no watch.json: prints the warning.
    const id = /overseer (\w+) online/.exec(run("overseer", "claim").stdout)[1];
    const missing = run("status", "--fast");
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, new RegExp(`No watch is running for overseer ${id}`));

    // Stale watch.json (dead pid): prints the warning.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(lock, JSON.stringify({ pid: deadPid, id, host: os.hostname(), token: "x", since: new Date().toISOString(), seen: new Date().toISOString(), intervalMs: 120000 }));
    const dead = run("status", "--fast");
    assert.equal(dead.status, 0, dead.stderr);
    assert.match(dead.stdout, new RegExp(`No watch is running for overseer ${id}`));

    // Stale watch.json (expired heartbeat): prints the warning.
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, id, host: os.hostname(), token: "x", since: old, seen: old, intervalMs: 120000 }));
    const stale = run("status", "--fast");
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stdout, new RegExp(`No watch is running for overseer ${id}`));

    // Live watch.json: warning is not printed.
    const now = new Date().toISOString();
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, id, host: os.hostname(), token: "x", since: now, seen: now, intervalMs: 120000 }));
    const live = run("status", "--fast");
    assert.equal(live.status, 0, live.stderr);
    assert.doesNotMatch(live.stdout, /No watch is running/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});
