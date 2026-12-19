// The engine modules for bindings, stalls, merges, the merge queue, reviews and drops run on the state interface alone:
// here over memoryState(), with no directory and no file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { requestDrop, readDrops } from "../workflow/lib/engine/drop.mjs";
import { bindAgent, editBinding, listBindings, postEvent, readBinding, unbind } from "../workflow/lib/engine/implementers.mjs";
import { editMerge, readMerge, readMerges, retryMerge } from "../workflow/lib/engine/merge.mjs";
import { readMergeQueue, recentMerges } from "../workflow/lib/engine/merge-queue.mjs";
import { readReview, retryReviewers, reviewGate, reviewStep } from "../workflow/lib/engine/reviews.mjs";
import { clearStall, readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { planItem, PLAN } from "./plan-helper.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const kinds = (state) => state.events.read().map((e) => e.kind);

test("bindings: an event is posted to a binding, and an edit that returns null writes nothing", () => {
  const state = memoryState();
  assert.equal(readBinding(state, 7), null);
  // No binding yet: an edit that returns null creates none.
  assert.equal(editBinding(state, 7, () => null, T0), null);
  assert.equal(readBinding(state, 7), null);
  assert.deepEqual(listBindings(state), []);

  const { added, binding } = postEvent(state, 7, { key: "k1", kind: "revise", source: "maintainer", text: "fix it", pr: 9 }, T0);
  assert.equal(added, true);
  assert.deepEqual(binding.inbox.map((e) => e.key), ["k1"]);
  assert.equal(readBinding(state, 7).pr, 9);
  assert.equal(postEvent(state, 7, { key: "k1", kind: "revise" }, T0).added, false, "the same key is not added twice");
  assert.deepEqual(kinds(state), ["implementer.event"]);

  // An existing binding is kept as it was when the edit returns null.
  assert.equal(editBinding(state, 7, () => null, T0).inbox.length, 1);
  assert.equal(readBinding(state, 7).inbox.length, 1);
  assert.deepEqual(listBindings(state).map((b) => b.issue), [7]);

  bindAgent(state, 8, { agent: { kind: "memory", agentId: "a8" }, provider: "claude", model: "opus" }, "new", T0);
  assert.deepEqual(listBindings(state).map((b) => b.issue), [7, 8]);
  unbind(state, 7, T0, "merged");
  assert.deepEqual(listBindings(state).map((b) => b.issue), [8]);
  assert.deepEqual(kinds(state).slice(-1), ["implementer.unbind"]);
});

test("stalls: a stall is recorded, refreshed under its key and cleared; a binding's stall goes with a maintainer event", () => {
  const state = memoryState();
  assert.deepEqual(readStalls(state), []);
  recordStall(state, { key: "implementer:7", kind: "implementer", issue: 7, reason: "budget" }, T0);
  recordStall(state, { key: "implementer:7", kind: "implementer", issue: 7, reason: "budget again" }, T0 + 1000);
  assert.deepEqual(readStalls(state).map((s) => s.reason), ["budget again"]);
  assert.equal(clearStall(state, "implementer:8", T0, "none there"), false);
  assert.equal(clearStall(state, "implementer:7", T0, "retry"), true);
  assert.deepEqual(readStalls(state), []);
  assert.deepEqual(kinds(state), ["stall", "stall", "stall.cleared"]);

  recordStall(state, { key: "implementer:9", kind: "implementer", issue: 9, reason: "r" }, T0);
  editBinding(state, 9, (b) => ({ ...b, stall: { reason: "r", at: "x" } }), T0);
  postEvent(state, 9, { key: "m1", kind: "revise", source: "maintainer", text: "go on" }, T0);
  assert.equal(readBinding(state, 9).stall, null);
  assert.deepEqual(readStalls(state), []);
});

test("stalls: the stall and its event are written under one lock, so the log order matches the document", () => {
  const state = memoryState();
  const real = state.lock;
  let depth = 0;
  state.lock = (name, fn) => real(name, () => { depth += 1; try { return fn(); } finally { depth -= 1; } });
  const inLock = [];
  const append = state.events.append;
  state.events.append = (e, at) => { inLock.push([e.kind, depth > 0]); return append(e, at); };
  recordStall(state, { key: "k", kind: "merge", pr: 1, reason: "r" }, T0);
  clearStall(state, "k", T0, "why");
  assert.deepEqual(inLock, [["stall", true], ["stall.cleared", true]]);
});

test("merges: a record is made, edited, retried and removed; the merge queue and the merged tail are read from the state", () => {
  const state = memoryState();
  assert.deepEqual(readMerges(state), {});
  editMerge(state, 30, () => ({ pr: 30, state: "waiting", attempts: 3, until: "x", requests: 2 }));
  editMerge(state, 31, () => ({ pr: 31, state: "merging" }));
  assert.equal(readMerge(state, 30).attempts, 3);
  recordStall(state, { key: "merge:30", kind: "merge", pr: 30, reason: "failed" }, T0);
  retryMerge(state, 30, "alice", T0);
  assert.deepEqual([readMerge(state, 30).attempts, readMerge(state, 30).until], [0, null]);
  assert.deepEqual(readStalls(state), []);
  assert.equal(editMerge(state, 30, () => null), null);
  assert.deepEqual(Object.keys(readMerges(state)), ["31"]);

  assert.equal(readMergeQueue(state), null);
  state.doc("merge-queue").set({ v: 2, prs: [], holds: [] });
  assert.equal(readMergeQueue(state).v, 2);
  state.events.append({ kind: "merged", pr: 5, sha: "s", issue: 1 }, T0 - 60 * 60_000);
  state.events.append({ kind: "merged", pr: 6, sha: "t", issue: null }, T0 - 60_000);
  assert.deepEqual(recentMerges(state, T0).map((m) => m.pr), [6, 5], "the 2 newest merges, newest first, whatever their age");
  assert.deepEqual(recentMerges(state, T0, 1).map((m) => m.pr), [6]);
});

test("drops: a request is recorded once per target and read back", () => {
  const state = memoryState();
  assert.deepEqual(readDrops(state), []);
  requestDrop(state, { issue: 7, by: "alice", reason: "wrong direction" }, T0);
  requestDrop(state, { issue: 7, by: "bob", reason: "again" }, T0 + 1000);
  requestDrop(state, { issue: 8, pr: 9, by: "alice" }, T0);
  assert.deepEqual(readDrops(state).map((d) => [d.issue, d.pr, d.by]), [[7, null, "bob"], [8, 9, "alice"]]);
  assert.deepEqual(kinds(state), ["drop.request", "drop.request", "drop.request"]);
});

test("reviews: the reviewers are planned into a record, which a retry and the gate read", async () => {
  const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
  const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
  const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { reviewer: ["claude", "codex"] } } };
  const plan = { ...PLAN, review: { reviewers: [{ focus: "lease", paths: ["src/a.mjs"] }], why: "one area" } };
  const head = "a".repeat(40);
  const state = memoryState();
  const engine = { state, config, now: () => T0, backends: {} };
  bindAgent(state, 12, { agent: { kind: "memory", agentId: "impl" }, provider: "claude", model: "opus", pr: 30 }, "new", T0);
  const snap = {
    issues: [{ number: 12, title: "x", body: "", labels: [{ name: "Working" }], items: [planItem({ plan })], complete: true }],
    prs: [{ number: 30, title: "x", headRefName: "agent/issue-12", headRefOid: head, isDraft: false, labels: [], comments: [], reviewItems: [], complete: true }],
  };
  const { jobs } = await reviewStep(engine, snap, []);
  assert.equal(jobs.length, 1);
  assert.equal(readReview(state, 30).planned, 1);
  assert.match(reviewGate(state, 30, 12), /waiting for 1 of 1 reviewer/);
  assert.equal(retryReviewers(state, 30, "alice", T0), 0, "no reviewer is missing");
  state.reviews.update(30, (r) => ({ ...r, slots: r.slots.map((s) => ({ ...s, status: "missing" })) }));
  assert.equal(retryReviewers(state, 30, "alice", T0), 1);
  assert.equal(readReview(state, 30).slots[0].status, "pending");
});
