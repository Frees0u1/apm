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
  for (const f of ENGINE_FILES) assert.ok(!overseer.OWN_RECORDS.includes(f), f);
  runs.createRun(dir, runs.newRun({ issue: 3, role: "planner", run: "p1" }, T0), T0);
  const first = overseer.claimOverseer(dir, { now: T0 });
  assert.ok(first.ok);
  const take = overseer.claimOverseer(dir, { force: true, now: T0 + 1000 });
  assert.ok(take.ok);
  assert.equal(runs.readRun(dir, "p1").state, "queued");
  assert.ok(fs.existsSync(path.join(dir, "events.jsonl")));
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
