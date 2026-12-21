// card-facts.json: the compact rows the board reads without scanning run history.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cardFacts, compactRun, recordCardFacts } from "../workflow/lib/engine/card-facts.mjs";
import { pendingReviewJobs } from "../workflow/lib/engine/delivery.mjs";
import { newRun } from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { planItem } from "./plan-helper.mjs";
import { attachStore, config, setup } from "./engine-tick-helper.mjs";

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const names = (labels) => labels.map((name) => ({ name }));
const item = (number, labels) => ({
  number, title: `Issue ${number}`, body: "", labels: names(labels),
  type: { name: "Bug" }, user: { login: "alice", type: "User" }, items: [planItem()], complete: true,
});
const pr = (number, issueNo, extra = {}) => ({
  number, title: `PR ${number}`, isDraft: false, author: { login: "bot" },
  headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false,
  headRefOid: HEAD, labels: names(["PendingReview"]), comments: [], reviewItems: [], complete: true, ...extra,
});
const snapOf = (s, issues, prs) => ({ ...s.snapshot, at: new Date(s.engine.now()).toISOString(), issues, prs });

const mkRun = (s, fields, now) => {
  const rec = newRun(fields, now ?? s.engine.now());
  s.engine.state.runs.create(rec);
  return rec.run;
};
const setRun = (s, run, patch) => s.engine.state.runs.update(run, (r) => ({ ...r, ...patch }));

test("cardFacts: open items only, agent window and verifier rows, compact fields", (t) => {
  const issues = [item(12, ["PendingReview"]), item(13, ["PendingReview"])];
  const prs = [pr(30, 12)];
  const s = setup(t, { issues, prs });
  s.engine.config = { ...config, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, enabled: false } } };
  s.store = attachStore(t, s.engine);
  const now = s.engine.now();
  const snap = snapOf(s, issues, prs);
  // Agent run on an open issue, recent: kept.
  const a1 = mkRun(s, { issue: 12, role: "implementer", run: "a1", provider: "claude", backend: { kind: "memory", agentId: "agent-1" } }, now);
  // Agent run on a closed issue: dropped.
  mkRun(s, { issue: 99, role: "implementer", run: "closed1", provider: "claude", backend: { kind: "memory", agentId: "agent-9" } }, now);
  // Agent run older than two days: dropped (live old runs come from the index, not the facts).
  const old = mkRun(s, { issue: 12, role: "planner", run: "old1", provider: "claude", backend: { kind: "memory", agentId: "agent-old" } }, now - 3 * 86_400_000);
  setRun(s, old, { times: { admitted: new Date(now - 3 * 86_400_000).toISOString(), starting: null, started: null, ended: null, reported: null, published: null, recorded: null, updated: new Date(now - 3 * 86_400_000).toISOString() } });
  // Verifier run of the open PR, old: kept (verifier rows have no time limit).
  const v1 = mkRun(s, { issue: 12, pr: 30, role: "verifier", run: "v1", provider: "claude" }, now - 5 * 86_400_000);
  setRun(s, v1, {
    targetHead: HEAD,
    result: { status: "pass", head: HEAD },
    times: { admitted: new Date(now - 5 * 86_400_000).toISOString(), starting: null, started: null, ended: null, reported: null, published: null, recorded: null, updated: new Date(now - 5 * 86_400_000).toISOString() },
  });
  // Verifier run of a closed PR: dropped.
  mkRun(s, { issue: 99, pr: 99, role: "verifier", run: "vclosed", provider: "claude" }, now);
  // Run with extra fields that must not leak into the row.
  setRun(s, a1, { model: "opus", delivery: { source: "x" }, queueReason: { why: "y" }, cwd: "/tmp/secret" });

  const facts = cardFacts(s.engine, snap);
  assert.equal(facts.v, 1);
  assert.equal(facts.at, snap.at);
  assert.deepEqual(facts.runs.map((r) => r.run).sort(), ["a1", "v1"]);
  const row = facts.runs.find((r) => r.run === "a1");
  assert.deepEqual(Object.keys(row).sort(), ["attempt", "backend", "note", "phase", "provider", "reconciliation", "ref", "result", "role", "routed", "run", "state", "suspension", "targetHead", "times", "userWaitSuspended", "v", "wait"]);
  assert.deepEqual(row.backend, { agentId: "agent-1" });
  assert.deepEqual(Object.keys(row.times).sort(), ["admitted", "started", "starting", "updated"]);
  assert.equal(row.model, undefined);
  assert.equal(row.delivery, undefined);
  // Branch-linked issue numbers count as open: a run on issue 12 via PR agent/issue-12.
  const viaBranch = cardFacts(s.engine, { ...snap, issues: [] });
  assert.ok(viaBranch.runs.some((r) => r.run === "a1"), "branch-linked issue counts as open");
});

test("recordCardFacts: a dry run writes nothing; a tick with a snapshot writes the file", async (t) => {
  const issues = [item(12, ["Ready", "Priority:P1"])];
  const s = setup(t, { issues, prs: [] });
  s.engine.config = { ...config, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, enabled: false } } };
  s.store = attachStore(t, s.engine);
  mkRun(s, { issue: 12, role: "implementer", run: "a1", provider: "claude", backend: { kind: "memory", agentId: "agent-1" } });
  const file = path.join(s.dir, "card-facts.json");
  await tick({ ...s.engine, dryRun: true });
  assert.equal(fs.existsSync(file), false);
  const res = await tick(s.engine);
  assert.ok(!res.errors?.length, JSON.stringify(res.errors));
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(written.v, 1);
  assert.ok(written.runs.some((r) => r.run === "a1"));
  assert.equal(recordCardFacts({ ...s.engine, dryRun: true }, snapOf(s, issues, [])), null);
});

test("pendingReviewJobs parity: indexed records plus facts rows give the same jobs as every run", (t) => {
  const s = setup(t, { issues: [], prs: [] });
  const e = s.engine;
  const open = (extra = {}) => ({ number: 30, title: "PR", isDraft: false, headRefName: "agent/issue-12", headRefOid: HEAD, labels: names(["PendingReview"]), comments: [], complete: true, headAt: "2026-12-06T09:00:00Z", ...extra });
  const snap = { prs: [open()], issues: [{ number: 12, labels: names(["PendingReview"]) }] };
  const base = { role: "verifier", ref: { issue: 12, pr: 30 }, times: { admitted: "2026-12-06T09:40:00Z", updated: "2026-12-06T09:40:00Z" } };
  const full = [
    // Current-head wait: covered, no job either way.
    { ...base, run: "w1", state: "running", wait: { head: HEAD } },
    // Completed current-head result: covered.
    { ...base, run: "r1", state: "recorded", targetHead: HEAD, result: { status: "pass", head: HEAD }, routed: { next: "none" } },
    // Mismatch reconciliation on the head: a job either way.
    { ...base, run: "r2", state: "recorded", targetHead: HEAD, result: { status: "pass", head: HEAD }, reconciliation: { status: "mismatch" }, routed: { next: "none" } },
    // Obsolete target head with a stalled route: covered.
    { ...base, run: "r3", state: "recorded", targetHead: NEW_HEAD, result: { status: "pass", head: NEW_HEAD }, routed: { next: "decision" }, times: { admitted: "2026-12-06T09:50:00Z", updated: "2026-12-06T09:50:00Z" } },
    // Stalled route on the current head: covered.
    { ...base, run: "r4", state: "recorded", targetHead: HEAD, result: { status: "pass", head: HEAD }, routed: { next: "stall" }, times: { admitted: "2026-12-06T09:50:00Z", updated: "2026-12-06T09:50:00Z" } },
  ];
  const indexed = [full[0]];
  const facts = full.slice(1).map((r) => compactRun({ v: 2, phase: "verify", provider: null, attempt: 1, backend: null, wait: null, suspension: null, note: null, ...r }));
  assert.deepEqual(
    pendingReviewJobs(e, snap, [...indexed, ...facts]),
    pendingReviewJobs(e, snap, full),
  );
  // A wait for the current head and a completed current-head result each cover the PR on their own.
  assert.deepEqual(pendingReviewJobs(e, snap, [full[0]]), []);
  assert.deepEqual(pendingReviewJobs(e, snap, [compactRun({ v: 2, phase: "verify", provider: null, attempt: 1, backend: null, wait: null, suspension: null, note: null, ...full[1] })]), []);
});
