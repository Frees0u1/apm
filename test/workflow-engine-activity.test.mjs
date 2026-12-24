import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROJECTION_VERSION } from "../shared/line-history.mjs";
import { activityInventory, readActivity, updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { filesState, retention } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { setup } from "./engine-tick-helper.mjs";

const writer = fileURLToPath(new URL("./fixtures/activity-writer.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../bin/apm-flow.mjs", import.meta.url));
const at = Date.parse("2026-12-20T00:00:00Z");
const today = "events/2026-12-20.jsonl";
const yesterday = "events/2026-12-19.jsonl";
const record = "runs/2026-12-20/r.json";
const event = JSON.stringify({ at: new Date(at).toISOString(), kind: "run", run: "r", to: "running", detail: "discard" });
const run = { v: 2, run: "r", times: { admitted: new Date(at).toISOString() } };
const activity = (dir) => path.join(dir, "line", "activity.json");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-activity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir, rel, data) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function rebuildMatches(dir) {
  const incremental = readActivity(dir);
  assert.equal(incremental.status, "valid");
  assert.deepEqual(incremental.cache.meta.files, activityInventory(dir));
  assert.equal(updateActivity(dir, { rebuild: true }), "published");
  assert.deepEqual(readActivity(dir), incremental);
}

test("a normal tick publishes while the engine lease is held", async (t) => {
  const { engine, dir } = setup(t);
  engine.state.doc("retention").set({ day: new Date(engine.now()).toISOString().slice(0, 10) });
  const rename = fs.renameSync;
  let published = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === activity(dir)) {
      assert.ok(fs.existsSync(path.join(dir, "engine.lease")));
      published = true;
    }
    return rename(from, to);
  });
  assert.deepEqual((await tick(engine)).errors, []);
  assert.equal(published, true);
  assert.equal(readActivity(dir).status, "valid");
});

test("incremental updates keep source order, reparse full changed files and drop absent groups", (t) => {
  const dir = temp(t);
  const empty = "events/2026-12-18.jsonl";
  write(dir, empty, "");
  const parts = write(dir, yesterday, `${event}\n{"at":`);
  write(dir, today, `${event}\n`);
  write(dir, "events.1.jsonl", `${event}\n`);
  write(dir, "events.jsonl", `${event.replace("discard", "distinct")}\n`);
  const dated = write(dir, record, JSON.stringify(run));
  write(dir, "runs/r.json", JSON.stringify({ ...run, note: "flat" }));
  write(dir, "runs/_migrating/r.json", JSON.stringify({ ...run, note: "claimed" }));
  write(dir, "runs/active.json", "{}");
  assert.equal(updateActivity(dir), "published");
  const { cache } = readActivity(dir);
  assert.deepEqual(cache.runs.map((r) => r.path), [record, "runs/r.json", "runs/_migrating/r.json"]);
  assert.deepEqual(cache.events.map((e) => e.path), [empty, yesterday, today, "events.1.jsonl", "events.jsonl"]);
  assert.deepEqual(cache.events[0].rows, []);
  const [first, second, duplicate, distinct] = cache.events.slice(1).map((entry) => entry.rows[0]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, duplicate);
  assert.deepEqual(distinct.event, first.event);
  assert.notEqual(distinct.digest, first.digest);

  const read = fs.readFileSync;
  const opened = [];
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string" && cache.meta.files.some((entry) => path.join(dir, entry.path) === file)) opened.push(file);
    return read(file, ...args);
  });
  const expectReads = (...files) => {
    assert.equal(updateActivity(dir), "published");
    assert.deepEqual(opened.splice(0), files);
  };
  write(dir, record, JSON.stringify({ ...run, note: "record only", result: { findings: [{ text: "private" }] } }));
  expectReads(dated);
  assert.deepEqual(readActivity(dir).cache.runs[0].row.result, { findings: 1 });
  fs.appendFileSync(parts, `"2026-12-20T00:00:00.000Z","kind":"merged"}\n`);
  expectReads(parts);
  assert.equal(readActivity(dir).cache.events[1].rows.length, 2);
  fs.rmSync(path.join(dir, today));
  expectReads();
  mock.mock.restore();
  rebuildMatches(dir);
});

test("both writer paths rebuild unusable caches and preserve a newer projection", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  const rebuilt = [];
  for (const rebuild of [false, true]) {
    for (const old of ["{", '{"meta":{"v":0}}', `{"meta":{"v":${PROJECTION_VERSION - 1},"files":[]},"checksum":"bad"}`]) {
      write(dir, "line/activity.json", old);
      assert.equal(updateActivity(dir, { rebuild }), "published");
      rebuilt.push(readActivity(dir).cache);
    }
    const newer = `{"meta":{"v":${PROJECTION_VERSION + 1}},"different":"format"}`;
    write(dir, "line/activity.json", newer);
    assert.equal(updateActivity(dir, { rebuild }), "newer");
    assert.equal(fs.readFileSync(activity(dir), "utf8"), newer);
  }
  for (const cache of rebuilt) assert.deepEqual(cache, rebuilt[0]);
});

test("a source race and a listing error both preserve the previous publication", (t) => {
  const dir = temp(t);
  const file = write(dir, today, `${event}\n`);
  assert.equal(updateActivity(dir), "published");
  const prior = fs.readFileSync(activity(dir), "utf8");
  const sync = fs.fsyncSync;
  const mock = t.mock.method(fs, "fsyncSync", (fd) => {
    sync(fd);
    fs.appendFileSync(file, `${event}\n`);
  });
  assert.equal(updateActivity(dir, { rebuild: true }), "changed");
  mock.mock.restore();
  const list = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (p, ...args) => {
    if (p === path.join(dir, "events")) throw Object.assign(new Error("unreadable events"), { code: "EACCES" });
    return list(p, ...args);
  });
  assert.throws(() => updateActivity(dir), /unreadable events/);
  assert.equal(fs.readFileSync(activity(dir), "utf8"), prior);
});

for (const [stage, method, source] of [
  ["initial inventory", "statSync", record],
  ["source read", "readFileSync", "events.jsonl"],
  ["final inventory", "statSync", record],
]) {
  test(`a source rename during ${stage} defers publication`, (t) => {
    const dir = temp(t);
    const file = write(dir, source, source === record ? JSON.stringify(run) : event);
    assert.equal(updateActivity(dir), "published");
    const prior = fs.readFileSync(activity(dir), "utf8");
    const original = fs[method];
    let visits = 0;
    const mock = t.mock.method(fs, method, (name, ...args) => {
      if (name === file && ++visits === (stage === "final inventory" ? 2 : 1)) {
        fs.renameSync(file, `${file}.moved`);
      }
      return original(name, ...args);
    });
    assert.equal(updateActivity(dir, { rebuild: true }), "changed");
    mock.mock.restore();
    assert.equal(fs.readFileSync(activity(dir), "utf8"), prior);
    assert.equal(updateActivity(dir), "published");
    rebuildMatches(dir);
  });
}

test("recovery after each publication step matches a clean rebuild", async (t) => {
  for (const first of [true, false]) {
    for (const step of ["empty", "partial", "after-temp", "before-rename", "after-rename", "before-line", "after-line", "before-parent", "after-parent"]) {
      await t.test(`${first ? "first publication" : "replacement"}: ${step}`, (sub) => {
        const dir = temp(sub);
        write(dir, today, `${event}\n`);
        if (!first) assert.equal(updateActivity(dir), "published");
        write(dir, record, JSON.stringify(run));
        const child = spawnSync(process.execPath, [writer, dir, step], { encoding: "utf8" });
        assert.equal(child.signal, "SIGKILL", child.stderr);
        const status = readActivity(dir).status;
        assert.equal(status, first && ["empty", "partial", "after-temp", "before-rename"].includes(step) ? "invalid" : "valid");
        // Model the uncommitted directory entry disappearing on power loss.
        if (first && ["after-rename", "before-line", "after-line", "before-parent"].includes(step)) {
          fs.rmSync(path.join(dir, "line"), { recursive: true });
        }
        assert.ok(["published", "unchanged"].includes(updateActivity(dir)));
        assert.deepEqual(fs.readdirSync(path.join(dir, "line")).sort(), ["activity.json", "hot.json", "writer.lock"]);
        rebuildMatches(dir);
      });
    }
  }
});

test("recovery after each source deletion uses the files that survived", async (t) => {
  for (const target of ["runs/2026-12-19/r.json", "decisions/d-1.json", yesterday, "logs/old.log"]) {
    await t.test(target, (sub) => {
      const dir = temp(sub);
      const st = filesState(dir);
      const old = "2026-12-19T00:00:00Z";
      st.runs.create({ ...run, state: "recorded", routed: "done", times: { admitted: old } });
      st.decisions.put({ id: "d-1", seq: 1, status: "applied", at: old });
      write(dir, yesterday, `${event}\n`);
      const log = write(dir, "logs/old.log", "log");
      fs.utimesSync(log, new Date(old), new Date(old));
      assert.equal(updateActivity(dir), "published");
      const child = spawnSync(process.execPath, [writer, dir, "delete", target], { encoding: "utf8" });
      assert.equal(child.signal, "SIGKILL", child.stderr);
      assert.equal(fs.existsSync(path.join(dir, target)), false);
      assert.equal(st.doc("retention").get(null), null);
      assert.equal(updateActivity(dir), "published");
      rebuildMatches(dir);
      // The source mutex still uses its existing expiry rule after a process crash.
      const now = Date.now();
      const clock = sub.mock.method(Date, "now", () => now + 60_000);
      try {
        assert.ok(retention({ state: st, config: { state: { keepDays: 1 } } }, at));
      } finally {
        clock.mock.restore();
      }
      rebuildMatches(dir);
    });
  }
});

test("a separate lock owner excludes CLI rebuild, tick update and daily retention until exit", async (t) => {
  const repo = temp(t);
  const home = temp(t);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const dir = path.join(home, "apm", `local-${path.basename(repo)}`);
  const env = { ...process.env, XDG_STATE_HOME: home };
  const rebuild = () => spawnSync(process.execPath, [cli, "engine", "rebuild-line"], { cwd: repo, env, encoding: "utf8" });
  write(dir, yesterday, `${event}\n`);
  write(dir, today, "");
  const initial = rebuild();
  assert.equal(initial.status, 0, initial.stderr);
  const owner = spawn(process.execPath, [writer, dir, "lock"]);
  const exited = once(owner, "exit");
  t.after(() => owner.kill("SIGKILL"));
  const locked = await Promise.race([once(owner.stdout, "data").then(([data]) => String(data)), exited]);
  assert.equal(locked, "locked\n");
  const lockFile = path.join(dir, "line", "writer.lock");
  const inode = fs.statSync(lockFile, { bigint: true }).ino;
  const before = fs.readFileSync(activity(dir), "utf8");
  const blocked = rebuild();
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /BUSY/);
  const { engine } = setup(t);
  engine.dir = dir;
  engine.state = filesState(dir, { now: engine.now });
  engine.config.state = { keepDays: 1 };
  engine.now = () => at;
  assert.deepEqual((await tick(engine)).errors, []);
  assert.equal(engine.state.doc("retention").get(null), null);
  assert.ok(fs.existsSync(path.join(dir, yesterday)));
  assert.equal(fs.readFileSync(activity(dir), "utf8"), before);
  owner.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.ok(retention(engine, at));
  assert.equal(fs.statSync(lockFile, { bigint: true }).ino, inode);
  assert.equal(readActivity(dir).cache.events.some((e) => e.path === yesterday), false);
  const clean = rebuild();
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(readActivity(dir).cache.events.some((e) => e.path === yesterday), false);
  write(dir, yesterday, `${event}\n`);
  assert.equal(updateActivity(dir), "published");
  assert.equal(readActivity(dir).cache.events.some((e) => e.path === yesterday), true);
  rebuildMatches(dir);
});
