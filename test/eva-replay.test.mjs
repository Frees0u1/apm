// The replay library (workflow/spec/report.md, "Replay runs"): real temporary git repositories, fake or wrapped process spawns.
// Temporary folders only: no port, no socket, no network.
import assert from "node:assert/strict";
import { execFileSync, spawn as realSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { scanLinks } from "../scripts/eva/doc-links.mjs";
import { caseId } from "../scripts/eva/experiments/cases.mjs";
import { REPLAY_FILE, childEnv, classifyAttempt, runReplay, summarize } from "../scripts/eva/experiments/replay.mjs";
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
const grant = () => fs.writeFileSync(settingsPath(env), `profiles: {default: default}\nrepos:\n  ${SLUG}:\n    experiments:\n      eva: {enabled: true, replay: true}\n`);
const dir = () => experimentDir({ env, slug: SLUG, capability: "replay" });
const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);

function mkCase({ base, ref: r, expected, pair, detector = "doc-links", kind = "eva.sample", split = "train", cls }) {
  const rec = { v: cls ? "1.1" : "1.0", ...(cls ? { class: cls } : {}), kind: "eva.case", repository: SLUG, base, expected, pair, group: "g1", split, source: detector, environment: { node: 22, detector: { id: detector, version: "0.1.0" }, input: { kind, v: 1 } }, input: { kind, ref: r, path: "docs/a.md" } };
  rec.id = caseId(rec);
  return rec;
}
// One pair: a detect case at the commit with the broken link and a clean case at the commit that fixes it.
function pair(over = {}) {
  const detect = mkCase({ base: shaA, ref, expected: "detect", pair: "p", ...over });
  const clean = mkCase({ base: shaB, ref, expected: "clean", pair: "p", ...over });
  detect.pair = clean.id;
  clean.pair = detect.id;
  return [detect, clean];
}
const snapshot = () => ({
  worktrees: git(src, "worktree", "list"),
  refs: git(src, "for-each-ref"),
  hooks: names(path.join(src, ".git", "hooks")),
  status: git(src, "status", "--porcelain"),
  config: git(src, "config", "--local", "--list"),
  top: names(src),
});
// A spawn that runs the detector worker as a different script, to break the adapter on purpose.
const withWorker = (script) => (cmd, args, opts) => (cmd === process.execPath ? realSpawn(process.execPath, ["-e", script], opts) : realSpawn(cmd, args, opts));
const run = (over = {}) => runReplay({ env, slug: SLUG, cases: pair(), sourceRoot: src, ...over });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-replay-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  grant();
  src = path.join(tmp, "source");
  fs.mkdirSync(path.join(src, "docs"), { recursive: true });
  git(src, "init", "-q");
  fs.writeFileSync(path.join(src, "docs", "a.md"), "See [the guide](missing.md).\n");
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "broken link");
  shaA = git(src, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(src, "docs", "missing.md"), "# Guide\n");
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "fix link");
  shaB = git(src, "rev-parse", "HEAD");
  ref = scanLinks({ root: src, revision: shaA, repository: SLUG }).samples[0].id;
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("AC-1, AC-2, AC-9: a broken link replays as detected and its fix as cleanPass, in a clone that leaves the source alone", async () => {
  const before = snapshot();
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return realSpawn(cmd, args, opts);
  };
  const { result } = await run({ spawn, clock: () => Date.parse("2026-12-20T00:00:00Z") });
  assert.deepEqual(result.cases.map((c) => c.outcome).sort(), ["cleanPass", "detected"]);
  assert.equal(result.at, "2026-12-20T00:00:00.000Z");
  assert.deepEqual(result.cases.map((c) => c.class), ["missing-local-target", "missing-local-target"]);
  assert.deepEqual(result.quarantine, []);
  const clone = calls.find((c) => c.cmd === "git" && c.args.includes("clone"));
  for (const flag of ["--no-hardlinks", "--no-checkout"]) assert.ok(clone.args.includes(flag), flag);
  const checkout = calls.find((c) => c.cmd === "git" && c.args.includes("checkout"));
  assert.ok(checkout.args.includes("--detach"));
  assert.ok(checkout.args.some((a) => /^core\.hooksPath=.+/.test(a)));
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(names(dir()), ["clones", REPLAY_FILE]);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  const stored = JSON.parse(fs.readFileSync(path.join(dir(), REPLAY_FILE), "utf8"));
  assert.equal(stored.kind, "eva.replay");
  assert.equal(stored.repository, SLUG);
});

test("AC-2: an adapter that is broken on purpose gives missed or falseAlarm for the same pair", async () => {
  const none = 'console.log(JSON.stringify({ok:true,ids:[],classes:{},failed:[]}))';
  const missed = (await run({ spawn: withWorker(none) })).result;
  assert.deepEqual(missed.cases.map((c) => c.outcome).sort(), ["cleanPass", "missed"]);
  const all = `console.log(JSON.stringify({ok:true,ids:[${JSON.stringify(ref)}],classes:{},failed:[]}))`;
  const alarm = (await run({ spawn: withWorker(all) })).result;
  assert.deepEqual(alarm.cases.map((c) => c.outcome).sort(), ["detected", "falseAlarm"]);
});

test("AC-3: a rate with no denominator is null, unstable cases stay out of the rates, and the splits stay apart", () => {
  const row = (outcome, split, detector = "doc-links", cls = "c") => ({ outcome, split, detector, class: cls });
  const s = summarize([row("detected", "train"), row("missed", "train"), row("unstable", "holdout"), row("unreplayable", "holdout"), row("cleanPass", "train")]);
  assert.equal(s.bySplit.train.detectionRate, 0.5);
  assert.equal(s.bySplit.train.falseAlarmRate, 0);
  assert.equal(s.bySplit.holdout.detectionRate, null);
  assert.equal(s.bySplit.holdout.falseAlarmRate, null);
  assert.equal(s.bySplit.holdout.unstable, 1);
  assert.equal(s.bySplit.holdout.unreplayable, 1);
  assert.equal(s.byDetector["doc-links"].detected, 1);
  assert.equal(s.byClass.c.missed, 1);
});

test("AC-3: the stored split of each case is used", async () => {
  const [d, c] = pair({ split: "holdout" });
  const { result } = await run({ cases: [d, c] });
  assert.deepEqual(Object.keys(result.counts.bySplit), ["holdout"]);
  assert.equal(result.counts.bySplit.holdout.detected, 1);
});

test("AC-4: an ESLint config that cannot load at base is never missed", async () => {
  fs.writeFileSync(path.join(src, "eslint-suppressions.json"), JSON.stringify({ "src/a.js": { "no-console": { count: 1 } } }));
  fs.mkdirSync(path.join(src, "src"));
  fs.writeFileSync(path.join(src, "src", "a.js"), "console.log(1);\n");
  fs.writeFileSync(path.join(src, "eslint.config.mjs"), 'import missing from "eva-replay-missing-package";\nexport default [missing];\n');
  git(src, "add", ".");
  git(src, "commit", "-q", "-m", "eslint");
  const base = git(src, "rev-parse", "HEAD");
  const d = mkCase({ base, ref: "unseen-ref", expected: "detect", pair: "p", detector: "eslint-suppressions" });
  const c = mkCase({ base: shaB, ref: "unseen-ref", expected: "clean", pair: "p", detector: "eslint-suppressions" });
  d.pair = c.id;
  c.pair = d.id;
  const { result } = await run({ cases: [d, c], attempts: 1 });
  const out = Object.fromEntries(result.cases.map((x) => [x.id, x]));
  assert.equal(out[d.id].outcome, "unreplayable");
  assert.equal(out[d.id].reason, "config-unloadable");
  assert.notEqual(out[d.id].outcome, "missed");
});

test("AC-5: another detector or another input kind is unreplayable with a reason, and nothing is cloned", async () => {
  const calls = [];
  const spawn = (...a) => {
    calls.push(a);
    return realSpawn(...a);
  };
  const [d1, c1] = pair({ detector: "hotspot" });
  const [d2, c2] = pair({ kind: "eva.failure" });
  const { result } = await run({ cases: [d1, c1, d2, c2], spawn });
  assert.equal(calls.length, 0);
  assert.deepEqual([...new Set(result.cases.map((c) => c.outcome))], ["unreplayable"]);
  assert.deepEqual(new Set(result.cases.map((c) => c.reason)), new Set(["detector-not-replayable", "input-not-replayable"]));
});

test("AC-4 (#2940): counts.notReplayableByClass uses the stored case class, or unknown for an old case", async () => {
  const [d1, c1] = pair({ detector: "failures", kind: "eva.failure", cls: "regression" });
  const [d2, c2] = pair({ detector: "hotspot", ref: "other-ref" });
  const { result } = await run({ cases: [d1, c1, d2, c2] });
  // The failures source replays only ci-unresolved, so another class is an input that replay does not replay.
  assert.deepEqual(result.counts.notReplayableByClass, { "detector-not-replayable": { unknown: 2 }, "input-not-replayable": { regression: 2 } });
  assert.ok(result.cases.some((c) => c.class === "regression"));
  const [dp, cp] = pair({ detector: "failures", kind: "eva.failure", cls: "__proto__" });
  const proto = (await run({ cases: [dp, cp] })).result.counts.notReplayableByClass["input-not-replayable"];
  assert.equal(Object.getOwnPropertyDescriptor(proto, "__proto__").value, 2);
  const [d3, c3] = pair({ kind: "eva.failure" });
  const second = (await run({ cases: [d3, c3] })).result;
  assert.deepEqual(second.counts.notReplayableByClass, { "detector-not-replayable": {}, "input-not-replayable": { unknown: 2 } });
});

test("AC-6: attempts that differ, or a detector error, are unstable and in quarantine", async () => {
  let n = 0;
  const alternate = (cmd, args, opts) => {
    if (cmd !== process.execPath) return realSpawn(cmd, args, opts);
    const ids = n++ % 2 === 0 ? [ref] : [];
    return realSpawn(process.execPath, ["-e", `console.log(JSON.stringify({ok:true,ids:${JSON.stringify(ids)},classes:{},failed:[]}))`], opts);
  };
  const differ = (await run({ spawn: alternate })).result;
  assert.equal(differ.cases.filter((c) => c.outcome === "unstable").length, 2);
  assert.equal(differ.quarantine.length, 2);
  const broken = (await run({ spawn: withWorker("process.exit(3)") })).result;
  assert.deepEqual([...new Set(broken.cases.map((c) => c.outcome))], ["unstable"]);
  assert.equal(broken.counts.bySplit.train.detectionRate, null);
  assert.deepEqual(classifyAttempt({ detector: "doc-links", ref }, { ok: false, error: "detector-error" }), { status: "unstable", reason: "detector-error" });
});

test("AC-7: no child gets a credential from the parent environment", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { GH_TOKEN: "t1", GITHUB_TOKEN: "t2", MY_API_KEY: "k", SSH_AUTH_SOCK: "/s", AWS_SECRET_ACCESS_KEY: "x" });
  const seen = [];
  try {
    await run({ spawn: (cmd, args, opts) => (seen.push(opts.env), realSpawn(cmd, args, opts)) });
  } finally {
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "MY_API_KEY", "SSH_AUTH_SOCK", "AWS_SECRET_ACCESS_KEY"]) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.ok(seen.length >= 6);
  for (const e of seen) for (const k of Object.keys(e)) assert.ok(["PATH", "HOME", "LANG", "TZ", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT"].includes(k), k);
  assert.deepEqual(Object.keys(childEnv("/h", { GH_TOKEN: "x", PATH: "/bin" })).sort(), ["GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "HOME", "PATH"]);
});

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.kills = [];
  }
  kill(sig) {
    this.kills.push(sig);
    queueMicrotask(() => this.emit("close", null));
  }
}

test("AC-8: an abort in the middle of a case kills only the children of the run, removes its clone and writes nothing", async () => {
  const children = [];
  const ac = new AbortController();
  const spawn = () => {
    const c = new FakeChild();
    children.push(c);
    queueMicrotask(() => ac.abort(new Error("stopped")));
    return c;
  };
  await assert.rejects(run({ spawn, signal: ac.signal }), /stopped/);
  // The run started one child before the abort, killed it, and started no other.
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].kills, ["SIGTERM"]);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  assert.equal(fs.existsSync(path.join(dir(), REPLAY_FILE)), false);
});

test("AC-8: a child that ignores SIGTERM gets SIGKILL after the grace period", async () => {
  const ac = new AbortController();
  const child = new FakeChild();
  child.kill = function kill(sig) {
    this.kills.push(sig);
  };
  const spawn = () => {
    queueMicrotask(() => ac.abort(new Error("stopped")));
    return child;
  };
  await assert.rejects(run({ spawn, signal: ac.signal, killGraceMs: 10 }), /stopped/);
  assert.deepEqual(child.kills, ["SIGTERM", "SIGKILL"]);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});

test("AC-9: with no grant nothing is cloned and nothing is written", async () => {
  fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
  let spawned = 0;
  await assert.rejects(run({ spawn: () => (spawned++, new FakeChild()) }), /refused/);
  assert.equal(spawned, 0);
  assert.equal(fs.existsSync(path.join(env.XDG_STATE_HOME, "apm")), false);
});

test("AC-9: a grant revoked during the run leaves no replay.json and no temp file", async () => {
  const spawn = (cmd, args, opts) => {
    fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
    return realSpawn(cmd, args, opts);
  };
  await assert.rejects(run({ spawn, attempts: 1 }), /refused/);
  grant();
  assert.deepEqual(names(dir()).filter((n) => n !== "clones"), []);
});

// The write is the last step: the children are done, and the grant or the signal changes during the atomic write.
test("AC-9: a revoke or an abort during the write, before the rename, leaves no replay.json and no temp file", async () => {
  const folder = dir();
  const fsync = (fd) => fs.fsyncSync(fd);
  await assert.rejects(run({ attempts: 1, io: { fsync: (fd) => (fsync(fd), fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n")) } }), /refused/);
  assert.deepEqual(names(folder).filter((n) => n !== "clones"), []);
  grant();
  const ac = new AbortController();
  await assert.rejects(run({ attempts: 1, signal: ac.signal, io: { fsync: (fd) => (fsync(fd), ac.abort(new Error("stopped"))) } }), /stopped/);
  assert.deepEqual(names(folder).filter((n) => n !== "clones"), []);
});

test("AC-8: an abort also stops a grandchild that traps SIGTERM, before the clone is removed", async () => {
  const pidFile = path.join(tmp, "grandchild.pid");
  const script = `process.on("SIGTERM",()=>{});const c=require("node:child_process").spawn("sleep",["30"],{stdio:"ignore"});require("node:fs").writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000)`;
  const ac = new AbortController();
  const p = run({ spawn: withWorker(script), signal: ac.signal, killGraceMs: 100 });
  const settled = assert.rejects(p, /stopped/);
  while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8") === "") await new Promise((r) => setTimeout(r, 20));
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  ac.abort(new Error("stopped"));
  await settled;
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(), false);
});

test("the meter stops the run: the cases that did not run are unreplayable (budget) and a partial result is written", async () => {
  let n = 0;
  const { result } = await run({ meter: { allow: () => n++ < 1 }, attempts: 1 });
  assert.equal(result.stopped, "budget");
  assert.deepEqual(result.cases.map((c) => c.outcome).filter((o) => o !== "unreplayable").length, 1);
  assert.equal(result.cases.filter((c) => c.outcome === "unreplayable").length, 1);
  assert.ok(result.cases.some((c) => c.reason === "budget"));
  assert.equal(fs.existsSync(path.join(dir(), REPLAY_FILE)), true);
});

test("a damaged case and a bad attempts value are refused before any clone", async () => {
  const [d, c] = pair();
  await assert.rejects(run({ cases: [{ ...d, base: "x" }, c] }), /refused/);
  await assert.rejects(run({ attempts: 0 }), /attempts/);
});

// ---- The hooks of the replay command (workflow/spec/report.md, "Replay runs") ----------------------------------------------

test("an allow answer that names a limit stops the run with that limit, and false keeps limit null", async () => {
  const named = (await run({ meter: { allow: () => "runs" }, attempts: 1 })).result;
  assert.deepEqual([named.stopped, named.limit], ["budget", "runs"]);
  assert.ok(named.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"));
  const plain = (await run({ meter: { allow: () => false }, attempts: 1 })).result;
  assert.deepEqual([plain.stopped, plain.limit], ["budget", null]);
  const done = (await run({ attempts: 1 })).result;
  assert.deepEqual([done.stopped, done.limit], [null, null]);
});

test("meter.watch: a reported limit stops only that child, removes its clone and ends the run on that limit", async () => {
  const kills = [];
  const stops = [];
  const watched = [];
  const meter = {
    allow: () => true,
    watch: (child, { scratch, report }) => {
      watched.push(scratch);
      // Spend the limit on the first child of the run: the clone step.
      if (watched.length === 1) queueMicrotask(() => report("wallTime"));
      return { stop: () => (stops.push(watched.length), null) };
    },
  };
  const spawn = (cmd, args, opts) => {
    const child = realSpawn(cmd, args, opts);
    const kill = child.kill.bind(child);
    child.kill = (sig) => (kills.push(sig), kill(sig));
    return child;
  };
  const { result } = await run({ meter, spawn, attempts: 1, killGraceMs: 50 });
  assert.deepEqual([result.stopped, result.limit], ["budget", "wallTime"]);
  assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"));
  assert.equal(watched.length, 1, "no other child started");
  assert.equal(stops.length, 1, "the watch of the child was stopped");
  assert.ok(watched[0].includes(`${path.sep}clones${path.sep}`));
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  assert.equal(fs.existsSync(path.join(dir(), REPLAY_FILE)), true, "the partial result is written");
});

test("meter.watch: the exit of a child can name the limit, and the abort signal outranks a spent limit", async () => {
  const exits = [];
  const meter = { allow: () => true, watch: () => ({ stop: (exit) => (exits.push(exit), "cpuTime") }) };
  const { result } = await run({ meter, attempts: 1 });
  assert.deepEqual([result.stopped, result.limit], ["budget", "cpuTime"]);
  assert.equal(exits[0].code, 0, "the handle sees the exit code of the child");
  // An abort while a limit is spent still rejects with the abort reason.
  const ac = new AbortController();
  const spawn = () => {
    const c = new FakeChild();
    queueMicrotask(() => ac.abort(new Error("stopped")));
    return c;
  };
  const guard = { allow: () => true, watch: (child, { report }) => (queueMicrotask(() => report("wallTime")), { stop: () => null }) };
  await assert.rejects(run({ spawn, meter: guard, signal: ac.signal, attempts: 1 }), /stopped/);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});

test("beforeCase: yielded stops the run before the case, and the cases that did not run are unreplayable (yielded)", async () => {
  let asked = 0;
  const calls = [];
  const spawn = (...a) => (calls.push(a), realSpawn(...a));
  const { result } = await run({ spawn, beforeCase: () => (++asked === 1 ? true : "yielded") });
  // The first case ran, the hook answered "yielded" before the second.
  assert.equal(asked, 2);
  assert.deepEqual([result.stopped, result.limit], ["yielded", null]);
  assert.equal(result.cases.filter((c) => c.reason === "yielded").length, 1);
  assert.equal(result.cases.filter((c) => c.outcome !== "unreplayable").length, 1);
  assert.equal(fs.existsSync(path.join(dir(), REPLAY_FILE)), true);
  // A case that needs no clone does not ask the hook.
  asked = 0;
  const [d1, c1] = pair({ detector: "hotspot" });
  const skipped = (await run({ cases: [d1, c1], beforeCase: () => (++asked, "yielded") })).result;
  assert.equal(asked, 0);
  assert.equal(skipped.stopped, null);
});

// ---- The failures source: repository commands in the clone -----------------------------------------------------------

// A failures pair: the detect case is at the commit with the broken link and its control at the commit that fixes it.
const failuresPair = (over = {}) => pair({ detector: "failures", kind: "eva.failure", cls: "ci-unresolved", ...over });
// The check `test -f docs/missing.md` fails at shaA and passes at shaB.
const COMMANDS = { setup: "true", checks: ["test -f docs/missing.md"], test: "true" };
const outcomes = (result) => result.cases.map((c) => [c.outcome, c.reason ?? null]);
const shCalls = (calls) => calls.filter(([cmd]) => cmd === "sh").map(([, args]) => args[1]);

test("AC-1 (#2941): a failing check at base gives detected, and the control where all checks pass gives cleanPass", async () => {
  const calls = [];
  const spawn = (...a) => (calls.push(a), realSpawn(...a));
  const { result } = await run({ cases: failuresPair(), commands: COMMANDS, spawn, attempts: 1 });
  assert.deepEqual(outcomes(result).sort(), [["cleanPass", null], ["detected", null]]);
  assert.ok(result.cases.every((c) => c.class === "ci-unresolved"), "both rows carry the stored class");
  assert.equal(result.counts.byClass["ci-unresolved"].detected, 1);
  // Each case ran setup, then the check, then the test. The detect case stops at the failing check.
  const ran = shCalls(calls);
  assert.deepEqual(ran.filter((c) => c === "true").length, 3, "setup and test of the control, setup of the detect case");
  assert.equal(ran.filter((c) => c === "test -f docs/missing.md").length, 2);
  // The detector worker never starts for a failures case.
  assert.equal(calls.filter(([cmd]) => cmd === process.execPath).length, 0);
});

test("AC-2 (#2941): each command runs in the clone with the env allowlist and the meter watch, and a spent limit is budget, never missed", async () => {
  const seen = [];
  const watched = [];
  const meter = { allow: () => true, watch: (child, { scratch }) => (watched.push(scratch), { stop: () => null }) };
  const spawn = (cmd, args, opts) => (cmd === "sh" && seen.push({ cwd: opts.cwd, env: opts.env }), realSpawn(cmd, args, opts));
  const saved = { ...process.env };
  process.env.GH_TOKEN = "t1";
  try {
    await run({ cases: failuresPair(), commands: COMMANDS, spawn, meter, attempts: 1 });
  } finally {
    delete process.env.GH_TOKEN;
    Object.assign(process.env, saved);
  }
  assert.equal(seen.length, 5);
  for (const { cwd, env: e } of seen) {
    assert.ok(cwd.endsWith(`${path.sep}repo`) && cwd.includes(`${path.sep}clones${path.sep}`));
    assert.deepEqual(Object.keys(e).filter((k) => !["PATH", "HOME", "LANG", "TZ", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT", "TMPDIR", "TMP", "TEMP"].includes(k)), []);
    // The temp folder is inside the scratch folder (the parent of the repo folder), so the disk watch counts it.
    const scratch = path.dirname(cwd);
    for (const k of ["TMPDIR", "TMP", "TEMP"]) assert.equal(e[k], path.join(scratch, "tmp"));
  }
  assert.equal(watched.length, 9, "clone, checkout and the commands of both cases are watched");
  // The meter reports a spent limit on the first check of the first case: unreplayable (budget), and the run stops on it.
  let n = 0;
  const spent = { allow: () => true, watch: (child, { report }) => (++n === 4 && queueMicrotask(() => report("cpuTime")), { stop: () => null }) };
  const { result } = await run({ cases: failuresPair(), commands: COMMANDS, meter: spent, attempts: 1, killGraceMs: 50 });
  assert.deepEqual([result.stopped, result.limit], ["budget", "cpuTime"]);
  assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"));
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});

test("AC-2 (#2941): a failing setup is unreplayable, a command that cannot start is unstable, and the yield hook runs before a failures case", async () => {
  const setup = (await run({ cases: failuresPair(), commands: { ...COMMANDS, setup: "exit 3" }, attempts: 1 })).result;
  assert.deepEqual([...new Set(outcomes(setup).map((o) => o.join(":")))], ["unreplayable:setup-failed"]);
  const noStart = (cmd, args, opts) => {
    if (cmd === "sh") throw new Error("cannot start");
    return realSpawn(cmd, args, opts);
  };
  const broken = (await run({ cases: failuresPair(), commands: COMMANDS, spawn: noStart, attempts: 1 })).result;
  assert.deepEqual([...new Set(outcomes(broken).map((o) => o.join(":")))], ["unstable:command-error"]);
  assert.equal(broken.quarantine.length, 2);
  let asked = 0;
  await run({ cases: failuresPair(), commands: COMMANDS, beforeCase: () => (++asked, true), attempts: 1 });
  assert.equal(asked, 2);
  const yielded = (await run({ cases: failuresPair(), commands: COMMANDS, beforeCase: () => "yielded", attempts: 1 })).result;
  assert.equal(yielded.stopped, "yielded");
});

test("AC-3 (#2941): with no plain check and no test command a failures case is unreplayable (command-missing) and no clone starts", async () => {
  const calls = [];
  let asked = 0;
  const spawn = (...a) => (calls.push(a), realSpawn(...a));
  const beforeCase = () => (++asked, true);
  for (const commands of [undefined, {}, { setup: "true" }, { setup: "true", checks: ["", "  "], test: " " }]) {
    const { result } = await run({ cases: failuresPair(), commands, spawn, beforeCase });
    assert.deepEqual([...new Set(outcomes(result).map((o) => o.join(":")))], ["unreplayable:command-missing"]);
    assert.equal(result.stopped, null);
  }
  assert.equal(calls.length, 0);
  assert.equal(asked, 0);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  // A doc-links pair is not affected by the missing commands.
  assert.deepEqual(outcomes((await run({ attempts: 1 })).result).sort(), [["cleanPass", null], ["detected", null]]);
});

test("AC-5 (#2941): a 1.0 failure case has no class and is input-not-replayable, with no clone", async () => {
  const calls = [];
  const [d, c] = failuresPair({ cls: undefined });
  const { result } = await run({ cases: [d, c], commands: COMMANDS, spawn: (...a) => (calls.push(a), realSpawn(...a)) });
  assert.deepEqual([...new Set(outcomes(result).map((o) => o.join(":")))], ["unreplayable:input-not-replayable"]);
  assert.equal(calls.length, 0);
  assert.deepEqual(result.counts.notReplayableByClass["input-not-replayable"], { unknown: 2 });
});

test("a command that exits like a shell whose child a limit ended is budget, never detected or falseAlarm", async () => {
  for (const [code, limit] of [[152, "cpuTime"], [137, "memory"], [134, "memory"], [153, "disk"]]) {
    const { result } = await run({ cases: failuresPair(), commands: { checks: [`exit ${code}`] }, attempts: 1 });
    assert.deepEqual([result.stopped, result.limit], ["budget", limit], `exit ${code}`);
    assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"), `exit ${code}`);
  }
  // An ordinary non-zero exit is still a finding.
  const plain = (await run({ cases: failuresPair(), commands: { checks: ["exit 1"] }, attempts: 1 })).result;
  assert.deepEqual(plain.cases.map((c) => c.outcome).sort(), ["detected", "falseAlarm"]);
});

test("a command writes its temporary files in the scratch folder, and the cleanup removes them", async () => {
  const seen = [];
  const spawn = (cmd, args, opts) => (cmd === "sh" && seen.push(opts.env.TMPDIR), realSpawn(cmd, args, opts));
  // The command fails when it cannot write in its temp folder. All commands pass, so the detect case is missed.
  const { result } = await run({ cases: failuresPair(), commands: { checks: ['echo x > "$TMPDIR/probe"'] }, spawn, attempts: 1 });
  assert.deepEqual(result.cases.map((c) => c.outcome).sort(), ["cleanPass", "missed"]);
  assert.equal(seen.length, 2);
  for (const t of seen) assert.equal(fs.existsSync(t), false, "removed with the scratch folder");
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});
