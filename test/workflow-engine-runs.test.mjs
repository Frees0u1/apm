import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseLedgerLine } from "../workflow/lib/ledger.mjs";
import * as overseer from "../workflow/lib/overseer.mjs";
import { renderLedger, syncLedgerView } from "../workflow/lib/engine/ledgerview.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { recordReport } from "../workflow/lib/engine/cli.mjs";
import { ENGINE_FILES, fileKey, readEvents, unfileKey } from "../workflow/lib/engine/store.mjs";
import { missEntry, recordLine } from "../workflow/lib/report.mjs";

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
    runs.transition(dir, id, "running", { backend: { kind: "process", pid: 4242 } }, T0 + 31);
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

test("ledger view: agents.md shows each key's newest run, keeps a newer hand-written line, and is idempotent", (t) => {
  const dir = tmp(t);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", provider: "claude", run: "i1" }, T0), T0);
  runs.transition(dir, "i1", "starting", {}, T0 + 1);
  runs.transition(dir, "i1", "running", { backend: { kind: "process", pid: 999 } }, T0 + 2);
  runs.createRun(dir, runs.newRun({ issue: 6, pr: 40, role: "verifier", provider: "codex", run: "v1" }, T0), T0);
  runs.transition(dir, "v1", "starting", {}, T0 + 1);
  runs.transition(dir, "v1", "running", { backend: { kind: "paseo", agentId: "abcdef1234" } }, T0 + 2);
  runs.transition(dir, "v1", "lost", {}, T0 + 3);
  // A line from `report parse --record` after the run: it wins.
  const newer = `#9 lander done -> none · since 2026-12-06T11:00:00.000Z · id:x\n`;
  runs.createRun(dir, runs.newRun({ issue: 9, pr: 50, role: "lander", run: "l1" }, T0), T0);
  fs.writeFileSync(path.join(dir, "agents.md"), newer);
  const changed = syncLedgerView(dir);
  assert.deepEqual(changed.sort(), ["#5 implementer", "#6 verifier"]);
  const text = fs.readFileSync(path.join(dir, "agents.md"), "utf8");
  const lines = text.trim().split("\n").map(parseLedgerLine);
  const impl = lines.find((l) => l.ref === "#5");
  assert.equal(impl.status, "running");
  assert.equal(impl.run, "i1");
  assert.equal(impl.pid, 999);
  assert.equal(impl.since, new Date(T0 + 2).toISOString());
  const ver = lines.find((l) => l.ref === "#6");
  assert.equal(ver.status, "lost");
  assert.equal(ver.next, "retry");
  assert.equal(ver.id, "abcdef12");
  assert.match(text, /#9 lander done -> none/);
  assert.deepEqual(renderLedger(text, runs.listRuns(dir)).changed, []);
});

test("ledger view: a same-run invalid or stuck line from report parse --record is never reverted", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-view-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  runs.createRun(dir, runs.newRun({ repo: "o/r", issue: 5, role: "implementer", run: "abc123" }, t0), t0);
  runs.transition(dir, "abc123", "starting", {}, t0);
  runs.transition(dir, "abc123", "running", { backend: { kind: "process", pid: 999999 } }, t0);
  const start = recordLine("", { ref: "#5", role: "implementer", status: "running", next: "report", id: "x", provider: "claude", run: "abc123", pid: 999999 }, new Date(t0).toISOString());
  // report parse --record wrote the miss; the registry has not followed (an older apm-flow, or it failed).
  const invalid = recordLine(start, missEntry("running", "#5", "implementer", "x", "claude", "abc123"), new Date(t0 + 60_000).toISOString());
  runs.transition(dir, "abc123", "ended", {}, t0 + 30_000);
  assert.match(renderLedger(invalid, runs.listRuns(dir)).text, /#5 implementer invalid -> resend · since 2026-12-01T00:01:00/);
  // Even when the run changed after the line (the reviewer's repro: reconcile ended it later), the miss stands.
  runs.updateRun(dir, "abc123", { note: "later" }, t0 + 90_000);
  assert.match(renderLedger(invalid, runs.listRuns(dir)).text, /#5 implementer invalid -> resend · since 2026-12-01T00:01:00/);
  // The registry followed: the miss is the run's own, and the view shows it (invalid, then stuck), never running.
  assert.equal(recordReport(dir, "abc123", null, t0 + 61_000, { miss: "invalid" }), "ended");
  assert.equal(runs.readRun(dir, "abc123").delivery.misses, 1);
  let view = renderLedger(invalid, runs.listRuns(dir)).text;
  assert.match(view, /#5 implementer invalid -> resend .* run:abc123/);
  assert.doesNotMatch(view, /running -> report/);
  const stuck = recordLine(view, missEntry("invalid", "#5", "implementer", "x", "claude", "abc123"), new Date(t0 + 120_000).toISOString());
  assert.equal(recordReport(dir, "abc123", null, t0 + 121_000, { miss: "stuck" }), "no_report");
  view = renderLedger(stuck, runs.listRuns(dir)).text;
  assert.match(view, /#5 implementer stuck -> maintainer .* run:abc123/);
  // A later valid comment still records it from ended (a resend that worked).
  runs.createRun(dir, runs.newRun({ repo: "o/r", issue: 6, role: "implementer", run: "r6" }, t0), t0);
  runs.transition(dir, "r6", "starting", {}, t0);
  runs.transition(dir, "r6", "running", { backend: { kind: "process", pid: 1 } }, t0);
  recordReport(dir, "r6", null, t0 + 1000, { miss: "invalid" });
  assert.equal(recordReport(dir, "r6", { role: "implementer", issue: 6, status: "awaiting-approval", next: "verify" }, t0 + 2000), "recorded");
  assert.equal(runs.readRun(dir, "r6").delivery.miss, null);
});

test("store: file keys differ by case on a case-insensitive file system and decode back", () => {
  assert.notEqual(fileKey("ready:A").toLowerCase(), fileKey("ready:a").toLowerCase());
  for (const k of ["ready:A", "run:abc.1:lost", "#12 PR"]) assert.equal(unfileKey(fileKey(k)), k);
});
