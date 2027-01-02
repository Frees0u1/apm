// The coverage-gaps adapter of the replay library (workflow/spec/report.md, "Replay runs"): real temporary git
// repositories, real `sh` commands, wrapped process spawns. Temporary folders only: no port, no socket, no network.
import assert from "node:assert/strict";
import { execFileSync, spawn as realSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { detectCoverageGaps, readRootFiles, SAMPLE_CLASS } from "../scripts/eva/coverage-gaps.mjs";
import { caseId } from "../scripts/eva/experiments/cases.mjs";
import { normalizeCommands, runReplay } from "../scripts/eva/experiments/replay.mjs";
import { settingsPath } from "../workflow/lib/config/paths.mjs";
import { experimentDir } from "../workflow/lib/eva-gate.mjs";

const SLUG = "acme/gadgets";
let tmp;
let env;
let src;
let shaA;
let shaB;
let ref;

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
const dir = () => experimentDir({ env, slug: SLUG, capability: "replay" });
const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);

// One function with nine `if` statements (complexity 10). Its source has 12 lines.
const SOURCE = `export function f(x) {\n${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `  if (x === ${n}) return ${n};`).join("\n")}\n  return 0;\n}\n`;
// An LCOV file for SOURCE: one DA record per line, one BRDA record per `if`. `missed` is the line of the branch that no test took.
const lcovOf = (missed) => {
  const da = Array.from({ length: 12 }, (_, i) => `DA:${i + 1},1`);
  const br = Array.from({ length: 9 }, (_, i) => `BRDA:${i + 2},0,0,${i + 2 === missed ? 0 : 1}`);
  return ["SF:scripts/gap.mjs", ...da, ...br, "end_of_record", ""].join("\n");
};

function mkCase({ base, expected, pair }) {
  const rec = { v: "1.1", class: SAMPLE_CLASS, kind: "eva.case", repository: SLUG, base, expected, pair, group: "g1", split: "train", source: "coverage-gaps", environment: { node: 22, detector: { id: "coverage-gaps", version: "1.0-cc1" }, input: { kind: "eva.sample", v: 1 } }, input: { kind: "eva.sample", ref, path: "scripts/gap.mjs" } };
  rec.id = caseId(rec);
  return rec;
}
function pair() {
  const detect = mkCase({ base: shaA, expected: "detect", pair: "p" });
  const clean = mkCase({ base: shaB, expected: "clean", pair: "p" });
  detect.pair = clean.id;
  clean.pair = detect.id;
  return [detect, clean];
}
const COMMANDS = { setup: "true", coverage: { command: "mkdir -p out && cp lcov.info out/lcov.info", lcov: "out/lcov.info" } };
const run = (over = {}) => runReplay({ env, slug: SLUG, cases: pair(), sourceRoot: src, commands: COMMANDS, attempts: 1, ...over });
const outcomes = (result) => result.cases.map((c) => [c.outcome, c.reason ?? null]);
const kinds = (result) => [...new Set(outcomes(result).map((o) => o.join(":")))];

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-replay-cov-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  fs.writeFileSync(settingsPath(env), `profiles: {default: default}\nrepos:\n  ${SLUG}:\n    experiments:\n      eva: {enabled: true, replay: true}\n`);
  src = path.join(tmp, "source");
  fs.mkdirSync(path.join(src, "scripts"), { recursive: true });
  git(src, "init", "-q");
  fs.writeFileSync(path.join(src, "scripts", "gap.mjs"), SOURCE);
  // At shaA the branch of line 5 is not covered. At shaB all branches are covered.
  fs.writeFileSync(path.join(src, "lcov.info"), lcovOf(5));
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "gap");
  shaA = git(src, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(src, "lcov.info"), lcovOf(0));
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "covered");
  shaB = git(src, "rev-parse", "HEAD");
  const files = [{ path: "scripts/gap.mjs", text: SOURCE }];
  ref = detectCoverageGaps({ repository: SLUG, revision: shaA, files, coverage: { revision: shaA, lcov: lcovOf(5) } }).samples[0].id;
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("AC-1 (#2942): a known gap gives detected, the control where the branch is covered gives cleanPass; setup runs before the coverage command", async () => {
  const calls = [];
  const { result } = await run({ spawn: (...a) => (calls.push(a), realSpawn(...a)) });
  assert.deepEqual(outcomes(result).sort(), [["cleanPass", null], ["detected", null]]);
  assert.ok(result.cases.every((c) => c.class === SAMPLE_CLASS));
  const sh = calls.filter(([cmd]) => cmd === "sh").map(([, args]) => args[1]);
  assert.deepEqual(sh, ["true", COMMANDS.coverage.command, "true", COMMANDS.coverage.command]);
  const worker = calls.filter(([cmd]) => cmd === process.execPath);
  assert.equal(worker.length, 2);
  assert.ok(JSON.parse(worker[0][1][1]).lcov.endsWith(path.join("repo", "out", "lcov.info")));
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});

test("AC-1 (#2942): the scan of a tree and an LCOV file finds the sample with the real detector, with no process", () => {
  const root = path.join(tmp, "tree");
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts", "gap.mjs"), SOURCE);
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "node_modules", "x.mjs"), SOURCE);
  const { files, root: roots } = readRootFiles(root);
  assert.deepEqual(files.map((f) => f.path), ["scripts/gap.mjs"]);
  const found = detectCoverageGaps({ repository: SLUG, revision: shaA, files, coverage: { revision: shaA, lcov: lcovOf(5) }, root: roots });
  assert.deepEqual(found.samples.map((s) => s.id), [ref]);
  assert.deepEqual(detectCoverageGaps({ repository: SLUG, revision: shaA, files, coverage: { revision: shaA, lcov: lcovOf(0) }, root: roots }).samples, []);
});

test("AC-2 (#2942): with no coverage key the case is unreplayable (command-missing), with no clone and no process", async () => {
  const calls = [];
  const spawn = (...a) => (calls.push(a), realSpawn(...a));
  const bad = [undefined, {}, { setup: "true" }, { coverage: { command: "true" } }, { coverage: { command: "true", lcov: "../x.info" } }, { coverage: { command: "true", lcov: "/tmp/x.info" } }, { coverage: { command: " ", lcov: "a" } }];
  for (const commands of bad) {
    const { result } = await run({ commands, spawn });
    assert.deepEqual(kinds(result), ["unreplayable:command-missing"], JSON.stringify(commands));
  }
  assert.equal(calls.length, 0);
  assert.equal(normalizeCommands({ coverage: { command: "c", lcov: "out/a.info" } }).coverage.lcov, "out/a.info");
});

test("AC-2 (#2942): no LCOV written, an LCOV that is no file, or an LCOV that leaves the clone is unreplayable (detector-error), never missed", async () => {
  const outside = path.join(tmp, "outside.info");
  fs.writeFileSync(outside, lcovOf(5));
  const cases = [
    { command: "true", lcov: "out/none.info" },
    { command: "mkdir -p out/dir.info", lcov: "out/dir.info" },
    { command: `mkdir -p out && ln -s "${outside}" out/link.info`, lcov: "out/link.info" },
  ];
  for (const coverage of cases) {
    const { result } = await run({ commands: { coverage } });
    assert.deepEqual(kinds(result), ["unreplayable:detector-error"], coverage.command);
    assert.ok(result.cases.every((c) => c.outcome !== "missed"));
  }
  // An LCOV file that exists but holds no usable record of the case file is no proof that the gap is absent: unreplayable, not missed.
  const unusable = [
    { command: "mkdir -p out && : > out/e.info", lcov: "out/e.info" },
    { command: "mkdir -p out && printf 'SF:other/x.mjs\\nend_of_record\\n' > out/e.info", lcov: "out/e.info" },
    { command: "mkdir -p out && printf 'not lcov at all\\n' > out/e.info", lcov: "out/e.info" },
  ];
  for (const coverage of unusable) {
    const { result } = await run({ commands: { coverage } });
    assert.deepEqual(kinds(result), ["unreplayable:detector-error"], coverage.command);
  }
  // A worker that cannot read the LCOV or that fails is detector-error too.
  const fail = (cmd, args, opts) => (cmd === process.execPath ? realSpawn(process.execPath, ["-e", "process.exit(1)"], opts) : realSpawn(cmd, args, opts));
  assert.deepEqual(kinds((await run({ spawn: fail })).result), ["unreplayable:detector-error"]);
});

test("AC-2 (#2942): a failing coverage command is no finding: the LCOV it wrote still counts; a failing setup is setup-failed", async () => {
  const commands = { coverage: { command: `${COMMANDS.coverage.command}; exit 1`, lcov: "out/lcov.info" } };
  assert.deepEqual(outcomes((await run({ commands })).result).sort(), [["cleanPass", null], ["detected", null]]);
  const setup = (await run({ commands: { ...COMMANDS, setup: "exit 3" } })).result;
  assert.deepEqual(kinds(setup), ["unreplayable:setup-failed"]);
});

test("AC-5 (#2942): the coverage command and the worker run under the env allowlist, the repository-command flag and the meter watch", async () => {
  const seen = [];
  const watched = [];
  const meter = { allow: () => true, watch: (child, { scratch }) => (watched.push(scratch), { stop: () => null }) };
  const spawn = (cmd, args, opts) => (seen.push({ cmd, opts }), realSpawn(cmd, args, opts));
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "t1";
  try {
    await run({ spawn, meter });
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
  }
  const mine = seen.filter((s) => s.cmd === "sh" || s.cmd === process.execPath);
  assert.equal(mine.length, 6, "setup, coverage command and worker of both cases");
  for (const { cmd, opts } of mine) {
    assert.deepEqual(Object.keys(opts.env).filter((k) => !["PATH", "HOME", "LANG", "TZ", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "TMPDIR", "TMP", "TEMP"].includes(k)), []);
    assert.equal(opts.repoCommand, cmd === "sh" ? true : undefined);
    assert.ok(opts.cwd.endsWith(`${path.sep}repo`));
  }
  assert.equal(watched.length, 10, "clone, checkout, setup, coverage and worker of both cases are watched");
});

test("AC-5 (#2942): a limit that the meter reports, or a signal exit of the coverage command, is budget and stops the run", async () => {
  // The watched children of the first case are: clone, checkout, setup, coverage command (the fourth), worker.
  let n = 0;
  const spent = { allow: () => true, watch: (child, { report }) => (++n === 4 && queueMicrotask(() => report("cpuTime")), { stop: () => null }) };
  const a = (await run({ meter: spent, killGraceMs: 50 })).result;
  assert.deepEqual([a.stopped, a.limit], ["budget", "cpuTime"]);
  assert.ok(a.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"));
  for (const [code, limit] of [[152, "cpuTime"], [137, "memory"], [153, "disk"]]) {
    const { result } = await run({ commands: { coverage: { command: `exit ${code}`, lcov: "out/lcov.info" } } });
    assert.deepEqual([result.stopped, result.limit], ["budget", limit], `exit ${code}`);
    assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"), `exit ${code}`);
  }
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});
