import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { acquireSlot, CORES_PER_RUN, isAlive, recordChild, releaseSlot, slotCount, waitReporter } from "../scripts/test-slot.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER = path.join(ROOT, "scripts", "test-slot.mjs");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-slot-")));
const slots = (dir) => fs.readdirSync(dir).filter((f) => /^slot-\d+\.json$/.test(f));

// A command that logs "start <tag> <ms> <pid>" and "end <tag> <ms>" around a sleep (or, for "gate", until <log>.go
// exists), then exits with a code or a signal.
const CHILD = `import fs from "node:fs";
const [log, tag, ms, how] = process.argv.slice(2);
fs.writeFileSync(log + ".tmpdir", process.env.APM_TEST_TMP ?? "");
fs.writeFileSync(log + ".cache", process.env.NODE_COMPILE_CACHE ?? "");
fs.appendFileSync(log, \`start \${tag} \${Date.now()} \${process.pid}\\n\`);
const end = () => {
  fs.appendFileSync(log, \`end \${tag} \${Date.now()}\\n\`);
  if (how === "signal") process.kill(process.pid, "SIGTERM");
  else process.exit(Number(how || 0));
};
if (ms === "gate") setInterval(() => fs.existsSync(log + ".go") && end(), 20);
else setTimeout(end, Number(ms));
`;

function setup() {
  const dir = tmp();
  const child = path.join(dir, "child.mjs");
  fs.writeFileSync(child, CHILD);
  return { dir, child, log: path.join(dir, "log"), slotDir: path.join(dir, "slots") };
}

function wrap(t, args, extraEnv = {}) {
  const env = { ...process.env, APM_TEST_SLOT_DIR: t.slotDir, APM_TEST_SLOTS: "2" };
  delete env.CI;
  Object.assign(env, extraEnv);
  const p = spawn(process.execPath, [WRAPPER, "--", process.execPath, t.child, t.log, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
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

test("slotCount: APM_TEST_SLOTS sets the count, the default is one slot per CORES_PER_RUN cores, CI turns it off", () => {
  assert.equal(CORES_PER_RUN, 6);
  assert.deepEqual(slotCount({}, 12), { count: 2 });
  assert.deepEqual(slotCount({}, 4), { count: 1 }, "at least one slot");
  assert.deepEqual(slotCount({ APM_TEST_SLOTS: "3" }, 12), { count: 3 });
  assert.deepEqual(slotCount({ APM_TEST_SLOTS: "0" }, 12), { count: 0 });
  assert.deepEqual(slotCount({ APM_TEST_SLOTS: "" }, 12), { count: 2 });
  assert.equal(slotCount({ APM_TEST_SLOTS: "many" }, 12).count, 2);
  assert.match(slotCount({ APM_TEST_SLOTS: "many" }, 12).warning, /not a whole number/);
  assert.deepEqual(slotCount({ CI: "true", APM_TEST_SLOTS: "3" }, 12), { count: 0 });
  assert.deepEqual(slotCount({ CI: "false" }, 12), { count: 2 });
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

test("wrapper: with 2 slots, 3 runs started at one time never run more than 2 commands at once", async () => {
  const t = setup();
  const runs = ["a", "b", "c"].map((tag) => wrap(t, [tag, "gate"]));
  await until(() => events(t.log).length === 2);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(events(t.log).length, 2, "the third command waits while two run");
  fs.writeFileSync(`${t.log}.go`, "");
  const results = await Promise.all(runs.map((r) => r.done));
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  const ev = events(t.log).sort((x, y) => x.at - y.at);
  let running = 0;
  let most = 0;
  for (const e of ev) {
    running += e.kind === "start" ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.equal(most, 2, JSON.stringify(ev));
  const starts = ev.filter((e) => e.kind === "start");
  const firstEnd = ev.find((e) => e.kind === "end");
  assert.ok(starts[2].at >= firstEnd.at, "the third command starts after one has ended");
  assert.equal(results.filter((r) => /waiting for a free slot/.test(r.stderr)).length, 1, "the waiting run says so");
  assert.equal(results.filter((r) => /got a slot after \d+s/.test(r.stderr)).length, 1);
  assert.deepEqual(slots(t.slotDir), [], "every slot is free at the end");
});

test("wrapper: exits with the command's exit code, or dies of its signal", async () => {
  const t = setup();
  assert.equal((await wrap(t, ["x", "10", "3"]).done).code, 3);
  assert.equal((await wrap(t, ["y", "10", "signal"]).done).signal, "SIGTERM");
  assert.deepEqual(slots(t.slotDir), []);
});

test("wrapper: a command that dies of SIGPIPE, which Node ignores, makes the wrapper fail with 128 + 13", async () => {
  const t = setup();
  const env = { ...process.env, APM_TEST_SLOT_DIR: t.slotDir, APM_TEST_SLOTS: "1" };
  delete env.CI;
  const p = spawn(process.execPath, [WRAPPER, "--", "sh", "-c", "kill -PIPE $$"], { env, stdio: "ignore" });
  const [code, signal] = await new Promise((resolve) => p.on("exit", (c, s) => resolve([c, s])));
  assert.equal(signal, null);
  assert.equal(code, 128 + os.constants.signals.SIGPIPE);
  assert.deepEqual(slots(t.slotDir), []);
});

for (const signal of ["SIGTERM", "SIGINT"])
  test(`wrapper: ${signal} stops the command, frees the slot and the wrapper dies of ${signal}`, async () => {
    const t = setup();
    const run = wrap(t, ["long", "60000"]);
    await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
    const childPid = events(t.log)[0].pid;
    run.p.kill(signal);
    const r = await run.done;
    assert.equal(r.signal, signal, r.stderr);
    assert.deepEqual(slots(t.slotDir), []);
    await until(() => !isAlive(childPid));
  });

test("wrapper: a slot whose wrapper and command were killed with SIGKILL is taken by the next run with no wait", async () => {
  const t = setup();
  const run = wrap(t, ["long", "60000"], { APM_TEST_SLOTS: "1" });
  await until(() => events(t.log).length === 1 && slots(t.slotDir).length === 1);
  await until(() => JSON.parse(fs.readFileSync(path.join(t.slotDir, slots(t.slotDir)[0]), "utf8")).child !== null);
  const childPid = events(t.log)[0].pid;
  run.p.kill("SIGKILL");
  await run.done;
  process.kill(childPid, "SIGKILL");
  await until(() => !isAlive(childPid));
  assert.equal(slots(t.slotDir).length, 1, "the killed wrapper left its slot file");
  const next = await wrap(t, ["next", "10"], { APM_TEST_SLOTS: "1" }).done;
  assert.equal(next.code, 0, next.stderr);
  assert.doesNotMatch(next.stderr, /waiting/);
  assert.deepEqual(slots(t.slotDir), []);
});

test("wrapper: a run that waits prints the wait line and starts when the slot frees", async () => {
  const t = setup();
  fs.mkdirSync(t.slotDir, { mode: 0o700 });
  const busy = path.join(t.slotDir, "slot-1.json");
  fs.writeFileSync(busy, JSON.stringify({ pid: process.pid, child: null }));
  const run = wrap(t, ["late", "10"], { APM_TEST_SLOTS: "1" });
  await new Promise((r) => setTimeout(r, 1200));
  assert.deepEqual(events(t.log), [], "no command runs while the slot is taken");
  fs.rmSync(busy);
  const r = await run.done;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /test-slot: all 1 slots are in use \(1\); waiting for a free slot\n/);
  assert.match(r.stderr, /test-slot: got a slot after \d+s\n/);
});

for (const [name, env] of [["CI set", { CI: "1" }], ["APM_TEST_SLOTS=0", { APM_TEST_SLOTS: "0" }]])
  test(`wrapper: ${name} runs the command with no slot`, async () => {
    const t = setup();
    fs.mkdirSync(t.slotDir, { mode: 0o700 });
    fs.writeFileSync(path.join(t.slotDir, "slot-1.json"), JSON.stringify({ pid: process.pid, child: null }));
    const r = await wrap(t, ["free", "10"], { APM_TEST_SLOTS: "1", ...env }).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.deepEqual(slots(t.slotDir), ["slot-1.json"], "no slot taken");
  });

test("wrapper: a slot folder that cannot be made gives one warning line and the command runs", async () => {
  const t = setup();
  const file = path.join(t.dir, "not-a-folder");
  fs.writeFileSync(file, "");
  const r = await wrap({ ...t, slotDir: path.join(file, "slots") }, ["nofolder", "10"]).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
  assert.match(r.stderr, /^test-slot: .* cannot be used \(.*\); running without a slot\n$/);
  assert.equal(events(t.log).length, 2);
});

test("package.json: npm test runs through the wrapper; test:scans and CI do not", () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;
  assert.match(scripts.test, /^node scripts\/test-slot\.mjs -- node .*--test /);
  assert.doesNotMatch(scripts["test:scans"], /test-slot/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8"), /test-slot|run: npm test/);
});

// The run folder: the wrapper makes it in the system temporary folder (here TMPDIR, a folder of the test's own), so every
// file process of the run shares it.
// APM_TEST_REPO_TMP keeps the wrapper's sweep off the checkout's real .apm/tmp.
const runEnv = (t) => ({ TMPDIR: t.dir, APM_TEST_TMP: undefined, APM_TEST_REPO_TMP: path.join(t.dir, "repo-tmp") });
const runDirs = (t) => fs.readdirSync(t.dir).filter((f) => /^apm-test-[A-Za-z0-9]{6}$/.test(f)).map((f) => path.join(t.dir, f));
const ownerOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"));

test("wrapper: the command gets one APM_TEST_TMP with an owner record (wrapper pid, command pid); it is gone after a normal exit", async () => {
  const t = setup();
  const run = wrap(t, ["tmp", "gate"], runEnv(t));
  await until(() => events(t.log).length === 1 && runDirs(t).length === 1);
  const [dir] = runDirs(t);
  assert.equal(fs.readFileSync(t.log + ".tmpdir", "utf8"), dir);
  await until(() => ownerOf(dir).child !== null);
  assert.deepEqual({ pid: ownerOf(dir).pid, child: ownerOf(dir).child }, { pid: run.p.pid, child: events(t.log)[0].pid });
  fs.writeFileSync(t.log + ".go", "");
  const r = await run.done;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(runDirs(t), []);
});

for (const signal of ["SIGTERM", "SIGHUP"])
  test(`wrapper: ${signal} removes the run folder`, async () => {
    const t = setup();
    const run = wrap(t, ["tmp", "60000"], runEnv(t));
    await until(() => events(t.log).length === 1 && runDirs(t).length === 1);
    run.p.kill(signal);
    const r = await run.done;
    assert.equal(r.signal, signal, r.stderr);
    assert.deepEqual(runDirs(t), []);
  });

test("wrapper: after SIGKILL of the wrapper and its command the run folder stays, and the next run removes it", async () => {
  const t = setup();
  const run = wrap(t, ["tmp", "60000"], runEnv(t));
  await until(() => events(t.log).length === 1 && runDirs(t).length === 1);
  const [dir] = runDirs(t);
  await until(() => ownerOf(dir).child !== null);
  const childPid = events(t.log)[0].pid;
  run.p.kill("SIGKILL");
  await run.done;
  process.kill(childPid, "SIGKILL");
  await until(() => !isAlive(childPid));
  assert.ok(fs.existsSync(dir), "the killed run left its folder");
  // The owner is dead but the record is young: the sweep keeps it until the grace time has passed.
  const owner = ownerOf(dir);
  fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify({ ...owner, startedAt: owner.startedAt - 10 * 60_000 }));
  const next = await wrap(t, ["next", "10"], runEnv(t)).done;
  assert.equal(next.code, 0, next.stderr);
  assert.ok(!fs.existsSync(dir), "the next run removes the folder of the dead run");
  assert.deepEqual(runDirs(t), []);
});

test("wrapper: a run folder that cannot be removed does not change the exit code or free the slot late", async (t0) => {
  const t = setup();
  // The command leaves a folder that cannot be emptied (the same failure as a process that still writes in the run folder).
  const locked = path.join(t.dir, "locked.mjs");
  fs.writeFileSync(
    locked,
    `import fs from "node:fs";
import path from "node:path";
const sub = path.join(process.env.APM_TEST_TMP, "sub");
fs.mkdirSync(sub);
fs.writeFileSync(path.join(sub, "f"), "x");
fs.chmodSync(sub, 0o500);
`,
  );
  const env = { ...process.env, APM_TEST_SLOT_DIR: t.slotDir, APM_TEST_SLOTS: "1", ...runEnv(t) };
  delete env.CI;
  delete env.APM_TEST_TMP;
  const p = spawn(process.execPath, [WRAPPER, "--", process.execPath, locked], { env, stdio: "ignore" });
  const code = await new Promise((resolve) => p.on("exit", (c) => resolve(c)));
  const [dir] = runDirs(t);
  t0.after(() => {
    fs.chmodSync(path.join(dir, "sub"), 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(code, 0);
  assert.ok(fs.existsSync(dir), "the folder that cannot be removed stays for the next sweep");
  assert.deepEqual(slots(t.slotDir), []);
});

test("wrapper: an APM_TEST_TMP that is already set is passed on and not removed", async () => {
  const t = setup();
  const own = path.join(t.dir, "given");
  fs.mkdirSync(own);
  const r = await wrap(t, ["given", "10"], { TMPDIR: t.dir, APM_TEST_TMP: own }).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(t.log + ".tmpdir", "utf8"), own);
  assert.ok(fs.existsSync(own));
  assert.deepEqual(runDirs(t), []);
});

const cacheName = `apm-test-compile-cache-${process.getuid?.() ?? os.userInfo().username}`;

test("wrapper: the command gets NODE_COMPILE_CACHE in the system temporary folder, and the run folder sweep keeps it", async () => {
  const t = setup();
  const r = await wrap(t, ["cache", "10"], { ...runEnv(t), NODE_COMPILE_CACHE: undefined }).done;
  assert.equal(r.code, 0, r.stderr);
  const cache = path.join(t.dir, cacheName);
  assert.equal(fs.readFileSync(t.log + ".cache", "utf8"), cache);
  assert.equal(fs.statSync(cache).mode & 0o777, 0o700);
  assert.deepEqual(runDirs(t), []);
  // a second run finds the same folder and keeps what is in it
  fs.writeFileSync(path.join(cache, "entry"), "x");
  const r2 = await wrap(t, ["cache", "10"], { ...runEnv(t), NODE_COMPILE_CACHE: undefined }).done;
  assert.equal(r2.code, 0, r2.stderr);
  assert.ok(fs.existsSync(path.join(cache, "entry")));
});

test("wrapper: a NODE_COMPILE_CACHE that is already set is passed on; a temporary folder that gives no cache folder leaves it unset", async () => {
  const t = setup();
  const r = await wrap(t, ["given", "10"], { ...runEnv(t), NODE_COMPILE_CACHE: "/given/cache" }).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(t.log + ".cache", "utf8"), "/given/cache");
  // a link in place of the cache folder: no cache, and the link target stays empty
  const t2 = setup();
  const target = path.join(t2.dir, "elsewhere");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(t2.dir, cacheName));
  const r2 = await wrap(t2, ["link", "10"], { ...runEnv(t2), NODE_COMPILE_CACHE: undefined }).done;
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(fs.readFileSync(t2.log + ".cache", "utf8"), "");
  assert.deepEqual(fs.readdirSync(target), []);
});
