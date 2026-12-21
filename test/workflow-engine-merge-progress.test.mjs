// Merge progress, rework and confirmed shipment for the Agents line.
// Deterministic regression tests over the shared fold (memoryState): merge.start opens progress for a PR and head;
// queueing, syncing and approval alone leave it unset; a matching failure, moved head, unknown outcome or confirmed
// merge ends it; each accepted merge-related sync-main hand-back records one Rework; each confirmed merge yields one
// Ship item at GitHub's merge time; closes and snapshot absence yield none.
import assert from "node:assert/strict";
import test from "node:test";
import { lineDataSchema } from "../shared/agents-line.ts";
import { lineAt, lineBrief, lineEvents } from "../workflow/lib/engine/history.mjs";
import { createRun, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { postEvent } from "../workflow/lib/engine/implementers.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const min = (n) => T0 + n * 60_000;
const iso = (n) => new Date(min(n)).toISOString();
const H = "a".repeat(40);
const H2 = "b".repeat(40);
const handle = { kind: "memory", agentId: "a" };

function walk(state, { run, role, issue = null, pr = null, steps }) {
  createRun(state, newRun({ run, role, issue, pr, provider: "claude", startedBy: { kind: "engine" } }, min(steps[0][1])), min(steps[0][1]));
  for (const [to, m, patch = {}] of steps.slice(1)) transition(state, run, to, { backend: handle, ...patch }, min(m));
}
const finish = (run, role, issue, pr, from, result) => ({
  run, role, issue, pr,
  steps: [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7]],
});

function base() {
  const state = memoryState();
  walk(state, finish("p1", "planner", 7, null, 0, { status: "planned" }));
  walk(state, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval" }));
  return state;
}
const crateOf = (line, issue) => line.crates.find((c) => c.issue === issue);

test("AC-1: merge progress begins at merge.start; queueing and syncing alone leave it unset", () => {
  const state = base();
  state.events.append({ kind: "merge.queue.added", pr: 30, issue: 7, head: H }, min(20));
  state.events.append({ kind: "merge.synced", pr: 30, issue: 7, from: H, behind: 2, requests: 1 }, min(21));
  assert.equal(crateOf(lineAt(state, iso(22)), 7).merge, undefined);
  assert.equal(lineEvents(state, {}).events.some((e) => e.kind === "merge.start"), false);
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(23));
  const crate = crateOf(lineAt(state, iso(24)), 7);
  assert.deepEqual(crate.merge, { pr: 30, head: H, since: min(23) });
  const kinds = lineEvents(state, {}).events.map((e) => e.kind);
  assert.ok(kinds.includes("merge.start"));
  assert.ok(!kinds.includes("rework"));
});

test("AC-2: a matching failure, unknown outcome or confirmed merge ends progress; backoff stays idle until a new start", () => {
  const state = base();
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(23));
  assert.ok(crateOf(lineAt(state, iso(24)), 7).merge);
  // A transient failure ends the attempt: the engine backs off, the line stays idle until the next start.
  state.events.append({ kind: "merge.failed", pr: 30, issue: 7, head: H, failure: "transient", error: "HTTP 500" }, min(25));
  assert.equal(crateOf(lineAt(state, iso(26)), 7).merge, undefined);
  assert.ok(lineEvents(state, {}).events.some((e) => e.kind === "merge.failed"));
  // A new start opens it again; an unknown outcome ends it.
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(27));
  assert.ok(crateOf(lineAt(state, iso(28)), 7).merge);
  state.events.append({ kind: "merge.unknown", pr: 30, issue: 7, head: H }, min(29));
  assert.equal(crateOf(lineAt(state, iso(30)), 7).merge, undefined);
  // A failure for another head does not end this head's attempt.
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(31));
  state.events.append({ kind: "merge.failed", pr: 30, issue: 7, head: H2, failure: "refused", error: "conflict" }, min(32));
  assert.deepEqual(crateOf(lineAt(state, iso(33)), 7).merge, { pr: 30, head: H, since: min(31) });
  // A confirmed merge ends it and ships the PR.
  state.events.append({ kind: "merge.done", pr: 30, issue: 7, head: H, sha: "c".repeat(40), leftovers: [], memory: null, archived: [], cleaned: true }, min(34));
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "c".repeat(40), mergedAt: iso(35) }, min(35));
  const line = lineAt(state, iso(36));
  assert.equal(crateOf(line, 7).merge, undefined);
  assert.deepEqual(line.shipItems, [{ pr: 30, issue: 7, title: "Seven", at: iso(35) }]);
  // Replay before the start excludes the attempt; replay after the merge excludes it too.
  assert.equal(crateOf(lineAt(state, iso(22)), 7).merge, undefined);
});

test("AC-2: a moved head ends the matching attempt", () => {
  const state = base();
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(23));
  state.events.append({ kind: "merge.failed", pr: 30, issue: 7, head: H, failure: "moved", error: "head was modified" }, min(24));
  assert.equal(crateOf(lineAt(state, iso(25)), 7).merge, undefined);
});

test("AC-3: each accepted merge-related sync-main hand-back records one rework; duplicates add none", () => {
  const state = base();
  const first = postEvent(state, 7, { key: "sync-main:conflict", kind: "sync-main", head: H, source: "engine", pr: 30, reason: "conflict", text: "conflict" }, min(23));
  assert.equal(first.added, true);
  const again = postEvent(state, 7, { key: "sync-main:conflict", kind: "sync-main", head: H, source: "engine", pr: 30, reason: "conflict", text: "conflict" }, min(24));
  assert.equal(again.added, false);
  const events = lineEvents(state, {}).events.filter((e) => e.kind === "rework");
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].issue, events[0].pr], [7, 30]);
  // A non-merge hand-back (no merge reason) records no rework.
  const other = memoryState();
  walk(other, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval" }));
  other.state = other.state ?? other;
  postEvent(other, 7, { key: "ci-fix:x", kind: "ci-fix", head: H, source: "ci", pr: 30, text: "ci" }, min(23));
  assert.equal(lineEvents(other, {}).events.some((e) => e.kind === "rework"), false);
  // The brief carries the same hand-back.
  const brief = lineBrief(state, { issue: 7 });
  assert.equal(brief.entries.filter((e) => e.kind === "rework").length, 1);
});

test("AC-3: a conflict routes rework before any merge start", () => {
  const state = base();
  postEvent(state, 7, { key: "sync-main:c", kind: "sync-main", head: H, source: "engine", pr: 30, reason: "conflict", text: "conflict" }, min(22));
  assert.equal(crateOf(lineAt(state, iso(22)), 7).merge, undefined);
  assert.equal(lineEvents(state, {}).events.filter((e) => e.kind === "rework").length, 1);
});

test("AC-4: each confirmed merge yields one ship item at GitHub's merge time; legacy events use the confirmation time", () => {
  const state = base();
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc" }, min(70));
  assert.deepEqual(lineAt(state, iso(71)).shipItems, [{ pr: 30, issue: 7, title: "Seven", at: iso(70) }]);
  // A duplicate merged event for the same PR keeps one item.
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc" }, min(71));
  assert.equal(lineAt(state, iso(72)).shipItems.length, 1);
  // A merge.done without a merged event still ships the PR at the confirmation time, and the count,
  // the list, and the crate station agree on that fallback path.
  const other = base();
  other.events.append({ kind: "merge.done", pr: 31, issue: 7, head: H, sha: "d".repeat(40), leftovers: [], memory: null, archived: [], cleaned: true }, min(40));
  const fallback = lineAt(other, iso(41));
  assert.deepEqual(fallback.shipItems, [{ pr: 31, issue: 7, title: "PR 31", at: iso(40) }]);
  assert.equal(fallback.shipped, 1);
  assert.equal(crateOf(fallback, 7).station, "shipped");
  assert.ok(crateOf(fallback, 7).prs.includes(31));
});

test("AC-5: closure and snapshot absence yield no ship items; later work keeps the first shipment", () => {
  const state = base();
  state.events.append({ kind: "issue.closed", issue: 7, pr: null }, min(70));
  const closed = lineAt(state, iso(71));
  assert.deepEqual(closed.shipItems, []);
  assert.equal(closed.shipped, 0);
  // A merged PR stays shipped after later work on the same issue.
  const kept = base();
  kept.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc", mergedAt: iso(70) }, min(70));
  walk(kept, finish("i2", "implementer", 7, 31, 80, { status: "awaiting-approval" }));
  const line = lineAt(kept, iso(90));
  assert.deepEqual(line.shipItems, [{ pr: 30, issue: 7, title: "Seven", at: iso(70) }]);
  assert.equal(line.shipped, 1);
});

test("AC-6: old payloads without ship items still parse; new frames validate", () => {
  const state = base();
  const line = JSON.parse(JSON.stringify(lineAt(state, iso(20))));
  delete line.shipItems;
  const parsed = lineDataSchema.parse(line);
  assert.deepEqual(parsed.shipItems, []);
  lineDataSchema.parse(JSON.parse(JSON.stringify(lineAt(state, iso(20)))));
});

test("AC-7: shipItems are sorted by merge time descending, tie-broken by PR number descending", () => {
  const state = base();
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Older", base: "main", sha: "a", mergedAt: iso(40) }, min(41));
  state.events.append({ kind: "merged", pr: 25, issue: 8, title: "Newest", base: "main", sha: "b", mergedAt: iso(60) }, min(61));
  state.events.append({ kind: "merged", pr: 32, issue: 9, title: "Tie high", base: "main", sha: "c", mergedAt: iso(50) }, min(51));
  state.events.append({ kind: "merged", pr: 28, issue: 10, title: "Tie low", base: "main", sha: "d", mergedAt: iso(50) }, min(51));
  const line = lineAt(state, iso(70));
  assert.equal(line.shipped, line.shipItems.length);
  assert.deepEqual(line.shipItems.map((s) => s.pr), [25, 32, 28, 30]);
});
