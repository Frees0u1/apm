// Retention: state.prune drops what is older than state.keepDays UTC days from events, runs, closed decisions and logs,
// over both backends; the tick prunes once a UTC day and a failed prune never fails it.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { filesState, memoryState, retention } from "../workflow/lib/engine/state/index.mjs";
import { formatRange } from "../workflow/lib/engine/state/common.mjs";
import { activityInventory, readActivity, updateActivity } from "../workflow/lib/engine/state/activity.mjs";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const DAY = 86400000;
const iso = (daysAgo, h = 3) => new Date(Date.parse("2026-12-14T00:00:00Z") - daysAgo * DAY + h * 3600000).toISOString();
const run = (id, daysAgo, state = "recorded", routed = "x") => ({ v: 2, run: id, role: "verifier", state, routed, times: { admitted: iso(daysAgo), updated: iso(daysAgo) } });
const decision = (id, seq, status, daysAgo) => ({ id, seq, status, kind: "ask", key: id, at: iso(daysAgo), answer: status === "open" ? null : { at: iso(daysAgo) } });

// Each test gets its own state: [name, make() -> { st, done }].
const backends = [
  ["memory", () => ({ st: memoryState({ now: () => NOW }), done: () => {} })],
  ["files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-retention-"));
    return { st: filesState(dir, { now: () => NOW }), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  }],
];

for (const [failure, result] of [
  ["exit", { status: 1 }],
  ["timeout", { status: null, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }],
]) {
  test(`daily retention still prunes after a lock helper failure (${failure})`, (t) => {
    const { st, done } = backends[1][1]();
    t.after(done);
    st.events.append({ kind: "old" }, Date.parse(iso(2)));
    const spawn = childProcess.spawnSync;
    const mock = t.mock.method(childProcess, "spawnSync", (command, ...args) =>
      command === "python3" ? result : spawn(command, ...args));
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    assert.equal(retention({ state: st, config: { state: { keepDays: 1 } } }, NOW).events, 1);
    assert.equal(st.doc("retention").get(null).day, "2026-12-14");
    assert.equal(readActivity(st.dir).status, "invalid");
    assert.ok(mock.mock.calls.some(({ arguments: args }) => args[0] === "python3"));
  });
}

test("log locks protect appends and daily cleanup", (t) => {
  const { st, done } = backends[1][1]();
  t.after(done);
  const state = filesState(st.dir, { lockTries: 1, now: () => NOW });
  const record = { id: "old", deadAt: iso(2) };
  state.deadLetters.append(record);
  const log = path.join(st.dir, "test-runs.jsonl");
  fs.writeFileSync(log, '{"startedAt":0}\n');
  st.lock("dead-letters", () => {
    assert.throws(() => state.deadLetters.append(record), { code: "BUSY" });
    assert.throws(() => state.prune({ keepDays: 1 }), { code: "BUSY" });
  });
  assert.deepEqual(state.deadLetters.list(), [record]);
  st.lock("test-runs", () => {
    assert.throws(() => state.prune({ keepDays: 1 }), { code: "BUSY" });
  });
  assert.equal(fs.readFileSync(log, "utf8"), '{"startedAt":0}\n');
});

for (const [name, make] of backends) {
  test(`daily cleanup protects live records (${name})`, (t) => {
    const { st, done } = make();
    t.after(done);
    const at = iso(2);
    for (const pr of [1, 2, 3, 4, 5, 6]) st.reviews.set(pr, { pr, at });
    st.reviews.set(5, { pr: 5, at, released: { at: iso(1) } });
    st.reviews.set(6, { pr: 6, at: "unknown" });
    st.bindings.set(8, { issue: 8, pr: 3 });
    st.runs.create({ ...run("active", 2, "running"), ref: { pr: 4 } });
    assert.equal(st.prune({ keepDays: 2 }).reviews, 0);
    st.snapshot.set({ prs: [{ number: 2 }] });
    for (const kind of ["github", "ready", "run"]) st.signals.put({ key: kind, kind }, Date.parse(at));
    st.signals.put({ key: "acked", kind: "ready" }, Date.parse(at));
    st.signals.ack(["acked"]);
    st.signals.put({ key: "edge", kind: "github" }, Date.parse(iso(1)));
    st.doc("supervisor").set({ ledger: { live: { dead: { at } }, acked: { dead: { at }, acked: {} } } });
    for (const id of ["live", "acked"]) st.deadLetters.append({ id, deadAt: at });
    st.deadLetters.append({ id: "old", deliveries: [at] });
    st.deadLetters.append({ id: "unknown", deadAt: "bad" });
    const log = st.dir && path.join(st.dir, "test-runs.jsonl");
    if (log) fs.writeFileSync(log, `{"startedAt":${Date.parse(at)}}\n{"startedAt":${Date.parse(iso(1))}}\n{"startedAt":"bad"}\n`);
    const removed = st.prune({ keepDays: 2 });
    assert.equal(removed.signals, 2);
    assert.equal(removed.reviews, 1);
    assert.equal(removed.deadLetters, 2);
    assert.equal(removed.testRuns, log ? 1 : 0);
    assert.deepEqual(st.reviews.list().map(r => r.pr).sort(), [2, 3, 4, 5, 6]);
    assert.deepEqual(st.deadLetters.list().map(r => r.id), ["live", "unknown"]);
    assert.deepEqual(st.signals.all().map(s => s.key).sort(), ["acked", "edge", "run"]);
    if (log) assert.equal(fs.readFileSync(log, "utf8"), `{"startedAt":${Date.parse(iso(1))}}\n{"startedAt":"bad"}\n`);
    assert.equal(st.prune({ keepDays: 2, openPrs: new Set() }).reviews, 1);
  });

  test(`prune (${name}): removes old events, runs and closed decisions, keeps newer and the bound day`, () => {
    const { st, done } = make();
    for (const d of [40, 31, 30, 29, 1]) st.events.append({ kind: "x", d }, Date.parse(iso(d)));
    for (const [id, d] of [["r-old", 40], ["r-edge", 29], ["r-new", 1]]) st.runs.create(run(id, d));
    st.decisions.put(decision("d-1", 1, "applied", 40));
    st.decisions.put(decision("d-2", 2, "applied", 3));
    const out = st.prune({ keepDays: 30, at: NOW });
    assert.equal(out.first, iso(29).slice(0, 10), "keepDays 30 keeps today and 29 days back");
    assert.deepEqual(st.events.read().map((e) => e.d), [29, 1]);
    assert.deepEqual(st.runs.list().map((r) => r.run).sort(), ["r-edge", "r-new"]);
    assert.deepEqual(st.decisions.all().map((d) => d.id), ["d-2"]);
    assert.equal(out.runs, 1);
    assert.equal(out.decisions, 1);
    assert.equal(out.events, 3);
    done();
  });

  test(`prune (${name}): keeps an indexed run and open or answered decisions of any age`, () => {
    const { st, done } = make();
    st.runs.create(run("r-live", 60, "running", null));
    st.runs.create(run("r-unrouted", 60, "recorded", null));
    st.runs.create(run("r-gone", 60));
    st.decisions.put(decision("d-1", 1, "open", 90));
    st.decisions.put(decision("d-2", 2, "answered", 90));
    st.decisions.put(decision("d-3", 3, "dismissed", 90));
    st.prune({ keepDays: 30, at: NOW });
    assert.deepEqual(st.runs.list().map((r) => r.run).sort(), ["r-live", "r-unrouted"]);
    assert.deepEqual(st.decisions.all().map((d) => d.id), ["d-1", "d-2"]);
    done();
  });

  test(`prune (${name}): a decision opened after a prune never reuses a removed id`, () => {
    const { st, done } = make();
    st.decisions.put(decision("d-5", 5, "applied", 90));
    st.prune({ keepDays: 30, at: NOW });
    assert.equal(st.decisions.all().length, 0);
    const req = { kind: "ask", key: "k", question: "q?", options: [{ id: "a", effect: "x" }, { id: "b", effect: "y" }] };
    assert.equal(requestDecision(st, req, NOW).decision.id, "d-6");
    done();
  });

  test(`range (${name}): oldest day of events, runs and decisions through today`, () => {
    const { st, done } = make();
    assert.equal(formatRange(st.range()), "history: empty");
    st.runs.create(run("r", 10));
    st.events.append({ kind: "x" }, Date.parse(iso(12)));
    assert.deepEqual(st.range(), { from: iso(12).slice(0, 10), to: "2026-12-14" });
    assert.equal(formatRange(st.range()), `history: ${iso(12).slice(0, 10)} to 2026-12-14`);
    done();
  });
}

test("prune (files): removes old logs, emptied run days and keeps the rest", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-retention-"));
  try {
    const st = filesState(dir, { now: () => NOW });
    st.runs.create(run("r-old", 40));
    fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
    const oldLog = path.join(dir, "logs", "old.log");
    const newLog = path.join(dir, "logs", "new.log");
    fs.writeFileSync(oldLog, "x");
    fs.writeFileSync(newLog, "y");
    fs.utimesSync(oldLog, new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
    fs.utimesSync(newLog, new Date(NOW - DAY), new Date(NOW - DAY));
    // An empty folder of a kept day (a writer between its mkdir and its write) is not swept.
    fs.mkdirSync(path.join(dir, "runs", "2026-12-14"), { recursive: true });
    const out = st.prune({ keepDays: 30, at: NOW });
    assert.equal(fs.existsSync(path.join(dir, "runs", "2026-12-14")), true);
    assert.equal(out.logs, 1);
    assert.equal(fs.existsSync(oldLog), false);
    assert.equal(fs.existsSync(newLog), true);
    assert.equal(fs.existsSync(path.join(dir, "runs", iso(40).slice(0, 10))), false, "the emptied day folder goes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tick retention: prunes once per UTC day, and a failing prune throws to the tick's step", () => {
  const state = memoryState({ now: () => NOW });
  state.events.append({ kind: "x" }, Date.parse(iso(40)));
  const engine = { state, config: { state: { keepDays: 30 } } };
  assert.equal(retention(engine, NOW).events, 1);
  state.events.append({ kind: "x" }, Date.parse(iso(50)));
  assert.equal(retention(engine, NOW + 3600000), null, "already pruned today");
  assert.equal(state.events.read().length, 1, "the second call removed nothing");
  assert.equal(retention(engine, NOW + DAY).events, 1, "the next UTC day prunes again");
  // A failure is thrown (the tick's step logs it) and leaves no record, so the next tick retries.
  const bad = { state: { ...state, prune: () => { throw new Error("disk"); }, doc: state.doc }, config: {} };
  state.doc("retention").set(null);
  assert.throws(() => retention(bad, NOW + 2 * DAY), /disk/);
  assert.equal(state.doc("retention").get(null), null);
});

test("daily retention reconciles surviving paths and preserves both binding references", (t) => {
  const { st, done } = backends[1][1]();
  t.after(done);
  const at = Date.parse("2026-12-14T00:00:00Z");
  const engine = { state: st, config: { state: { keepDays: 2 } } };
  st.runs.create(run("indexed", 60, "running", null));
  st.runs.create(run("agent", 59));
  st.runs.create(run("turn", 58));
  st.runs.create(run("expired", 2));
  st.runs.create(run("edge", 1));
  st.bindings.set(1, { agent: { run: "agent" }, turn: { run: "turn" } });
  st.events.append({ kind: "run", run: "expired", to: "running" }, Date.parse(iso(2)));
  st.events.append({ kind: "run", run: "expired", to: "recorded" }, Date.parse(iso(1)));
  st.events.append({ kind: "run.quota_reconciled", run: "expired" }, Date.parse(iso(1)));
  fs.writeFileSync(path.join(st.dir, "events", "2026-12-14.jsonl"), "");
  assert.equal(updateActivity(st.dir), "published");
  const shardsDir = path.join(st.dir, "line", "shards");
  const beforeShards = new Map(readActivity(st.dir).manifest.meta.shards.map((s) => [s.key, { name: s.name, ino: fs.statSync(path.join(shardsDir, s.name), { bigint: true }).ino }]));
  assert.equal(retention(engine, at).first, "2026-12-13");
  const afterRetention = readActivity(st.dir);
  const { cache } = afterRetention;
  assert.deepEqual(cache.meta.files, activityInventory(st.dir));
  assert.deepEqual(cache.runs.map((r) => r.row.run), ["edge", "turn", "agent", "indexed"]);
  assert.deepEqual(cache.events.map((e) => e.path), ["events/2026-12-13.jsonl", "events/2026-12-14.jsonl"]);
  assert.deepEqual(cache.events[0].rows.map((r) => r.event.run), ["expired", "expired"]);
  assert.deepEqual(cache.events[1].rows, []);
  // Expired day shard is removed; surviving unchanged day shards keep their name and inode.
  assert.equal(fs.existsSync(path.join(shardsDir, beforeShards.get("2026-12-12").name)), false);
  const retained13 = afterRetention.manifest.meta.shards.find((s) => s.key === "2026-12-13");
  assert.deepEqual({ name: retained13.name, ino: fs.statSync(path.join(shardsDir, retained13.name), { bigint: true }).ino }, beforeShards.get("2026-12-13"));
  assert.deepEqual(fs.readdirSync(shardsDir).sort(), afterRetention.manifest.meta.shards.map((s) => s.name).sort());
  assert.equal(updateActivity(st.dir, { rebuild: true }), "published");
  assert.deepEqual(readActivity(st.dir).cache, cache);

  st.bindings.remove(1);
  assert.equal(retention(engine, at + DAY).first, "2026-12-14");
  const next = readActivity(st.dir).cache;
  assert.deepEqual(next.runs.map((r) => r.row.run), ["indexed"]);
  assert.deepEqual(next.meta.files, activityInventory(st.dir));
});
