import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as supervisor from "../workflow/lib/supervisor-session.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { ENGINE_FILES, fileKey, readEvents, unfileKey } from "../workflow/lib/engine/store.mjs";

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-runs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const T0 = Date.parse("2026-12-06T10:00:00Z");

test("runs: a run walks the state machine, every change is an event, and bad moves are refused", (t) => {
  const dir = tmp(t);
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", provider: "claude", run: "r1" }, T0), T0);
  assert.equal(r.state, "queued");
  assert.equal(r.phase, "verify");
  assert.throws(() => runs.createRun(dir, runs.newRun({ issue: 12, role: "verifier", run: "r1" }, T0)), /already exists/);
  assert.throws(() => runs.transition(dir, "r1", "running", {}, T0), /queued -> running is not allowed/);
  runs.transition(dir, "r1", "starting", {}, T0 + 1);
  // No backend handle: it cannot be running (pid-less verifiers).
  assert.throws(() => runs.transition(dir, "r1", "running", {}, T0 + 2), /no backend handle/);
  runs.transition(dir, "r1", "running", { backend: { kind: "paseo", agentId: "8b68bc6f-aaaa" } }, T0 + 2);
  runs.transition(dir, "r1", "waiting", {}, T0 + 3);
  runs.transition(dir, "r1", "running", {}, T0 + 4);
  runs.transition(dir, "r1", "ended", {}, T0 + 5);
  const result = { v: 1, role: "verifier", issue: null, pr: 30, status: "pass", next: "maintainer", needs: null, summary: "ok", head: "a".repeat(40) };
  runs.transition(dir, "r1", "reported", { result }, T0 + 6);
  runs.transition(dir, "r1", "published", {}, T0 + 7);
  const done = runs.transition(dir, "r1", "recorded", {}, T0 + 8);
  assert.equal(done.state, "recorded");
  assert.ok(runs.isTerminal(done));
  assert.equal(done.times.started, new Date(T0 + 2).toISOString());
  assert.equal(done.times.ended, new Date(T0 + 5).toISOString());
  assert.throws(() => runs.transition(dir, "r1", "running", {}, T0 + 9), /recorded -> running/);
  const evs = readEvents(dir, { run: "r1" });
  assert.deepEqual(evs.map((e) => e.to), ["queued", "starting", "running", "waiting", "running", "ended", "reported", "published", "recorded"]);
  assert.throws(() => runs.transition(dir, "nope", "ended"), /no run nope/);
  assert.throws(() => runs.newRun({ role: "wizard" }), /role is one of/);
});

test("runs: several runs of one role coexist; latestRun goes by attempt; lost and no_report are terminal", (t) => {
  const dir = tmp(t);
  runs.createRun(dir, runs.newRun({ issue: 7, role: "implementer", run: "a1", attempt: 1 }, T0), T0);
  runs.createRun(dir, runs.newRun({ issue: 7, role: "implementer", run: "a2", attempt: 2 }, T0 + 10), T0 + 10);
  runs.createRun(dir, runs.newRun({ issue: 8, role: "implementer", run: "b1" }, T0 + 20), T0 + 20);
  assert.equal(runs.listRuns(dir, { issue: 7 }).length, 2);
  assert.equal(runs.latestRun(dir, { role: "implementer", issue: 7 }).run, "a2");
  for (const id of ["a1", "a2"]) {
    runs.transition(dir, id, "starting", {}, T0 + 30);
    runs.transition(dir, id, "running", { backend: { kind: "memory", agentId: "m1" } }, T0 + 31);
  }
  runs.transition(dir, "a1", "lost", { note: "backend gone" }, T0 + 40);
  runs.transition(dir, "a2", "ended", {}, T0 + 41);
  runs.transition(dir, "a2", "no_report", {}, T0 + 42);
  assert.ok(runs.isTerminal(runs.readRun(dir, "a1")) && runs.isTerminal(runs.readRun(dir, "a2")));
  assert.deepEqual(runs.activeByRole(runs.listRuns(dir)), { implementer: 1 });
  assert.deepEqual(runs.listRuns(dir, { active: true }).map((r) => r.run), ["b1"]);
});

test("runs: the registry belongs to the repository; an supervisor claim moves none of it", (t) => {
  const dir = tmp(t);
  runs.createRun(dir, runs.newRun({ issue: 3, role: "planner", run: "p1" }, T0), T0);
  const before = fs.readdirSync(dir).filter((f) => f !== supervisor.LOCK).sort();
  const first = supervisor.claimSession(dir, { now: T0, paseoAgentId: "agent-a" });
  assert.ok(first.ok);
  assert.equal(supervisor.claimSession(dir, { now: T0 + 1000 }).ok, false, "a second supervisor is refused while the first is online");
  // The same Paseo session starting again (a context reset) resumes its claim, id kept.
  const again = supervisor.claimSession(dir, { now: T0 + 1200, paseoAgentId: "agent-a" });
  assert.deepEqual([again.ok, again.resumed, again.lock.id], [true, true, first.lock.id]);
  assert.equal(supervisor.claimSession(dir, { now: T0 + 1300, paseoAgentId: "agent-b" }).ok, false, "another session is refused");
  // The engine's own supervisor agent stays recorded across a take-over and a release.
  supervisor.editSession(dir, (cur) => ({ ...cur, agent: { kind: "memory", agentId: "eng-1" } }), T0 + 1500);
  const take = supervisor.claimSession(dir, { force: true, now: T0 + 2000 });
  assert.ok(take.ok && take.other.id === first.lock.id);
  assert.equal(take.lock.paseoAgentId, undefined);
  assert.deepEqual(take.lock.agent, { kind: "memory", agentId: "eng-1" });
  assert.equal(supervisor.releaseSession(dir, first.lock.id), `the claim belongs to supervisor ${take.lock.id}, not ${first.lock.id}`);
  assert.equal(supervisor.releaseSession(dir, take.lock.id), null);
  assert.deepEqual(supervisor.readSession(dir), { agent: { kind: "memory", agentId: "eng-1" } });
  // Only supervisor-session.json changed: runs, events and every other file are where they were.
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== supervisor.LOCK && !f.startsWith(".")).sort(), before);
  assert.equal(runs.readRun(dir, "p1").state, "queued");
  for (const f of ENGINE_FILES) assert.ok(!fs.existsSync(path.join(dir, "previous", f)), f);
});

test("runs: a handle names an agent; a pid alone is not one", () => {
  assert.equal(runs.hasHandle({ kind: "paseo", agentId: "a1" }), true);
  assert.equal(runs.hasHandle({ kind: "process", pid: 42 }), false);
  assert.equal(runs.hasHandle(null), false);
});

test("store: file keys differ by case on a case-insensitive file system and decode back", () => {
  assert.notEqual(fileKey("ready:A").toLowerCase(), fileKey("ready:a").toLowerCase());
  for (const k of ["ready:A", "run:abc.1:lost", "#12 PR"]) assert.equal(unfileKey(fileKey(k)), k);
});

test("capacity counts the active queue only: waiting and suspended runs take no slot (#298)", async () => {
  const { activeByRole } = await import("../workflow/lib/engine/runs.mjs");
  const runs = ["queued", "starting", "running", "waiting", "suspended", "recorded"].map((state, i) => ({ run: `r${i}`, role: "implementer", state }));
  assert.deepEqual(activeByRole(runs), { implementer: 3 });
});

test("capacity reserves a slot for live permission-waiting runs and clears waitReason on exit (#700)", (t) => {
  const dir = tmp(t);
  const handle = { kind: "memory", agentId: "a1" };
  // Explicit waitReason: "permission" with a live handle reserves a slot.
  assert.deepEqual(runs.activeByRole([
    { run: "r1", role: "implementer", state: "waiting", waitReason: "permission", backend: handle },
  ]), { implementer: 1 });
  // Legacy persisted waiting runs with a live handle and pending permission evidence also reserve a slot.
  assert.deepEqual(runs.activeByRole([
    { run: "r-perm", role: "implementer", state: "waiting", backend: handle, permissions: { p1: "pending" } },
    { run: "r-ask", role: "implementer", state: "waiting", backend: handle, asks: { p2: { subject: "curl" } } },
    { run: "r-note", role: "implementer", state: "waiting", backend: handle, note: "permission: curl" },
  ]), { implementer: 3 });
  // Non-permission waiting runs, missing handles, and suspended quota runs take 0 slots.
  assert.deepEqual(runs.activeByRole([
    { run: "r-other", role: "implementer", state: "waiting", waitReason: "question", backend: handle, permissions: { p1: "pending" } },
    { run: "r-plain", role: "implementer", state: "waiting", backend: handle },
    { run: "r-nohandle", role: "implementer", state: "waiting", waitReason: "permission", backend: null },
    { run: "r-susp", role: "implementer", state: "suspended", backend: handle },
  ]), {});
  // transition() clears waitReason when leaving waiting.
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", role: "implementer", issue: 700, run: "r-tr" }, T0), T0);
  runs.transition(dir, r.run, "starting", {}, T0 + 1);
  runs.transition(dir, r.run, "running", { backend: handle }, T0 + 2);
  const w = runs.transition(dir, r.run, "waiting", { waitReason: "permission", note: "permission: npm view" }, T0 + 3);
  assert.equal(w.waitReason, "permission");
  const resumed = runs.transition(dir, r.run, "running", {}, T0 + 4);
  assert.equal(resumed.waitReason, undefined);
  runs.transition(dir, r.run, "waiting", { waitReason: "permission" }, T0 + 5);
  const cancelled = runs.transition(dir, r.run, "cancelled", {}, T0 + 6);
  assert.equal(cancelled.waitReason, undefined);
});

test("listIndexedRuns returns live, suspended, unrouted attention, and waiting runs without opening unindexed day folders or archives (#2448)", (t) => {
  const dir = tmp(t);
  const OLD = Date.parse("2026-11-01T10:00:00Z");
  const UNINDEXED = Date.parse("2026-10-20T10:00:00Z");
  const handle = { kind: "memory", agentId: "a1" };

  // Live running run.
  runs.createRun(dir, runs.newRun({ issue: 1, role: "implementer", run: "r-live" }, T0), T0);
  runs.transition(dir, "r-live", "starting", {}, T0 + 1);
  runs.transition(dir, "r-live", "running", { backend: handle }, T0 + 2);

  // Suspended run from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 2, role: "implementer", run: "r-susp" }, OLD), OLD);
  runs.transition(dir, "r-susp", "starting", {}, OLD + 1);
  runs.transition(dir, "r-susp", "suspended", {}, OLD + 2);

  // Waiting-state run from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 3, role: "implementer", run: "r-wait-state" }, OLD), OLD);
  runs.transition(dir, "r-wait-state", "starting", {}, OLD + 1);
  runs.transition(dir, "r-wait-state", "waiting", { backend: handle }, OLD + 2);

  // Unrouted terminal attention runs from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 4, role: "implementer", run: "r-lost" }, OLD), OLD);
  runs.transition(dir, "r-lost", "starting", {}, OLD + 1);
  runs.transition(dir, "r-lost", "lost", {}, OLD + 2);

  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", run: "r-no-report" }, OLD), OLD);
  runs.transition(dir, "r-no-report", "starting", {}, OLD + 1);
  runs.transition(dir, "r-no-report", "ended", {}, OLD + 2);
  runs.transition(dir, "r-no-report", "no_report", {}, OLD + 3);

  runs.createRun(dir, runs.newRun({ issue: 6, role: "implementer", run: "r-failed" }, OLD), OLD);
  runs.transition(dir, "r-failed", "starting", {}, OLD + 1);
  runs.transition(dir, "r-failed", "failed", {}, OLD + 2);

  // Routed terminal run with an active subscription wait from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 7, role: "planner", run: "r-sub-wait" }, OLD), OLD);
  runs.transition(dir, "r-sub-wait", "starting", {}, OLD + 1);
  runs.transition(dir, "r-sub-wait", "ended", {}, OLD + 2);
  runs.transition(dir, "r-sub-wait", "reported", {}, OLD + 3);
  runs.transition(dir, "r-sub-wait", "recorded", { routed: true, wait: { signal: "main-green", target: null, since: new Date(OLD + 3).toISOString(), by: "planner", why: "red" } }, OLD + 4);

  // Unindexed routed terminal run in an older day folder.
  runs.createRun(dir, runs.newRun({ issue: 8, role: "implementer", run: "r-done" }, UNINDEXED), UNINDEXED);
  runs.transition(dir, "r-done", "starting", {}, UNINDEXED + 1);
  runs.transition(dir, "r-done", "ended", {}, UNINDEXED + 2);
  runs.transition(dir, "r-done", "reported", {}, UNINDEXED + 3);
  runs.transition(dir, "r-done", "recorded", { routed: true }, UNINDEXED + 4);

  // Archived historical run.
  const archiveDir = path.join(dir, "runs", "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "2026-10-01.json"), JSON.stringify({
    v: 1,
    day: "2026-10-01",
    runs: { "r-arch": { ...runs.newRun({ issue: 9, role: "implementer", run: "r-arch" }, Date.parse("2026-10-01T10:00:00Z")), state: "recorded", routed: true } },
  }));

  const touched = [];
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    touched.push(String(p));
    return origRead.call(fs, p, ...rest);
  });
  t.mock.method(fs, "readdirSync", (p, ...rest) => {
    touched.push(String(p));
    return origReaddir.call(fs, p, ...rest);
  });

  const got = runs.listIndexedRuns(dir);
  assert.deepEqual(got.map((r) => r.run).sort(), ["r-failed", "r-live", "r-lost", "r-no-report", "r-sub-wait", "r-susp", "r-wait-state"]);
  assert.equal(touched.some((p) => p.includes("2026-10-20") || p.includes(`${path.sep}archive`)), false, `unexpected reads: ${touched.join(", ")}`);
});
