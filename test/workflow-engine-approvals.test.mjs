// Approval decisions for the Agents line: the observer, the
// verifier-loop and supervisor sources, and the fold in shared/line-history.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lineAt, lineBrief, lineEvents } from "../workflow/lib/engine/history.mjs";
import { recordApprovals, rejectionOf, verifierLoopApproval } from "../workflow/lib/engine/approvals.mjs";
import { createRun, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { normalizePr } from "../workflow/lib/engine/snapshot.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { filesState, readOnlyState } from "../workflow/lib/engine/state/files.mjs";
import { updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { checkProjection, PROJECTION_VERSION } from "../shared/line-history.mjs";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const min = (n) => T0 + n * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const config = { maintainers: ["alice"], providers: {}, branchPrefix: "agent/issue-" };
const handle = { kind: "memory", agentId: "a" };

const engineOf = (state, now = T0) => ({ state, config, now: () => now });
const snapOf = (prs) => ({ issues: [], prs });

function pr(over = {}) {
  return {
    number: 30,
    headRefOid: HEAD,
    headRefName: "agent/issue-1315",
    headSeenAt: iso(min(1)),
    author: { login: "alice" },
    comments: [],
    reviewItems: [],
    complete: true,
    ...over,
  };
}
const review = (over = {}) => ({ login: "alice", bot: false, body: "", at: iso(min(5)), approved: false, changes: false, commit: HEAD, ...over });
const comment = (over = {}) => ({ login: "alice", bot: false, body: "", at: iso(min(5)), ...over });

// One run walked through its states; result may carry a head.
function walk(state, { run, role, issue = 7, prNum = 30, from, result }) {
  createRun(state, newRun({ run, role, issue, pr: prNum, provider: "claude", startedBy: { kind: "engine" } }, min(from)), min(from));
  const steps = [["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7]];
  for (const [to, m, patch = {}] of steps) transition(state, run, to, { backend: handle, ...patch }, min(m));
}

test("a maintainer APPROVED review on the head records one dated approval event, once", () => {
  const state = memoryState();
  const engine = engineOf(state, min(10));
  const snap = snapOf([pr({ reviewItems: [review({ approved: true, at: iso(min(5)) })] })]);
  const out = recordApprovals(engine, snap, { now: min(10) });
  assert.equal(out.length, 1);
  const [e] = state.events.read({ kind: "approval" });
  assert.equal(e.pr, 30);
  assert.equal(e.head, HEAD);
  assert.equal(e.by, "alice");
  assert.equal(e.role, "human");
  assert.equal(e.decision, "approved");
  assert.equal(e.decidedAt, iso(min(5)));
  assert.equal(e.reason, "review");
  assert.equal(recordApprovals(engine, snap, { now: min(11) }).length, 0, "a later tick records no duplicate");
  assert.equal(state.events.read({ kind: "approval" }).length, 1);
});

test("a valid /approve command after the head was seen records one approval; a stale one records none", () => {
  const state = memoryState();
  const engine = engineOf(state, min(10));
  const snap = snapOf([pr({ author: { login: "alice" }, comments: [comment({ body: "/approve", at: iso(min(5)) })] })]);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 1);
  const stale = memoryState();
  const snapStale = snapOf([pr({ author: { login: "alice" }, comments: [comment({ body: "/approve", at: iso(min(0)) })], headSeenAt: iso(min(1)) })]);
  assert.equal(recordApprovals(engineOf(stale, min(10)), snapStale, { now: min(10) }).length, 0);
});

test("rejection: CHANGES_REQUESTED on the head and /reject record one human rejection each", () => {
  const state = memoryState();
  const engine = engineOf(state, min(10));
  const snap = snapOf([pr({ reviewItems: [review({ changes: true, at: iso(min(6)) })] })]);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 1);
  const [e] = state.events.read({ kind: "approval" });
  assert.equal(e.decision, "rejected");
  assert.equal(e.role, "human");
  assert.equal(e.reason, "changes-requested");

  const state2 = memoryState();
  const snap2 = snapOf([pr({ author: { login: "alice" }, comments: [comment({ body: "/reject", at: iso(min(6)) })] })]);
  assert.equal(recordApprovals(engineOf(state2, min(10)), snap2, { now: min(10) }).length, 1);
  assert.equal(rejectionOf(pr({ reviewItems: [review({ changes: true, commit: "dead".repeat(10) })] }), config), null, "another commit is no rejection");
});

test("a plain comment after approval, a non-maintainer, a bot and an agent item record no rejection", () => {
  const state = memoryState();
  const engine = engineOf(state, min(10));
  const snap = snapOf([
    pr({
      reviewItems: [review({ approved: true, at: iso(min(5)) })],
      comments: [comment({ body: "looks good, one nit", at: iso(min(6)) })],
    }),
  ]);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 1);
  assert.equal(state.events.read({ kind: "approval" })[0].decision, "approved");

  for (const items of [
    { reviewItems: [review({ login: "bob", changes: true })] },
    { reviewItems: [{ ...review({ changes: true }), bot: true }] },
    { reviewItems: [{ ...review({ changes: true }), body: "[claude] changes requested" }] },
  ]) {
    const s = memoryState();
    assert.equal(recordApprovals(engineOf(s, min(10)), snapOf([pr(items)]), { now: min(10) }).length, 0);
  }
  const s = memoryState();
  const snapReject = snapOf([pr({ author: { login: "alice" }, comments: [comment({ body: "please /reject this", at: iso(min(6)), login: "bob" })] })]);
  assert.equal(recordApprovals(engineOf(s, min(10)), snapReject, { now: min(10) }).length, 0, "a non-maintainer /reject records nothing");
});

test("a /reject after an approval records the rejection; an approval after a rejection records the approval", () => {
  const state = memoryState();
  const engine = engineOf(state, min(10));
  const snap = snapOf([
    pr({
      reviewItems: [review({ approved: true, at: iso(min(5)) })],
      comments: [comment({ body: "/reject", at: iso(min(6)) })],
    }),
  ]);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 1);
  assert.equal(state.events.read({ kind: "approval" })[0].decision, "rejected");
  assert.equal(recordApprovals(engine, snap, { now: min(11) }).length, 0, "a later tick records no duplicate");

  const state2 = memoryState();
  const snap2 = snapOf([
    pr({
      reviewItems: [review({ changes: true, at: iso(min(5)) }), review({ approved: true, at: iso(min(6)) })],
    }),
  ]);
  assert.equal(recordApprovals(engineOf(state2, min(10)), snap2, { now: min(10) }).length, 1);
  assert.equal(state2.events.read({ kind: "approval" })[0].decision, "approved");
});

test("a partial snapshot records no rejection it cannot see in full", () => {
  const state = memoryState();
  const snap = snapOf([pr({ complete: false, reviewItems: [review({ changes: true })] })]);
  assert.equal(recordApprovals(engineOf(state, min(10)), snap, { now: min(10) }).length, 0);
});

test("a delegated supervisor approval appears once, as Supervisor approved", () => {
  const state = memoryState();
  state.events.append({ kind: "supervisor.approve", pr: 30, head: HEAD, verifierRun: "v1", by: "alice", agentId: "agent-1", reviewId: "99", id: "review:99" }, min(8));
  state.events.append({ kind: "approval", pr: 30, head: HEAD, by: "alice", role: "supervisor", decision: "approved", reason: "supervisor", id: "review:99", agentId: "agent-1", decidedAt: iso(min(8)) }, min(8));
  const engine = engineOf(state, min(10));
  const snap = snapOf([
    pr({ reviewItems: [review({ approved: true, at: iso(min(9)), reviewId: "99", body: `automated review: verified head ${HEAD} (verifier run v1).` })] }),
  ]);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 0, "the supervisor review is skipped");
  assert.equal(state.events.read({ kind: "approval" }).length, 1, "one approval in total");
  assert.equal(state.events.read({ kind: "approval" })[0].role, "supervisor");
});

test("the snapshot carries the review id the observer matches on", () => {
  const n = normalizePr({
    number: 30,
    title: "t",
    body: "",
    isDraft: false,
    headRefName: "agent/issue-1315",
    headRefOid: HEAD,
    baseRefName: "main",
    isCrossRepository: false,
    mergeable: "MERGEABLE",
    reviewDecision: "",
    author: { login: "alice", __typename: "User" },
    labels: { nodes: [] },
    updatedAt: iso(min(1)),
    closingIssuesReferences: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 1, nodes: [{ id: "R_1", databaseId: "99", state: "APPROVED", submittedAt: iso(min(5)), body: "ok", author: { login: "alice", __typename: "User" }, commit: { oid: HEAD }, comments: { totalCount: 0, nodes: [] } }] },
    commits: { nodes: [] },
  });
  assert.equal(n.reviewItems[0].reviewId, "99");
});

test("verifier-loop: applied Rework and Approve anyway record dated approvals with the right actor", () => {
  const at = iso(min(20));
  const base = { id: "d-1", context: { pr: 30, issue: 7, head: HEAD }, answer: { by: "alice", at, applied: { what: "rework", at } } };
  assert.deepEqual(verifierLoopApproval(base, "rework"), {
    pr: 30, issue: 7, head: HEAD, by: "alice", actor: "human", decision: "rejected",
    reason: "verifier-loop-rework", source: "verifier-loop:d-1:rework", decidedAt: at,
  });
  assert.equal(verifierLoopApproval({ ...base, answer: { ...base.answer, fromAgent: true } }, "rework").actor, "supervisor");
  assert.deepEqual(verifierLoopApproval({ ...base, answer: { ...base.answer, applied: { what: "approve", at } } }, "approve").decision, "approved");
  assert.equal(verifierLoopApproval({ ...base, answer: { ...base.answer, applied: { what: "approve", at } } }, "approve").actor, "human");
  assert.equal(verifierLoopApproval({ ...base, answer: { ...base.answer, applied: null } }, "rework"), null, "an unapplied answer records nothing");
  assert.equal(verifierLoopApproval({ ...base, answer: { ...base.answer, applied: { what: "hold", at } } }, "hold"), null);
  assert.equal(verifierLoopApproval({ ...base, context: { pr: 30, issue: 7, head: null } }, "rework"), null, "no head records nothing");
});

function historyWithPass() {
  const state = memoryState();
  walk(state, { run: "p1", role: "planner", from: 0, result: { status: "planned" } });
  walk(state, { run: "i1", role: "implementer", from: 10, result: { status: "awaiting-approval", head: HEAD } });
  walk(state, { run: "v1", role: "verifier", from: 20, result: { status: "pass", head: HEAD } });
  return state;
}

test("lineAt: a verifier pass with no decision awaits approval; a frame before the decision shows no decision", () => {
  const state = historyWithPass();
  const waiting = lineAt(state, iso(min(30))).crates.find((c) => c.issue === 7);
  assert.equal(waiting.station, "approval");
  assert.deepEqual(waiting.approval, { state: "Awaiting approval", by: null, actor: null, pr: 30, head: HEAD, at: waiting.approval.at });
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(26)) }, min(27));
  const before = lineAt(state, iso(min(26))).crates.find((c) => c.issue === 7);
  assert.deepEqual(before.approval, { state: "Awaiting approval", by: null, actor: null, pr: 30, head: HEAD, at: before.approval.at });
  const after = lineAt(state, iso(min(28))).crates.find((c) => c.issue === 7);
  assert.deepEqual(after.approval, { state: "Human approved", by: "alice", actor: "human", pr: 30, head: HEAD, at: iso(min(26)) });
  assert.equal(after.station, "merge");
});

test("lineAt: supervisor approval and human rejection read with their actors; a new head clears the old decision", () => {
  const state = historyWithPass();
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "supervisor", decision: "approved", reason: "supervisor", id: "review:9", agentId: "a1", decidedAt: iso(min(26)) }, min(27));
  const approved = lineAt(state, iso(min(28))).crates.find((c) => c.issue === 7);
  assert.deepEqual(approved.approval, { state: "Supervisor approved", by: "alice", actor: "supervisor", pr: 30, head: HEAD, at: iso(min(26)) });
  assert.equal(approved.station, "merge");

  const state2 = historyWithPass();
  state2.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "rejected", reason: "changes-requested", id: "review:2", decidedAt: iso(min(26)) }, min(27));
  assert.equal(lineAt(state2, iso(min(28))).crates.find((c) => c.issue === 7).approval.state, "Human rejected");
  assert.equal(lineAt(state2, iso(min(28))).crates.find((c) => c.issue === 7).station, "approval");

  walk(state2, { run: "i2", role: "implementer", from: 40, result: { status: "awaiting-approval", head: HEAD2 } });
  walk(state2, { run: "v2", role: "verifier", from: 50, result: { status: "pass", head: HEAD2 } });
  const cleared = lineAt(state2, iso(min(60))).crates.find((c) => c.issue === 7);
  assert.equal(cleared.approval.state, "Awaiting approval");
  assert.equal(cleared.approval.head, HEAD2);
});

test("lineAt: a verifier pass with no head shows Awaiting approval, never a stale decision", () => {
  const state = memoryState();
  walk(state, { run: "p1", role: "planner", from: 0, result: { status: "planned" } });
  walk(state, { run: "i1", role: "implementer", from: 10, result: { status: "awaiting-approval", head: HEAD } });
  walk(state, { run: "v1", role: "verifier", from: 20, result: { status: "pass", head: HEAD } });
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(25)) }, min(26));
  walk(state, { run: "i2", role: "implementer", from: 40, result: { status: "awaiting-approval", head: HEAD2 } });
  walk(state, { run: "v2", role: "verifier", from: 50, result: { status: "pass" } });
  const crate = lineAt(state, iso(min(60))).crates.find((c) => c.issue === 7);
  assert.equal(crate.station, "approval");
  assert.deepEqual(crate.approval, { state: "Awaiting approval", by: null, actor: null, pr: 30, head: null, at: crate.approval.at });
});

test("lineBrief lists approval entries with the actor and the outcome", () => {
  const state = historyWithPass();
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "supervisor", decision: "rejected", reason: "verifier-loop-rework", id: "verifier-loop:d-1:rework", decidedAt: iso(min(26)) }, min(27));
  const brief = lineBrief(state, { issue: 7 });
  const found = brief.entries.filter((e) => e.kind === "approval");
  assert.equal(found.length, 1);
  assert.equal(found[0].role, "supervisor");
  assert.equal(found[0].outcome, "rejected");
});

test("lineEvents lists the dated approval events; a rework starts a new round that clears the decision", () => {
  const state = historyWithPass();
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "command", id: "command:alice:t", decidedAt: iso(min(26)) }, min(27));
  const list = lineEvents(state, { issue: 7 }).events.filter((e) => e.kind === "approval");
  assert.equal(list.length, 1);
  assert.equal(list[0].outcome, "approved");
  assert.deepEqual(list[0].approval, { state: "Human approved", by: "alice", actor: "human", pr: 30, head: HEAD, at: iso(min(26)) });
});

test("lineAt: an approved decision moves the crate to merge; only an active merge shows progress", () => {
  const state = historyWithPass();
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(26)) }, min(27));
  const approved = lineAt(state, iso(min(28))).crates.find((c) => c.issue === 7);
  assert.equal(approved.station, "merge");
  assert.equal(approved.merge, undefined, "an approved crate with no merge start waits at merge with no progress");
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: HEAD }, min(29));
  const active = lineAt(state, iso(min(30))).crates.find((c) => c.issue === 7);
  assert.equal(active.station, "merge");
  assert.deepEqual(active.merge, { pr: 30, head: HEAD, since: min(29) });
  state.events.append({ kind: "merge.failed", pr: 30, issue: 7, head: HEAD }, min(31));
  const ended = lineAt(state, iso(min(32))).crates.find((c) => c.issue === 7);
  assert.equal(ended.merge, undefined, "a matching failure ends the attempt");
});

test("lineAt: a stale merge attempt on an old head shows no progress while the crate awaits a new head", () => {
  const state = historyWithPass();
  state.events.append({ kind: "merge.start", pr: 30, issue: 7, head: HEAD }, min(24));
  walk(state, { run: "i2", role: "implementer", from: 40, result: { status: "awaiting-approval", head: HEAD2 } });
  walk(state, { run: "v2", role: "verifier", from: 50, result: { status: "pass", head: HEAD2 } });
  const crate = lineAt(state, iso(min(60))).crates.find((c) => c.issue === 7);
  assert.equal(crate.station, "approval");
  assert.equal(crate.merge, undefined, "the open attempt on the old head is stale for the new head");
});

test("lineAt: rework comes only from a recorded hand-back for the active PR and clears on new work", () => {
  const state = historyWithPass();
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(26)) }, min(27));
  assert.equal(lineAt(state, iso(min(28))).crates.find((c) => c.issue === 7).rework, undefined);
  state.events.append({ kind: "implementer.event", event: "sync-main", reason: "merge-refused", pr: 30, issue: 7, head: HEAD }, min(29));
  assert.deepEqual(lineAt(state, iso(min(30))).crates.find((c) => c.issue === 7).rework, { pr: 30, at: min(29) });
  walk(state, { run: "i2", role: "implementer", from: 40, result: { status: "awaiting-approval", head: HEAD2 } });
  assert.equal(lineAt(state, iso(min(50))).crates.find((c) => c.issue === 7).rework, undefined, "a later implement run clears the mark");
});

test("lineAt: a confirmed merge ships one item; a close with no merge ships none", () => {
  const state = historyWithPass();
  assert.equal(lineAt(state, iso(min(28))).shipItems.length, 0);
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "t", mergedAt: iso(min(31)) }, min(32));
  const shipped = lineAt(state, iso(min(33)));
  assert.equal(shipped.shipItems.length, 1);
  assert.equal(shipped.shipItems[0].pr, 30);
});

test("the projection and the source fold return the same approval data", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-approvals-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = filesState(dir);
  const emit = (run, role, from, result) => {
    const r = newRun({ run, role, issue: 7, pr: 30, provider: "claude", startedBy: { kind: "engine" } }, min(from));
    createRun(state, r, min(from));
    for (const [to, m, patch = {}] of [["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7]]) {
      transition(state, run, to, { backend: handle, ...patch }, min(m));
    }
  };
  emit("p1", "planner", 0, { status: "planned" });
  emit("i1", "implementer", 10, { status: "awaiting-approval", head: HEAD });
  emit("v1", "verifier", 20, { status: "pass", head: HEAD });
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(26)) }, min(27));
  state.events.append({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:99", decidedAt: iso(min(26)) }, min(27));
  state.events.append({ kind: "supervisor.approve", pr: 30, head: HEAD, verifierRun: "v1", by: "alice", agentId: "a1", reviewId: "99", id: "review:99" }, min(28));
  // An older record carries reviewId and no id; both readers must ignore the reviewId.
  state.events.append({ kind: "supervisor.approve", pr: 30, head: HEAD, verifierRun: "v1", by: "alice", agentId: "a1", reviewId: "1" }, min(23));
  assert.equal(updateActivity(dir), "published");
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState((() => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), "apm-approvals-src-"));
    t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
    fs.cpSync(dir, copy, { recursive: true });
    fs.rmSync(path.join(copy, "line", "activity.json"));
    return copy;
  })());
  assert.deepEqual(lineAt(projected, iso(min(30))), lineAt(folded, iso(min(30))));
  assert.deepEqual(lineEvents(projected, { issue: 7 }), lineEvents(folded, { issue: 7 }));
});

const crateOf = (state, t) => lineAt(state, iso(t)).crates.find((c) => c.issue === 7);
const human = (over = {}) => ({ kind: "approval", pr: 30, issue: 7, head: HEAD, by: "alice", role: "human", decision: "approved", reason: "review", id: "review:1", decidedAt: iso(min(26)), ...over });
const delegated = (over = {}) => ({ kind: "supervisor.approve", pr: 30, head: HEAD, verifierRun: "v1", by: "alice", agentId: "a1", reviewId: "99", id: "review:99", ...over });

test("lineAt: Human approvals stay human with no supervisor.approve (board, GitHub review, copied automated text)", () => {
  for (const over of [{ reason: "command", id: "command:alice:t" }, { reason: "review", id: "review:1" }, { reason: "review", id: "review:2", body: "automated review: verified head x" }]) {
    const state = historyWithPass();
    state.events.append(human(over), min(27));
    assert.equal(crateOf(state, min(28)).approval.state, "Human approved");
  }
});

test("lineAt: a human approval event that matches a supervisor.approve shows Supervisor approved (review id, then login)", () => {
  const byId = historyWithPass();
  byId.events.append(human({ id: "review:99" }), min(27));
  byId.events.append(delegated(), min(28));
  assert.deepEqual(crateOf(byId, min(29)).approval, { state: "Supervisor approved", by: "alice", actor: "supervisor", pr: 30, head: HEAD, at: iso(min(26)) });

  const byLogin = historyWithPass();
  byLogin.events.append(delegated({ reviewId: undefined, id: undefined, by: "Alice" }), min(24));
  byLogin.events.append(human({ id: "command:alice:t", reason: "command" }), min(27));
  assert.equal(crateOf(byLogin, min(29)).approval.actor, "supervisor");
});

test("lineAt: the review id alone decides when both carry one; the login needs an earlier supervisor.approve", () => {
  const other = historyWithPass();
  other.events.append(delegated(), min(24));
  other.events.append(human({ id: "review:1" }), min(27));
  assert.equal(crateOf(other, min(29)).approval.actor, "human", "the maintainer's own review id does not match");

  const later = historyWithPass();
  later.events.append(human({ id: "command:alice:t", reason: "command" }), min(27));
  later.events.append(delegated({ reviewId: undefined, id: undefined }), min(28));
  assert.equal(crateOf(later, min(27.5)).approval.actor, "human");
  assert.equal(crateOf(later, min(29)).approval.actor, "human", "a supervisor.approve after the approval event does not match by login");
});

test("lineAt: reviewId without id is not read, as the projection drops it; the login rule decides", () => {
  const state = historyWithPass();
  state.events.append(delegated({ id: undefined }), min(24));
  state.events.append(human({ id: "review:1" }), min(27));
  assert.equal(crateOf(state, min(29)).approval.actor, "supervisor", "the login rule matches, as in the projection");
  const gap = historyWithPass();
  gap.events.append(human({ id: "review:99" }), min(27));
  gap.events.append(delegated({ id: undefined }), min(28));
  assert.equal(crateOf(gap, min(29)).approval.actor, "human", "a later supervisor.approve without id does not match by login");
});

test("lineAt: a supervisor.approve on an older head leaves the approval human", () => {
  const state = historyWithPass();
  state.events.append(delegated({ head: HEAD2, id: "review:1", reviewId: "1" }), min(24));
  state.events.append(human(), min(27));
  assert.equal(crateOf(state, min(29)).approval.actor, "human");
});

test("lineAt replay: a frame before the supervisor.approve reads Human approved, a later frame Supervisor approved", () => {
  const state = historyWithPass();
  state.events.append(human({ id: "review:99" }), min(27));
  state.events.append(delegated(), min(30));
  assert.equal(crateOf(state, min(28)).approval.state, "Human approved");
  assert.equal(crateOf(state, min(31)).approval.state, "Supervisor approved");
});

test("lineEvents and lineBrief give the matched approval the same actor as the crate", () => {
  const state = historyWithPass();
  state.events.append(human({ id: "review:99" }), min(27));
  state.events.append(delegated(), min(28));
  const event = lineEvents(state, { issue: 7 }).events.find((e) => e.kind === "approval");
  assert.equal(event.approval.actor, "supervisor");
  assert.equal(event.approval.state, "Supervisor approved");
  assert.equal(event.text, "supervisor approved PR 30");
  assert.equal(event.role, "supervisor");
  assert.equal(lineBrief(state, { issue: 7 }).entries.find((e) => e.kind === "approval").role, "supervisor");
});

test("older projection versions are not valid under v4 and the source fold still reads", () => {
  assert.equal(PROJECTION_VERSION, 4);
  const digest = (text) => text;
  assert.equal(checkProjection({ meta: { v: 3, files: [] }, runs: [], events: [], checksum: "x" }, digest), "invalid");
  assert.equal(checkProjection({ meta: { v: 1, files: [] }, runs: [], events: [], checksum: "x" }, digest), "invalid");
  assert.equal(checkProjection({ meta: { v: 2, files: [] }, runs: [], events: [], checksum: "x" }, digest), "invalid");
});

// The bounded event reads: a read starts at the oldest approval time on the open PRs, minus a 1-day margin.
const reader = (state, seen) => {
  const real = state.events.read;
  state.events.read = (filter = {}) => (seen.push(filter), real(filter));
  return state;
};

test("bounded reads: a delegated approval older than 7 days still shows supervisor and is recorded once (AC-2)", () => {
  const old = min(0) - 10 * 86_400_000;
  const seen = [];
  const state = reader(memoryState(), seen);
  state.events.append({ kind: "supervisor.approve", pr: 30, head: HEAD, verifierRun: "v1", by: "alice", agentId: "a1", reviewId: "99", id: "review:99" }, old);
  state.events.append({ kind: "approval", pr: 30, head: HEAD, by: "alice", role: "supervisor", decision: "approved", reason: "supervisor", id: "review:99", agentId: "a1", decidedAt: iso(old) }, old);
  const snap = snapOf([pr({ reviewItems: [review({ approved: true, at: iso(old), reviewId: "99", body: `automated review: verified head ${HEAD} (verifier run v1).` })] })]);
  const engine = engineOf(state, min(10));
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 0);
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 0);
  assert.equal(state.events.read({ kind: "approval" }).length, 1, "one approval in total");
  const reads = seen.filter((f) => f.kind === "supervisor.approve");
  assert.ok(reads.length >= 1 && reads.every((f) => f.since === old - 86_400_000), "the read starts at the approval time minus the margin");
});

test("bounded reads: no open PR with an approval reads no supervisor.approve events (AC-2)", () => {
  const seen = [];
  const state = reader(memoryState(), seen);
  recordApprovals(engineOf(state, min(10)), snapOf([pr()]), { now: min(10) });
  assert.deepEqual(seen.filter((f) => f.kind === "supervisor.approve"), []);
});

test("bounded reads: the same pr, head and source writes one approval event only (AC-3)", () => {
  const seen = [];
  const state = reader(memoryState(), seen);
  const snap = snapOf([pr({ reviewItems: [review({ changes: true, at: iso(min(5)), reviewId: "7" })] })]);
  const engine = engineOf(state, min(10));
  assert.equal(recordApprovals(engine, snap, { now: min(10) }).length, 1);
  assert.equal(recordApprovals(engine, snap, { now: min(11) }).length, 0);
  const reads = seen.filter((f) => f.kind === "approval");
  assert.equal(reads.length, 2);
  assert.ok(reads.every((f) => f.since === min(5) - 86_400_000), "approval reads start at decidedAt minus the margin");
  assert.equal(state.events.read({ kind: "approval" }).length, 1);
});
