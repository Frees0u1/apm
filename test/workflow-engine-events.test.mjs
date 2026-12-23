// The event log by UTC day: events/<YYYY-MM-DD>.jsonl, windowed reads, and the migration of events.jsonl.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { filesState } from "../workflow/lib/engine/state/files.mjs";
const state = filesState;
import { memoryState } from "../workflow/lib/engine/state/memory.mjs";
import { appendEvent, eventDayFiles, locked, migrateEvents, readEvents } from "../workflow/lib/engine/store.mjs";

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "apm-events-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const at = (s) => Date.parse(s);
const line = (iso, extra = {}) => JSON.stringify({ at: iso, kind: "x", ...extra });

test("events: an append and a ConfigStore event land in their UTC day file, no events.jsonl", (t) => {
  const dir = tmp(t);
  appendEvent(dir, { kind: "a" }, at("2026-12-10T23:59:59Z"));
  const home = tmp(t);
  const store = new ConfigStore({ root: home, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: () => at("2026-12-11T00:00:01Z") });
  store.event("profile.use", { by: "alice" });
  assert.deepEqual(fs.readdirSync(path.join(dir, "events")), ["2026-12-10.jsonl"]);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  assert.deepEqual(fs.readdirSync(path.join(store.stateDir, "events")), ["2026-12-11.jsonl"]);
  assert.ok(!fs.existsSync(path.join(store.stateDir, "events.jsonl")));
});

test("events: a windowed read opens only the day files from the day of since, and returns events in order", (t) => {
  const dir = tmp(t);
  for (let d = 1; d <= 20; d++) appendEvent(dir, { kind: "old", d }, at(`2026-11-${String(d).padStart(2, "0")}T12:00:00Z`));
  appendEvent(dir, { kind: "new", n: 2 }, at("2026-12-10T12:00:00Z"));
  appendEvent(dir, { kind: "new", n: 1 }, at("2026-12-09T20:00:00Z"));
  appendEvent(dir, { kind: "new", n: 3 }, at("2026-12-10T13:00:00Z"));
  const now = at("2026-12-10T14:00:00Z");
  assert.deepEqual(eventDayFiles(dir, now - 24 * 3600_000), ["2026-12-09.jsonl", "2026-12-10.jsonl"]);
  assert.deepEqual(readEvents(dir, { since: now - 24 * 3600_000 }).map((e) => e.n), [1, 2, 3]);
  assert.equal(readEvents(dir).length, 23);
  assert.equal(readEvents(dir, { kind: "old" }).length, 20);
});

test("events: the migration splits the legacy files by day, keeps every line and day-file lines, and is idempotent", (t) => {
  const dir = tmp(t);
  const old = [line("2026-12-08T10:00:00Z", { n: 1 }), line("2026-12-09T10:00:00Z", { n: 2 })];
  const cur = [line("2026-12-09T11:00:00Z", { n: 3 }), "{torn", line("2026-12-10T09:00:00Z", { n: 4 })];
  fs.writeFileSync(path.join(dir, "events.1.jsonl"), `${old.join("\n")}\n`);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${cur.join("\n")}\n`);
  fs.mkdirSync(path.join(dir, "events"));
  fs.writeFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${line("2026-12-10T12:00:00Z", { n: 5 })}\n`);
  assert.equal(migrateEvents(dir), 5);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")) && !fs.existsSync(path.join(dir, "events.1.jsonl")));
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2, 3, 4, 5]);
  assert.match(fs.readFileSync(path.join(dir, "events", "2026-12-09.jsonl"), "utf8"), /"n":3\}\n\{torn\n$/);
  const before = fs.readdirSync(path.join(dir, "events")).map((f) => fs.readFileSync(path.join(dir, "events", f), "utf8"));
  assert.equal(migrateEvents(dir), 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, "events")).map((f) => fs.readFileSync(path.join(dir, "events", f), "utf8")), before);
});

test("events: a crash after the day files were written, before the legacy files went, adds no duplicates", (t) => {
  const dir = tmp(t);
  const l = [line("2026-12-08T10:00:00Z", { n: 1 }), line("2026-12-09T10:00:00Z", { n: 2 })];
  // The state a crash leaves: the day files hold the lines, the old file is still there.
  fs.mkdirSync(path.join(dir, "events"));
  fs.writeFileSync(path.join(dir, "events", "2026-12-08.jsonl"), `${l[0]}\n`);
  fs.writeFileSync(path.join(dir, "events", "2026-12-09.jsonl"), `${l[1]}\n`);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${l.join("\n")}\n`);
  migrateEvents(dir);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2]);
  migrateEvents(dir);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2]);
});

test("events: an append or read finding a legacy file migrates it first", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  appendEvent(dir, { kind: "x", n: 2 }, at("2026-12-09T10:00:00Z"));
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2]);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-07T10:00:00Z", { n: 0 })}\n`);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [0, 1, 2]);
});

test("events: state.events.migrate() folds a legacy log on the files backend and is a no-op on the memory backend", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  const s = filesState(dir);
  assert.equal(s.events.migrate(), 1);
  assert.equal(s.events.migrate(), 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, "events")), ["2026-12-08.jsonl"]);
  assert.equal(memoryState().events.migrate(), 0);
});

test("events: a late write by an old-layout writer, after the last check, becomes visible exactly once", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  const fd = fs.openSync(path.join(dir, "events.jsonl"), "a");
  t.after(() => fs.closeSync(fd));
  migrateEvents(dir);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  assert.equal(fs.readdirSync(path.join(dir, "events-migrated")).length, 1);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1]);
  fs.writeSync(fd, `${line("2026-12-08T11:00:00Z", { n: 2 })}\n`); // the old writer's descriptor, after the last check
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2], "the next read folds the archived file");
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2], "a repeated read adds nothing");
  assert.equal(state(dir).events.migrate(), 0);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 2]);
});

test("events: a write that lands after the last size check, before the move, is exposed once with no further writes", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  const fd = fs.openSync(path.join(dir, "events.jsonl"), "a");
  const rename = fs.renameSync;
  let injected = false;
  fs.renameSync = (from, to) => {
    if (!injected && String(from).endsWith("events.jsonl")) {
      injected = true;
      fs.writeSync(fd, `${line("2026-12-08T11:00:00Z", { n: 2 })}\n`);
    }
    return rename(from, to);
  };
  t.after(() => {
    fs.renameSync = rename;
    fs.closeSync(fd);
  });
  migrateEvents(dir);
  assert.ok(injected);
  fs.renameSync = rename;
  const s = filesState(dir);
  assert.deepEqual(s.events.read().map((e) => e.n), [1, 2], "the next read folds what the migration had not read");
  assert.deepEqual(s.events.read().map((e) => e.n), [1, 2]);
  assert.equal(s.events.migrate(), 0);
});

test("events: an archived old file is removed a day after its last write, and its directory with it", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  migrateEvents(dir);
  const arch = path.join(dir, "events-migrated");
  const file = path.join(arch, fs.readdirSync(arch)[0]);
  const old = new Date(Date.now() - 2 * 86_400_000);
  fs.utimesSync(file, old, old);
  fs.renameSync(file, `${file.replace(/\.\d+$/, "")}.${old.getTime()}`);
  assert.equal(migrateEvents(dir), 1, "the changed file is folded once more, then removed");
  assert.ok(!fs.existsSync(arch));
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1]);
});

test("events: a legacy file with a torn multi-byte character is still removed after the migration", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), Buffer.concat([Buffer.from(`${line("2026-12-08T10:00:00Z", { n: 1 })}\n`), Buffer.from([0xe2, 0x82])]));
  assert.equal(migrateEvents(dir), 2);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")));
  assert.equal(migrateEvents(dir), 0);
});

test("events: an append while another process holds the migration lock is still written, and a repeated legacy line stays repeated", (t) => {
  const dir = tmp(t);
  const l = line("2026-12-08T10:00:00Z", { n: 1 });
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${l}\n${l}\n`);
  locked(dir, "events.lock", () => {
    appendEvent(dir, { kind: "x", n: 2 }, at("2026-12-08T11:00:00Z"));
  });
  assert.ok(fs.existsSync(path.join(dir, "events.jsonl")), "the old file waits for the next migration");
  assert.equal(migrateEvents(dir), 2);
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1, 1, 2]);
});

test("events: a concurrent archive removal during foldLegacy does not throw and clears folded state (#1628)", (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 1 })}\n`);
  migrateEvents(dir);
  const arch = path.join(dir, "events-migrated");
  const orig = path.join(arch, fs.readdirSync(arch)[0]);
  const old = new Date(Date.now() - 2 * 86_400_000);
  fs.utimesSync(orig, old, old);
  const aged = `${orig.replace(/\.\d+$/, "")}.${old.getTime()}`;
  fs.renameSync(orig, aged);
  // Remove the archived file right after the cleanup loop's statSync: a second statSync without throwIfNoEntry would throw ENOENT.
  let stats = 0;
  const origStatSync = fs.statSync;
  t.mock.method(fs, "statSync", (p, opts) => {
    const res = origStatSync(p, opts);
    if (p === aged && ++stats === 3) fs.rmSync(aged, { force: true });
    return res;
  });
  assert.doesNotThrow(() => migrateEvents(dir));
  assert.equal(stats, 3, "archive cleanup loop calls statSync only once");
  assert.deepEqual(readEvents(dir).map((e) => e.n), [1]);
  t.mock.restoreAll();

  // Also remove the archived file between the stability check and the cleanup loop: missing file is deleted from folded without throwing.
  const dir2 = tmp(t);
  fs.writeFileSync(path.join(dir2, "events.jsonl"), `${line("2026-12-08T10:00:00Z", { n: 2 })}\n`);
  migrateEvents(dir2);
  const arch2 = path.join(dir2, "events-migrated");
  const file2 = path.join(arch2, fs.readdirSync(arch2)[0]);
  fs.appendFileSync(file2, `${line("2026-12-08T10:01:00Z", { n: 3 })}\n`);
  let stats2 = 0;
  t.mock.method(fs, "statSync", (p, opts) => {
    if (p === file2 && ++stats2 === 3) fs.rmSync(file2, { force: true });
    return origStatSync(p, opts);
  });
  assert.doesNotThrow(() => migrateEvents(dir2));
  t.mock.restoreAll();
  // Recreating a same-sized file at the same path must be folded again (not skipped due to a stale folded entry).
  fs.mkdirSync(arch2, { recursive: true });
  fs.writeFileSync(file2, `${line("2026-12-08T10:02:00Z", { n: 4 })}\n${line("2026-12-08T10:03:00Z", { n: 5 })}\n`);
  assert.equal(migrateEvents(dir2), 2);
  assert.deepEqual(readEvents(dir2).map((e) => e.n), [2, 3, 4, 5]);
});
