import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXAMPLE_PATH } from "../workflow/lib/config.mjs";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { validateValue } from "../shared/config-schema.mjs";
import { W1 } from "../shared/repo-config.mjs";
import { MANIFEST } from "../workflow/lib/manifest.mjs";
import {
  acquireSlot, activeTestsIn, commandArgv, CORES_PER_RUN, hasActiveTest, isAlive, MARKER_MAX_AGE_MS, recordChild, releaseSlot, runTest, SKIP_LINE, slotCount, waitReporter,
} from "../workflow/lib/test-slot.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SLOT_MODULE = pathToFileURL(path.join(ROOT, "workflow", "lib", "test-slot.mjs")).href;
const CLI = path.join(ROOT, "bin", "apm-flow.mjs");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-slot-")));
const slots = (dir) => fs.readdirSync(dir).filter((f) => /^slot-\d+\.json$/.test(f));
const quote = (s) => `'${s}'`;

// A command that logs "start <tag> <ms> <pid>" and "end <tag> <ms>" around a sleep (or, for "gate", until <log>.go
// exists), then exits with a code or a signal.
const CHILD = `import fs from "node:fs";
const [log, tag, ms, how] = process.argv.slice(2);
fs.appendFileSync(log, \`start \${tag} \${Date.now()} \${process.pid}\\n\`);
const end = () => {
  fs.appendFileSync(log, \`end \${tag} \${Date.now()}\\n\`);
  if (how === "signal") process.kill(process.pid, "SIGTERM");
  else process.exit(Number(how || 0));
};
if (ms === "gate") setInterval(() => fs.existsSync(log + ".go") && end(), 20);
else setTimeout(end, Number(ms));
`;

// Runs runTest as the CLI does (one process for each run), with an injected core count and a slot folder of the test's own.
// With `endLog`, the harness records each onEnd call there; with `endThrows`, onEnd throws after the record.
const HARNESS = `import fs from "node:fs";
import { runTest } from ${JSON.stringify(SLOT_MODULE)};
const { slotDir, testSlots, cwd, command, cores, endLog, endThrows } = JSON.parse(process.env.HARNESS);
const onEnd = endLog ? (r) => { fs.appendFileSync(endLog, JSON.stringify(r) + "\\n"); if (endThrows) throw new Error("boom"); } : undefined;
process.exit(await runTest({ command, cwd, testSlots, cores, onEnd, env: { ...process.env, APM_TEST_SLOT_DIR: slotDir } }));
`;

function setup() {
  const dir = tmp();
  const child = path.join(dir, "child.mjs");
  const harness = path.join(dir, "harness.mjs");
  fs.writeFileSync(child, CHILD);
  fs.writeFileSync(harness, HARNESS);
  const repos = ["a", "b"].map((n) => path.join(dir, `repo-${n}`));
  for (const r of repos) fs.mkdirSync(r);
  return { dir, child, harness, repos, log: path.join(dir, "log"), slotDir: path.join(dir, "slots") };
}

// One run in repository `cwd`: the harness runs `node child.mjs <log> <args>`, or `command` when it is given.
function run(t, args, { testSlots = 2, cwd = t.repos[0], command, env = {}, endLog, endThrows = false } = {}) {
  const cmd = command ?? [process.execPath, t.child, t.log, ...args].map(quote).join(" ");
  const full = { ...process.env, ...env, HARNESS: JSON.stringify({ slotDir: t.slotDir, testSlots, cwd, command: cmd, cores: 12, endLog, endThrows }) };
  delete full.CI;
  Object.assign(full, env);
  const p = spawn(process.execPath, [t.harness], { env: full, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  p.stderr.on("data", (d) => (stderr += d));
  p.stdout.resume();
  const done = new Promise((resolve) => p.on("exit", (code, signal) => resolve({ code, signal, stderr })));
  return { p, done };
}

const events = (log) =>
  fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => {
        const [kind, tag, at, pid] = l.split(" ");
        return { kind, tag, at: Number(at), pid: Number(pid) };
      })
    : [];

async function until(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const mostAtOnce = (log) => {
  let running = 0;
  let most = 0;
  for (const e of events(log).sort((x, y) => x.at - y.at)) {
    running += e.kind === "start" ? 1 : -1;
    most = Math.max(most, running);
  }
  return most;
};

test("slotCount: the config value sets the count, null is one slot per CORES_PER_RUN cores, CI turns it off", () => {
  assert.equal(CORES_PER_RUN, 6);
  assert.equal(slotCount(null, {}, 12), 2);
  assert.equal(slotCount(null, {}, 4), 1, "at least one slot");
  assert.equal(slotCount(3, {}, 12), 3);
  assert.equal(slotCount(0, {}, 12), 0);
  assert.equal(slotCount(undefined, {}, 12), 2);
  assert.equal(slotCount(3, { CI: "true" }, 12), 0);
  assert.equal(slotCount(null, { CI: "false" }, 12), 2);
  assert.equal(slotCount(3, { APM_TEST_SLOTS: "9" }, 12), 3, "APM_TEST_SLOTS is not read any more");
});

test("testSlots: a whole number of 0 or more, or null; a negative or fractional value fails validation", () => {
  const check = (v) => validateValue({ engine: { hostLoad: { testSlots: v } } }).errors;
  for (const ok of [0, 1, 4, null]) assert.deepEqual(check(ok), [], String(ok));
  for (const bad of [-1, 1.5, "2"]) assert.notDeepEqual(check(bad), [], String(bad));
});

test("acquireSlot: takes up to n slots, frees a slot only when both its pids are gone", () => {
  const dir = tmp();
  const live = new Set([1, 2, 3, 20]);
  const alive = (pid) => live.has(pid);
  assert.deepEqual(acquireSlot(dir, 2, { pid: 1, alive }), { taken: true, inUse: 1 });
  assert.deepEqual(acquireSlot(dir, 2, { pid: 2, alive }), { taken: true, inUse: 2 });
  assert.deepEqual(acquireSlot(dir, 2, { pid: 3, alive }), { taken: false, inUse: 2 });
  recordChild(dir, 1, 20);
  live.delete(1);
  assert.equal(acquireSlot(dir, 2, { pid: 3, alive }).taken, false, "the wrapper is gone but its command still runs");
  live.delete(20);
  assert.deepEqual(acquireSlot(dir, 2, { pid: 3, alive }), { taken: true, inUse: 2 }, "both pids gone: the slot is free");
  assert.deepEqual(slots(dir).sort(), ["slot-2.json", "slot-3.json"]);
  releaseSlot(dir, 2);
  assert.deepEqual(slots(dir), ["slot-3.json"]);
  fs.writeFileSync(path.join(dir, "slot-9.json"), "{half");
  assert.equal(acquireSlot(dir, 2, { pid: 2, alive }).taken, true, "an unreadable slot file has no live owner");
  assert.equal(fs.existsSync(path.join(dir, "slot-9.json")), false);
  fs.writeFileSync(path.join(dir, "slot-4.json.99.ab12cd.tmp"), "{}");
  fs.writeFileSync(path.join(dir, "slot-4.json.2.ab12cd.tmp"), "{}");
  acquireSlot(dir, 2, { pid: 2, alive });
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), ["slot-4.json.2.ab12cd.tmp"], "only the temporary file of a dead writer goes");
});

test("acquireSlot: a leftover slot that names this pid as its wrapper does not block it; its live command still does", () => {
  const dir = tmp();
  const own = path.join(dir, "slot-7.json");
  fs.writeFileSync(own, JSON.stringify({ pid: 7, child: 70 }));
  assert.deepEqual(acquireSlot(dir, 1, { pid: 7, alive: (p) => p === 7 || p === 70 }), { taken: false, inUse: 1 }, "the old command still runs");
  assert.deepEqual(acquireSlot(dir, 1, { pid: 7, alive: (p) => p === 7 }), { taken: true, inUse: 1 }, "only this process has pid 7");
  assert.equal(JSON.parse(fs.readFileSync(own, "utf8")).child, null, "the slot is now this run's");
});

test("isAlive: this process is alive, a finished one is not", async () => {
  assert.equal(isAlive(process.pid), true);
  const p = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => p.on("exit", r));
  assert.equal(isAlive(p.pid), false);
  assert.equal(isAlive(undefined), false);
});

test("waitReporter: a terminal gets one line updated in place; a pipe gets a start line and a total", () => {
  let t = 0;
  const now = () => t;
  const tty = { isTTY: true, out: "", write(s) { this.out += s; } };
  const r1 = waitReporter(tty, now);
  r1.tick(2, 2);
  t = 3000;
  r1.tick(2, 2);
  r1.done();
  assert.equal(tty.out.split("\n").length, 2, "one finished line");
  assert.match(tty.out, /\rtest-slot: all 2 slots are in use \(2\); waiting for a free slot, 3s/);
  assert.ok(tty.out.endsWith("\rtest-slot: got a slot after 3s\x1b[K\n"), JSON.stringify(tty.out));

  t = 0;
  const pipe = { isTTY: false, out: "", write(s) { this.out += s; } };
  const r2 = waitReporter(pipe, now);
  r2.tick(2, 2);
  t = 5000;
  r2.tick(2, 2);
  r2.done();
  assert.deepEqual(pipe.out.trim().split("\n"), ["test-slot: all 2 slots are in use (2); waiting for a free slot", "test-slot: got a slot after 5s"]);

  const none = { isTTY: false, out: "", write(s) { this.out += s; } };
  waitReporter(none, now).done();
  assert.equal(none.out, "", "no wait, no line");
});

test("commandArgv: a plain command runs as argv; anything else goes through /bin/sh -c", () => {
  assert.deepEqual(commandArgv("npm test"), ["npm", "test"]);
  assert.deepEqual(commandArgv("go test ./..."), ["go", "test", "./..."]);
  assert.deepEqual(commandArgv("mvn -B verify"), ["mvn", "-B", "verify"]);
  for (const cmd of ["npm ci && npm test", "FOO=1 npm test", "npm test > out.txt", "npm test | tee out", "echo $HOME", "make *.test", "npm test; echo done", "echo $(date)", "echo \"unterminated"])
    assert.deepEqual(commandArgv(cmd), ["/bin/sh", "-c", cmd], cmd);
});

test("runTest: an empty command prints the skip line, takes no slot, runs nothing and returns 0", async () => {
  const t = setup();
  const lines = [];
  for (const command of ["", "   ", undefined]) {
    assert.equal(await runTest({ command, cwd: t.repos[0], testSlots: 1, env: { APM_TEST_SLOT_DIR: t.slotDir }, cores: 12, stderr: { write: (s) => lines.push(s) } }), 0);
  }
  assert.deepEqual(lines, Array(3).fill(`${SKIP_LINE}\n`));
  assert.equal(fs.existsSync(t.slotDir), false, "the slot folder is not touched");
});

test("with 2 slots, 3 runs started at one time in two repositories never run more than 2 commands at once", async () => {
  const t = setup();
  const runs = ["a", "b", "c"].map((tag, i) => run(t, [tag, "gate"], { cwd: t.repos[i % 2] }));
  await until(() => events(t.log).length === 2);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(events(t.log).length, 2, "the third command waits while two run");
  fs.writeFileSync(`${t.log}.go`, "");
  const results = await Promise.all(runs.map((r) => r.done));
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  assert.equal(mostAtOnce(t.log), 2, JSON.stringify(events(t.log)));
  const ev = events(t.log).sort((x, y) => x.at - y.at);
  const starts = ev.filter((e) => e.kind === "start");
  assert.ok(starts[2].at >= ev.find((e) => e.kind === "end").at, "the third command starts after one has ended");
  assert.equal(results.filter((r) => /waiting for a free slot/.test(r.stderr)).length, 1, "the waiting run says so");
  assert.equal(results.filter((r) => /got a slot after \d+s/.test(r.stderr)).length, 1, "one wait line with the time waited");
  assert.deepEqual(slots(t.slotDir), [], "every slot is free at the end");
});

test("runTest: runs in the given folder and exits with the command's exit code, or dies of its signal", async () => {
  const t = setup();
  assert.equal((await run(t, ["x", "10", "3"]).done).code, 3);
  assert.equal((await run(t, ["y", "10", "signal"]).done).signal, "SIGTERM");
  const where = await run(t, [], { cwd: t.repos[1], command: `${quote(process.execPath)} -e 'require("node:fs").writeFileSync("cwd.txt", process.cwd())'` }).done;
  assert.equal(where.code, 0, where.stderr);
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(t.repos[1], "cwd.txt"), "utf8")), fs.realpathSync(t.repos[1]));
  assert.deepEqual(slots(t.slotDir), []);
});

const endRecords = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("runTest onEnd: one record for an exit code, a spawn error and a signal death, each after the slot is free", async () => {
  const t = setup();
  const endLog = path.join(t.dir, "ends.jsonl");
  const code = await run(t, ["x", "10", "3"], { endLog }).done;
  assert.equal(code.code, 3);
  const spawnFail = await run(t, [], { testSlots: 1, command: "no-such-program-for-apm-test", endLog }).done;
  assert.equal(spawnFail.code, 127);
  const sig = await run(t, ["y", "10", "signal"], { endLog }).done;
  assert.equal(sig.signal, "SIGTERM");
  const [a, b, c] = endRecords(endLog);
  assert.equal(endRecords(endLog).length, 3, "exactly one record for each run");
  assert.deepEqual([a.code, a.signal, a.runner], [3, null, "host"]);
  assert.deepEqual([b.code, b.signal], [127, null]);
  assert.deepEqual([c.code, c.signal], [null, "SIGTERM"]);
  for (const r of [a, b, c]) {
    assert.ok(Number.isFinite(r.startedAt) && r.wallMs >= 0);
    assert.equal(r.fallback, undefined);
  }
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest onEnd: a hook that throws changes neither the exit code nor the signal nor the slot release", async () => {
  const t = setup();
  const endLog = path.join(t.dir, "ends.jsonl");
  const code = await run(t, ["x", "10", "3"], { endLog, endThrows: true }).done;
  assert.equal(code.code, 3, code.stderr);
  assert.equal(code.stderr.trim(), "", "no warning line from runTest itself");
  const sig = await run(t, ["y", "10", "signal"], { endLog, endThrows: true }).done;
  assert.equal(sig.signal, "SIGTERM", sig.stderr);
  assert.equal(endRecords(endLog).length, 2);
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest onEnd: a signal while the command runs gives one record with the signal; an empty command gives none", async () => {
  const t = setup();
  const endLog = path.join(t.dir, "ends.jsonl");
  const r1 = run(t, ["long", "60000"], { endLog });
  await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
  r1.p.kill("SIGTERM");
  const r = await r1.done;
  assert.equal(r.signal, "SIGTERM", r.stderr);
  assert.deepEqual(endRecords(endLog).map((x) => [x.code, x.signal]), [[null, "SIGTERM"]]);
  const empty = await run(t, [], { command: "", endLog }).done;
  assert.equal(empty.code, 0);
  assert.equal(endRecords(endLog).length, 1);
});

// A fake container whose command ends at once with code 0 and whose output copy never ends: a signal then arrives while
// the run cleans up after its command.
const COPY_HARNESS = `import fs from "node:fs";
import { spawn } from "node:child_process";
import { runTest } from ${JSON.stringify(SLOT_MODULE)};
const { dir, endLog, note } = JSON.parse(process.env.HARNESS);
const runtime = {
  probe: async () => ({ ok: true }), list: async () => [], build: async () => ({ ok: true }), rm: async () => {}, stop: () => {}, started: async () => true,
  cp: () => (fs.appendFileSync(note, "cp\\n"), new Promise(() => setInterval(() => {}, 1000))),
  run: () => spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" }),
};
const onEnd = (r) => fs.appendFileSync(endLog, JSON.stringify(r) + "\\n");
process.exit(await runTest({ command: "npm test", cwd: dir, testSlots: 1, cores: 12, runner: "container", container: { image: "i", outputs: ["out"] }, runtime, onEnd, env: { ...process.env, APM_TEST_SLOT_DIR: dir + "/slots" } }));
`;

test("runTest onEnd: a signal during the output copy of a container run gives one record with the signal and frees the slot", async () => {
  const t = setup();
  const endLog = path.join(t.dir, "ends.jsonl");
  const note = path.join(t.dir, "note");
  const harness = path.join(t.dir, "copy-harness.mjs");
  fs.writeFileSync(harness, COPY_HARNESS);
  const env = { ...process.env, HARNESS: JSON.stringify({ dir: t.dir, endLog, note }) };
  delete env.CI;
  const p = spawn(process.execPath, [harness], { env, stdio: "ignore" });
  const done = new Promise((resolve) => p.on("exit", (code, signal) => resolve({ code, signal })));
  await until(() => fs.existsSync(note));
  p.kill("SIGTERM");
  const r = await done;
  assert.equal(r.signal, "SIGTERM");
  assert.deepEqual(endRecords(endLog).map((x) => [x.runner, x.code, x.signal]), [["container", null, "SIGTERM"]]);
  assert.deepEqual(fs.existsSync(path.join(t.dir, "slots")) ? slots(path.join(t.dir, "slots")) : [], []);
});

test("runTest onEnd: a container runtime that does not answer runs on the host and the record names the reason", async () => {
  const t = setup();
  const records = [];
  const stderr = { write() {} };
  const code = await runTest({
    command: `${quote(process.execPath)} -e 'process.exit(0)'`, cwd: t.repos[0], testSlots: 0, stderr, runner: "container",
    runtime: { probe: async () => ({ ok: false, reason: "fake: no daemon" }) }, onEnd: (r) => records.push(r),
  });
  assert.equal(code, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].runner, "host");
  assert.equal(typeof records[0].fallback, "string");
});

test("runTest: a command line with a shell operator runs through the shell", async () => {
  const t = setup();
  const r = await run(t, [], { command: `${quote(process.execPath)} -e 'process.exit(0)' && ${quote(process.execPath)} -e 'process.exit(4)'` }).done;
  assert.equal(r.code, 4, r.stderr);
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest: a command that dies of SIGPIPE, which Node ignores, makes the run fail with 128 + 13", async () => {
  const t = setup();
  const r = await run(t, [], { testSlots: 1, command: "kill -PIPE $$" }).done;
  assert.equal(r.signal, null);
  assert.equal(r.code, 128 + os.constants.signals.SIGPIPE);
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest: SIGTERM reaches a command that a shell runs: the test process dies before the slot is free", async () => {
  const t = setup();
  // The `;` keeps the shell from replacing itself with the last command, so the node process is its child.
  const r1 = run(t, [], { testSlots: 1, command: `${quote(process.execPath)} ${quote(t.child)} ${quote(t.log)} long 60000; exit 0` });
  await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
  const childPid = events(t.log)[0].pid;
  r1.p.kill("SIGTERM");
  const r = await r1.done;
  assert.equal(r.signal, "SIGTERM", r.stderr);
  await until(() => !isAlive(childPid), 3000);
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest: a command that cannot start exits 127 and frees the slot", async () => {
  const t = setup();
  const r = await run(t, [], { testSlots: 1, command: "no-such-program-for-apm-test" }).done;
  assert.equal(r.code, 127, r.stderr);
  assert.match(r.stderr, /no-such-program-for-apm-test/);
  assert.deepEqual(slots(t.slotDir), []);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
  test(`runTest: ${signal} stops the command, frees the slot and the run dies of ${signal}`, async () => {
    const t = setup();
    const r1 = run(t, ["long", "60000"]);
    await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
    const childPid = events(t.log)[0].pid;
    r1.p.kill(signal);
    const r = await r1.done;
    assert.equal(r.signal, signal, r.stderr);
    assert.deepEqual(slots(t.slotDir), []);
    await until(() => !isAlive(childPid));
  });

test("runTest: a slot whose wrapper and command were killed with SIGKILL is taken by the next run with no wait", async () => {
  const t = setup();
  const r1 = run(t, ["long", "60000"], { testSlots: 1 });
  await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
  await until(() => JSON.parse(fs.readFileSync(path.join(t.slotDir, slots(t.slotDir)[0]), "utf8")).child !== null);
  const childPid = events(t.log)[0].pid;
  r1.p.kill("SIGKILL");
  await r1.done;
  process.kill(childPid, "SIGKILL");
  await until(() => !isAlive(childPid));
  assert.equal(slots(t.slotDir).length, 1, "the killed wrapper left its slot file");
  const next = await run(t, ["next", "10"], { testSlots: 1 }).done;
  assert.equal(next.code, 0, next.stderr);
  assert.doesNotMatch(next.stderr, /waiting/);
  assert.deepEqual(slots(t.slotDir), []);
});

test("runTest: a run that waits prints the wait line and starts when the slot frees", async () => {
  const t = setup();
  fs.mkdirSync(t.slotDir, { mode: 0o700 });
  const busy = path.join(t.slotDir, "slot-1.json");
  fs.writeFileSync(busy, JSON.stringify({ pid: process.pid, child: null }));
  const r1 = run(t, ["late", "10"], { testSlots: 1 });
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(events(t.log), [], "no command runs while the slot is taken");
  fs.rmSync(busy);
  const r = await r1.done;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /test-slot: all 1 slots are in use \(1\); waiting for a free slot\n/);
  assert.match(r.stderr, /test-slot: got a slot after \d+s\n/);
});

for (const [name, testSlots, env] of [["CI set", 1, { CI: "1" }], ["testSlots 0", 0, {}]])
  test(`runTest: ${name} runs the command at once with no slot`, async () => {
    const t = setup();
    fs.mkdirSync(t.slotDir, { mode: 0o700 });
    fs.writeFileSync(path.join(t.slotDir, "slot-1.json"), JSON.stringify({ pid: process.pid, child: null }));
    const r = await run(t, ["free", "10"], { testSlots, env }).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.deepEqual(slots(t.slotDir), ["slot-1.json"], "no slot taken");
  });

test("runTest: testSlots 0 lets all runs go at once", async () => {
  const t = setup();
  const runs = ["a", "b", "c"].map((tag) => run(t, [tag, "gate"], { testSlots: 0 }));
  await until(() => events(t.log).length === 3);
  fs.writeFileSync(`${t.log}.go`, "");
  for (const r of await Promise.all(runs.map((x) => x.done))) assert.equal(r.code, 0, r.stderr);
  assert.equal(mostAtOnce(t.log), 3);
});

test("runTest: a slot folder that cannot be made gives one warning line and the command runs", async () => {
  const t = setup();
  const file = path.join(t.dir, "not-a-folder");
  fs.writeFileSync(file, "");
  const r = await run({ ...t, slotDir: path.join(file, "slots") }, ["nofolder", "10"]).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
  assert.match(r.stderr, /^test-slot: .* cannot be used \(.*\); running without a slot\n$/);
  assert.equal(events(t.log).length, 2);
});

test("manifest: apm-flow test needs the test capability and only the implementer may call it", () => {
  assert.deepEqual(MANIFEST.test.caps, ["test"], "it runs repository code, so the broker must not treat it as a read");
  assert.deepEqual(MANIFEST.test.roles, ["implementer"]);
});

test("package.json: npm test runs the node test runner directly; no script or CI step uses a slot wrapper", () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;
  assert.match(scripts.test, /^node --experimental-strip-types --import \.\/test\/setup\.mjs --test /);
  for (const s of Object.values(scripts)) assert.doesNotMatch(s, /test-slot/);
  assert.equal(fs.existsSync(path.join(ROOT, "scripts", "test-slot.mjs")), false, "the slot moved into the kit");
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8"), /test-slot|apm-flow test/);
});

test("no source reads APM_TEST_SLOTS", () => {
  const files = execFileSync("git", ["ls-files", "workflow", "shared", "bin", "scripts", "test/setup.mjs"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((f) => /\.(mjs|ts|js)$/.test(f));
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), "utf8"), /APM_TEST_SLOTS/, f);
});

// `apm-flow test` end to end: a repository whose recorded default branch holds `commands.test`, and a linked worktree.
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const TEMPLATE = fs.readFileSync(path.join(ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const withTest = (cmd) => TEMPLATE.replace('  test: ""', `  test: ${JSON.stringify(cmd)}`);
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const MARK = 'import fs from "node:fs";\nfs.writeFileSync(process.argv[2] + ".ran", process.cwd());\nprocess.exit(Number(process.argv[3] ?? 0));\n';

// A primary checkout whose origin/main (recorded as the engine's base) has `commands.test: baseCmd`, and a linked
// worktree whose branch sets `treeCmd`. The profile gives `testSlots`.
function repo({ baseCmd, treeCmd = baseCmd, profile = "report: {language: en}\n", record = true, sha = null }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-test-cmd-")));
  git(root, "init", "-q", "-b", "main");
  put(root, EXAMPLE_PATH, withTest(baseCmd));
  put(root, "mark.mjs", MARK);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
  git(root, "update-ref", "refs/remotes/origin/main", git(root, "rev-parse", "HEAD"));
  if (record) writeRepoBase(stateDirOf(`acme/${path.basename(root)}`), { branch: "main", sha: sha ?? git(root, "rev-parse", "HEAD") });
  useLocalProfile(root, { text: profile });
  const tree = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  put(tree, EXAMPLE_PATH, withTest(treeCmd));
  return { root, tree };
}

const cliTest = (cwd, extra = []) => {
  const slotDir = path.join(path.dirname(cwd), `slots-${path.basename(cwd)}`);
  const env = { ...process.env, APM_TEST_SLOT_DIR: slotDir };
  delete env.CI;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, "test", ...extra], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr, slotDir }));
  });
};

test("apm-flow test: runs commands.test in the checkout root and exits with its code", async () => {
  const { tree } = repo({ baseCmd: "node mark.mjs one 3" });
  const r = await cliTest(tree);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(tree, "one.ran"), "utf8")), fs.realpathSync(tree), "the command runs in the checkout root");
  assert.deepEqual(fs.existsSync(r.slotDir) ? slots(r.slotDir) : [], [], "the slot is free again");
});

test("apm-flow test: a full run appends one line to test-runs.jsonl in the primary state directory; a failed write gives one warning and the same exit code", async () => {
  const { root, tree } = repo({ baseCmd: "node mark.mjs one 3" });
  const log = path.join(stateDirOf(`acme/${path.basename(root)}`), "test-runs.jsonl");
  const r = await cliTest(tree);
  assert.equal(r.code, 3, r.stderr);
  assert.doesNotMatch(r.stderr, /test run log was not written/);
  const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].code, 3);
  assert.equal(lines[0].signal, null);
  assert.equal(lines[0].runner, "host");
  assert.equal(lines[0].head, git(tree, "rev-parse", "HEAD"));
  assert.ok(Number.isFinite(lines[0].startedAt) && lines[0].wallMs >= 0);
  const lock = path.join(path.dirname(log), "test-runs.lock");
  fs.mkdirSync(lock);
  const blocked = await cliTest(tree);
  assert.equal(blocked.code, 3);
  assert.match(blocked.stderr, /test run log was not written/);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
  fs.rmdirSync(lock);
  fs.rmSync(log);
  fs.mkdirSync(log);
  const bad = await cliTest(tree);
  assert.equal(bad.code, 3, bad.stderr);
  assert.equal(bad.stderr.split("\n").filter((l) => /^warning: the test run log was not written/.test(l)).length, 1);
  assert.deepEqual(fs.existsSync(bad.slotDir) ? slots(bad.slotDir) : [], [], "the slot is free again");
});

test("apm-flow test: a state directory that cannot be made gives one warning and the same exit code", async () => {
  const { root, tree } = repo({ baseCmd: "node mark.mjs one 3" });
  const dir = stateDirOf(`acme/${path.basename(root)}`);
  fs.rmSync(path.join(dir, "logs"), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, "logs"), "a file where stateDir makes a folder");
  const r = await cliTest(tree);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stderr.split("\n").filter((l) => /^warning: the test run log was not written/.test(l)).length, 1, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, "test-runs.jsonl")), false);
});

test("apm-flow test: an empty commands.test on the default branch writes no run log line", async () => {
  const { root, tree } = repo({ baseCmd: "" });
  const r = await cliTest(tree);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(stateDirOf(`acme/${path.basename(root)}`), "test-runs.jsonl")), false);
});

test("apm-flow test: in a linked worktree it runs the command of the default branch, not one the branch changed", async () => {
  const { tree } = repo({ baseCmd: "node mark.mjs base", treeCmd: "node mark.mjs branch" });
  const r = await cliTest(tree);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(tree, "base.ran")), true);
  assert.equal(fs.existsSync(path.join(tree, "branch.ran")), false, "the branch's own command never runs");
});

test("apm-flow test: a branch that empties a set commands.test still runs the default branch's command", async () => {
  const { tree } = repo({ baseCmd: "node mark.mjs base", treeCmd: "" });
  const r = await cliTest(tree);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(tree, "base.ran")), true);
  assert.doesNotMatch(r.stderr, /not configured/);
});

test("apm-flow test: an empty commands.test on the default branch prints the skip line, takes no slot and exits 0", async () => {
  const { tree } = repo({ baseCmd: "", treeCmd: "node mark.mjs branch 1" });
  const r = await cliTest(tree);
  assert.equal(r.code, 0, r.stderr);
  // The repository still has the old config file, so W1 comes first (section P7 of workflow/spec/config.md).
  // The keys of the old repository file outside their home (W7) warn too; only W1 and the skip line are checked here.
  assert.equal(r.stderr.split("\n").filter((l) => !/ has its home in |old location of the profiles/.test(l)).join("\n"), `warning: ${W1}\n${SKIP_LINE}\n`);
  assert.equal(fs.existsSync(r.slotDir), false, "no slot folder");
  assert.equal(fs.existsSync(path.join(tree, "branch.ran")), false);
});

for (const [name, opts] of [["no base commit is recorded", { record: false }], ["the recorded commit cannot be read", { sha: "0".repeat(40) }]])
  test(`apm-flow test: in a linked worktree it refuses to run the branch's own command when ${name}`, async () => {
    const { tree } = repo({ baseCmd: "node mark.mjs base", treeCmd: "node mark.mjs branch", ...opts });
    const r = await cliTest(tree);
    assert.notEqual(r.code, 0, r.stderr);
    assert.match(r.stderr, /no readable default-branch config is recorded/);
    assert.equal(fs.existsSync(path.join(tree, "branch.ran")), false);
    assert.equal(fs.existsSync(path.join(tree, "base.ran")), false);
  });

test("apm-flow test: takes arguments from no one", async () => {
  const { tree } = repo({ baseCmd: "node mark.mjs base" });
  const r = await cliTest(tree, ["--extra"]);
  assert.notEqual(r.code, 0);
  assert.equal(fs.existsSync(path.join(tree, "base.ran")), false);
});

test("apm-flow test: testSlots from the profile limits the runs; 2 repositories share one slot folder", async () => {
  const gate = path.join(tmp(), "gate");
  const cmd = `node -e 'const f=require("node:fs");f.appendFileSync(${JSON.stringify(`${gate}.log`)},"s "+Date.now()+"\\n");const i=setInterval(()=>{if(f.existsSync(${JSON.stringify(gate)})){f.appendFileSync(${JSON.stringify(`${gate}.log`)},"e "+Date.now()+"\\n");clearInterval(i)}},20)'`;
  const profile = "report: {language: en}\nengine: {hostLoad: {testSlots: 1}}\n";
  const [a, b] = [repo({ baseCmd: cmd, profile }), repo({ baseCmd: cmd, profile })];
  const slotDir = path.join(tmp(), "shared-slots");
  const go = (tree) => new Promise((resolve) => {
    const env = { ...process.env, APM_TEST_SLOT_DIR: slotDir };
    delete env.CI;
    const p = spawn(process.execPath, [CLI, "test"], { cwd: tree, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => (stderr += d));
    p.on("exit", (code) => resolve({ code, stderr }));
  });
  const runs = [go(a.tree), go(b.tree)];
  await until(() => fs.existsSync(`${gate}.log`) && fs.readFileSync(`${gate}.log`, "utf8").trim().split("\n").length === 1);
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(fs.readFileSync(`${gate}.log`, "utf8").trim().split("\n").length, 1, "the second repository's run waits");
  fs.writeFileSync(gate, "");
  const results = await Promise.all(runs);
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  assert.equal(results.filter((r) => /waiting for a free slot/.test(r.stderr)).length, 1);
  assert.deepEqual(fs.readFileSync(`${gate}.log`, "utf8").trim().split("\n").map((l) => l[0]), ["s", "e", "s", "e"], "the runs never overlap");
});

test("active-test marker: a live run shows in activeTestsIn, a dead one is pruned, and the marker goes when the run ends (#1984)", async () => {
  const cwd = tmp();
  const dir = path.join(cwd, ".apm", "test-runs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `test-${process.pid}.json`), JSON.stringify({ pid: process.pid, child: null, at: Date.now() }));
  fs.writeFileSync(path.join(dir, "test-999999.json"), JSON.stringify({ pid: 999999, child: null, at: Date.now() }));
  fs.writeFileSync(path.join(dir, "test-888888.json"), "not json");
  const alive = (pid) => pid === process.pid;
  assert.deepEqual(activeTestsIn(cwd, { alive }).map((m) => m.pid), [process.pid]);
  assert.deepEqual(fs.readdirSync(dir), [`test-${process.pid}.json`], "the markers of dead runs are removed");
  assert.equal(hasActiveTest(path.join(cwd, "none")), false);
  // A marker older than the cap is dead although its pid lives (a killed run leaves it, and the pid is reused).
  const later = () => Date.now() + MARKER_MAX_AGE_MS + 1;
  assert.deepEqual(activeTestsIn(cwd, { alive, now: later }), []);
  assert.deepEqual(fs.readdirSync(dir), [], "the old marker is removed");
  fs.writeFileSync(path.join(dir, `test-${process.pid}.json`), JSON.stringify({ pid: process.pid, child: null, at: Date.now() }));
  // A run with no slot (testSlots 0) still writes the marker while its command runs and removes it at the end.
  fs.rmSync(path.join(dir, `test-${process.pid}.json`));
  const seen = path.join(cwd, "seen.txt");
  const script = path.join(cwd, "check.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(seen)}, fs.readdirSync(".apm/test-runs").join(","));\n`);
  const code = await runTest({ command: `node ${quote(script)}`, cwd, testSlots: 0, env: { ...process.env, CI: "1" } });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(seen, "utf8"), `test-${process.pid}.json`);
  assert.deepEqual(fs.readdirSync(dir), []);
});
