import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as overseer from "../workflow/lib/overseer.mjs";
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
  // No backend handle: it cannot be running (pid-less verifiers, #162).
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

test("runs: the registry belongs to the repository; an overseer claim moves none of it", (t) => {
  const dir = tmp(t);
  runs.createRun(dir, runs.newRun({ issue: 3, role: "planner", run: "p1" }, T0), T0);
  const before = fs.readdirSync(dir).filter((f) => f !== overseer.LOCK).sort();
  const first = overseer.claimOverseer(dir, { now: T0, paseoAgentId: "agent-a" });
  assert.ok(first.ok);
  assert.equal(overseer.claimOverseer(dir, { now: T0 + 1000 }).ok, false, "a second overseer is refused while the first is online");
  // The same Paseo session starting again (a context reset) resumes its claim, id kept.
  const again = overseer.claimOverseer(dir, { now: T0 + 1200, paseoAgentId: "agent-a" });
  assert.deepEqual([again.ok, again.resumed, again.lock.id], [true, true, first.lock.id]);
  assert.equal(overseer.claimOverseer(dir, { now: T0 + 1300, paseoAgentId: "agent-b" }).ok, false, "another session is refused");
  // The engine's own overseer agent stays recorded across a take-over and a release.
  overseer.editOverseer(dir, (cur) => ({ ...cur, agent: { kind: "memory", agentId: "eng-1" } }), T0 + 1500);
  const take = overseer.claimOverseer(dir, { force: true, now: T0 + 2000 });
  assert.ok(take.ok && take.other.id === first.lock.id);
  assert.equal(take.lock.paseoAgentId, undefined);
  assert.deepEqual(take.lock.agent, { kind: "memory", agentId: "eng-1" });
  assert.equal(overseer.releaseOverseer(dir, first.lock.id), `the claim belongs to overseer ${take.lock.id}, not ${first.lock.id}`);
  assert.equal(overseer.releaseOverseer(dir, take.lock.id), null);
  assert.deepEqual(overseer.readOverseer(dir), { agent: { kind: "memory", agentId: "eng-1" } });
  // Only overseer.json changed: runs, events and every other file are where they were.
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f !== overseer.LOCK && !f.startsWith(".")).sort(), before);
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
