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
import { activityInventory, activitySource, hotBody, readActivity, updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { filesState, retention } from "../workflow/lib/engine/state/index.mjs";
import { deliverySource } from "../workflow/lib/engine/state/files.mjs";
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

test("a corrupted shard under its content-hash name is rewritten when a non-rebuild tick reads it", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, yesterday, `${event}\n`);
  write(dir, today, `${event}\n`);
  assert.equal(updateActivity(dir, { now }), "published");
  const entry = readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-20");
  const shardPath = path.join(shardsDir(dir), entry.name);
  // Corrupt the shard bytes in place while keeping its content-addressed filename.
  fs.writeFileSync(shardPath, "");
  assert.equal(readActivity(dir).status, "invalid");
  assert.equal(activitySource(dir), null);
  // While the hot memo hits, the writer does not read the damaged shard; it is repaired on a hot rebuild or within a day.
  assert.equal(updateActivity(dir, { now }), "unchanged");
  // Drop hot.json so the hot reconcile reads the shard; a normal (non-rebuild) tick must overwrite the corrupt shard.
  fs.rmSync(hotFile(dir));
  assert.equal(updateActivity(dir, { now }), "published");
  assert.equal(readActivity(dir).status, "valid");
  assert.ok(activitySource(dir) !== null);
  assert.equal(updateActivity(dir, { now }), "unchanged");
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
  assert.equal(updateActivity(dir), "unchanged", "v2 is rebuilt once into v4");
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

test("a real v3 projection reads as old, delivery falls back to the runs, and the next update rewrites it at v4", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  write(dir, record, JSON.stringify({ ...run, providerSessionKey: "k", cwd: "/p/w1" }));
  assert.equal(updateActivity(dir), "published");
  // Rewrite the published v4 projection as a valid, checksummed v3 one: the data a user holds at upgrade.
  const manifest = readActivity(dir).manifest;
  const shards = manifest.meta.shards.map((entry) => {
    const { meta: shardMeta, runs, events } = JSON.parse(fs.readFileSync(path.join(shardsDir(dir), entry.name), "utf8"));
    const old = { meta: { ...shardMeta, v: 3 }, runs, events };
    const text = JSON.stringify({ ...old, checksum: sha256(JSON.stringify(old)) });
    const checksum = sha256(text);
    write(dir, `line/shards/${entry.key}.${checksum}.json`, text);
    return { ...entry, name: `${entry.key}.${checksum}.json`, checksum };
  });
  const meta = { ...manifest.meta, v: 3, shards };
  write(dir, "line/activity.json", JSON.stringify({ meta, checksum: sha256(JSON.stringify({ meta })) }));
  assert.equal(readActivity(dir).status, "old");
  const fallback = deliverySource(dir);
  assert.equal(fallback.projection, false);
  assert.deepEqual(fallback.runs().map((r) => r.run), ["r"]);
  assert.equal(updateActivity(dir), "published");
  const read = readActivity(dir);
  assert.equal(read.status, "valid");
  assert.equal(read.manifest.meta.v, 4);
  const projected = deliverySource(dir);
  assert.equal(projected.projection, true);
  assert.deepEqual(projected.runs().map((r) => [r.run, r.providerSessionKey, r.cwd]), [["r", "k", "/p/w1"]]);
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

// The hot projection (`line/hot.json`): the text from the shard index equals the text of `hotBody` over the full body.
const DAY = 24 * 60 * 60 * 1000;
const snapshotFile = "snapshot.json";
const iso = (ms) => new Date(ms).toISOString();
const hotFile = (dir) => path.join(dir, "line", "hot.json");
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");

function expectHot(dir, now, label = "") {
  const { cache } = readActivity(dir);
  // Without a snapshot the hot body keeps every row.
  const file = path.join(dir, snapshotFile);
  const snapshot = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const hot = hotBody({ meta: cache.meta, runs: cache.runs, events: cache.events }, snapshot, now);
  assert.equal(fs.readFileSync(hotFile(dir), "utf8"), JSON.stringify({ ...hot, checksum: sha256(JSON.stringify(hot)) }), label);
  return hot;
}
const hotRows = (hot) => ({
  events: hot.events.flatMap((g) => g.rows.map((r) => r.event)),
  runs: hot.runs.flatMap((g) => (g.rows ?? [g.row]).filter(Boolean)).map((r) => r.run),
});

test("the hot text from the shard index equals the text of hotBody over the full body, on the cases the rules read across shards", (t) => {
  const now = Date.parse("2026-12-20T00:30:00Z");
  const dir = temp(t);
  const day = (n) => `events/2026-12-${String(n).padStart(2, "0")}.jsonl`;
  const rec = (rel, row) => write(dir, rel, JSON.stringify({ v: 2, ...row }));
  // Issue 7 is open and has work only in an old shard.
  write(dir, day(1), jsonl([{ at: "2026-12-01T01:00:00Z", kind: "note", issue: 7 }, { at: "2026-12-01T02:00:00Z", kind: "note", issue: 99 }]));
  // A run that is not final, with events in several day shards and a record in an old folder.
  rec("runs/2026-12-02/open.json", { run: "open", state: "running", times: { admitted: "2026-12-02T00:00:00Z" }, ref: { issue: 9 } });
  write(dir, day(2), jsonl([{ at: "2026-12-02T01:00:00Z", kind: "run", run: "open" }]));
  write(dir, day(3), jsonl([{ at: "2026-12-03T01:00:00Z", kind: "run", run: "open" }, { at: "2026-12-03T02:00:00Z", kind: "note", issue: 9 }]));
  // A PR that links to issue 8 only through a `merged` event; a recent event names the PR without its issue.
  write(dir, day(4), jsonl([{ at: "2026-12-04T01:00:00Z", kind: "merged", pr: 70, issue: 8 }, { at: "2026-12-04T02:00:00Z", kind: "note", pr: 70 }]));
  write(dir, day(19), jsonl([{ at: "2026-12-19T00:29:59Z", kind: "note", issue: 98 }, { at: "2026-12-19T00:30:00Z", kind: "note", pr: 70 }]));
  // A final run with recent times in an older day folder: its issue 11 becomes hot, and so do its old events.
  rec("runs/2026-12-05/fin.json", { run: "fin", state: "recorded", times: { admitted: "2026-12-05T00:00:00Z", updated: "2026-12-19T12:00:00Z" }, ref: { issue: 11 } });
  write(dir, day(6), jsonl([{ at: "2026-12-06T01:00:00Z", kind: "note", issue: 11 }, { at: "2026-12-06T01:00:00Z", kind: "note", run: "fin" }]));
  // Two records with the same PR and different issues: the one later in the fold wins.
  rec("runs/2026-12-07/a.json", { run: "a", state: "recorded", times: { admitted: "2026-12-07T00:00:00Z" }, ref: { issue: 30, pr: 300 } });
  rec("runs/2026-12-08/b.json", { run: "b", state: "recorded", times: { admitted: "2026-12-08T00:00:00Z" }, ref: { issue: 31, pr: 300 } });
  write(dir, day(9), jsonl([{ at: "2026-12-09T01:00:00Z", kind: "note", issue: 30 }, { at: "2026-12-09T01:00:00Z", kind: "note", issue: 31 }, { at: "2026-12-19T01:00:00Z", kind: "note", pr: 300 }]));
  // Supervisor rows: the newest of each kind sit in old shards.
  write(dir, day(10), jsonl([{ at: "2026-12-10T01:00:00Z", kind: "supervisor.created", mode: "a" }, { at: "2026-12-10T02:00:00Z", kind: "supervisor.mode", mode: "m1" }]));
  write(dir, day(11), jsonl([{ at: "2026-12-11T01:00:00Z", kind: "supervisor.off" }, { at: "2026-12-11T02:00:00Z", kind: "supervisor.mode", mode: "m2" }]));
  write(dir, "events.jsonl", jsonl([{ at: "2026-12-12T01:00:00Z", kind: "note", run: "gone" }]));
  // A supervisor row after the tick time: the rule skips it for the newest row, but it is a row of the last day's window.
  write(dir, day(25), jsonl([{ at: "2026-12-25T01:00:00Z", kind: "supervisor.off" }]));
  const snapshot = (issues) => write(dir, snapshotFile, JSON.stringify({ v: 1, issues: issues.map((number) => ({ number })), prs: [] }));
  snapshot([7]);
  assert.equal(updateActivity(dir, { now }), "published");
  const hot = hotRows(expectHot(dir, now, "open issue with old work"));
  const kept = (issue) => hot.events.some((e) => e.issue === issue);
  assert.equal(kept(7), true);
  assert.equal(kept(99), false, "an issue that is not hot loses its old row");
  assert.deepEqual(hot.runs.sort(), ["a", "fin", "open"], "open; the final run with recent times in an older folder; the run of the hot issue 30");
  assert.equal(kept(11), true);
  assert.equal(kept(9), true, "a run that is not final keeps its issue");
  assert.equal(kept(98), false, "a second before the window");
  assert.equal(kept(30), true, "the later record in the fold decides the PR");
  assert.equal(kept(31), false);
  assert.equal(hot.events.some((e) => e.kind === "merged" && e.pr === 70), true, "the PR links to issue 8 through an old merged event");
  assert.equal(hot.events.filter((e) => e.kind.startsWith("supervisor")).map((e) => e.at).join(), "2026-12-11T01:00:00Z,2026-12-11T02:00:00Z,2026-12-25T01:00:00Z");
  assert.equal(hot.events.some((e) => e.run === "gone"), false);
  // Every tick shape matches: an append to the current day, a later day, other open issues, a snapshot without issues, none.
  fs.appendFileSync(path.join(dir, day(19)), jsonl([{ at: "2026-12-19T22:00:00Z", kind: "note", issue: 12 }]));
  assert.equal(updateActivity(dir, { now }), "published");
  expectHot(dir, now, "append");
  for (const [issues, later] of [[[7], 5], [[8], 5], [[7, 99, 100], 0], [[], 30]]) {
    snapshot(issues);
    const at2 = now + later * 60 * 60 * 1000;
    assert.equal(updateActivity(dir, { now: at2 }), "unchanged");
    expectHot(dir, at2, `open ${issues} at +${later}h`);
  }
  write(dir, snapshotFile, "{}");
  assert.equal(updateActivity(dir, { now }), "unchanged");
  expectHot(dir, now, "snapshot without issues");
  fs.rmSync(path.join(dir, snapshotFile));
  assert.equal(updateActivity(dir, { now }), "unchanged");
  expectHot(dir, now, "no snapshot");
});

test("the hot text equals hotBody on random histories, on a first, an appending and a later tick", (t) => {
  let seed = 20251;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const maybe = (p, value) => (rand() < p ? value : undefined);
  const start = Date.parse("2026-12-10T00:00:00Z");
  for (let trial = 0; trial < 30; trial += 1) {
    const dir = temp(t);
    const now = Date.parse("2026-12-20T00:00:00Z") + pick([1800_000, 5 * 3600_000, 23.9 * 3600_000]);
    const stamp = (d) => iso(start + (d + rand()) * DAY);
    const event = (d) => {
      const kind = pick(["run", "merged", "note", "note", "supervisor.created", "supervisor.off", "supervisor.mode", "hold"]);
      const row = { at: stamp(d), kind, run: maybe(0.5, `r${Math.floor(rand() * 6)}`), issue: maybe(0.5, 1 + Math.floor(rand() * 6)), pr: maybe(0.4, 1 + Math.floor(rand() * 4)) };
      if (kind === "merged") Object.assign(row, { issue: 1 + Math.floor(rand() * 6), pr: 1 + Math.floor(rand() * 4) });
      return row;
    };
    for (let d = 0; d < 11; d += 1) {
      const date = iso(start + d * DAY).slice(0, 10);
      if (rand() < 0.8) write(dir, `events/${date}.jsonl`, jsonl(Array.from({ length: Math.floor(rand() * 5) }, () => event(d))));
      for (let k = 0; k < 3; k += 1) {
        if (rand() > 0.3) continue;
        const ref = { issue: maybe(0.6, 1 + Math.floor(rand() * 6)), pr: maybe(0.5, 1 + Math.floor(rand() * 4)) };
        write(dir, `runs/${date}/r${Math.floor(rand() * 6)}${k}.json`, JSON.stringify({
          v: 2, run: `r${Math.floor(rand() * 6)}`, state: pick(["running", "recorded", "failed", "queued"]), ref,
          times: { admitted: stamp(d), updated: stamp(d + Math.floor(rand() * 4)) },
        }));
      }
    }
    if (rand() < 0.4) write(dir, "events.jsonl", jsonl([event(3)]));
    const mode = rand();
    if (mode < 0.8) write(dir, snapshotFile, JSON.stringify({ issues: [1, 2, 3, 4, 5, 6].filter(() => rand() < 0.3).map((number) => ({ number })) }));
    else if (mode < 0.9) write(dir, snapshotFile, "{}");
    assert.equal(updateActivity(dir, { now }), "published");
    expectHot(dir, now, `trial ${trial} first`);
    write(dir, "events/2026-12-19.jsonl", jsonl([{ ...event(9), at: iso(now - 3600_000) }]));
    assert.equal(updateActivity(dir, { now }), "published");
    expectHot(dir, now, `trial ${trial} append`);
    const later = now + pick([0, 3600_000, 6 * 3600_000, 20 * 3600_000]);
    updateActivity(dir, { now: later });
    expectHot(dir, later, `trial ${trial} later`);
  }
});

test("a tick reads only the shards to rebuild and the shards that can hold a hot row", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  const days = Array.from({ length: 12 }, (_, i) => `2026-12-${String(i + 9).padStart(2, "0")}`);
  for (const [i, date] of days.entries()) {
    write(dir, `events/${date}.jsonl`, jsonl([{ at: `${date}T01:00:00Z`, kind: "note", run: `r${i}`, issue: 100 + i }]));
    write(dir, `runs/${date}/r${i}.json`, JSON.stringify({ v: 2, run: `r${i}`, state: i === 2 ? "running" : "recorded", times: { admitted: `${date}T00:00:00Z` }, ref: { issue: 100 + i } }));
  }
  write(dir, snapshotFile, JSON.stringify({ issues: [{ number: 105 }] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const shardNames = new Set(readActivity(dir).manifest.meta.shards.map((s) => s.name));
  const read = fs.readFileSync;
  const opened = [];
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string" && shardNames.has(path.basename(file))) opened.push(path.basename(file));
    return read(file, ...args);
  });
  const readKeys = () => opened.splice(0).map((name) => name.slice(0, 10)).sort();
  // Unchanged with matching memo: zero shard reads.
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(readKeys(), []);
  // Unchanged manifest when hot.json must rebuild: reads only today's shard, issue 105's shard and the open-run shard.
  fs.rmSync(hotFile(dir));
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(readKeys(), ["2026-12-11", "2026-12-14", "2026-12-20"]);
  expectHot(dir, now); // the check itself reads every shard
  readKeys();
  // An append to the current day reads that shard's prior text to reuse its groups, and the same hot shards.
  fs.appendFileSync(path.join(dir, "events/2026-12-20.jsonl"), jsonl([{ at: "2026-12-20T02:00:00Z", kind: "note", issue: 105 }]));
  assert.equal(updateActivity(dir, { now }), "published");
  assert.deepEqual([...new Set(readKeys())], ["2026-12-11", "2026-12-14", "2026-12-20"]);
  expectHot(dir, now);
});

test("a manifest from before the index still gives the right hot file, and the next tick adds the index", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, yesterday, `${event}\n`);
  write(dir, today, `${event}\n`);
  write(dir, record, JSON.stringify(run));
  write(dir, snapshotFile, JSON.stringify({ issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const indexed = fs.readFileSync(activity(dir), "utf8");
  const old = JSON.parse(indexed);
  for (const entry of old.meta.shards) delete entry.index;
  old.checksum = sha256(JSON.stringify({ meta: old.meta }));
  assert.equal(checkManifest(old, sha256), "valid");
  fs.writeFileSync(activity(dir), JSON.stringify(old));
  fs.rmSync(hotFile(dir));
  assert.equal(updateActivity(dir, { now }), "published");
  assert.equal(fs.readFileSync(activity(dir), "utf8"), indexed, "the index is added without a change to the shards");
  expectHot(dir, now);
  assert.equal(updateActivity(dir, { now }), "unchanged");
});

test("a cut or missing cold shard that no hot row reads is found within a day and rebuilt", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, "events/2026-12-01.jsonl", `${JSON.stringify({ at: "2026-12-01T00:00:00Z", kind: "note", issue: 5 })}\n`);
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const cold = readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-01");
  const file = path.join(shardsDir(dir), cold.name);
  const text = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, text.slice(0, text.length - 10));
  assert.equal(readActivity(dir).status, "invalid");
  // A missing file is found at once. A cut file is found when its check is a day old.
  assert.equal(updateActivity(dir, { now: now + 3600_000 }), "unchanged");
  assert.equal(updateActivity(dir, { now: now + 25 * 3600_000 }), "published");
  assert.equal(readActivity(dir).status, "valid");
  fs.rmSync(path.join(shardsDir(dir), readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-01").name));
  assert.equal(updateActivity(dir, { now: now + 26 * 3600_000 }), "published");
  assert.equal(readActivity(dir).status, "valid");
  expectHot(dir, now + 26 * 3600_000);
});

test("the first tick of a fresh process checks every cold shard once", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, "events/2026-12-01.jsonl", `${JSON.stringify({ at: "2026-12-01T00:00:00Z", kind: "note", issue: 5 })}\n`);
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const cold = readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-01");
  const file = path.join(shardsDir(dir), cold.name);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 20));
  // This process wrote the shard and holds a check for it, so it does not look again within the day.
  assert.equal(updateActivity(dir, { now }), "unchanged");
  const child = spawnSync(process.execPath, [writer, dir, "update", String(now)], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readActivity(dir).status, "valid");
  expectHot(dir, now);
});

test("a hot row that needs an unreadable shard on a hot rebuild makes the writer rebuild the shards", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const entry = readActivity(dir).manifest.meta.shards[0];
  fs.writeFileSync(path.join(shardsDir(dir), entry.name), "{");
  // While the hot memo hits, the damaged hot shard stays unread until a hot rebuild or the daily shardsIntact pass.
  assert.equal(updateActivity(dir, { now }), "unchanged");
  // Drop hot.json so the hot reconcile needs to read the corrupted hot shard.
  fs.rmSync(hotFile(dir));
  assert.equal(updateActivity(dir, { now }), "published");
  assert.equal(readActivity(dir).status, "valid");
  expectHot(dir, now);
});

test("AC-1: repeat unchanged updateActivity skips fsync, hot.json read, shard read and unreferenced-shard readdir", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, yesterday, `${event}\n`);
  write(dir, today, `${event}\n`);
  write(dir, record, JSON.stringify(run));
  write(dir, snapshotFile, JSON.stringify({ v: 1, at: iso(now), issues: [{ number: 7 }] }));
  assert.equal(updateActivity(dir, { now }), "published");

  const shards = shardsDir(dir);
  const hot = hotFile(dir);
  const shardNames = new Set(readActivity(dir).manifest.meta.shards.map((s) => s.name));
  const origFsync = fs.fsyncSync;
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  let fsyncCalls = 0;
  let hotReads = 0;
  let shardReads = 0;
  let shardsReaddirs = 0;
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsyncCalls += 1;
    return origFsync(fd);
  });
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string") {
      if (file === hot) hotReads += 1;
      if (shardNames.has(path.basename(file))) shardReads += 1;
    }
    return origRead(file, ...args);
  });
  t.mock.method(fs, "readdirSync", (p, ...args) => {
    if (p === shards) shardsReaddirs += 1;
    return origReaddir(p, ...args);
  });

  // 1 minute later (still well before t + 24 h expiry).
  assert.equal(updateActivity(dir, { now: now + 60_000 }), "unchanged");
  assert.equal(fsyncCalls, 0);
  assert.equal(hotReads, 0);
  assert.equal(shardReads, 0);
  // Only cleanupTemps reads line/shards; removeUnreferencedShards is skipped.
  assert.equal(shardsReaddirs, 1);
  expectHot(dir, now + 60_000);
});

test("AC-2: a replaced manifest identity or a fresh module state runs the unchanged-path directory syncs again", async (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");

  const lineDir = path.join(dir, "line");
  const shards = shardsDir(dir);
  const manifest = activity(dir);
  const fds = new Map();
  const order = [];
  const open = fs.openSync;
  const close = fs.closeSync;
  const sync = fs.fsyncSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    fds.set(fd, file);
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    fds.delete(fd);
    return close(fd);
  });
  t.mock.method(fs, "fsyncSync", (fd) => {
    const file = fds.get(fd);
    if (file === shards) order.push("sync:shards");
    else if (file === lineDir) order.push("sync:line");
    else if (file === dir) order.push("sync:dir");
    return sync(fd);
  });

  // Same manifest identity: no directory syncs.
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, []);

  // Another writer replaces line/activity.json with the exact same text (new inode/identity).
  const text = fs.readFileSync(manifest, "utf8");
  const replaced = path.join(lineDir, "other-writer.json");
  fs.writeFileSync(replaced, text);
  fs.renameSync(replaced, manifest);

  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, ["sync:shards", "sync:line", "sync:dir"]);

  // Next tick with the same replaced manifest identity skips syncs again.
  order.length = 0;
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, []);

  // First tick of a fresh module state also runs the unchanged-path directory syncs.
  const fresh = await import(`../workflow/lib/engine/state/activity.mjs?fresh=${Date.now()}`);
  order.length = 0;
  assert.equal(fresh.updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, ["sync:shards", "sync:line", "sync:dir"]);
});

test("AC-3: hot.json matches hotBody across 24 h expiry, future-then-past supervisor row, open-issue change and outside hot.json edits", (t) => {
  const dir = temp(t);
  const t0 = Date.parse("2026-12-19T12:00:00Z");
  const tSup = Date.parse("2026-12-20T10:00:00Z");
  const now0 = Date.parse("2026-12-20T09:00:00Z");
  // Oldest recent event at t0 (expires at t0 + 24 h = 2026-12-20T12:00:00Z), a final run expiring 10 s later,
  // and a supervisor row in the future at tSup.
  const tRun = t0 + 10_000;
  write(dir, "events/2026-12-19.jsonl", jsonl([
    { at: iso(t0), kind: "note", issue: 41 },
    { at: "2026-12-19T01:00:00Z", kind: "note", issue: 42 },
  ]));
  write(dir, "runs/2026-12-19/r43.json", JSON.stringify({
    v: 2, run: "r43", state: "recorded", ref: { issue: 43 }, times: { admitted: "2026-12-19T01:00:00Z", updated: iso(tRun) },
  }));
  write(dir, "events/2026-12-20.jsonl", jsonl([
    { at: "2026-12-20T08:00:00Z", kind: "supervisor.created", mode: "copilot" },
    { at: iso(tSup), kind: "supervisor.off" },
  ]));
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [{ number: 7 }] }));
  assert.equal(updateActivity(dir, { now: now0 }), "published");
  expectHot(dir, now0, "initial");

  // (b) Supervisor row in the future, then in the past.
  assert.equal(updateActivity(dir, { now: tSup - 1000 }), "unchanged");
  expectHot(dir, tSup - 1000, "before future supervisor row");
  assert.equal(updateActivity(dir, { now: tSup }), "unchanged");
  expectHot(dir, tSup, "at supervisor row");
  assert.equal(updateActivity(dir, { now: tSup + 1000 }), "unchanged");
  expectHot(dir, tSup + 1000, "after supervisor row");

  // (a) Just before and just after t0 + 24 h expiry of the oldest recent event, and tRun + 24 h of the final run.
  assert.equal(updateActivity(dir, { now: t0 + DAY - 1000 }), "unchanged");
  expectHot(dir, t0 + DAY - 1000, "just before 24 h expiry");
  assert.equal(updateActivity(dir, { now: t0 + DAY }), "unchanged");
  expectHot(dir, t0 + DAY, "at 24 h expiry");
  assert.equal(updateActivity(dir, { now: t0 + DAY + 1 }), "unchanged");
  expectHot(dir, t0 + DAY + 1, "just after 24 h expiry");
  assert.equal(updateActivity(dir, { now: tRun + DAY + 1 }), "unchanged");
  expectHot(dir, tRun + DAY + 1, "just after run times 24 h expiry");

  // (c) Open-issue list changes while sources stay the same.
  const tAfter = t0 + DAY + 60_000;
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [{ number: 42 }] }));
  assert.equal(updateActivity(dir, { now: tAfter }), "unchanged");
  expectHot(dir, tAfter, "open issues changed to [42]");
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [] }));
  assert.equal(updateActivity(dir, { now: tAfter }), "unchanged");
  expectHot(dir, tAfter, "open issues changed to []");

  // (d) hot.json overwritten or deleted outside the writer.
  fs.writeFileSync(hotFile(dir), "{}");
  assert.equal(updateActivity(dir, { now: tAfter }), "unchanged");
  expectHot(dir, tAfter, "after outside overwrite");
  fs.rmSync(hotFile(dir));
  assert.equal(updateActivity(dir, { now: tAfter }), "unchanged");
  expectHot(dir, tAfter, "after outside delete");
});

test("AC-4: snapshot rewrite with the same open-issue numbers does not rebuild hot.json", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, yesterday, `${event}\n`);
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ v: 1, at: iso(now), issues: [{ number: 105 }, { number: 7 }] }));
  assert.equal(updateActivity(dir, { now }), "published");

  const shardNames = new Set(readActivity(dir).manifest.meta.shards.map((s) => s.name));
  const origRead = fs.readFileSync;
  let shardReads = 0;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (typeof file === "string" && shardNames.has(path.basename(file))) shardReads += 1;
    return origRead(file, ...args);
  });

  // Rewrite snapshot.json with a new `at` and reordered open issues (same set of numbers).
  write(dir, snapshotFile, JSON.stringify({ v: 1, at: iso(now + 30_000), issues: [{ number: 7 }, { number: 105 }] }));
  assert.equal(updateActivity(dir, { now: now + 30_000 }), "unchanged");
  assert.equal(shardReads, 0);
  expectHot(dir, now + 30_000);
});

test("AC-5: rebuild: true bypasses both memos and produces the same output", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [{ number: 7 }] }));
  assert.equal(updateActivity(dir, { now }), "published");
  const expectedHot = fs.readFileSync(hotFile(dir), "utf8");

  const origFsync = fs.fsyncSync;
  let fsyncCalls = 0;
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsyncCalls += 1;
    return origFsync(fd);
  });

  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.equal(fsyncCalls, 0);

  assert.equal(updateActivity(dir, { now, rebuild: true }), "published");
  assert.ok(fsyncCalls > 0);
  assert.equal(fs.readFileSync(hotFile(dir), "utf8"), expectedHot);
  expectHot(dir, now);
});

test("reconcileHot retries sync:line and sync:dir on the next tick if syncPublication fails after hot.json rename", (t) => {
  const dir = temp(t);
  const now = Date.parse("2026-12-20T12:00:00Z");
  write(dir, "events/2026-12-01.jsonl", jsonl([{ at: "2026-12-01T01:00:00Z", kind: "note", issue: 7 }]));
  write(dir, today, `${event}\n`);
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [] }));
  assert.equal(updateActivity(dir, { now }), "published");

  const lineDir = path.join(dir, "line");
  const hot = hotFile(dir);
  const fds = new Map();
  const order = [];
  let failNextLineSync = false;
  let renamedHot = false;
  const open = fs.openSync;
  const close = fs.closeSync;
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    fds.set(fd, file);
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    fds.delete(fd);
    return close(fd);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === hot) renamedHot = true;
    return rename(from, to);
  });
  t.mock.method(fs, "fsyncSync", (fd) => {
    const file = fds.get(fd);
    if (file === lineDir && failNextLineSync && renamedHot) {
      failNextLineSync = false;
      throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
    }
    if (file === lineDir) order.push("sync:line");
    else if (file === dir) order.push("sync:dir");
    return sync(fd);
  });

  // Change open issues so hot.json is republished while manifest stays unchanged; fail syncDir(line) after hot rename.
  write(dir, snapshotFile, JSON.stringify({ v: 1, issues: [{ number: 7 }] }));
  failNextLineSync = true;
  assert.throws(() => updateActivity(dir, { now }), /simulated EIO/);
  assert.equal(renamedHot, true);

  // Next tick has unchanged manifest and current === text for the new hot.json identity: must retry sync:line and sync:dir.
  order.length = 0;
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, ["sync:line", "sync:dir"]);

  // Subsequent tick hits the hot memo and performs zero directory syncs.
  order.length = 0;
  assert.equal(updateActivity(dir, { now }), "unchanged");
  assert.deepEqual(order, []);
  expectHot(dir, now);
});

test("the projection holds outcome counts only for a record with findingOutcomes, with no reason text", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  const os = [{ id: "a:f1", status: "fixed", reason: null }, { id: "a:f2", status: "rejected", reason: "secret reason", resolvedByRun: "z" }, { id: "a:f3", status: "open" }, { id: "a:f4", status: "weird" }];
  write(dir, "runs/2026-12-20/a.json", JSON.stringify({ ...run, run: "a", findingOutcomes: os }));
  write(dir, "runs/2026-12-20/b.json", JSON.stringify({ ...run, run: "b", findingOutcomes: [] }));
  write(dir, "runs/2026-12-20/c.json", JSON.stringify({ ...run, run: "c" }));
  assert.equal(updateActivity(dir), "published");
  const read = readActivity(dir);
  assert.equal(read.status, "valid");
  const rows = Object.fromEntries(read.cache.runs.map(({ row }) => [row.run, row]));
  assert.deepEqual(rows.a.outcomes, { fixed: 1, rejected: 1, open: 1 });
  assert.deepEqual(rows.b.outcomes, { fixed: 0, rejected: 0, open: 0 });
  assert.equal(Object.hasOwn(rows.c, "outcomes"), false);
  assert.equal(JSON.stringify(rows).includes("secret reason"), false);
  assert.equal(Object.hasOwn(rows.a, "findingOutcomes"), false);
  rebuildMatches(dir);
});

test("a shard row whose outcomes has a bad count, a missing key or an extra key is invalid, and a row with no outcomes is valid", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  write(dir, "runs/2026-12-20/a.json", JSON.stringify({ ...run, run: "a", findingOutcomes: [{ id: "a:f1", status: "fixed" }] }));
  assert.equal(updateActivity(dir), "published");
  const entry = readActivity(dir).manifest.meta.shards.find((s) => s.key === "2026-12-20");
  const body = JSON.parse(fs.readFileSync(path.join(shardsDir(dir), entry.name), "utf8"));
  const seal = ({ meta, runs, events }) => ({ meta, runs, events, checksum: sha256(JSON.stringify({ meta, runs, events })) });
  const withOutcomes = (outcomes) => seal({ ...body, runs: body.runs.map((g) => ({ ...g, row: { ...g.row, outcomes } })) });
  const without = seal({ ...body, runs: body.runs.map((g) => ({ ...g, row: Object.fromEntries(Object.entries(g.row).filter(([k]) => k !== "outcomes")) })) });
  assert.equal(checkShard(seal(body), sha256), "valid");
  assert.equal(checkShard(without, sha256), "valid");
  for (const bad of [{ fixed: -1, rejected: 0, open: 0 }, { fixed: 1.5, rejected: 0, open: 0 }, { fixed: 1, rejected: 0 }, { fixed: 1, rejected: 0, open: 0, extra: 1 }, { fixed: "1", rejected: 0, open: 0 }, []]) {
    assert.equal(checkShard(withOutcomes(bad), sha256), "invalid", JSON.stringify(bad));
  }
});

test("the projection keeps a valid blocking count, drops an invalid one and leaves an absent one absent", (t) => {
  const dir = temp(t);
  write(dir, today, `${event}\n`);
  write(dir, "runs/2026-12-20/a.json", JSON.stringify({ ...run, run: "a", blocking: 2 }));
  write(dir, "runs/2026-12-20/b.json", JSON.stringify({ ...run, run: "b", blocking: 0 }));
  write(dir, "runs/2026-12-20/c.json", JSON.stringify({ ...run, run: "c", blocking: -1 }));
  write(dir, "runs/2026-12-20/d.json", JSON.stringify({ ...run, run: "d", blocking: "2" }));
  write(dir, "runs/2026-12-20/e.json", JSON.stringify({ ...run, run: "e" }));
  assert.equal(updateActivity(dir), "published");
  const read = readActivity(dir);
  assert.equal(read.status, "valid");
  const rows = Object.fromEntries(read.cache.runs.map(({ row }) => [row.run, row]));
  assert.equal(rows.a.blocking, 2);
  assert.equal(rows.b.blocking, 0);
  for (const name of ["c", "d", "e"]) assert.equal(Object.hasOwn(rows[name], "blocking"), false, name);
  rebuildMatches(dir);
});
