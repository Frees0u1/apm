// The engine's main flows run on the in-memory state: no state directory, port or network (the only read is the kit's own
// config template from disk, read-only). A flow
// that cannot run without a directory is a bug in the engine's use of the state interface, not something to work around here.
import assert from "node:assert/strict";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import fs from "node:fs";
import path from "node:path";
import { admit } from "../workflow/lib/engine/admit.mjs";
import { decide, openDecisions, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { editMerge, readMerge } from "../workflow/lib/engine/merge.mjs";
import { createRun, newRun, readRun, transition } from "../workflow/lib/engine/runs.mjs";
import { ackSignals, enqueue, pendingSignals } from "../workflow/lib/engine/signals.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { exportAll } from "../workflow/lib/engine/state/common.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const ctx = { config, active: {}, activeRuns: [], providerStatus: () => ({ available: true, detail: "ok" }), deferred: new Map(), held: [], issue: { labels: [], body: "" }, openIssues: new Set(), plan: { ok: true } };

test("admit then run: an admitted job becomes a queued run, starts, and ends in the state", () => {
  const state = memoryState();
  const d = admit({ role: "implementer", issue: 7 }, ctx);
  assert.equal(d.ok, true, d.reasons.join("; "));
  createRun(state, newRun({ issue: 7, role: "implementer", run: "r7", provider: d.provider }, T0), T0);
  assert.equal(readRun(state, "r7").state, "queued");
  transition(state, "r7", "starting", {}, T0 + 1);
  transition(state, "r7", "running", { backend: { kind: "paseo", agentId: "a1" } }, T0 + 2);
  assert.deepEqual(state.runs.live().map((r) => r.run), ["r7"]);
  assert.throws(() => transition(state, "r7", "queued", {}, T0 + 3), /not allowed/);
  transition(state, "r7", "ended", {}, T0 + 4);
  assert.deepEqual(state.runs.live(), []);
  assert.deepEqual(state.events.read({ run: "r7" }).map((e) => e.to), ["queued", "starting", "running", "ended"]);
});

test("record: a signal is queued once, acked once, and a decision is requested and answered", () => {
  const state = memoryState();
  assert.equal(enqueue(state, { key: "ready:7", kind: "ready", text: "go" }, T0).added, true);
  assert.equal(enqueue(state, { key: "ready:7", kind: "ready", text: "again" }, T0 + 1).added, false);
  assert.deepEqual(pendingSignals(state).map((s) => s.key), ["ready:7"]);
  ackSignals(state, ["ready:7"], { by: "test", now: T0 + 2 });
  assert.deepEqual(pendingSignals(state), []);

  const d = requestDecision(state, { kind: "stalled", key: "stall:7", ref: { issue: 7 }, question: "retry?", options: [{ id: "retry", effect: "starts again" }, { id: "hold", effect: "waits" }] }, T0).decision;
  assert.deepEqual(openDecisions(state).map((x) => x.id), [d.id]);
  decide(state, d.id, "hold", { by: "alice", now: T0 + 5 });
  assert.deepEqual(openDecisions(state), []);
  assert.equal(state.decisions.get(d.id).status, "answered");
});

test("merge: a PR's merge record is written under the merges document and removed again", () => {
  const state = memoryState();
  editMerge(state, 12, () => ({ pr: 12, issue: 7, head: "abc", state: "syncing", attempts: 1 }));
  assert.equal(readMerge(state, 12).attempts, 1);
  editMerge(state, 12, (r) => ({ ...r, attempts: r.attempts + 1 }));
  assert.equal(readMerge(state, 12).attempts, 2);
  editMerge(state, 12, () => null);
  assert.equal(readMerge(state, 12), null);
});

test("export: every record kind of the state is in the dump, from the interface's own lists", () => {
  const state = memoryState();
  createRun(state, newRun({ issue: 1, role: "planner", run: "p1" }, T0), T0);
  enqueue(state, { key: "k:1", kind: "engine", text: "x" }, T0);
  editMerge(state, 3, () => ({ pr: 3 }));
  state.doc("usage").set({ claude: 1 });
  state.bindings.set(7, { issue: 7, agentId: "a1" });
  state.reviews.set(9, { pr: 9, head: "abc" });
  const out = exportAll(state, { runtime: (o) => [{ kind: "pause", includeExpired: o.includeExpired }] });
  for (const kind of ["runtime", "runs", "events", "signals", "decisions", "bindings", "reviews", "stalls", "merges", "queue", "snapshot", "health"]) assert.ok(kind in out, kind);
  assert.deepEqual(out.runtime, [{ kind: "pause", includeExpired: true }]);
  assert.deepEqual(out.bindings, [{ issue: 7, agentId: "a1" }]);
  assert.deepEqual(out.reviews, [{ pr: 9, head: "abc" }]);
  assert.deepEqual(exportAll(state).runtime, []);
  assert.deepEqual(out.runs.map((r) => r.run), ["p1"]);
  assert.deepEqual(out.usage, { claude: 1 });
  assert.equal(out.merges.prs["3"].pr, 3);
  assert.equal(out.health, null);
});
