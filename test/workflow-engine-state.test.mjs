import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cliEngine } from "../workflow/lib/engine/cli.mjs";
import { listRuns, newRun, readRun } from "../workflow/lib/engine/runs.mjs";
import { decide, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { pendingSignals } from "../workflow/lib/engine/signals.mjs";
import { fileKey, locked, queuedRefusal, readEvents, verifierRefusalText } from "../workflow/lib/engine/store.mjs";
import { readRepoBase, writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { engineState, filesState, memoryState, stateOf } from "../workflow/lib/engine/state/index.mjs";
import { buildState } from "../workflow/lib/engine/state/common.mjs";
import { clearQuotaRejection, recordQuotaRejection } from "../workflow/lib/engine/recovery.mjs";
import { readSnapshot, SNAPSHOT_VERSION, writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { acquireLease, LEASE_MS, readHealth, readQueue, releaseLease } from "../workflow/lib/engine/tick.mjs";
import { editQueue, enqueueJobs } from "../workflow/lib/engine/queue.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const backends = {
  files: (t, opts = {}) => filesState(tmp(t), { lockTries: 1, ...opts }),
  memory: (t, opts = {}) => memoryState(opts),
};

for (const [kind, make] of Object.entries(backends)) {
  test(`state/${kind}: runs are created once, updated under the run's lock, and a throwing update changes nothing`, (t) => {
    const s = make(t);
    const rec = newRun({ issue: 1, role: "planner", run: "r1" }, T0);
    s.runs.create(rec);
    assert.throws(() => s.runs.create(rec), /already exists/);
    assert.equal(s.runs.get("r1").state, "queued");
    assert.equal(s.runs.get("nope"), null);
    assert.throws(() => s.runs.update("nope", () => null), /no run nope/);
    s.runs.update("r1", (r) => ({ ...r, note: "one" }));
    assert.throws(() => s.runs.update("r1", () => { throw new Error("boom"); }), /boom/);
    assert.equal(s.runs.get("r1").note, "one");
    assert.equal(s.runs.update("r1", () => null).note, "one");
    // The record handed to fn and the one returned are copies.
    s.runs.update("r1", (r) => { r.note = "mutated"; return null; });
    assert.equal(s.runs.get("r1").note, "one");
  });

  test(`state/${kind}: runs list, live and since`, (t) => {
    const s = make(t);
    const mk = (run, role, state, updated) => ({ ...newRun({ issue: 2, role, run }, T0), state, times: { admitted: new Date(T0).toISOString(), updated: new Date(updated).toISOString() } });
    s.runs.create(mk("a", "planner", "running", T0));
    s.runs.create(mk("b", "verifier", "suspended", T0 + 1000));
    s.runs.create(mk("c", "planner", "recorded", T0 + 2000));
    assert.deepEqual(s.runs.list().map((r) => r.run), ["a", "b", "c"]);
    assert.deepEqual(s.runs.list({ role: "planner" }).map((r) => r.run), ["a", "c"]);
    assert.deepEqual(s.runs.list({ active: true }).map((r) => r.run), ["a"]);
    assert.deepEqual(s.runs.live().map((r) => r.run), ["a", "b"]);
    assert.deepEqual(s.runs.since(T0 + 1000).map((r) => r.run), ["b", "c"]);
  });

  test(`state/${kind}: events append, filter by time and kind, and read by run`, (t) => {
    const s = make(t);
    s.events.append({ kind: "run", run: "r1" }, T0);
    s.events.append({ kind: "signal", key: "k" }, T0 + 1000);
    s.events.append({ kind: "run", run: "r2" }, T0 + 2000);
    assert.equal(s.events.append({ kind: "x" }, T0 + 3000).at, new Date(T0 + 3000).toISOString());
    assert.deepEqual(s.events.since(T0 + 1000).map((e) => e.kind), ["signal", "run", "x"]);
    assert.deepEqual(s.events.since(new Date(T0 + 1000).toISOString(), ["run"]).map((e) => e.run), ["r2"]);
    assert.deepEqual(s.events.read({ run: "r1" }).map((e) => e.kind), ["run"]);
    assert.deepEqual(s.events.read({ kind: "run" }).map((e) => e.run), ["r1", "r2"]);
  });

  test(`state/${kind}: a signal is queued once, re-opened by a newer one, acked once and removed`, (t) => {
    const s = make(t);
    assert.throws(() => s.signals.put({ key: "bad key", kind: "github" }, T0), /signal key/);
    assert.throws(() => s.signals.put({ key: "k", kind: "nope" }, T0), /signal kind/);
    const a = s.signals.put({ key: "1:comment@1", kind: "github", text: "hi", at: "2026-12-06T10:00:00Z" }, T0);
    assert.equal(a.added, true);
    s.signals.put({ key: "ready:planner", kind: "ready" }, T0 + 1000);
    assert.equal(s.signals.put({ key: "1:comment@1", kind: "github", at: "2026-12-06T10:00:00Z" }, T0 + 2000).added, false);
    assert.deepEqual(s.signals.pending().map((x) => x.key), ["1:comment@1", "ready:planner"]);
    assert.deepEqual(s.signals.ack(["1:comment@1", "gone"], "supervisor", T0 + 3000), { acked: ["1:comment@1"], missing: ["gone"] });
    s.signals.ack(["1:comment@1"], "someone else", T0 + 4000);
    assert.deepEqual(s.signals.pending().map((x) => x.key), ["ready:planner"]);
    assert.equal(s.signals.all().find((x) => x.key === "1:comment@1").ack.by, "supervisor");
    const again = s.signals.put({ key: "1:comment@1", kind: "github", at: "2026-12-06T11:00:00Z" }, T0 + 5000);
    assert.deepEqual([again.added, again.reopened, again.signal.ack], [false, true, null]);
    assert.deepEqual(s.signals.remove(["1:comment@1", "gone"]), ["1:comment@1"]);
    assert.deepEqual(s.signals.all().map((x) => x.key), ["ready:planner"]);
  });

  test(`state/${kind}: a decision is open until its answered record replaces it`, (t) => {
    const s = make(t);
    const d = (id, seq, status) => ({ id, seq, status, kind: "ask", question: "q", options: [] });
    s.decisions.put(d("d-2", 2, "open"));
    s.decisions.put(d("d-1", 1, "open"));
    assert.deepEqual(s.decisions.open().map((x) => x.id), ["d-1", "d-2"]);
    s.decisions.put({ ...s.decisions.get("d-1"), status: "answered", answer: { option: "A" } });
    assert.deepEqual(s.decisions.open().map((x) => x.id), ["d-2"]);
    assert.deepEqual(s.decisions.all().map((x) => x.status), ["answered", "open"]);
    assert.equal(s.decisions.get("nope"), null);
  });

  test(`state/${kind}: the merge queue is a document of its own, apart from the tick queue`, (t) => {
    const s = make(t);
    assert.equal(s.doc("merge-queue").get(), null);
    s.doc("merge-queue").set({ v: 2, prs: [{ pr: 5 }], holds: [] });
    assert.deepEqual(s.doc("merge-queue").get().prs, [{ pr: 5 }]);
    assert.deepEqual(s.queue.get({ v: 1, jobs: [] }), { v: 1, jobs: [] });
  });

  test(`state/${kind}: a document is read with a fallback, updated, replaced and deleted`, (t) => {
    const s = make(t);
    const works = s.doc("works");
    assert.deepEqual(works.get({ v: 1, works: [] }), { v: 1, works: [] });
    assert.equal(works.get(), null);
    works.update((cur) => ({ v: 1, works: [...(cur?.works ?? []), 1] }));
    works.update((cur) => ({ ...cur, works: [...cur.works, 2] }));
    assert.deepEqual(works.get().works, [1, 2]);
    assert.throws(() => works.update(() => { throw new Error("boom"); }), /boom/);
    assert.equal(works.update(() => undefined).works.length, 2);
    assert.deepEqual(works.get().works, [1, 2]);
    works.delete();
    assert.equal(works.get(), null);
    assert.throws(() => s.doc("nope"), /no state document/);
    s.stalls.set({ v: 1, stalls: [] });
    assert.deepEqual(s.stalls.get(), { v: 1, stalls: [] });
    s.bindings.set(7, { v: 1, issue: 7 });
    s.bindings.set(3, { v: 1, issue: 3 });
    assert.equal(s.bindings.get(7).issue, 7);
    assert.deepEqual(s.bindings.list().map((b) => b.issue).sort(), [3, 7]);
    s.bindings.remove(7);
    assert.equal(s.bindings.get(7), null);
    s.reviews.update(5, () => ({ v: 1, pr: 5 }));
    assert.equal(s.reviews.get(5).pr, 5);
  });

  test(`state/${kind}: a named lock runs the function, releases on a throw and is re-entrant in one call stack`, (t) => {
    const s = make(t);
    assert.equal(s.lock("x", () => 42), 42);
    assert.throws(() => s.lock("x", () => { throw new Error("boom"); }), /boom/);
    assert.equal(s.lock("x", () => s.lock("x", () => "nested")), "nested");
    assert.equal(s.lock("y", () => s.lock("x", () => "other names nest")), "other names nest");
  });

  test(`state/${kind}: a caller can hold a record's lock by name and use its accessor inside`, (t) => {
    const s = make(t);
    s.lock("queue", () => s.queue.update(() => ({ v: 1, jobs: [1] })));
    s.lock("health", () => s.health.set({ ok: true }));
    s.lock("seen", () => s.doc("seen").update(() => ({ a: 1 })));
    s.lock("signals", () => s.signals.put({ key: "ready:planner", kind: "ready" }, T0));
    s.lock("decisions", () => s.decisions.put({ id: "d-1", seq: 1, status: "open" }));
    s.runs.create(newRun({ issue: 1, role: "planner", run: "R.1" }, T0));
    s.lock("runs.R%2E1", () => s.runs.update("R.1", (r) => ({ ...r, note: "n" })));
    s.lock("implementers.7", () => s.bindings.set(7, { v: 1, issue: 7 }));
    assert.equal(s.queue.get().jobs[0], 1);
    assert.equal(s.runs.get("R.1").note, "n");
    assert.equal(s.bindings.get(7).issue, 7);
  });

  test(`state/${kind}: decisions.update reads, checks and writes in one step`, (t) => {
    const s = make(t);
    s.decisions.put({ id: "d-1", seq: 1, status: "open" });
    const answer = (by) => s.decisions.update("d-1", (d) => (d.status === "open" ? { ...d, status: "answered", by } : undefined));
    assert.equal(answer("supervisor").by, "supervisor");
    assert.equal(answer("maintainer").by, "supervisor");
    assert.equal(s.decisions.update("nope", (d) => (d ? d : undefined)), null);
  });

  test(`state/${kind}: signals.remove keeps a signal the predicate refuses on its current record`, (t) => {
    const s = make(t);
    s.signals.put({ key: "a", kind: "ready" }, T0);
    s.signals.put({ key: "b", kind: "ready" }, T0);
    s.signals.ack(["a"], "x", T0);
    assert.deepEqual(s.signals.remove(["a", "b"], (sig) => Boolean(sig.ack)), ["a"]);
    assert.deepEqual(s.signals.all().map((x) => x.key), ["b"]);
  });

  test(`state/${kind}: events.read honours since together with kind and run`, (t) => {
    const s = make(t);
    s.events.append({ kind: "run", run: "r1" }, T0);
    s.events.append({ kind: "signal", key: "k" }, T0 + 1000);
    s.events.append({ kind: "run", run: "r2" }, T0 + 2000);
    assert.deepEqual(s.events.read({ since: T0 + 1000 }).map((e) => e.kind), ["signal", "run"]);
    assert.deepEqual(s.events.read({ kind: "run", since: new Date(T0 + 1000).toISOString() }).map((e) => e.run), ["r2"]);
    assert.deepEqual(s.events.read({ run: "r1", since: T0 + 1000 }), []);
  });

  test(`state/${kind}: holding a record's lock while using its accessor does not fail with BUSY`, (t) => {
    const s = make(t);
    s.runs.create(newRun({ issue: 1, role: "planner", run: "r1" }, T0));
    s.runLock("r1", () => {
      s.runs.update("r1", (r) => ({ ...r, note: "inside" }));
      s.events.append({ kind: "run.update", run: "r1" }, T0);
      s.runLock("r1", () => s.runs.update("r1", (r) => ({ ...r, note: "nested" })));
    });
    assert.equal(s.runs.get("r1").note, "nested");
    s.lock("signals", () => s.signals.put({ key: "ready:planner", kind: "ready" }, T0));
    s.lock("decisions", () => s.decisions.put({ id: "d-1", seq: 1, status: "open" }));
    assert.equal(s.decisions.open().length, 1);
  });

  test(`state/${kind}: runtime is the engine store`, (t) => {
    const store = { runtime: () => [] };
    assert.equal(make(t, { store }).runtime, store);
  });
}

// What only the files backend can show: it reads and writes the files today's modules use.
test("state/files: it shares its files and locks with the existing modules", (t) => {
  const dir = tmp(t);
  const s = filesState(dir, { lockTries: 1 });
  s.runs.create(newRun({ issue: 1, role: "planner", run: "R.1" }, T0));
  assert.equal(readRun(dir, "R.1").run, "R.1");
  assert.equal(listRuns(dir).length, 1);
  // The run's mutex is the one transition() takes.
  locked(dir, `runs.${fileKey("R.1")}.lock`, () => assert.throws(() => s.runs.update("R.1", (r) => r), (e) => e.code === "BUSY"), { tries: 1 });
  s.signals.put({ key: "ready:planner", kind: "ready" }, T0);
  assert.deepEqual(pendingSignals(dir).map((x) => x.key), ["ready:planner"]);
  s.events.append({ kind: "run", run: "R.1" }, T0);
  assert.equal(readEvents(dir, { run: "R.1" }).length, 1);
  s.decisions.put({ id: "d-1", seq: 1, status: "open" });
  assert.equal(readDecision(dir, "d-1").status, "open");
  s.doc("works").set({ v: 1, works: [] });
  assert.ok(fs.existsSync(path.join(dir, "works.json")));
  s.bindings.set(7, { v: 1, issue: 7 });
  assert.ok(fs.existsSync(path.join(dir, "implementers", "7.json")));
  s.reviews.set(5, { v: 1, pr: 5 });
  assert.ok(fs.existsSync(path.join(dir, "reviews", "pr-5.json")));
  s.stalls.set({ v: 1, stalls: [] });
  assert.ok(fs.existsSync(path.join(dir, "stalls.json")));
});

test("state/files: each accessor takes the lock file today's modules take", (t) => {
  const dir = tmp(t);
  const s = filesState(dir, { lockTries: 1 });
  const busy = (e) => e.code === "BUSY";
  const held = (lockFile, fn) => locked(dir, lockFile, () => assert.throws(fn, busy), { tries: 1 });
  held("queue.lock", () => s.queue.set({ v: 1, jobs: [] }));
  held("stalls.lock", () => s.stalls.set({ v: 1, stalls: [] }));
  held("merges.lock", () => s.merges.set({ v: 1, prs: {} }));
  held("works.lock", () => s.doc("works").set({ v: 1, works: [] }));
  held("signals.lock", () => s.signals.put({ key: "ready:planner", kind: "ready" }, T0));
  held("decisions.lock", () => s.decisions.put({ id: "d-1", seq: 1, status: "open" }));
  held("implementers.7.lock", () => s.bindings.set(7, { v: 1, issue: 7 }));
  held("drops.lock", () => s.doc("drops").set({ v: 1, drops: [] }));
  assert.equal(fs.existsSync(path.join(dir, "merge-queue.json")), false);
  s.doc("merge-queue").set({ v: 2, prs: [], holds: [] });
  assert.equal(fs.existsSync(path.join(dir, "merge-queue.json")), true, "the files backend keeps the merge queue in merge-queue.json");
  // A caller holding the same name through state.lock is not refused by its own accessor.
  s.lock("queue", () => s.queue.set({ v: 1, jobs: [] }));
});

test("state/files: a decision the existing module opened is the one open() returns, and the old module sees an answer", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  const { decision } = requestDecision(dir, { kind: "ask", key: "k", question: "q?", ref: { issue: 1 }, options: [{ id: "A", effect: "a" }, { id: "B", effect: "b" }] }, T0);
  assert.deepEqual(s.decisions.open().map((d) => d.id), [decision.id]);
  decide(dir, decision.id, "A", { by: "me", now: T0 + 1 });
  assert.deepEqual(s.decisions.open(), []);
  assert.equal(s.decisions.get(decision.id).answer.option, "A");
});

test("state/files: events land in a file per UTC day and nothing rotates", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  for (let i = 0; i < 12; i++) s.events.append({ kind: "run", run: `r${i}`, pad: "x".repeat(40) }, T0 + i * 86_400_000);
  assert.equal(fs.readdirSync(path.join(dir, "events")).length, 12);
  assert.ok(!fs.existsSync(path.join(dir, "events.jsonl")) && !fs.existsSync(path.join(dir, "events.1.jsonl")));
  assert.equal(s.events.since(0).length, 12);
});

const DAY = 86_400_000;
const runAt = (run, state, admitted, extra = {}) => ({ ...newRun({ issue: 7, role: "planner", run }, admitted), state, times: { admitted: new Date(admitted).toISOString(), updated: new Date(admitted).toISOString() }, ...extra });

test("state/files: runs live in a folder by admitted day; an old live run is found through runs/active.json", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  const old = T0 - 30 * DAY;
  s.runs.create(runAt("old-live", "running", old));
  s.runs.create(runAt("old-done", "recorded", old, { routed: { at: "x", next: "none" } }));
  s.runs.create(runAt("today", "recorded", T0, { routed: { at: "x", next: "none" } }));
  assert.ok(fs.existsSync(path.join(dir, "runs", "2026-11-06", "old-live.json")));
  assert.deepEqual(fs.readdirSync(path.join(dir, "runs")).filter((n) => n.endsWith(".json")), ["active.json"]);
  assert.equal(s.runs.get("old-live").state, "running");
  assert.equal(readRun(dir, "old-done").run, "old-done");
  assert.deepEqual(s.runs.list({ since: T0 - DAY }).map((r) => r.run), ["old-live", "today"]);
  assert.deepEqual(s.runs.live().map((r) => r.run), ["old-live"]);
  assert.deepEqual(s.runs.list().map((r) => r.run), ["old-done", "old-live", "today"]);
  assert.deepEqual(memoryState().runs.list({ since: T0 - DAY }), []);
});

test("state/files: a run leaves the index only when terminal and routed, and stays on its day", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  const idx = () => JSON.parse(fs.readFileSync(path.join(dir, "runs", "active.json"), "utf8"));
  s.runs.create(runAt("a", "running", T0 - 5 * DAY));
  assert.deepEqual(idx(), { a: "2026-12-01" });
  s.runs.update("a", (r) => ({ ...r, state: "failed" }));
  assert.deepEqual(idx(), { a: "2026-12-01" });
  s.runs.update("a", (r) => ({ ...r, routed: { at: "x", next: "retry" } }));
  assert.deepEqual(idx(), {});
  assert.equal(s.runs.get("a").state, "failed");
  assert.ok(fs.existsSync(path.join(dir, "runs", "2026-12-01", "a.json")));
});

test("state/files: a run read opens the index and the recent day folders only", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  for (let i = 0; i < 6; i++) s.runs.create(runAt(`d${i}`, "recorded", T0 - i * DAY, { routed: { at: "x", next: "none" } }));
  const opened = [];
  const real = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (f, ...rest) => {
    opened.push(String(f));
    return real(f, ...rest);
  });
  assert.deepEqual(s.runs.list({ since: T0 - DAY }).map((r) => r.run), ["d1", "d0"]);
  const days = new Set(opened.filter((f) => f.includes("/runs/")).map((f) => f.split("/runs/")[1].split("/")[0]));
  assert.deepEqual([...days].sort(), ["2026-12-05", "2026-12-06", "active.json"]);
});

test("state/files: the runs migration moves top-level records into day folders, builds the index and is a no-op again", (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, "runs"));
  const put = (r) => fs.writeFileSync(path.join(dir, "runs", `${fileKey(r.run)}.json`), JSON.stringify(r));
  put(runAt("live", "running", T0 - 9 * DAY));
  put(runAt("done", "recorded", T0 - 9 * DAY, { routed: { at: "x", next: "none" } }));
  put(runAt("new", "queued", T0));
  const s = filesState(dir);
  assert.equal(s.events.migrate(), 3);
  assert.deepEqual(fs.readdirSync(path.join(dir, "runs")).sort(), ["2026-11-27", "2026-12-06", "active.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "runs", "active.json"), "utf8")), { live: "2026-11-27", new: "2026-12-06" });
  assert.deepEqual(s.runs.list().map((r) => r.run), ["done", "live", "new"]);
  assert.equal(s.events.migrate(), 0);
  // A first read of an unmigrated state migrates by itself.
  fs.rmSync(path.join(dir, "runs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "runs"));
  put(runAt("again", "running", T0));
  assert.equal(filesState(dir).runs.get("again").state, "running");
  assert.ok(!fs.existsSync(path.join(dir, "runs", "again.json")));
});

test("state/files: a file that is not a run is set aside, a lost index is rebuilt, and since follows times.updated", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  s.runs.create(runAt("live", "running", T0 - 9 * DAY));
  s.runs.create(runAt("old", "recorded", T0 - 9 * DAY, { routed: { at: "x", next: "none" } }));
  s.runs.update("old", (r) => ({ ...r, times: { ...r.times, updated: new Date(T0).toISOString() } }));
  assert.deepEqual(s.runs.since(T0 - 1000).map((r) => r.run), ["old"]);
  fs.writeFileSync(path.join(dir, "runs", "junk.json"), "{ not json");
  fs.rmSync(path.join(dir, "runs", "active.json"));
  assert.deepEqual(s.runs.live().map((r) => r.run), ["live"]);
  assert.ok(fs.existsSync(path.join(dir, "runs", "_unmigrated", "junk.json")));
  assert.ok(!fs.existsSync(path.join(dir, "runs", "junk.json")));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), "oops");
  assert.deepEqual(s.runs.live().map((r) => r.run), ["live"]);
});

test("state/files: a day file written during the migration is not replaced by the older top-level record", (t) => {
  const dir = tmp(t);
  const day = path.join(dir, "runs", "2026-12-06");
  fs.mkdirSync(day, { recursive: true });
  const newer = runAt("x", "running", T0);
  newer.times.updated = new Date(T0 + 5000).toISOString();
  fs.writeFileSync(path.join(day, "x.json"), JSON.stringify(newer));
  fs.writeFileSync(path.join(dir, "runs", "x.json"), JSON.stringify(runAt("x", "queued", T0)));
  assert.equal(filesState(dir).runs.get("x").state, "running");
  assert.ok(!fs.existsSync(path.join(dir, "runs", "x.json")));
});

test("state/files: an old-layout writer that replaces the flat record during the migration is not lost", (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, "runs"));
  const flat = path.join(dir, "runs", "x.json");
  const rec = (state, ms) => ({ ...runAt("x", state, T0), times: { admitted: new Date(T0).toISOString(), updated: new Date(ms).toISOString() } });
  fs.writeFileSync(flat, JSON.stringify(rec("queued", T0)));
  const real = fs.renameSync;
  let claims = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    // The old writer (atomic temp + rename, the run lock only) lands just before the migration claims the file.
    if (from === flat && claims++ === 0) fs.writeFileSync(flat, JSON.stringify(rec("running", T0 + 1000)));
    return real(from, to);
  });
  const s = filesState(dir);
  assert.equal(s.runs.get("x").state, "running");
  // A write after the claim makes a new flat file; the next read migrates it and the newer record wins.
  fs.writeFileSync(flat, JSON.stringify(rec("recorded", T0 + 2000)));
  assert.equal(s.runs.get("x").state, "recorded");
  assert.ok(!fs.existsSync(flat));
  assert.deepEqual(s.runs.list().map((r) => r.state), ["recorded"]);
});

test("state/memory: events do not rotate", () => {
  const s = memoryState();
  for (let i = 0; i < 12; i++) s.events.append({ kind: "run", run: `r${i}`, pad: "x".repeat(40) }, T0 + i * 1000);
  assert.equal(s.events.since(0).length, 12);
});

test("state: version and repo-base documents keep the old files, readable by the old readers", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  s.doc("version").set({ v: 3, at: "x", changes: [] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).v, 3);
  const sha = "a".repeat(40);
  s.doc("repo-base").set({ branch: "main", sha, at: "2026-12-06T10:00:00Z" });
  assert.deepEqual(readRepoBase(dir), { branch: "main", sha });
  writeRepoBase(dir, { branch: "dev", sha });
  assert.equal(s.doc("repo-base").get().branch, "dev");
  const m = memoryState();
  m.doc("version").set({ v: 3 });
  assert.equal(m.doc("version").get().v, 3);
});

test("state: place gives the checkout and agent-project directories; the memory backend needs a root", (t) => {
  const dir = tmp(t);
  const s = filesState(dir);
  assert.equal(s.place("checkouts"), path.join(dir, "checkouts"));
  assert.equal(s.place("projects/agents"), path.join(dir, "projects", "agents"));
  assert.throws(() => s.place("runs"), /no state place/);
  assert.throws(() => memoryState().place("checkouts"), /pass \{ root \}/);
  assert.equal(memoryState({ root: "/r" }).place("checkouts"), "/r/checkouts");
});

test("state: stateOf takes a directory or a state; engineState prefers the engine's own", (t) => {
  const dir = tmp(t);
  const s = memoryState();
  assert.equal(stateOf(s), s);
  assert.equal(engineState({ state: s, dir }), s);
  stateOf(dir).doc("works").set({ v: 1, works: [] });
  assert.ok(fs.existsSync(path.join(dir, "works.json")));
});

test("state: engine.state is on the object cliEngine returns", (t) => {
  const dir = tmp(t);
  const engine = cliEngine({ root: dir, config: {} }, null, dir, { refresh: false });
  assert.equal(typeof engine.state.runs.get, "function");
  engine.state.runs.create(newRun({ issue: 1, role: "planner", run: "e1" }, T0));
  assert.equal(readRun(dir, "e1").run, "e1");
});

// The lease, queue, health, snapshot and quota rejections through the interface, on both backends.
for (const [kind, make] of Object.entries(backends)) {
  test(`state/${kind}: the tick lease is exclusive, a dead or expired holder is taken over, release removes only its own token`, (t) => {
    const s = make(t);
    const held = acquireLease(s, { now: T0, host: "h1", pid: 111, alive: () => true });
    assert.equal(held.ok, true);
    assert.equal(acquireLease(s, { now: T0, host: "h1", pid: 222, alive: () => true }).ok, false);
    releaseLease(s, { token: "someone else" });
    assert.equal(acquireLease(s, { now: T0, host: "h2", pid: 1, alive: () => true }).ok, false, "a foreign token releases nothing");
    assert.equal(acquireLease(s, { now: T0, host: "h1", pid: 222, alive: () => false }).ok, true, "a dead holder");
    const own = acquireLease(s, { now: T0 + LEASE_MS + 1, host: "h3", pid: 1, alive: () => true });
    assert.equal(own.ok, true, "an expired lease");
    const mine = acquireLease(s, { now: T0 + LEASE_MS + 2, host: "h3", pid: 9, alive: () => true });
    assert.equal(mine.ok, false, "a live holder");
    assert.equal(acquireLease(s, { now: T0 + LEASE_MS + 2, host: "h3", pid: 1, alive: () => true }).ok, false, "same host and pid cannot overlap");
    releaseLease(s, own.lease);
    assert.equal(s.doc("engine.lease").get(), null);
  });

  test(`state/${kind}: the queue, its refusal text, the health record and the snapshot`, (t) => {
    const s = make(t);
    assert.deepEqual(readQueue(s), []);
    enqueueJobs(s, [{ role: "verifier", issue: 1, pr: 30 }], T0);
    assert.equal(readQueue(s).length, 1);
    assert.equal(queuedRefusal(s, { role: "verifier", pr: 30 }), null);
    editQueue(s, (q) => q.map((e) => ({ ...e, reasons: ["busy"], selfClearing: true })));
    assert.deepEqual(queuedRefusal(s, { role: "verifier", pr: 30 }), { reasons: ["busy"], selfClearing: true });
    assert.equal(verifierRefusalText(s, 30), "verifier not started: busy; resumes by itself");
    assert.equal(readHealth(s), null);
    s.health.set({ v: 1, host: "h" });
    assert.equal(readHealth(s).host, "h");
    assert.equal(readSnapshot(s), null);
    writeSnapshot(s, { v: SNAPSHOT_VERSION, at: new Date(T0).toISOString(), issues: [], prs: [] });
    assert.deepEqual(readSnapshot(s).issues, []);
    writeSnapshot(s, { v: 0, issues: [], prs: [] });
    assert.equal(readSnapshot(s), null, "another version is not read");
  });

  test(`state/${kind}: quota rejections keep the later retry and clear`, (t) => {
    const s = make(t);
    recordQuotaRejection(s, { pool: "claude", retryAt: T0 + 1000 }, T0);
    recordQuotaRejection(s, { pool: "claude", retryAt: T0 + 500 }, T0);
    assert.equal(s.doc("quota-rejections").get().claude.retryAt, T0 + 1000);
    assert.equal(s.doc("quota-rejections").get().claude.failures, 1);
    // A repeat rejection at a later timestamp advances observedAt and failures while keeping the later retryAt.
    recordQuotaRejection(s, { pool: "claude", retryAt: T0 + 800 }, T0 + 200);
    assert.equal(s.doc("quota-rejections").get().claude.retryAt, T0 + 1000);
    assert.equal(s.doc("quota-rejections").get().claude.observedAt, new Date(T0 + 200).toISOString());
    assert.equal(s.doc("quota-rejections").get().claude.failures, 2);
    assert.equal(clearQuotaRejection(s, "codex", T0 + 300), false);
    assert.equal(clearQuotaRejection(s, "claude", T0 + 300), true);
    assert.deepEqual(s.doc("quota-rejections").get(), {});
    assert.deepEqual(s.events.read({}).map((e) => e.kind), ["quota.rejected", "quota.rejected", "quota.cleared"]);
  });
}

test("state/files: the lease, queue and quota rejections keep today's file and lock names; two state objects on one directory exclude each other", (t) => {
  const dir = tmp(t);
  const a = filesState(dir, { lockTries: 1 });
  const b = filesState(dir, { lockTries: 1 });
  assert.equal(acquireLease(a, { now: T0, host: "h1", pid: 111, alive: () => true }).ok, true);
  assert.equal(acquireLease(b, { now: T0, host: "h1", pid: 222, alive: () => true }).ok, false);
  assert.ok(fs.existsSync(path.join(dir, "engine.lease")));
  const busy = (e) => e.code === "BUSY";
  locked(dir, "engine.lease.lock", () => assert.throws(() => acquireLease(b, { now: T0, host: "h1", pid: 222 }), busy), { tries: 1 });
  locked(dir, "queue.lock", () => assert.throws(() => enqueueJobs(b, [{ role: "verifier", issue: 1, pr: 30 }], T0), busy), { tries: 1 });
  locked(dir, "quota-rejections.lock", () => assert.throws(() => recordQuotaRejection(b, { pool: "p", retryAt: T0 }, T0), busy), { tries: 1 });
  enqueueJobs(a, [{ role: "verifier", issue: 1, pr: 30 }], T0);
  assert.equal(readQueue(dir).length, 1, "a directory reads what the state wrote");
});

// The per-tick run cache (runs.withCache): a state over counting primitives, so the test sees every read of the run space.
function countingState() {
  const runs = new Map();
  const reads = { all: 0, get: 0 };
  const prims = {
    get: (space, key) => { reads.get += 1; return structuredClone(runs.get(String(key))) ?? null; },
    put: (space, key, value) => void runs.set(String(key), structuredClone(value)),
    del: (space, key) => void runs.delete(String(key)),
    all: () => { reads.all += 1; return [...runs.values()].map((r) => structuredClone(r)); },
    named: (name, fn) => fn(),
  };
  return { state: buildState(prims), reads, backend: runs };
}
const seedRuns = (s) => {
  s.runs.create(newRun({ issue: 1, role: "planner", run: "r1" }, T0));
  s.runs.create(newRun({ issue: 2, role: "verifier", pr: 7, run: "r2" }, T0));
};

test("state/withCache: list, live and since read the run space once; a read after the scope reads it again (AC-1, AC-5)", async () => {
  const { state: s, reads } = countingState();
  seedRuns(s);
  const out = await s.runs.withCache(async () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(s.runs.list().length, 2);
      assert.equal(s.runs.list({ issue: 2 })[0].run, "r2");
      assert.equal(s.runs.list({ since: T0 }).length, 2);
      assert.equal(s.runs.live().length, 2);
      assert.equal(s.runs.since(T0).length, 2);
    }
    return "done";
  });
  assert.equal(out, "done");
  assert.equal(reads.all, 1);
  s.runs.list();
  assert.equal(reads.all, 2);
});

test("state/withCache: the cache goes when the scope throws, and a nested scope joins the outer one (AC-5)", async () => {
  const { state: s, reads } = countingState();
  seedRuns(s);
  await assert.rejects(s.runs.withCache(async () => { s.runs.list(); throw new Error("boom"); }), /boom/);
  assert.throws(() => s.runs.withCache(() => { s.runs.list(); throw new Error("sync boom"); }), /sync boom/);
  assert.equal(reads.all, 2);
  reads.all = 0;
  s.runs.withCache(() => {
    s.runs.list();
    s.runs.withCache(() => s.runs.list());
    s.runs.list();
  });
  assert.equal(reads.all, 1);
  s.runs.list();
  assert.equal(reads.all, 2);
});

test("state/withCache: a run written in the scope is what a later read in the scope returns (AC-3)", () => {
  const { state: s, reads } = countingState();
  seedRuns(s);
  s.runs.withCache(() => {
    assert.equal(s.runs.list().length, 2);
    s.runs.create(newRun({ issue: 3, role: "planner", run: "r3" }, T0));
    s.runs.update("r1", (r) => ({ ...r, note: "changed" }));
    const listed = s.runs.list();
    assert.deepEqual(listed.map((r) => r.run), ["r1", "r2", "r3"]);
    assert.equal(listed.find((r) => r.run === "r1").note, "changed");
    assert.deepEqual(s.runs.get("r1"), listed.find((r) => r.run === "r1"));
    // A caller cannot change the cache through a returned record.
    listed[0].note = "mutated";
    assert.equal(s.runs.list()[0].note, "changed");
  });
  assert.equal(reads.all, 1);
});

test("state/withCache: update reads the current record from the backend under the run lock, not the cache (AC-4)", () => {
  const { state: s, backend } = countingState();
  seedRuns(s);
  s.runs.withCache(() => {
    assert.equal(s.runs.list({ issue: 1 })[0].note, null);
    // Another process writes the record behind the cache.
    backend.set("r1", { ...backend.get("r1"), note: "from elsewhere" });
    let seen = null;
    s.runs.update("r1", (r) => { seen = r.note; return { ...r, state: "starting" }; });
    assert.equal(seen, "from elsewhere");
    const now = s.runs.list({ issue: 1 })[0];
    assert.equal(now.note, "from elsewhere");
    assert.equal(now.state, "starting");
  });
});

test("state/withCache: an update that throws or writes nothing still refreshes the cache entry from the backend", () => {
  const { state: s, backend } = countingState();
  seedRuns(s);
  s.runs.withCache(() => {
    assert.equal(s.runs.list({ issue: 1 })[0].state, "queued");
    backend.set("r1", { ...backend.get("r1"), state: "cancelled" }); // another process cancels it
    assert.throws(() => s.runs.update("r1", () => { throw new Error("BAD_TRANSITION"); }), /BAD_TRANSITION/);
    assert.equal(s.runs.list({ issue: 1 })[0].state, "cancelled");
    backend.set("r2", { ...backend.get("r2"), note: "n" });
    s.runs.update("r2", () => null);
    assert.equal(s.runs.list({ issue: 2 })[0].note, "n");
    backend.delete("r2");
    assert.throws(() => s.runs.update("r2", () => null), /no run r2/);
    assert.equal(s.runs.list({ issue: 2 }).length, 0);
  });
});

test("state/withCache: a prune inside the scope drops the cache, so a removed run is not listed", () => {
  const now = Date.now();
  const { state: s } = countingState();
  s.runs.create({ ...newRun({ issue: 1, role: "planner", run: "old" }, now), state: "recorded", routed: { at: "x" } });
  s.runs.withCache(() => {
    assert.equal(s.runs.list().length, 1);
    const removed = s.prune({ keepDays: 1, at: now + 10 * 86400000 });
    assert.equal(removed.deadLetters, 0, "a backend without line logs removes no dead letters");
    assert.equal(s.runs.list().length, 0);
  });
});

test("cliEngine: the engine's state is the object stateOf(dir) returns (AC-6)", (t) => {
  const dir = tmp(t);
  const engine = cliEngine({ root: dir }, null, dir, { refresh: false });
  assert.equal(stateOf(engine.dir), engine.state);
  assert.equal(engineState(engine), stateOf(engine.dir));
});

// The per-tick decisions cache:decisions.all() and open() read decisions/ once inside a runs.withCache scope.
function decisionState() {
  const docs = new Map();
  const reads = { all: 0 };
  const prims = {
    get: (space, key) => structuredClone(docs.get(`${space}/${key}`)) ?? null,
    put: (space, key, value) => void docs.set(`${space}/${key}`, structuredClone(value)),
    del: (space, key) => void docs.delete(`${space}/${key}`),
    all: (space) => {
      if (space === "decisions") reads.all += 1;
      return [...docs].filter(([k]) => k.startsWith(`${space}/`)).map(([, v]) => structuredClone(v));
    },
    named: (name, fn) => fn(),
  };
  return { state: buildState(prims), reads, docs };
}
const card = (id, seq, status = "open") => ({ id, seq, status, at: "2026-12-01T00:00:00.000Z" });

test("state/decisions cache: all and open read decisions once per scope; put and update keep the cache in step (AC-4)", () => {
  const { state: s, reads, docs } = decisionState();
  s.decisions.put(card("d-1", 1));
  s.runs.withCache(() => {
    for (let i = 0; i < 4; i += 1) {
      assert.equal(s.decisions.all().length, 1);
      assert.equal(s.decisions.open().length, 1);
    }
    s.decisions.put(card("d-2", 2));
    assert.deepEqual(s.decisions.open().map((d) => d.id), ["d-1", "d-2"]);
    s.decisions.update("d-1", (d) => ({ ...d, status: "answered" }));
    assert.deepEqual(s.decisions.open().map((d) => d.id), ["d-2"]);
    docs.set("decisions/d-3", card("d-3", 3)); // another process: seen at the next scope
    assert.equal(s.decisions.all().length, 2);
    assert.equal(s.decisions.update("d-3", (d) => ({ ...d, status: "answered" })).status, "answered", "update reads the backend");
  });
  assert.equal(reads.all, 1);
  assert.equal(s.decisions.all().length, 3, "outside a scope every call reads the files");
  assert.equal(reads.all, 2);
});

test("state/decisions cache: a prune clears the cache (AC-4)", () => {
  const { state: s } = decisionState();
  s.decisions.put({ ...card("d-1", 1, "dismissed"), closedAt: "2026-11-01T00:00:00.000Z" });
  s.runs.withCache(() => {
    assert.equal(s.decisions.all().length, 1);
    s.prune({ keepDays: 1, at: Date.parse("2026-12-20T00:00:00Z") });
    assert.equal(s.decisions.all().length, 0);
  });
});

test("state/decisions cache: a read under the decisions lock sees a card another process wrote (AC-4)", () => {
  const { state: s, docs } = decisionState();
  s.decisions.put(card("d-1", 1));
  s.runs.withCache(() => {
    assert.equal(s.decisions.open().length, 1);
    docs.set("decisions/d-1", card("d-1", 1, "answered")); // another process answers the card
    assert.equal(s.decisions.open().length, 1, "outside the lock the cache serves the tick");
    s.lock("decisions", () => assert.equal(s.decisions.open().length, 0, "under the lock the files decide"));
    assert.equal(s.decisions.open().length, 0, "the lock read refreshed the cache");
  });
});
