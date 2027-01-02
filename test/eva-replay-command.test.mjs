// The eva:replay command (workflow/spec/report.md, "Replay command"): limits, the day ledger, the yield probe, SIGINT and
// revocation, the run lock, prune and flags. Temporary homes only: no port, no socket, no network. Most tests use fake
// children and a fake clock. One test runs real git and node children, as test/eva-replay.test.mjs does.
import assert from "node:assert/strict";
import { execFileSync, spawn as realSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { main } from "../scripts/eva/replay.mjs";
import { scanLinks } from "../scripts/eva/doc-links.mjs";
import { caseId } from "../scripts/eva/experiments/cases.mjs";
import { DEFAULT_REPLAY_LIMITS, acquireLock, createMeter, limitedCommand, probeEngine, readLedger, resolveLimits } from "../scripts/eva/experiments/replay-limits.mjs";
import { settingsPath, stateDirOf } from "../workflow/lib/config/paths.mjs";
import { experimentDir } from "../workflow/lib/eva-gate.mjs";

const SLUG = "acme/gadgets";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const NOW = Date.parse("2026-12-20T10:00:00Z");
let tmp;
let env;

const grant = () => fs.writeFileSync(settingsPath(env), `profiles: {default: default}\nrepos:\n  ${SLUG}:\n    experiments:\n      eva: {enabled: true, replay: true}\n`);
const revoke = () => fs.writeFileSync(settingsPath(env), "profiles: {default: default}\n");
const dir = () => experimentDir({ env, slug: SLUG, capability: "replay" });
const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir(), f), "utf8"));
const REF = "link-ref";

function mkCase({ base, expected, pair }) {
  const rec = { v: "1.0", kind: "eva.case", repository: SLUG, base, expected, pair, group: "g1", split: "train", source: "doc-links", environment: { node: 22, detector: { id: "doc-links", version: "0.1.0" }, input: { kind: "eva.sample", v: 1 } }, input: { kind: "eva.sample", ref: REF, path: "docs/a.md" } };
  rec.id = caseId(rec);
  return rec;
}
// One pair of cases, in the store file of the granted repository.
function storeCases() {
  const detect = mkCase({ base: SHA_A, expected: "detect", pair: "p" });
  const clean = mkCase({ base: SHA_B, expected: "clean", pair: "p" });
  detect.pair = clean.id;
  clean.pair = detect.id;
  fs.mkdirSync(dir(), { recursive: true });
  const body = { v: 1, kind: "eva.case-store", repository: SLUG, cases: [detect, clean].map((c) => ({ storedAt: "2026-12-19T00:00:00.000Z", case: c })) };
  fs.writeFileSync(path.join(dir(), "cases.json"), `${JSON.stringify(body)}\n`);
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eva-replay-cmd-")));
  env = { APM_CONFIG_HOME: path.join(tmp, "home"), XDG_STATE_HOME: path.join(tmp, "state") };
  fs.mkdirSync(env.APM_CONFIG_HOME, { recursive: true });
  grant();
  storeCases();
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A child that has no process: it closes when it is told to, or when it is killed.
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.kills = [];
    this.closed = false;
  }
  end(code = 0, text = "", signal = null) {
    if (this.closed) return;
    this.closed = true;
    if (text) this.stdout.emit("data", text);
    this.emit("close", code, signal);
  }
  kill(sig) {
    this.kills.push(sig);
    queueMicrotask(() => this.end(null, "", sig));
  }
}
const WORKER_OK = `${JSON.stringify({ ok: true, ids: [REF], classes: { [REF]: "c" }, failed: [] })}\n`;

// A spawn that makes fake children. `behave(child, kind, n)` decides what the child does: it can end it, or leave it running.
function fakes(behave = (c, kind) => queueMicrotask(() => c.end(0, kind === "worker" ? WORKER_OK : ""))) {
  const children = [];
  const spawn = (cmd) => {
    const c = new FakeChild();
    children.push(c);
    const kind = cmd === process.execPath ? "worker" : "git";
    queueMicrotask(() => behave(c, kind, children.length));
    return c;
  };
  return { spawn, children };
}

// A fake clock that a fake sleep advances.
function fakeTime() {
  const t = { now: NOW, sleeps: [] };
  t.clock = () => t.now;
  t.sleep = async (ms) => {
    t.sleeps.push(ms);
    t.now += ms;
  };
  return t;
}
// Fake timers. `fire(name)` runs the callbacks that were set for it.
function fakeTimers() {
  const sets = [];
  return {
    sets,
    setTimeout: (fn, ms) => (sets.push({ kind: "timeout", fn, ms, on: true }), sets.length - 1),
    clearTimeout: (id) => id != null && (sets[id].on = false),
    setInterval: (fn, ms) => (sets.push({ kind: "interval", fn, ms, on: true }), sets.length - 1),
    clearInterval: (id) => id != null && (sets[id].on = false),
    live: (kind, ms) => sets.filter((s) => s.on && s.kind === kind && (ms == null || s.ms === ms)),
  };
}

async function cmd(argv, over = {}) {
  const t = over.time ?? fakeTime();
  const io = { out: "", err: "" };
  const code = await main(["--repo", SLUG, ...argv], {
    env,
    clock: t.clock,
    sleep: t.sleep,
    kernelLimits: false,
    probe: () => false,
    out: { write: (s) => (io.out += s) },
    err: { write: (s) => (io.err += s) },
    ...over,
  });
  return { code, ...io, time: t };
}
// Every child must be closed, the clones folder empty and no lock or temp file left.
function assertClean(children) {
  for (const c of children) assert.equal(c.closed, true, "a child is left running");
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  assert.deepEqual(names(dir()).filter((n) => n !== "clones" && n !== "replay.json" && n !== "cases.json" && n !== "quota.json"), []);
}
// The meter of a test: the real meter, with fake timers and a fake size walk.
function meterOf(timers, measure, extra = {}) {
  return (mods, args) => mods.limits.createMeter({ ...args, timers, measure, ...extra });
}

// ---- Limits ------------------------------------------------------------------------------------------------------

test("each limit has a finite default, a flag can lower it, and a flag above it is refused", () => {
  assert.deepEqual(Object.keys(DEFAULT_REPLAY_LIMITS).sort(), ["concurrency", "cpuSeconds", "diskBytes", "maxRunsPerDay", "maxRunsPerInvocation", "memoryMiB", "wallMs", "yieldWaitMs"]);
  for (const [k, v] of Object.entries(DEFAULT_REPLAY_LIMITS)) assert.ok(Number.isSafeInteger(v) && v > 0, k);
  assert.equal(DEFAULT_REPLAY_LIMITS.concurrency, 1);
  assert.equal(resolveLimits({ wallMs: 5 }).wallMs, 5);
  assert.deepEqual(resolveLimits(), { ...DEFAULT_REPLAY_LIMITS });
  for (const key of Object.keys(DEFAULT_REPLAY_LIMITS)) {
    assert.throws(() => resolveLimits({ [key]: DEFAULT_REPLAY_LIMITS[key] + 1 }), /must not be above/, key);
    for (const bad of [0, -1, 1.5, NaN]) assert.throws(() => resolveLimits({ [key]: bad }), /positive integer/, key);
  }
  assert.throws(() => resolveLimits({ concurrency: 2 }), /must not be above 1/);
});

test("a flag above a default, a bad value and an unknown flag are refused before any process starts", async () => {
  const f = fakes();
  for (const argv of [["--max-wall-ms", "120001"], ["--concurrency", "2"], ["--max-runs", "0"], ["--max-cpu-seconds", "ten"], ["--max-disk-bytes", "-5"]]) {
    const r = await cmd(argv, { spawn: f.spawn });
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /eva:replay stopped: .*(must not be above|positive integer)/, argv.join(" "));
  }
  const unknown = await cmd(["--max-everything", "1"], { spawn: f.spawn });
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /usage: eva:replay/);
  assert.equal(f.children.length, 0);
  assert.equal(fs.existsSync(path.join(dir(), "replay.json")), false);
  assert.equal(fs.existsSync(path.join(dir(), "replay.lock")), false);
});

test("limitedCommand runs the child under soft CPU and memory limits and gives the node worker a heap limit", () => {
  const limits = resolveLimits({ cpuSeconds: 7, memoryMiB: 300 });
  const [sh, args] = limitedCommand(limits, "git", ["status"], { execPath: "/n/node" });
  assert.equal(sh, "sh");
  assert.equal(args[0], "-c");
  assert.match(args[1], /ulimit -S -t "\$1"; \[ "\$2" = 0 \] \|\| ulimit -S -v "\$2" 2>\/dev\/null; shift 2; exec "\$@"/);
  assert.deepEqual(args.slice(2), ["sh", "7", String(300 * 1024), "git", "status"]);
  // The node worker gets the heap flag and no address-space limit: its stacks, arenas and code range are not in the heap.
  const [, worker] = limitedCommand(limits, "/n/node", ["w.mjs"], { execPath: "/n/node" });
  assert.deepEqual(worker.slice(2), ["sh", "7", "0", "/n/node", "--max-old-space-size=300", "w.mjs"]);
  // The script really skips `ulimit -v` for 0 and runs the child: a real shell, no other process.
  const [shell, shellArgs] = limitedCommand(limits, process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.equal(spawnSync(shell, shellArgs, { encoding: "utf8" }).stdout, "ok");
  // A repository command gets no address-space limit and no heap flag: node, npm and other tools run in nested processes.
  const [, repo] = limitedCommand(limits, "sh", ["-c", "npm test"], { execPath: "/n/node", repoCommand: true });
  assert.deepEqual(repo.slice(2), ["sh", "7", "0", "sh", "-c", "npm test"]);
  // The same command without the marker keeps the address-space limit.
  assert.equal(limitedCommand(limits, "sh", ["-c", "x"], { execPath: "/n/node" })[1][4], String(300 * 1024));
});

test("a repository command reaches the spawn wrapper with no address-space limit, and the marker never reaches the real spawn", async () => {
  storeFailures();
  const seen = [];
  const f = fakes((c) => queueMicrotask(() => c.end(0)));
  const spawn = (cmd, args, o) => (seen.push({ cmd, args, o }), f.spawn(cmd, args, o));
  const r = await cmd([], { spawn, kernelLimits: true, readCommands: async () => ({ checks: ["check-cmd"] }) });
  assert.equal(r.code, 0, r.err);
  const wrapped = seen.filter((s) => s.args.includes("check-cmd"));
  assert.ok(wrapped.length > 0);
  for (const s of wrapped) {
    assert.equal(s.args[4], "0", "no address-space limit");
    assert.equal("repoCommand" in s.o, false);
  }
  const git = seen.find((s) => s.args.includes("clone"));
  assert.equal(git.args[4], String(DEFAULT_REPLAY_LIMITS.memoryMiB * 1024), "git keeps the address-space limit");
});

// One row for each limit: what the worker child does, how the size walk answers, and the flags. The meter is the real one
// with fake timers, so each limit is spent by the same code that a real run uses.
const SPENT = [
  { limit: "wallTime", worker: (c, timers) => queueMicrotask(() => timers.live("timeout")[0].fn()), killed: true },
  { limit: "cpuTime", worker: (c) => queueMicrotask(() => c.end(null, "", "SIGXCPU")) },
  { limit: "memory", worker: (c) => queueMicrotask(() => c.end(null, "", "SIGABRT")) },
  { limit: "disk", disk: true },
  { limit: "runs", flags: ["--max-runs", "1"] },
  { limit: "runsPerDay", flags: ["--max-runs-per-day", "1"], ledger: 1 },
];

for (const row of SPENT) {
  test(`${row.limit}: the run stops at the first spent limit, writes a partial result that names it and leaves no child and no scratch`, async () => {
    const timers = fakeTimers();
    if (row.ledger != null) fs.writeFileSync(path.join(dir(), "quota.json"), `${JSON.stringify({ v: 1, kind: "eva.replay-quota", repository: SLUG, day: "2026-12-20", runs: row.ledger })}\n`);
    // Disk: the size walk of a scratch folder is above the limit. Every other walk is 0.
    const measure = (p) => (row.disk && p.includes(`${path.sep}clones${path.sep}`) ? DEFAULT_REPLAY_LIMITS.diskBytes + 1 : 0);
    const f = fakes((c, kind) => {
      if (kind === "git") return queueMicrotask(() => c.end(0, ""));
      if (row.worker) return row.worker(c, timers);
      return queueMicrotask(() => c.end(0, WORKER_OK));
    });
    const r = await cmd(row.flags ?? [], { spawn: f.spawn, makeMeter: meterOf(timers, measure) });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, new RegExp(`stopped: budget; limit: ${row.limit}$`, "m"));
    const result = readJson("replay.json");
    assert.equal(result.stopped, "budget");
    assert.equal(result.limit, row.limit);
    assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "budget"));
    assertClean(f.children);
    if (row.killed) assert.deepEqual(f.children.at(-1).kills, ["SIGTERM"], "the library stopped only the child that spent the limit");
    // The timers of the children are all cleared.
    assert.deepEqual(timers.live("timeout"), []);
    assert.deepEqual(timers.live("interval"), []);
  });
}

test("runs: a run that stops on the invocation quota keeps the cases that ran, and the rest are unreplayable (budget)", async () => {
  const f = fakes();
  const r = await cmd(["--max-runs", "2"], { spawn: f.spawn });
  assert.equal(r.code, 0, r.err);
  const result = readJson("replay.json");
  assert.deepEqual([result.stopped, result.limit], ["budget", "runs"]);
  assert.deepEqual(result.cases.map((c) => c.outcome).sort(), ["detected", "unreplayable"]);
});

test("a run that spends no limit writes a complete result with stopped null and limit null", async () => {
  const f = fakes();
  const r = await cmd([], { spawn: f.spawn });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /replayed 2 case\(s\); stopped: no; limit: none/);
  const result = readJson("replay.json");
  assert.deepEqual([result.stopped, result.limit], [null, null]);
  assert.deepEqual(result.cases.map((c) => c.outcome).sort(), ["detected", "falseAlarm"]);
  assertClean(f.children);
});

// ---- The day ledger ----------------------------------------------------------------------------------------------

test("the day ledger counts case runs across invocations and rolls over at the next UTC day", async () => {
  const f = fakes();
  await cmd(["--max-runs", "3"], { spawn: f.spawn });
  assert.deepEqual(readJson("quota.json"), { v: 1, kind: "eva.replay-quota", repository: SLUG, day: "2026-12-20", runs: 3 });
  await cmd(["--max-runs", "1"], { spawn: f.spawn });
  assert.equal(readJson("quota.json").runs, 4, "a second invocation adds to the same day");
  const next = fakeTime();
  next.now = Date.parse("2026-12-21T00:00:01Z");
  await cmd(["--max-runs", "2"], { spawn: f.spawn, time: next });
  assert.deepEqual([readJson("quota.json").day, readJson("quota.json").runs], ["2026-12-21", 2]);
  // Control: with a day quota of 1 and one run on the ledger, the next day is the only reason that a run is allowed.
  const same = await cmd(["--max-runs-per-day", "1"], { spawn: f.spawn, time: next });
  assert.equal(readJson("replay.json").limit, "runsPerDay");
  assert.match(same.out, /limit: runsPerDay/);
});

test("a damaged ledger, or a ledger of another repository, is refused and left as it is", async () => {
  const file = path.join(dir(), "quota.json");
  const good = { v: 1, kind: "eva.replay-quota", repository: SLUG, day: "2026-12-20", runs: 1 };
  const cases = [
    ["not json", "{nope"],
    ["a bad header", JSON.stringify({ ...good, v: 2 })],
    ["a negative count", JSON.stringify({ ...good, runs: -1 })],
    ["another repository", JSON.stringify({ ...good, repository: "acme/other" })],
  ];
  for (const [name, text] of cases) {
    fs.writeFileSync(file, text);
    const f = fakes();
    const r = await cmd([], { spawn: f.spawn });
    assert.equal(r.code, 1, name);
    assert.match(r.err, /quota\.json (is damaged|belongs to)/, name);
    assert.equal(fs.readFileSync(file, "utf8"), text, `${name}: the file is as it was`);
    assert.equal(f.children.length, 0, `${name}: no process started`);
    assert.equal(fs.existsSync(path.join(dir(), "replay.json")), false, name);
  }
  // Control: a good ledger of an earlier day is accepted.
  fs.writeFileSync(file, JSON.stringify({ ...good, day: "2026-12-01", runs: 999 }));
  assert.deepEqual(readLedger({ env, slug: SLUG, clock: () => NOW }), { day: "2026-12-20", runs: 0 });
});

// ---- The meter ---------------------------------------------------------------------------------------------------

test("the meter clears its timers when the child stops, and reports the exit signals of the kernel limits", () => {
  const timers = fakeTimers();
  const meter = createMeter({ env, slug: SLUG, limits: {}, clock: () => NOW, timers, measure: () => 0 });
  const reports = [];
  const handle = meter.watch({}, { scratch: path.join(dir(), "clones", "x"), report: (l) => reports.push(l) });
  assert.equal(timers.live("timeout", DEFAULT_REPLAY_LIMITS.wallMs).length, 1);
  assert.equal(timers.live("interval").length, 1);
  timers.live("timeout")[0].fn();
  assert.deepEqual(reports, ["wallTime"]);
  assert.equal(handle.stop({ code: null, signal: "SIGXCPU" }), "cpuTime");
  assert.deepEqual([timers.live("timeout"), timers.live("interval")], [[], []]);
  for (const [exit, want] of [[{ code: null, signal: "SIGABRT" }, "memory"], [{ code: 134, signal: null }, "memory"], [{ code: 0, signal: null }, null], [{ code: 1, signal: null }, null]]) {
    assert.equal(meter.watch({}, { scratch: null, report() {} }).stop(exit), want, JSON.stringify(exit));
  }
});

test("the meter counts an allowed attempt in the ledger at once and refuses when the gate says no", () => {
  const meter = createMeter({ env, slug: SLUG, limits: { maxRunsPerInvocation: 2 }, clock: () => NOW, timers: fakeTimers(), measure: () => 0 });
  assert.deepEqual([meter.allow(), meter.allow(), meter.allow()], [true, true, "runs"]);
  assert.equal(readJson("quota.json").runs, 2);
  revoke();
  assert.throws(() => createMeter({ env, slug: SLUG, limits: {}, clock: () => NOW }), /refused/);
});

// ---- Yield -------------------------------------------------------------------------------------------------------

// The files backend layout of the run index: runs/active.json ({run: day}) and runs/<day>/<run>.json.
function plantRuns(records) {
  const root = path.join(stateDirOf(SLUG, env), "runs");
  const index = {};
  for (const r of records) {
    fs.mkdirSync(path.join(root, r.day), { recursive: true });
    fs.writeFileSync(path.join(root, r.day, `${r.run}.json`), `${JSON.stringify({ run: r.run, state: r.state })}\n`);
    if (r.indexed !== false) index[r.run] = r.day;
  }
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "active.json"), `${JSON.stringify(index)}\n`);
  return path.join(stateDirOf(SLUG, env));
}
const tree = (root) => {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (fs.lstatSync(p).isDirectory()) walk(p);
      else out[path.relative(root, p)] = fs.readFileSync(p, "utf8");
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
};

test("the probe sees queued, starting and running runs of the index, and nothing else", () => {
  const live = (state, extra = {}) => {
    plantRuns([{ run: "r1", day: "2026-12-20", state, ...extra }]);
    return probeEngine({ env, slug: SLUG });
  };
  assert.equal(probeEngine({ env, slug: SLUG }), false, "no state folder");
  for (const s of ["queued", "starting", "running"]) assert.equal(live(s), true, s);
  for (const s of ["waiting", "suspended", "ended", "published", "failed", "cancelled"]) assert.equal(live(s), false, s);
  assert.equal(live("running", { indexed: false }), false, "a record that the index does not list");
  // A partial file is read again by the next probe: it is no answer.
  const root = path.join(stateDirOf(SLUG, env), "runs");
  plantRuns([{ run: "r1", day: "2026-12-20", state: "running" }]);
  fs.writeFileSync(path.join(root, "active.json"), '{"r1": "2026-');
  assert.equal(probeEngine({ env, slug: SLUG }), false);
});

test("live engine work before a case: no new case starts, the run stops as yielded after the bounded wait and the engine state is unchanged", async () => {
  // The engine state folder holds the runs folder and, beside it, the experiments folder of the replay. The runs folder is the engine's.
  const state = path.join(plantRuns([{ run: "r1", day: "2026-12-20", state: "running" }]), "runs");
  const before = tree(state);
  const f = fakes();
  const r = await cmd(["--yield-wait-ms", "12000"], { spawn: f.spawn, probe: undefined });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped: yielded; limit: none/);
  assert.equal(f.children.length, 0, "no child started");
  assert.deepEqual(r.time.sleeps, [5000, 5000, 2000], "the wait is bounded by yieldWaitMs, with the probe interval");
  const result = readJson("replay.json");
  assert.deepEqual([result.stopped, result.limit], ["yielded", null]);
  assert.ok(result.cases.every((c) => c.outcome === "unreplayable" && c.reason === "yielded"));
  assert.deepEqual(tree(state), before, "no run record, queue entry, decision, event or notification");
  assertClean(f.children);
});

test("the replay goes on when the live work ends during the wait", async () => {
  const f = fakes();
  let probes = 0;
  const r = await cmd([], { spawn: f.spawn, probe: () => ++probes <= 2 });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped: no/);
  assert.deepEqual(r.time.sleeps, [5000, 5000]);
  assert.equal(f.children.length > 0, true, "the cases ran after the wait");
});

// ---- SIGINT and revocation -----------------------------------------------------------------------------------------

function hangOnWorker(started) {
  return (c, kind) => {
    if (kind === "worker") started(c);
    else queueMicrotask(() => c.end(0, ""));
  };
}
const OLD = `${JSON.stringify({ v: 1, kind: "eva.replay", note: "old result" })}\n`;
const bystander = () => realSpawn("sleep", ["30"], { stdio: "ignore" });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("SIGINT in the middle of a child kills only the children of the run, keeps the old replay.json and leaves no scratch", async () => {
  fs.writeFileSync(path.join(dir(), "replay.json"), OLD);
  const outside = bystander();
  try {
    const ctl = new AbortController();
    const f = fakes(hangOnWorker(() => queueMicrotask(() => ctl.abort(new Error("cancelled")))));
    const r = await cmd([], { spawn: f.spawn, signal: ctl.signal });
    assert.equal(r.code, 1);
    assert.match(r.err, /eva:replay stopped: cancelled/);
    assert.equal(f.children.at(-1).kills[0], "SIGTERM");
    assert.equal(fs.readFileSync(path.join(dir(), "replay.json"), "utf8"), OLD);
    assertClean(f.children);
    assert.equal(alive(outside.pid), true, "a process that the run did not start survives");
    // Control: the check can fail. A process that is killed is no longer alive.
    outside.kill("SIGKILL");
    await new Promise((resolve) => outside.once("close", resolve));
    assert.equal(alive(outside.pid), false);
  } finally {
    outside.kill("SIGKILL");
  }
});

test("a grant revoked while a child runs stops the run at the next grant check: the old replay.json stays and no scratch is left", async () => {
  fs.writeFileSync(path.join(dir(), "replay.json"), OLD);
  const timers = fakeTimers();
  const f = fakes(hangOnWorker(() => queueMicrotask(() => {
    revoke();
    timers.live("interval", 1000)[0].fn();
  })));
  const r = await cmd([], { spawn: f.spawn, timers });
  assert.equal(r.code, 1);
  assert.match(r.err, /refused: .*is not true|refused: .*no repos/);
  assert.equal(f.children.at(-1).kills[0], "SIGTERM");
  grant();
  assert.equal(fs.readFileSync(path.join(dir(), "replay.json"), "utf8"), OLD);
  assertClean(f.children);
  assert.deepEqual(timers.live("interval"), []);
});

// ---- Lock and prune --------------------------------------------------------------------------------------------------

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("a live lock refuses a second run and the prune, and a stale lock is taken over and removed", async () => {
  const lock = path.join(dir(), "replay.lock");
  fs.writeFileSync(lock, `${process.pid}\n`);
  const f = fakes();
  for (const argv of [[], ["--prune-only"]]) {
    const r = await cmd(argv, { spawn: f.spawn });
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /another replay run holds replay\.lock/);
    assert.equal(fs.readFileSync(lock, "utf8"), `${process.pid}\n`, "a live lock is not removed");
  }
  assert.equal(f.children.length, 0);
  assert.equal(fs.existsSync(path.join(dir(), "replay.json")), false);
  fs.writeFileSync(lock, `${deadPid()}\n`);
  const run = await cmd([], { spawn: f.spawn });
  assert.equal(run.code, 0, run.err);
  assert.equal(fs.existsSync(lock), false, "the lock is released after the run");
  fs.writeFileSync(lock, `${deadPid()}\n`);
  const pruned = await cmd(["--prune-only"], { spawn: f.spawn });
  assert.equal(pruned.code, 0, pruned.err);
  assert.match(pruned.out, /and a stale lock/);
  assert.equal(fs.existsSync(lock), false);
});

test("a lock with no valid pid is taken over by the run and by the prune", async () => {
  // Behavior test: the old code took these over too, so this is no evidence for the fix. The next two tests are.
  const lock = path.join(dir(), "replay.lock");
  for (const text of ["", "garbage\n", "0\n"]) {
    fs.writeFileSync(lock, text);
    const r = await cmd(["--prune-only"], { spawn: fakes().spawn });
    assert.equal(r.code, 0, `${JSON.stringify(text)}: ${r.err}`);
    assert.match(r.out, /and a stale lock/);
  }
});

test("the lock is made by a hard link of a finished scratch file, so it never exists without its pid, and a run that races in during the link is refused", () => {
  const lock = path.join(dir(), "replay.lock");
  const steps = [];
  const io = {
    link: (tmp, file) => {
      // At this moment the lock does not exist yet, and the scratch file already holds the whole pid.
      steps.push(["before link", fs.existsSync(file), fs.readFileSync(tmp, "utf8")]);
      fs.linkSync(tmp, file);
      steps.push(["after link", fs.readFileSync(file, "utf8")]);
    },
  };
  const held = acquireLock({ env, slug: SLUG, io });
  assert.deepEqual(steps, [["before link", false, `${process.pid}\n`], ["after link", `${process.pid}\n`]]);
  assert.deepEqual(names(dir()).filter((n) => n.startsWith(".replay.lock.")), [], "no scratch file stays");
  held.release();
  assert.equal(fs.existsSync(lock), false);
  // A second invocation that starts between the scratch write and the link wins the name. The first one sees the pid of the
  // second in a whole file, and refuses.
  const racing = {
    link: (tmp, file) => {
      const second = acquireLock({ env, slug: SLUG, pid: 424242, alive: () => true });
      assert.ok(second.tookOver === false);
      fs.linkSync(tmp, file);
    },
  };
  assert.throws(() => acquireLock({ env, slug: SLUG, io: racing, alive: () => true }), /another replay run holds replay\.lock \(pid 424242\)/);
  assert.equal(fs.readFileSync(lock, "utf8"), "424242\n");
});

test("a lock that the holder removes between the failed create and the read is created again, with no raw ENOENT", () => {
  const lock = path.join(dir(), "replay.lock");
  fs.writeFileSync(lock, "424242\n");
  let reads = 0;
  const io = {
    read: (file, enc) => {
      // The holder releases here: the lock is gone when this call reads it.
      if (reads++ === 0) fs.rmSync(file);
      return fs.readFileSync(file, enc);
    },
  };
  const held = acquireLock({ env, slug: SLUG, io, alive: () => true });
  assert.equal(reads, 1);
  assert.equal(held.tookOver, false);
  assert.equal(fs.readFileSync(lock, "utf8"), `${process.pid}\n`);
  held.release();
});

test("the signal handlers: the first SIGINT, SIGTERM or SIGHUP aborts the run, the second kills the tracked groups and exits with 130", async () => {
  const { handleSignals, liveChildren } = await import("../scripts/eva/replay.mjs");
  for (const [first, second] of [["SIGINT", "SIGINT"], ["SIGTERM", "SIGHUP"], ["SIGHUP", "SIGTERM"]]) {
    const proc = new EventEmitter();
    const ctl = new AbortController();
    const exits = [];
    const child = new FakeChild();
    liveChildren.add(child);
    handleSignals({ proc, ctl, exit: (code) => exits.push(code) });
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) assert.equal(proc.listenerCount(sig), 1, sig);
    proc.emit(first);
    assert.equal(ctl.signal.aborted, true);
    assert.match(String(ctl.signal.reason.message), new RegExp(`cancelled \\(${first}\\)`));
    assert.deepEqual([exits, child.kills], [[], []], "the first signal only aborts");
    proc.emit(second);
    assert.deepEqual(exits, [130]);
    assert.deepEqual(child.kills, ["SIGKILL"]);
    liveChildren.delete(child);
  }
});

test("a second signal ends the process groups of the tracked children at once", async () => {
  const { liveChildren, killTracked } = await import("../scripts/eva/replay.mjs");
  let child;
  // The first child sleeps. The children after it end at once, so the run finishes after the kill.
  const spawn = (cmd, args, opts) => {
    if (child) return realSpawn("true", [], opts);
    child = realSpawn("sleep", ["30"], opts);
    return child;
  };
  const running = cmd([], { spawn });
  while (!child) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(liveChildren.has(child), true);
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve(signal)));
  killTracked();
  assert.equal(await closed, "SIGKILL");
  assert.equal(liveChildren.size, 0);
  await running;
  assert.deepEqual(names(path.join(dir(), "clones")), []);
});

test("--prune-only removes only leftover clones, replay and quota scratch files and a stale lock", async () => {
  const d = dir();
  const mk = (rel, text = "x") => {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.writeFileSync(path.join(d, rel), text);
  };
  mk("clones/0123abcd-1/repo/file");
  mk("clones/89abcdef-12/home/file");
  mk(".replay.json.0123abcd.tmp");
  mk(".quota.json.89abcdef.tmp");
  mk(".replay.lock.0123abcd.tmp");
  // Names that are not ours stay: another name in clones, other files, a case file scratch name, a symlink with a clone name.
  mk("clones/notes/keep");
  mk("clones/0123abcd-1x/keep");
  mk(".cases.json.0123abcd.tmp");
  mk(".replay.json.ZZZZ.tmp");
  mk("replay.json", OLD);
  mk("quota.json", "{}");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep"), "keep");
  fs.symlinkSync(outside, path.join(d, "clones", "deadbeef-3"));
  fs.writeFileSync(path.join(d, "replay.lock"), `${deadPid()}\n`);
  const f = fakes();
  const r = await cmd(["--prune-only"], { spawn: f.spawn });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pruned 2 clone folder\(s\), 3 scratch file\(s\) and a stale lock/);
  assert.deepEqual(names(path.join(d, "clones")), ["0123abcd-1x", "deadbeef-3", "notes"]);
  assert.deepEqual(names(d), [".cases.json.0123abcd.tmp", ".replay.json.ZZZZ.tmp", "cases.json", "clones", "quota.json", "replay.json"]);
  assert.equal(fs.readFileSync(path.join(outside, "keep"), "utf8"), "keep", "a symlink is not followed");
  assert.equal(f.children.length, 0, "prune starts no process");
});

// ---- Windows and the empty store ---------------------------------------------------------------------------------

test("the command refuses Windows after the gate, and an empty store replays nothing", async () => {
  const f = fakes();
  const win = await cmd([], { spawn: f.spawn, platform: "win32" });
  assert.equal(win.code, 1);
  assert.match(win.err, /does not run on Windows/);
  fs.rmSync(path.join(dir(), "cases.json"));
  const empty = await cmd([], { spawn: f.spawn });
  assert.equal(empty.code, 0);
  assert.match(empty.out, /no cases in the store/);
  assert.equal(f.children.length, 0);
  assert.equal(fs.existsSync(path.join(dir(), "replay.json")), false);
});

// ---- Real children -----------------------------------------------------------------------------------------------

test("with real git and node children under the kernel limits, a broken link replays as detected and its fix as cleanPass", async () => {
  const src = path.join(tmp, "source");
  const git = (...args) => execFileSync("git", args, { cwd: src, encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
  fs.mkdirSync(path.join(src, "docs"), { recursive: true });
  git("init", "-q");
  fs.writeFileSync(path.join(src, "docs", "a.md"), "See [the guide](missing.md).\n");
  git("add", ".");
  git("commit", "-q", "-m", "broken link");
  const shaA = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(src, "docs", "missing.md"), "# Guide\n");
  git("add", ".");
  git("commit", "-q", "-m", "fix link");
  const shaB = git("rev-parse", "HEAD");
  const ref = scanLinks({ root: src, revision: shaA, repository: SLUG }).samples[0].id;
  const detect = { ...mkCase({ base: shaA, expected: "detect", pair: "p" }), input: { kind: "eva.sample", ref, path: "docs/a.md" } };
  const clean = { ...mkCase({ base: shaB, expected: "clean", pair: "p" }), input: { kind: "eva.sample", ref, path: "docs/a.md" } };
  detect.id = caseId(detect);
  clean.id = caseId(clean);
  detect.pair = clean.id;
  clean.pair = detect.id;
  const body = { v: 1, kind: "eva.case-store", repository: SLUG, cases: [detect, clean].map((c) => ({ storedAt: "2026-12-19T00:00:00.000Z", case: c })) };
  fs.writeFileSync(path.join(dir(), "cases.json"), `${JSON.stringify(body)}\n`);
  const r = await cmd(["--source", src], { spawn: realSpawn, kernelLimits: true, probe: () => false });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /stopped: no; limit: none/);
  assert.deepEqual(readJson("replay.json").cases.map((c) => c.outcome).sort(), ["cleanPass", "detected"]);
  assert.deepEqual(names(path.join(dir(), "clones")), []);
  assert.equal(fs.existsSync(path.join(dir(), "replay.lock")), false);
});

// ---- The failures source: the commands come from the config of the source checkout -----------------------------------

function storeFailures() {
  const mk = (base, expected) => {
    const rec = { v: "1.1", class: "ci-unresolved", kind: "eva.case", repository: SLUG, base, expected, pair: "p", group: "g1", split: "train", source: "failures", environment: { node: 22, detector: { id: "failures", version: "0.1.0" }, input: { kind: "eva.failure", v: 1 } }, input: { kind: "eva.failure", ref: "failure-ref", path: null } };
    rec.id = caseId(rec);
    return rec;
  };
  const detect = mk(SHA_A, "detect");
  const clean = mk(SHA_B, "clean");
  detect.pair = clean.id;
  clean.pair = detect.id;
  const body = { v: 1, kind: "eva.case-store", repository: SLUG, cases: [detect, clean].map((c) => ({ storedAt: "2026-12-19T00:00:00.000Z", case: c })) };
  fs.writeFileSync(path.join(dir(), "cases.json"), `${JSON.stringify(body)}\n`);
}

test("#2941: the command reads the commands of the source checkout after the gate and gives them to replay, as sh -c in the clone", async () => {
  storeFailures();
  const sh = [];
  const asked = [];
  const f = fakes((c) => queueMicrotask(() => c.end(0)));
  const spawn = (cmd, args, o) => (cmd === "sh" && sh.push({ args, cwd: o.cwd }), f.spawn(cmd, args, o));
  const readCommands = async (root, e) => (asked.push([root, e]), { setup: "setup-cmd", checks: ["check-cmd"], test: "test-cmd" });
  const r = await cmd(["--source", "/the/source"], { spawn, readCommands });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(asked, [["/the/source", env]]);
  // Two attempts of each of the two cases: clone, checkout, then setup, the check and the test. Every check passes, so the detect case is missed.
  assert.deepEqual(sh.map((c) => c.args[1]), Array.from({ length: 4 }, () => ["setup-cmd", "check-cmd", "test-cmd"]).flat());
  assert.ok(sh.every((c) => c.args[0] === "-c" && c.cwd.endsWith(`${path.sep}repo`)));
  assert.deepEqual(readJson("replay.json").cases.map((c) => c.outcome).sort(), ["cleanPass", "missed"]);
  assertClean(f.children);
});

test("#2941: a config that cannot load gives no command, so a failures case is unreplayable (command-missing), and a revoked grant reads no config", async () => {
  storeFailures();
  const f = fakes();
  const r = await cmd(["--source", path.join(tmp, "no-such-checkout")], { spawn: f.spawn });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(readJson("replay.json").cases.map((c) => [c.outcome, c.reason]), [["unreplayable", "command-missing"], ["unreplayable", "command-missing"]]);
  assert.equal(f.children.length, 0);
  revoke();
  let read = 0;
  const off = await cmd([], { spawn: f.spawn, readCommands: async () => (read++, {}) });
  assert.equal(off.code, 1);
  assert.equal(read, 0);
});
