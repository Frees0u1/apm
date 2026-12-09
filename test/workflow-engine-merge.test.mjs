// The engine merge (workflow/spec/merge.md, docs/architecture-v3 section 8): the gate on the current head (strict
// approval, the verifier's verdict, green checks), the merge pinned to that head, the cleanup, and how a failed merge is
// routed (sync-main to the bound implementer, Blocked for a stand-alone PR, back-off, a head that moved).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { approvalOf, mergeFailure, mergeGate, mergeNow, mergeStep, readMerge, readMerges } from "../workflow/lib/engine/merge.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { invariant } from "../workflow/lib/rules.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/repo" };
const H = "a".repeat(40);
const H2 = "b".repeat(40);
const green = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];
const approve = (commit = H, login = "alice", at = "2026-12-06T10:00:00Z") => ({ login, approved: true, changes: false, commit, at, body: "", bot: false });
const report = (status, head = H, at = "2026-12-06T09:30:00Z") => ({
  body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: 12, pr: 30, status, next: status === "pass" ? "maintainer" : status === "fail" ? "implementer" : "maintainer", needs: status === "needs-user" ? "which?" : null, summary: "s", head })}\n\`\`\``,
  at, login: "alice", bot: false,
});
const prOf = (extra = {}) => ({
  number: 30, title: "Add export", isDraft: false, isCrossRepository: false, author: { login: "bot" }, headRefName: "agent/issue-12", headRefOid: H,
  baseRefName: "main", headAt: "2026-12-06T09:00:00Z", labels: [{ name: "PendingReview" }], comments: [report("pass")], reviewItems: [approve()],
  statusCheckRollup: green, complete: true, ...extra,
});
const snapOf = (prs, issues = [{ number: 12, labels: [{ name: "PendingReview" }] }]) => ({ at: "2026-12-06T10:05:00Z", defaultBranch: "main", issues, prs });

// A gh layer that records every call; `fail` makes `gh pr merge` throw the given error.
function fakeGh({ fail = null, merged = true } = {}) {
  const calls = [];
  const states = [];
  const comments = [];
  const issue = { state: "open", labels: [] };
  return {
    calls, states, comments, issue,
    gh: (...args) => {
      calls.push(args.join(" "));
      if (args[0] === "pr" && args[1] === "merge" && fail) throw Object.assign(new Error(fail), { stderr: fail });
      return "";
    },
    json: (...args) => {
      if (args[0] === "api" && /issues\/\d+$/.test(args[1])) return issue;
      if (args[0] === "pr" && args[1] === "view") return { state: !fail && merged ? "MERGED" : "OPEN", mergeCommit: { oid: "c".repeat(40) }, baseRefName: "main", files: [{ path: "a.js" }], changedFiles: 1 };
      return null;
    },
    comment: (n, body) => comments.push([n, body]),
    setState: (n, _states, to) => states.push([n, to]),
    issueItems: () => [],
  };
}

function engineFor(t, gh, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:05:00Z");
  const archived = [];
  const engine = {
    dir, repo: "acme/widgets", config, now: () => clock, mergeGh: gh, store: null, gh: null,
    backends: { memory: { archive: async (h) => archived.push(h.agentId), archiveWorkspace: async () => {} } },
    ...extra,
  };
  return { dir, engine, archived, advance: (ms) => (clock += ms) };
}

test("merge gate: strict approval of the current head, the verifier's verdict, green checks", () => {
  const gate = (pr, snap = snapOf([pr])) => mergeGate(pr, { config, snap, items: pr.comments });
  assert.deepEqual(gate(prOf()), { ok: true, approval: { by: "alice", sha: H, at: "2026-12-06T10:00:00Z" }, verdict: "pass" });
  // Strict approval: none, a stranger's, or one on an older commit does not count; a later change request takes it back.
  assert.match(gate(prOf({ reviewItems: [] })).why, /no maintainer approval of head aaaaaaaaaaaa/);
  assert.equal(gate(prOf({ reviewItems: [approve(H, "mallory")] })).ok, false);
  assert.equal(gate(prOf({ reviewItems: [approve(H2)] })).ok, false, "an approval does not carry over to a new head");
  assert.equal(gate(prOf({ reviewItems: [approve(), { login: "alice", approved: false, changes: true, commit: H, at: "2026-12-06T10:01:00Z" }] })).ok, false);
  // A maintainer's own PR: /approve after the head commit; one before it is stale.
  const own = (at) => prOf({ author: { login: "alice" }, reviewItems: [], comments: [report("pass"), { body: "/approve", at, login: "alice", bot: false }] });
  assert.equal(approvalOf(own("2026-12-06T09:10:00Z"), config).by, "alice");
  assert.equal(approvalOf(own("2026-12-06T08:00:00Z"), config), null);
  // The verdict on this head: fail or a question holds it; none means the maintainer approved anyway.
  assert.match(gate(prOf({ comments: [report("fail")] })).why, /verifier failed head/);
  assert.match(gate(prOf({ comments: [report("needs-user")] })).why, /asked the maintainer/);
  assert.equal(gate(prOf({ comments: [] })).verdict, "approved without a verdict");
  assert.equal(gate(prOf({ comments: [report("fail", H2)] })).ok, true, "a verdict on another head does not count");
  // Checks: pending waits, red holds, none passes.
  assert.deepEqual(gate(prOf({ statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: null }] })), { ok: false, wait: true, why: "checks pending" });
  assert.match(gate(prOf({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })).why, /checks failed/);
  assert.equal(gate(prOf({ statusCheckRollup: [] })).ok, true);
  // Never: a draft, a fork, another base, Manual, Blocked or Working on the PR or its issue.
  assert.equal(gate(prOf({ isDraft: true })).ok, false);
  assert.equal(gate(prOf({ isCrossRepository: true })).ok, false);
  assert.match(gate(prOf({ baseRefName: "release" })).why, /targets release/);
  assert.equal(gate(prOf(), snapOf([prOf()], [{ number: 12, labels: [{ name: "Blocked" }] }])).ok, false);
  assert.equal(gate(prOf(), snapOf([prOf()], [{ number: 12, labels: [{ name: "Manual" }] }])).ok, false);
  assert.equal(gate(prOf({ labels: [{ name: "Working" }] })).ok, false);
});

test("merge failure kinds: transient back-off, a moved head, everything else is GitHub's refusal", () => {
  assert.equal(mergeFailure(new Error("HTTP 502: Bad Gateway")), "transient");
  assert.equal(mergeFailure(new Error("API rate limit exceeded for installation")), "transient");
  assert.equal(mergeFailure(new Error("Head branch was modified. Review and try the merge again.")), "moved");
  assert.equal(mergeFailure(new Error("Pull request is not mergeable: the merge commit cannot be cleanly created.")), "refused");
  assert.equal(mergeFailure(new Error("the head branch is not up to date with the base branch")), "refused");
});

test("merge step: merges the approved green head pinned to it, cleans up, retires the binding and records one merged event", async (t) => {
  const gh = fakeGh();
  const { dir, engine, archived } = engineFor(t, gh);
  impl.bindAgent(dir, 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const out = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(out.length, 1);
  assert.equal(out[0].state, "merged");
  assert.equal(out[0].approvedBy, "alice");
  assert.ok(gh.calls.includes(`pr merge 30 --squash --match-head-commit ${H}`), gh.calls.join("\n"));
  assert.ok(gh.calls.includes("api -X DELETE repos/{owner}/{repo}/git/refs/heads/agent/issue-12"));
  assert.ok(gh.calls.includes("issue close 12"));
  assert.match(gh.comments.find(([n]) => n === 12)[1], /^<!-- apm:done -->/);
  assert.deepEqual(gh.states, [[12, null], [30, null]]);
  assert.equal(impl.readBinding(dir, 12), null, "the binding is retired");
  assert.deepEqual(archived, ["impl-12"]);
  const merged = readEvents(dir, { kind: "merged" });
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].pr, merged[0].issue, merged[0].sha, merged[0].files], [30, 12, "c".repeat(40), ["a.js"]]);
  assert.deepEqual(readMerges(dir), {});
  // Nothing again: the PR is gone from the next snapshot.
  assert.deepEqual(await mergeStep(engine, snapOf([])), []);
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
});

test("merge step: pending checks wait, a red head or a missing approval never calls gh pr merge", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const pending = prOf({ statusCheckRollup: [{ name: "test", status: "QUEUED", conclusion: null }] });
  assert.deepEqual(await mergeStep(engine, snapOf([pending])), [{ pr: 30, state: "waiting", why: "checks pending" }]);
  assert.deepEqual(await mergeStep(engine, snapOf([prOf({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })])), []);
  assert.deepEqual(await mergeStep(engine, snapOf([prOf({ reviewItems: [approve(H2)] })])), []);
  assert.deepEqual(gh.calls, []);
  // The issue's implementer is mid-turn (it may push): the merge waits for its handover.
  impl.bindAgent(engine.dir, 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  impl.beginTurn(engine.dir, 12, { run: "t1", kind: "ci-fix", head: H, events: [] }, engine.now());
  assert.deepEqual(await mergeStep(engine, snapOf([prOf()])), [{ pr: 30, state: "waiting", why: "the implementer is in a ci-fix turn" }]);
  assert.deepEqual(gh.calls, []);
  // No merging identity (or a dry run): the engine merges nothing.
  assert.deepEqual(await mergeStep({ ...engine, mergeGh: null }, snapOf([prOf()])), []);
});

test("merge step: GitHub's refusal goes to the bound implementer as a sync-main turn, once per head", async (t) => {
  const raw = "GraphQL: Pull Request is not mergeable (mergePullRequest)";
  const gh = fakeGh({ fail: raw });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(dir, 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual([o.state, o.routed], ["refused", "sync-main"]);
  const inbox = impl.readBinding(dir, 12).inbox;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, "sync-main");
  assert.equal(inbox[0].head, H);
  assert.ok(inbox[0].text.includes(raw), "GitHub's own words reach the implementer");
  assert.equal(readMerge(dir, 30).state, "refused");
  // The refused head is not tried again; a new head (after the sync) clears the record.
  assert.deepEqual(await mergeStep(engine, snapOf([prOf()])), []);
  assert.equal(gh.calls.filter((c) => c.startsWith("pr merge")).length, 1);
  await mergeStep(engine, snapOf([prOf({ headRefOid: H2, reviewItems: [] })]));
  assert.equal(readMerge(dir, 30), null);
});

test("merge step: a stand-alone PR GitHub refused goes to Blocked with GitHub's words", async (t) => {
  const gh = fakeGh({ fail: "Required status check \"e2e\" is expected." });
  const { dir, engine } = engineFor(t, gh);
  const [o] = await mergeStep(engine, snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []));
  assert.deepEqual([o.state, o.routed], ["refused", "blocked"]);
  assert.deepEqual(gh.states, [[44, "Blocked"]]);
  assert.match(gh.comments[0][1], /^<!-- apm:blocked -->[\s\S]*Required status check "e2e" is expected\./);
  assert.deepEqual(impl.listBindings(dir), []);
});

test("merge step: a rate limit backs off, a moved head drops the intent, a merge gh lost the reply to still finishes", async (t) => {
  const gh = fakeGh({ fail: "HTTP 403: API rate limit exceeded" });
  const { dir, engine, advance } = engineFor(t, gh);
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(o.state, "waiting");
  assert.equal(readMerge(dir, 30).attempts, 1);
  advance(30_000);
  const [w] = await mergeStep(engine, snapOf([prOf()]));
  assert.match(w.why, /backing off until/);
  assert.equal(gh.calls.filter((c) => c.startsWith("pr merge")).length, 1);
  advance(60_000);
  await mergeStep(engine, snapOf([prOf()]));
  assert.equal(readMerge(dir, 30).attempts, 2);

  const moved = fakeGh({ fail: "Head branch was modified. Review and try the merge again." });
  const m = engineFor(t, moved);
  const [mo] = await mergeStep(m.engine, snapOf([prOf()]));
  assert.equal(mo.state, "moved");
  assert.equal(readMerge(m.dir, 30), null);

  const lost = fakeGh({ fail: "connection reset" });
  lost.json = (...args) => (args[0] === "pr" ? { state: "MERGED", mergeCommit: { oid: "d".repeat(40) }, baseRefName: "main", files: [], changedFiles: 0 } : { state: "open" });
  const l = engineFor(t, lost);
  const [lo] = await mergeStep(l.engine, snapOf([prOf()]));
  assert.equal(lo.state, "merged");
  assert.equal(readEvents(l.dir, { kind: "merged" })[0].sha, "d".repeat(40));
});

test("apm-flow merge: the same gate on a live read; not-ready names why", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = {
    json: (...args) => (args[0] === "pr"
      ? { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: "" }] }
      : { state: "open", labels: [] }),
    prItems: () => [approve()],
    issueItems: () => [report("pass")],
    defaultBranch: () => "main",
  };
  assert.deepEqual(await mergeNow(engine, 30, { gh, read }), { pr: 30, state: "not-ready", why: "checks pending" });
  assert.deepEqual(gh.calls, []);
});

test("Tier 0: no agent role may merge, by gh, the merge API or apm-flow merge", () => {
  const cmd = (line) => ({ kind: "command", cmd: line, words: line.split(" ") });
  for (const role of ["implementer", "verifier", "planner", "reviewer", "setup", "overseer"]) {
    assert.equal(invariant(cmd(`gh pr merge 30 --squash --match-head-commit ${H}`), role), "merge-engine-only", role);
    assert.equal(invariant(cmd("gh api -X PUT repos/acme/widgets/pulls/30/merge"), role), "merge-engine-only", role);
    assert.equal(invariant(cmd("apm-flow merge 30"), role), "merge-engine-only", role);
  }
});
