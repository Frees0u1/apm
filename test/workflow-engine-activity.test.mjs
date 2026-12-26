import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkManifest, checkProjection, checkShard, loadProjection, PROJECTION_VERSION } from "../shared/line-history.mjs";
import { activityInventory, activitySource, readActivity, updateActivity } from "../workflow/lib/engine/state/activity.mjs";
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
const shardsDir = (dir) => path.join(dir, "line", "shards");
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const shardStats = (dir) => Object.fromEntries(
  readActivity(dir).manifest.meta.shards.map((s) => [s.key, { name: s.name, ino: fs.statSync(path.join(shardsDir(dir), s.name), { bigint: true }).ino }]),
);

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

test("appending one event to the current day file leaves earlier-day and current shards untouched (same name and inode)", (t) => {
  const dir = temp(t);
  write(dir, "events/2026-12-18.jsonl", `${event}\n`);
  write(dir, yesterday, `${event}\n`);
  const todayFile = write(dir, today, `${event}\n`);
  write(dir, "events.jsonl", `${event}\n`);
  write(dir, "runs/2026-12-18/r18.json", JSON.stringify({ ...run, run: "r18", times: { admitted: "2026-12-18T00:00:00.000Z" } }));
  write(dir, "runs/2026-12-19/r19.json", JSON.stringify({ ...run, run: "r19", times: { admitted: "2026-12-19T00:00:00.000Z" } }));
  write(dir, record, JSON.stringify(run));
  assert.equal(updateActivity(dir), "published");
  const before = shardStats(dir);
  assert.deepEqual(Object.keys(before).sort(), ["2026-12-18", "2026-12-19", "2026-12-20", "current"]);

  // Append one event to the current day file: only the 2026-12-20 shard and manifest change.
  fs.appendFileSync(todayFile, `${JSON.stringify({ at: new Date(at + 1000).toISOString(), kind: "merged", pr: 1, issue: 1 })}\n`);
  assert.equal(updateActivity(dir), "published");
  const afterEvent = shardStats(dir);
  assert.notEqual(afterEvent["2026-12-20"].name, before["2026-12-20"].name);
  assert.equal(fs.existsSync(path.join(shardsDir(dir), before["2026-12-20"].name)), false, "unreferenced shard removed");
  for (const key of ["2026-12-18", "2026-12-19", "current"]) {
    assert.deepEqual(afterEvent[key], before[key], `shard ${key} keeps its name and inode`);
  }

  // Updating a run record on 2026-12-19 rewrites only the 2026-12-19 shard.
  write(dir, "runs/2026-12-19/r19.json", JSON.stringify({ ...run, run: "r19", note: "updated", times: { admitted: "2026-12-19T00:00:00.000Z" } }));
  assert.equal(updateActivity(dir), "published");
  const afterRun = shardStats(dir);
  assert.notEqual(afterRun["2026-12-19"].name, afterEvent["2026-12-19"].name);
  for (const key of ["2026-12-18", "2026-12-20", "current"]) {
    assert.deepEqual(afterRun[key], afterEvent[key], `shard ${key} keeps its name and inode`);
  }

  // A full rebuild writes all shards again and removes any unreferenced shard.
  const orphan = path.join(shardsDir(dir), "2026-12-01.0000000000000000000000000000000000000000000000000000000000000000.json");
  fs.writeFileSync(orphan, "{}");
  assert.equal(updateActivity(dir, { rebuild: true }), "published");
  assert.equal(fs.existsSync(orphan), false, "rebuild removes unreferenced shards");
  const afterRebuild = shardStats(dir);
  for (const key of Object.keys(afterRun)) {
    assert.equal(afterRebuild[key].name, afterRun[key].name, `shard ${key} keeps content-addressed name`);
    assert.notEqual(afterRebuild[key].ino, afterRun[key].ino, `rebuild writes shard ${key} anew`);
  }
  rebuildMatches(dir);
});

test("a corrupted shard under its content-hash name is rewritten by a normal non-rebuild tick", (t) => {
  const dir = temp(t);
  write(dir, yesterday, `${event}\n`);
  write(dir, today, `${event}\n`);
  assert.equal(updateActivity(dir), "published");
  const entry = readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-20");
  const shardPath = path.join(shardsDir(dir), entry.name);
  // Corrupt the shard bytes in place while keeping its content-addressed filename.
  fs.writeFileSync(shardPath, "");
  assert.equal(readActivity(dir).status, "invalid");
  assert.equal(activitySource(dir), null);
  // A normal (non-rebuild) tick must overwrite the corrupt shard and restore a valid projection.
  assert.equal(updateActivity(dir), "published");
  assert.equal(readActivity(dir).status, "valid");
  assert.ok(activitySource(dir) !== null);
  assert.equal(updateActivity(dir), "unchanged");
  rebuildMatches(dir);
});

test("creating line/shards/ syncs line/ after line/shards/ and before the manifest rename", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  const lineDir = path.join(dir, "line");
  const shards = shardsDir(dir);
  const manifest = activity(dir);
  const fds = new Map();
  const order = [];
  const open = fs.openSync;
  const close = fs.closeSync;
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  const openMock = t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    fds.set(fd, file);
    return fd;
  });
  const closeMock = t.mock.method(fs, "closeSync", (fd) => {
    fds.delete(fd);
    return close(fd);
  });
  const syncMock = t.mock.method(fs, "fsyncSync", (fd) => {
    const file = fds.get(fd);
    if (file === shards) order.push("sync:shards");
    else if (file === lineDir) order.push("sync:line");
    else if (file === dir) order.push("sync:dir");
    return sync(fd);
  });
  const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === manifest) order.push("rename:manifest");
    return rename(from, to);
  });
  try {
    assert.equal(updateActivity(dir), "published");
    const firstShardsSync = order.indexOf("sync:shards");
    const manifestRename = order.indexOf("rename:manifest");
    const preManifestLineSync = order.slice(firstShardsSync + 1, manifestRename).indexOf("sync:line");
    assert.ok(firstShardsSync >= 0, `expected sync:shards in ${order.join(", ")}`);
    assert.ok(manifestRename > firstShardsSync, `expected rename:manifest after sync:shards in ${order.join(", ")}`);
    assert.ok(preManifestLineSync >= 0, `expected sync:line between sync:shards and rename:manifest in ${order.join(", ")}`);
    // Subsequent incremental publish when line/shards/ already exists does not need the extra pre-manifest line/ sync.
    order.length = 0;
    fs.appendFileSync(path.join(dir, today), `${JSON.stringify({ at: new Date(at + 1000).toISOString(), kind: "merged", pr: 1, issue: 1 })}\n`);
    assert.equal(updateActivity(dir), "published");
    const nextRename = order.indexOf("rename:manifest");
    assert.equal(order.slice(0, nextRename).includes("sync:line"), false, `unexpected pre-manifest sync:line in ${order.join(", ")}`);
  } finally {
    openMock.mock.restore();
    closeMock.mock.restore();
    syncMock.mock.restore();
    renameMock.mock.restore();
  }
});

test("both writer paths rebuild unusable caches, treat v2 as old and preserve a newer projection", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  const v2Body = { meta: { v: 2, files: [] }, runs: [], events: [] };
  const v2 = JSON.stringify({ ...v2Body, checksum: sha256(JSON.stringify(v2Body)) });
  write(dir, "line/activity.json", v2);
  assert.equal(checkManifest(JSON.parse(v2), sha256), "old");
  assert.deepEqual(loadProjection(v2, () => null, sha256), { status: "old" });
  assert.deepEqual(readActivity(dir), { status: "old" });
  assert.equal(updateActivity(dir), "published");
  assert.equal(readActivity(dir).status, "valid");
  assert.equal(updateActivity(dir), "unchanged", "v2 is rebuilt once into v3");
  assert.equal(checkProjection(JSON.parse(fs.readFileSync(path.join(dir, "line", "hot.json"), "utf8")), sha256), "valid");
  const shardEntry = readActivity(dir).manifest.meta.shards[0];
  assert.equal(checkShard(JSON.parse(fs.readFileSync(path.join(shardsDir(dir), shardEntry.name), "utf8")), sha256), "valid");

  const rebuilt = [];
  for (const rebuild of [false, true]) {
    for (const old of ["{", '{"meta":{"v":0}}', v2]) {
      write(dir, "line/activity.json", old);
      assert.equal(updateActivity(dir, { rebuild }), "published");
      rebuilt.push(readActivity(dir).cache);
    }
    const newer = `{"meta":{"v":${PROJECTION_VERSION + 1}},"different":"format"}`;
    write(dir, "line/activity.json", newer);
    assert.equal(readActivity(dir).status, "newer");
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
  const preManifest = new Set([
    "shard-empty", "shard-partial", "before-shard-temp", "after-shard-temp",
    "before-shard-rename", "after-shard-rename", "before-shards-dir", "after-shards-dir",
    "before-shards-parent", "after-shards-parent",
    "manifest-empty", "manifest-partial", "before-manifest-temp", "after-manifest-temp",
    "before-manifest-rename",
  ]);
  const baseSteps = [
    "shard-empty", "shard-partial", "before-shard-temp", "after-shard-temp",
    "before-shard-rename", "after-shard-rename", "before-shards-dir", "after-shards-dir",
    "manifest-empty", "manifest-partial", "before-manifest-temp", "after-manifest-temp",
    "before-manifest-rename", "after-manifest-rename",
    "before-line", "after-line", "before-parent", "after-parent",
  ];
  for (const first of [true, false]) {
    const steps = first
      ? [...baseSteps.slice(0, 8), "before-shards-parent", "after-shards-parent", ...baseSteps.slice(8)]
      : [...baseSteps, "before-remove", "after-remove"];
    for (const step of steps) {
      await t.test(`${first ? "first publication" : "replacement"}: ${step}`, (sub) => {
        const dir = temp(sub);
        write(dir, today, `${event}\n`);
        if (!first) assert.equal(updateActivity(dir), "published");
        write(dir, record, JSON.stringify(run));
        const mode = first ? "rebuild" : "incremental";
        const child = spawnSync(process.execPath, [writer, dir, step, mode], { encoding: "utf8" });
        assert.equal(child.signal, "SIGKILL", child.stderr);
        const status = readActivity(dir).status;
        assert.equal(status, first && preManifest.has(step) ? "invalid" : "valid");
        // Model the uncommitted directory entry disappearing on power loss.
        if (first && ["after-manifest-rename", "before-line", "after-line", "before-parent"].includes(step)) {
          fs.rmSync(path.join(dir, "line"), { recursive: true });
        }
        assert.ok(["published", "unchanged"].includes(updateActivity(dir)));
        assert.deepEqual(fs.readdirSync(path.join(dir, "line")).sort(), ["activity.json", "hot.json", "shards", "writer.lock"]);
        const expectedShards = readActivity(dir).manifest.meta.shards.map((s) => s.name).sort();
        assert.deepEqual(fs.readdirSync(shardsDir(dir)).sort(), expectedShards);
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
