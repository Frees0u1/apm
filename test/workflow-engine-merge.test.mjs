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
import * as runs from "../workflow/lib/engine/runs.mjs";
import { pendingReviewJobs } from "../workflow/lib/engine/delivery.mjs";
import { fill } from "../workflow/lib/engine/queue.mjs";
import { decide, markApplied, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { duplicateOf, prLink } from "../workflow/lib/engine/link.mjs";
import { approvalOf, editMerge, MERGE_ATTEMPTS, mergeFailure, mergeGate, mergeNow, mergeStep, readMerge, readMerges, recordMerged, retryMerge, SYNC_ATTEMPTS } from "../workflow/lib/engine/merge.mjs";
import { formatMergeQueue, HOLDS, latestApproval, mergeQueue, queueView, readMergeQueue, RECENT_MERGES_MS, recentMerges, recordMergeQueue, resolveQueueStage } from "../workflow/lib/engine/merge-queue.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { CHECKS_GRACE_MS, ciState, markHeadsSeen } from "../workflow/lib/engine/snapshot.mjs";
import { appendEvent, readEvents } from "../workflow/lib/engine/store.mjs";
import { ciRedEvents } from "../workflow/lib/engine/tick.mjs";
import { compile } from "../workflow/lib/policy.mjs";import { userSignal } from "../workflow/lib/protocol.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import { invariant } from "../workflow/lib/rules.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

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
  baseRefName: "main", headAt: "2026-12-06T09:00:00Z", headSeenAt: "2026-12-06T09:01:00Z", labels: [{ name: "PendingReview" }], comments: [report("pass")], reviewItems: [approve()],
  statusCheckRollup: green, complete: true, ...extra,
});
const snapOf = (prs, issues = [{ number: 12, labels: [{ name: "PendingReview" }] }]) => ({ at: "2026-12-06T10:05:00Z", defaultBranch: "main", issues, prs });

// A gh layer that records every call; `fail` makes `gh pr merge` throw the given error.
function fakeGh({ fail = null, merged = true, body = "Closes #12", closes = [12] } = {}) {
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
      if (args[0] === "api" && /compare\/main\.\.\.\w+$/.test(args[1])) return { behind_by: 0 };
      if (args[0] === "pr" && args[1] === "view") return { state: !fail && merged ? "MERGED" : "OPEN", title: "Add export", body, closingIssuesReferences: closes.map((number) => ({ number })), mergeCommit: { oid: "c".repeat(40) }, baseRefName: "main", files: [{ path: "a.js" }], changedFiles: 1 };
      return null;
    },
    comment: (n, text) => comments.push([n, text]),
    setState: (n, _states, to) => states.push([n, to]),
    issueItems: (n) => comments.filter(([i]) => i === n).map(([, text]) => ({ body: text })),
  };
}

function engineFor(t, gh, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:05:00Z");
  const archived = [];
  const engine = {
    dir, state: filesState(dir), repo: "acme/widgets", config, now: () => clock, mergeGh: gh, store: null, gh: null,
    backends: { memory: { archive: async (h) => archived.push(h.agentId), archiveWorkspace: async () => {} } },
    ...extra,
  };
  return { dir, engine, archived, advance: (ms) => (clock += ms) };
}

test("merge gate: strict approval of the current head, the verifier's verdict, green checks", () => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const gate = (pr, snap = snapOf([pr]), now = NOW) => mergeGate(pr, { config, snap, items: pr.comments, now });
  assert.deepEqual(gate(prOf()), { ok: true, approval: { by: "alice", sha: H, at: "2026-12-06T10:00:00Z" }, verdict: "pass" });
  // Strict approval: none, a stranger's, or one on an older commit does not count; a later change request takes it back.
  assert.match(gate(prOf({ reviewItems: [] })).why, /no maintainer approval of head aaaaaaaaaaaa/);
  assert.equal(gate(prOf({ reviewItems: [approve(H, "mallory")] })).ok, false);
  assert.equal(gate(prOf({ reviewItems: [approve(H2)] })).ok, false, "an approval does not carry over to a new head");
  assert.equal(gate(prOf({ reviewItems: [approve(), { login: "alice", approved: false, changes: true, commit: H, at: "2026-12-06T10:01:00Z" }] })).ok, false);
  // A maintainer's own PR: /approve after the engine first saw the head; one before it is stale.
  const own = (at, extra = {}) => prOf({ author: { login: "alice" }, reviewItems: [], comments: [report("pass"), { body: "/approve", at, login: "alice", bot: false }], ...extra });
  assert.equal(approvalOf(own("2026-12-06T09:10:00Z"), config).by, "alice");
  assert.equal(approvalOf(own("2026-12-06T08:00:00Z"), config), null);
  // The head was committed at 10:00 but pushed (first seen) at 10:10; a /approve at 10:05 was about the previous head.
  assert.equal(approvalOf(own("2026-12-06T10:05:00Z", { headAt: "2026-12-06T10:00:00Z", headSeenAt: "2026-12-06T10:10:30Z" }), config), null);
  assert.equal(approvalOf(own("2026-12-06T10:05:00Z", { headSeenAt: null }), config), null, "a head the engine never saw takes no approve command");
  // The maintainer wrote after approving (feedback, /reject, a change request): the implementer answers first.
  const later = (item) => gate(prOf({ comments: [report("pass"), { login: "alice", bot: false, at: "2026-12-06T10:02:00Z", ...item }] }));
  assert.match(later({ body: "one more thing: fix X" }).why, /alice wrote after approving head/);
  assert.equal(later({ body: "/reject" }).ok, false);
  assert.equal(later({ body: "[claude] done" }).ok, true, "an agent's text under the maintainer's login is not the maintainer's word");
  assert.equal(later({ body: "/approve" }).ok, true);
  // The verdict on this head: fail or a question holds it; none means the maintainer approved anyway.
  assert.match(gate(prOf({ comments: [report("fail")] })).why, /verifier failed head/);
  assert.match(gate(prOf({ comments: [report("needs-user")] })).why, /asked the maintainer/);
  assert.equal(gate(prOf({ comments: [] })).verdict, "approved without a verdict");
  assert.equal(gate(prOf({ comments: [report("fail", H2)] })).ok, true, "a verdict on another head does not count");
  // Checks: pending waits, red holds (also cancelled, stale, action required, or a FAILURE rollup listing no red check).
  assert.deepEqual(gate(prOf({ statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: null }] })), { ok: false, wait: true, why: "checks pending" });
  for (const conclusion of ["FAILURE", "CANCELLED", "ACTION_REQUIRED", "STALE", "TIMED_OUT"]) {
    assert.match(gate(prOf({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion }] })).why, /checks failed/, conclusion);
  }
  assert.equal(ciState(prOf({ statusCheckRollup: [...green, { __typename: "StatusContext", context: "ci/x", state: "ERROR" }] })), "red");
  assert.equal(ciState(prOf({ checkState: "FAILURE" })), "red", "GitHub's rollup is red though no listed check is");
  // No checks: a head just pushed waits for CI to register its runs; one seen without any for the grace period merges.
  assert.deepEqual(gate(prOf({ statusCheckRollup: [], headSeenAt: "2026-12-06T10:04:00Z" })), { ok: false, wait: true, why: "no checks yet on head aaaaaaaaaaaa" });
  assert.equal(gate(prOf({ statusCheckRollup: [], headSeenAt: null })).ok, false);
  assert.equal(gate(prOf({ statusCheckRollup: [], headSeenAt: new Date(NOW - CHECKS_GRACE_MS).toISOString() })).ok, true);
  // Never: a draft, a fork, another base, Blocked or Working on the PR or its issue.
  assert.equal(gate(prOf({ isDraft: true })).ok, false);
  assert.equal(gate(prOf({ isCrossRepository: true })).ok, false);
  assert.match(gate(prOf({ baseRefName: "release" })).why, /targets release/);
  assert.equal(gate(prOf(), snapOf([prOf()], [{ number: 12, labels: [{ name: "Blocked" }] }])).ok, false);
  // Manual no longer holds: the engine merges a Manual PR under the same rules.
  assert.equal(gate(prOf(), snapOf([prOf()], [{ number: 12, labels: [{ name: "Manual" }] }])).ok, true);
  assert.equal(gate(prOf({ labels: [{ name: "Working" }] })).ok, false);
});

test("merge failure kinds: transient back-off, a moved head, everything else is GitHub's refusal", () => {
  assert.equal(mergeFailure(new Error("HTTP 502: Bad Gateway")), "transient");
  assert.equal(mergeFailure(new Error("API rate limit exceeded for installation")), "transient");
  assert.equal(mergeFailure(new Error("Head branch was modified. Review and try the merge again.")), "moved");
  assert.equal(mergeFailure(new Error("Pull request is not mergeable: the merge commit cannot be cleanly created.")), "refused");
  assert.equal(mergeFailure(new Error("the head branch is not up to date with the base branch")), "refused");
  // A PR number is not an HTTP status.
  assert.equal(mergeFailure(new Error("Pull request acme/widgets#502 is not mergeable: the merge commit cannot be cleanly created.")), "refused");
  assert.equal(mergeFailure(new Error("gh: Service Unavailable (HTTP 503)")), "transient");
});

test("merge warns when memory stays over the limit", async (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  engine.config.root = dir;
  engine.config.verifierMemory = "memory.md";
  fs.writeFileSync(path.join(dir, "memory.md"), "x".repeat(8001));
  const [result] = await mergeStep(engine, snapOf([prOf()]));
  assert.match(result.leftovers.join(), /apm-flow memory prune/);
});

test("merge step: merges the approved green head pinned to it, cleans up, retires the binding and records one merged event", async (t) => {
  const gh = fakeGh();
  const { dir, engine, archived } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const out = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(out.length, 1);
  assert.equal(out[0].state, "merged");
  assert.equal(out[0].approvedBy, "alice");
  assert.ok(gh.calls.includes(`pr merge 30 --squash --match-head-commit ${H}`), gh.calls.join("\n"));
  assert.ok(gh.calls.includes("api -X DELETE repos/{owner}/{repo}/git/refs/heads/agent/issue-12"));
  assert.ok(gh.calls.includes("issue close 12"));
  assert.match(gh.comments.find(([n]) => n === 12)[1], /^<!-- apm:done -->/);
  assert.deepEqual(gh.states, [[12, null], [30, null]]);
  assert.equal(impl.readBinding(filesState(dir), 12), null, "the binding is retired");
  assert.deepEqual(archived, ["impl-12"]);
  const merged = readEvents(dir, { kind: "merged" });
  assert.equal(merged.length, 1);
  assert.deepEqual([merged[0].pr, merged[0].issue, merged[0].sha, merged[0].files], [30, 12, "c".repeat(40), ["a.js"]]);
  assert.deepEqual(readMerges(filesState(dir)), {});
  // Nothing again: the PR is gone from the next snapshot.
  assert.deepEqual(await mergeStep(engine, snapOf([])), []);
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
});

test("merge step: the cleanup hands setState the labels it already read, the issue's and the PR's from the facts (#2446 AC-5)", async (t) => {
  const gh = fakeGh();
  const json = gh.json;
  gh.json = (...a) => {
    const r = json(...a);
    if (a[0] === "pr" && a[1] === "view") return { ...r, labels: [{ name: "PendingReview" }] };
    return a[0] === "api" && /issues\/12$/.test(a[1]) ? { ...r, labels: [{ name: "PendingReview" }, { name: "Size:M" }] } : r;
  };
  const given = [];
  gh.setState = (n, _states, to, opts) => given.push([n, to, opts?.have]);
  const { engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual(given, [[12, null, ["PendingReview", "Size:M"]], [30, null, ["PendingReview"]]]);
});

test("merge step: the cleanup passes the old PendingDesign name on GitHub, so setState can remove it (#2860)", async (t) => {
  const gh = fakeGh();
  const json = gh.json;
  gh.json = (...a) => {
    const r = json(...a);
    if (a[0] === "pr" && a[1] === "view") return { ...r, labels: [{ name: "PendingDesign" }] };
    return a[0] === "api" && /issues\/12$/.test(a[1]) ? { ...r, labels: [{ name: "PendingDesign" }] } : r;
  };
  const given = [];
  gh.setState = (n, _states, to, opts) => given.push([n, to, opts?.have]);
  const { engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual(given, [[12, null, ["PendingDesign"]], [30, null, ["PendingDesign"]]]);
});

test("apm-flow merge: one batched read gives the items, the default branch and the closing issues, so no per-issue read (#2446 AC-5)", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const calls = [];
  const read = {
    json: (...args) => {
      calls.push(args.join(" "));
      return args[0] === "pr"
        ? { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: "" }], closingIssuesReferences: [{ number: 12 }] }
        : { state: "open", labels: [], behind_by: 0 };
    },
    prBundle: () => ({ parts: { comments: [report("pass")], reviews: [approve()], inline: [] }, defaultBranch: "main", closing: [{ number: 12, state: "open", labels: [{ name: "Ready" }] }] }),
    prItems: () => { throw new Error("the bundle replaces prItems"); },
    issueItems: () => { throw new Error("the bundle's comments replace issueItems"); },
    defaultBranch: () => { throw new Error("the bundle holds the default branch"); },
  };
  assert.deepEqual(await mergeNow(engine, 30, { gh, read }), { pr: 30, state: "not-ready", why: "checks pending" });
  assert.deepEqual(calls.filter((c) => c.startsWith("api")), [], "the closing issue's state and labels came with the bundle");
});

test("merge step: a PR with Refs and no closing reference keeps its issue open in Ready with one stage-accepted comment", async (t) => {
  const gh = fakeGh({ body: "Design.\n\nRefs #12", closes: [] });
  const { dir, engine, archived } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const out = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(out[0].state, "merged");
  assert.ok(!gh.calls.includes("issue close 12"), "the issue stays open");
  const posted = gh.comments.filter(([n]) => n === 12).map(([, b]) => b);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /^<!-- apm:stage-accepted -->\nMerged stage PR #30 at c{40} /);
  assert.ok(!posted.some((b) => b.includes("apm:done")), "no done comment");
  assert.deepEqual(gh.states, [[12, "Ready"], [30, null]]);
  assert.equal(impl.readBinding(filesState(dir), 12), null, "the binding is retired");
  assert.deepEqual(archived, ["impl-12"]);
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
});

test("merge step: a cleanup retry posts the stage comment once", async (t) => {
  const gh = fakeGh({ body: "Refs #12", closes: [] });
  gh.comments.push([12, "<!-- apm:stage-accepted -->\nMerged stage PR #30 at x by the APM engine."]);
  const { engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  assert.equal(gh.comments.filter(([n]) => n === 12).length, 1);
  assert.deepEqual(gh.states, [[12, "Ready"], [30, null]]);
});

test("merge step: a Refs PR whose issue is already closed takes the close path: no stage comment, label cleared", async (t) => {
  const gh = fakeGh({ body: "Refs #12", closes: [] });
  gh.issue.state = "closed";
  const { engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual(gh.comments.filter(([n]) => n === 12), [], "no stage comment on a closed issue");
  assert.ok(!gh.calls.includes("issue close 12"));
  assert.deepEqual(gh.states, [[12, null], [30, null]]);
});

test("merge step: facts saved before `closes` existed close the issue, even with (#n) in the title", async (t) => {
  const gh = fakeGh();
  const legacy = { merged: true, sha: "c".repeat(40), title: "Add export (#12)", base: "main", files: ["a.js"] };
  const { engine } = engineFor(t, gh, { mergedFacts: () => legacy });
  await mergeStep(engine, snapOf([prOf()]));
  assert.ok(gh.calls.includes("issue close 12"));
  assert.match(gh.comments.find(([n]) => n === 12)[1], /^<!-- apm:done -->/);
  assert.deepEqual(gh.states, [[12, null], [30, null]]);
});

test("merge step: a PR with Closes, or with no reference to the issue, still closes it", async (t) => {
  for (const [body, closes] of [["Closes #12", [12]], ["Refs #12\n\nCloses #12", [12]], ["Does a thing.", []], ["Closes #12 (lagging closing references)", []]]) {
    const gh = fakeGh({ body, closes });
    const { engine } = engineFor(t, gh);
    await mergeStep(engine, snapOf([prOf()]));
    assert.ok(gh.calls.includes("issue close 12"), body);
    assert.match(gh.comments.find(([n]) => n === 12)[1], /^<!-- apm:done -->/);
    assert.deepEqual(gh.states, [[12, null], [30, null]]);
  }
});

test("merge step: the merged event carries the origin, size and domain of the closed issue", async (t) => {
  const gh = fakeGh();
  gh.issue.user = { type: "Bot" };
  gh.issue.title = "[claude] secret title";
  gh.issue.labels = [{ name: "Size:M" }, { name: "Area:Kit" }];
  const withArea = { ...config, labels: [...config.labels, { name: "Area:Kit", group: "area" }] };
  const { dir, engine } = engineFor(t, gh, { config: withArea });
  await mergeStep(engine, snapOf([prOf()]));
  const [m] = readEvents(dir, { kind: "merged" });
  assert.deepEqual([m.origin, m.size, m.domain], ["generated", "M", "Kit"]);
  assert.doesNotMatch(JSON.stringify(m), /secret/);
});

test("merge step: the merged event and the record carry the diff facts, priority, Epic and rework of the row (#2484)", async (t) => {
  const gh = fakeGh();
  gh.issue.number = 12;
  gh.issue.body = "Part of #5.";
  gh.issue.labels = [{ name: "Priority:P1" }];
  const view = gh.json;
  gh.json = (...args) => {
    if (args[0] === "api" && args[1] === "repos/{owner}/{repo}/issues/5") return { number: 5, state: "open", labels: [{ name: "Epic" }], body: "" };
    const out = view(...args);
    return args[0] === "pr" && args[1] === "view" ? { ...out, commits: [{}, {}, {}], additions: 120, deletions: 45 } : out;
  };
  const withPriority = { ...config, labels: [...config.labels.filter((l) => l.group !== "priority"), { name: "Priority:P1", group: "priority" }] };
  const { dir, engine } = engineFor(t, gh, { config: withPriority });
  const at = new Date(engine.now()).toISOString();
  const old = new Date(engine.now() - 60 * 86_400_000).toISOString();
  const rework = (run, phase, state, ref = { issue: 12, pr: 30 }, admitted = at) => runs.createRun(engine.dir, { v: 2, run, role: "implementer", phase, ref, state, routed: true, times: { admitted } }, engine.now());
  rework("r1", "implement", "recorded");
  rework("r2", "revise", "recorded");
  rework("r3", "ci-fix", "published");
  rework("r4", "revise", "failed");
  rework("r5", "revise", "recorded", { issue: 12, pr: 31 }); // a stage PR of the same issue: not a round of PR 30
  rework("r6", "review-fix", "recorded", { issue: 12, pr: 30 }, old); // older than 30 days, still retained: a round
  rework("r7", "revise", "recorded", { issue: 12 }); // no PR yet: counts for the issue
  engine.state.doc("merge-queue").set({ v: 2, prs: [], holds: [], recentMerged: [] });
  await mergeStep(engine, snapOf([prOf()]));
  const [m] = readEvents(dir, { kind: "merged" });
  assert.deepEqual([m.commits, m.additions, m.deletions, m.priority, m.epic, m.rework], [3, 120, 45, "P1", true, 4], "rework counts the settled rework runs of this PR (r2, r3, r6) and of the issue before a PR (r7)");
  const [entry] = queueView(engine.state, engine.now()).merged;
  assert.deepEqual([entry.commits, entry.additions, entry.deletions, entry.priority, entry.epic, entry.rework], [3, 120, 45, "P1", true, 4]);
});

test("merge step: a PR with 100 listed commits gets GitHub's own count, and a failed count read keeps 100 (#2484)", async (t) => {
  for (const [count, want] of [[125, 125], [null, 100]]) {
    const gh = fakeGh();
    const view = gh.json;
    gh.json = (...args) => {
      if (args[0] === "api" && /pulls\/30$/.test(args[1])) {
        if (count === null) throw new Error("down");
        return { commits: count };
      }
      const out = view(...args);
      return args[0] === "pr" && args[1] === "view" ? { ...out, commits: Array.from({ length: 100 }, () => ({})) } : out;
    };
    const { dir, engine } = engineFor(t, gh);
    engine.state.doc("merge-queue").set({ v: 2, prs: [], holds: [], recentMerged: [] });
    await mergeStep(engine, snapOf([prOf()]));
    assert.equal(readEvents(dir, { kind: "merged" })[0].commits, want);
  }
});

test("merge step: a merge with no facts keeps the legacy shape of the event and the record (#2484)", async (t) => {
  const gh = fakeGh();
  const { dir, engine } = engineFor(t, gh);
  engine.state.doc("merge-queue").set({ v: 2, prs: [], holds: [], recentMerged: [] });
  await mergeStep(engine, snapOf([prOf()]));
  const [m] = readEvents(dir, { kind: "merged" });
  for (const k of ["commits", "additions", "deletions", "priority", "epic", "rework"]) assert.equal(k in m, false, k);
  assert.deepEqual(Object.keys(queueView(engine.state, engine.now()).merged[0]).sort(), ["at", "issue", "pr", "sha", "title"]);
});

test("merge step: a failed issue read still completes the merge and the event, with no delivery fields", async (t) => {
  const gh = fakeGh();
  const read = gh.json;
  gh.json = (...args) => {
    if (args[0] === "api" && /issues\/\d+$/.test(args[1])) throw new Error("boom");
    return read(...args);
  };
  const { dir, engine } = engineFor(t, gh);
  const out = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(out[0].state, "merged");
  const [m] = readEvents(dir, { kind: "merged" });
  assert.equal(m.pr, 30);
  assert.equal("origin" in m, false);
  assert.equal("size" in m, false);
  assert.equal("domain" in m, false);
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
  impl.bindAgent(engine.state, 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  impl.beginTurn(engine.state, 12, { run: "t1", kind: "ci-fix", head: H, events: [] }, engine.now());
  assert.deepEqual(await mergeStep(engine, snapOf([prOf()])), [{ pr: 30, state: "waiting", why: "the implementer is in a ci-fix turn" }]);
  assert.deepEqual(gh.calls, []);
  // Events waiting in the implementer's inbox (a ci-fix, the maintainer's feedback): the merge waits too.
  impl.endTurn(engine.state, 12, "t1", "awaiting-approval", engine.now());
  assert.equal(impl.readBinding(engine.state, 12).turn, null);
  impl.postEvent(engine.state, 12, { key: "revise:x", kind: "revise", source: "maintainer", pr: 30, text: "fix X" }, engine.now());
  assert.deepEqual(await mergeStep(engine, snapOf([prOf()])), [{ pr: 30, state: "waiting", why: "the implementer has 1 event(s) waiting (revise)" }]);
  assert.deepEqual(gh.calls, []);
  // No merging identity (or a dry run): the engine merges nothing.
  assert.deepEqual(await mergeStep({ ...engine, mergeGh: null }, snapOf([prOf()])), []);
});

test("merge step: an approved head without a verdict waits while a verifier still checks it", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const pr = prOf({ comments: [] });
  runs.createRun(engine.dir, { v: 2, run: "v1", role: "verifier", ref: { issue: 12, pr: 30 }, state: "running", targetHead: pr.headRefOid, backend: { kind: "memory", agentId: "ver" }, times: { admitted: new Date(engine.now()).toISOString() } }, engine.now());
  const [w] = await mergeStep(engine, snapOf([pr]));
  assert.equal(w.state, "waiting");
  assert.match(w.why, /the verifier is still checking head/);
  assert.deepEqual(gh.calls, []);
  runs.transition(engine.dir, "v1", "cancelled", {}, engine.now());
  const [m] = await mergeStep(engine, snapOf([pr]));
  assert.equal(m.state, "merged");
});

test("merge step: GitHub's refusal goes to the bound implementer as a sync-main turn, once per head", async (t) => {
  const raw = "GraphQL: Pull Request is not mergeable (mergePullRequest)";
  const gh = fakeGh({ fail: raw });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual([o.state, o.routed], ["refused", "sync-main"]);
  const inbox = impl.readBinding(filesState(dir), 12).inbox;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, "sync-main");
  assert.equal(inbox[0].head, H);
  assert.ok(inbox[0].text.includes(raw), "GitHub's own words reach the implementer");
  // The shared sync-main text: merge, never rebase, and the merge handover rules.
  assert.equal(inbox[0].text, impl.syncMainText(`The engine could not merge PR #30 at head ${H.slice(0, 12)}. GitHub said:\n\n${raw}`, "main"));
  for (const words of [/merge it in/, /Never rebase or force-push/, /range ends at the merge head/, /git show --remerge-diff <merge commit>/, /full suite on the merge head/, /local test record name that head/, /Verification artifacts .* cover that head/, /hand back awaiting-approval/]) assert.match(inbox[0].text, words);
  assert.equal(readMerge(filesState(dir), 30).state, "refused");
  // The refused head is not tried again; a new head (after the sync) clears the record.
  assert.deepEqual(await mergeStep(engine, snapOf([prOf()])), []);
  assert.equal(gh.calls.filter((c) => c.startsWith("pr merge")).length, 1);
  await mergeStep(engine, snapOf([prOf({ headRefOid: H2, reviewItems: [] })]));
  assert.equal(readMerge(filesState(dir), 30), null);
});

test("merge step: a stand-alone PR GitHub refused goes to Blocked with GitHub's words", async (t) => {
  const gh = fakeGh({ fail: "Required status check \"e2e\" is expected." });
  const { dir, engine } = engineFor(t, gh);
  const [o] = await mergeStep(engine, snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []));
  assert.deepEqual([o.state, o.routed], ["refused", "blocked"]);
  assert.deepEqual(gh.states, [[44, "Blocked"]]);
  assert.match(gh.comments[0][1], /^<!-- apm:blocked -->[\s\S]*Required status check "e2e" is expected\./);
  assert.deepEqual(impl.listBindings(filesState(dir)), []);
});

test("merge step: a refused stand-alone PR opens an ask with retry / reply / close, tagged engine-blocked; retry clears the record, reply and close do not (#571)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { openDecisions } = await import("../workflow/lib/engine/decisions.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  for (const choice of ["retry", "reply", "drop"]) {
    const gh = fakeGh({ fail: "Pull request is not mergeable: merge conflict" });
    gh.issue.labels = [{ name: "Blocked" }];
    const posted = [];
    gh.issueItems = () => [...gh.comments, ...posted].map(([, body]) => ({ body }));
    const { dir, engine } = engineFor(t, gh);
    const snap = snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []);
    await mergeStep(engine, snap);
    assert.match(gh.comments[0][1], /<!-- apm:engine-blocked -->/);
    const [card] = openDecisions(dir);
    assert.deepEqual([card.kind, card.target, card.options.map((o) => o.id)], ["ask", "pr-44", ["retry", "reply", "drop"]]);
    assert.match(card.question, /merge conflict/);
    const queued = judge(engine, snap).holds.find((h) => h.pr === 44) ?? judge(engine, snap).prs.find((h) => h.pr === 44);
    assert.equal(queued.decision, card.id, "the queue entry carries the card");
    decide(dir, card.id, choice, { by: "alice", note: "n" });
    gh.comments.length = 0;
    assert.deepEqual(await askStep(engine, snap), []);
    assert.equal(gh.comments[0][0], 44, "the decision is posted on the PR");
    if (choice === "drop") {
      assert.equal(gh.states.filter(([, s]) => s !== "Blocked").length, 0, "Blocked stays until the PR closes");
      assert.equal(readDrops(filesState(dir)).length, 1);
    } else assert.deepEqual(gh.states.at(-1), [44, "PendingReview"]);
    if (choice !== "drop") assert.equal(readMerge(filesState(dir), 44), null, "the refused record is cleared, so the merge is tried again");
    else assert.equal(readMerge(filesState(dir), 44).state, "refused");
  }
});

test("merge step: a rate limit backs off, a moved head drops the intent, a merge gh lost the reply to still finishes", async (t) => {
  const gh = fakeGh({ fail: "HTTP 403: API rate limit exceeded" });
  const { dir, engine, advance } = engineFor(t, gh);
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(o.state, "waiting");
  assert.equal(readMerge(filesState(dir), 30).attempts, 1);
  advance(30_000);
  const [w] = await mergeStep(engine, snapOf([prOf()]));
  assert.match(w.why, /backing off until/);
  assert.equal(gh.calls.filter((c) => c.startsWith("pr merge")).length, 1);
  advance(60_000);
  await mergeStep(engine, snapOf([prOf()]));
  assert.equal(readMerge(filesState(dir), 30).attempts, 2);

  const moved = fakeGh({ fail: "Head branch was modified. Review and try the merge again." });
  const m = engineFor(t, moved);
  const [mo] = await mergeStep(m.engine, snapOf([prOf()]));
  assert.equal(mo.state, "moved");
  assert.equal(readMerge(filesState(m.dir), 30), null);

  const lost = fakeGh({ fail: "connection reset" });
  lost.json = (...args) => (args[0] === "pr" ? { state: "MERGED", mergeCommit: { oid: "d".repeat(40) }, baseRefName: "main", files: [], changedFiles: 0 } : { state: "open", behind_by: 0 });
  const l = engineFor(t, lost);
  const [lo] = await mergeStep(l.engine, snapOf([prOf()]));
  assert.equal(lo.state, "merged");
  assert.equal(readEvents(l.dir, { kind: "merged" })[0].sha, "d".repeat(40));
});

test("merge step: past MERGE_ATTEMPTS the merge stalls with a stalled decision; retry starts the back-off over", async (t) => {
  const gh = fakeGh({ fail: "HTTP 502: Bad Gateway (timeout)" });
  const { dir, engine, advance } = engineFor(t, gh);
  for (let i = 0; i < MERGE_ATTEMPTS; i++) {
    await mergeStep(engine, snapOf([prOf()]));
    advance(60 * 60_000);
  }
  assert.equal(readMerge(filesState(dir), 30).attempts, MERGE_ATTEMPTS);
  assert.deepEqual(readStalls(filesState(dir)).map((x) => [x.key, x.kind]), [["merge:30", "merge"]]);
  const [id] = openStallDecisions(engine, snapOf([prOf()]));
  const d = readDecision(dir, id);
  assert.deepEqual([d.kind, d.target, d.facts.original, d.facts.quota], ["stalled", "pr-30", null, "not involved"]);
  assert.match(d.options[0].effect, /tries merging PR #30 again/);
  decide(dir, id, "retry", { by: "alice" });
  applyDecision(engine, readDecision(dir, id), { authorized: true });
  assert.deepEqual([readMerge(filesState(dir), 30).attempts, readMerge(filesState(dir), 30).until], [0, null]);
  assert.deepEqual(readStalls(filesState(dir)), []);
  // A stall whose PR closed is cleared, and its open decision dismissed.
  await mergeStep(engine, snapOf([prOf()]));
  for (let i = 1; i < MERGE_ATTEMPTS; i++) {
    advance(60 * 60_000);
    await mergeStep(engine, snapOf([prOf()]));
  }
  const [again] = openStallDecisions(engine, snapOf([prOf()]));
  openStallDecisions(engine, snapOf([]));
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(readDecision(dir, again).status, "dismissed");
});

test("apm-flow merge: the same gate on a live read; not-ready names why", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = {
    json: (...args) => (args[0] === "pr"
      ? { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: "" }] }
      : { state: "open", labels: [], behind_by: 0 }),
    prItems: () => [approve()],
    issueItems: () => [report("pass")],
    defaultBranch: () => "main",
  };
  assert.deepEqual(await mergeNow(engine, 30, { gh, read }), { pr: 30, state: "not-ready", why: "checks pending" });
  assert.deepEqual(gh.calls, []);
});

test("contract: Tier 0: no agent role may merge, by gh, the merge API or apm-flow merge", () => {
  const cmd = (line) => ({ kind: "command", cmd: line, words: line.split(" ") });
  for (const role of ["implementer", "verifier", "planner", "reviewer", "setup", "supervisor"]) {
    assert.equal(invariant(cmd(`gh pr merge 30 --squash --match-head-commit ${H}`), role), "merge-engine-only", role);
    assert.equal(invariant(cmd("gh api -X PUT repos/acme/widgets/pulls/30/merge"), role), "merge-engine-only", role);
    assert.equal(invariant(cmd("apm-flow merge 30"), role), "merge-engine-only", role);
  }
});

test("apm-flow merge: an approved PR outside the branch scheme that closes an open issue needs a verdict, as in the engine", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = (verdict) => ({
    json: (...args) => (args[0] === "pr"
      ? { number: 523, state: "OPEN", isDraft: false, headRefName: "fix/relay-say", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: green, closingIssuesReferences: [{ number: 518 }] }
      : { state: "open", labels: [], behind_by: 0 }),
    prItems: () => [approve()],
    issueItems: () => (verdict ? [report("pass")] : []),
    defaultBranch: () => "main",
  });
  const held = await mergeNow(engine, 523, { gh, read: read(false) });
  assert.deepEqual([held.state, /no verifier verdict/.test(held.why)], ["not-ready", true]);
  assert.deepEqual(gh.calls.filter((c) => c.startsWith("pr merge")), []);
});

test("merge gate: another PR (even a draft) naming the issue never lifts the verdict a closing-reference PR needs", () => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const a = outsidePr();
  const draft = prOf({ number: 600, headRefName: "agent/issue-518", isDraft: true });
  for (const prs of [[a, draft], [a, outsidePr({ number: 524, headRefName: "fix/other" })]]) {
    const gate = mergeGate(a, { config, snap: snapOf(prs, issues518), items: a.comments, now: NOW });
    assert.deepEqual([gate.ok, gate.code], [false, "no-verdict"]);
  }
  assert.deepEqual(prLink(a, { issues: issues518, prs: [a, draft] }, config), { issue: 518, via: "closes" }, "a draft does not take the link");
});

test("apm-flow merge without an agent backend leaves the binding for the engine host to retire", async (t) => {
  const gh = fakeGh();
  const { dir, engine, archived } = engineFor(t, gh, { backends: {} });
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const read = {
    json: (...args) => (args[0] === "pr"
      ? { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: green }
      : { state: "open", labels: [], behind_by: 0 }),
    prItems: () => [approve()],
    issueItems: () => [report("pass")],
    defaultBranch: () => "main",
  };
  const o = await mergeNow(engine, 30, { gh, read });
  assert.equal(o.state, "merged");
  assert.deepEqual(archived, []);
  assert.ok(impl.readBinding(filesState(dir), 12), "the binding stays until the closed-work sweep archives its session");
  assert.match(o.leftovers.join("\n"), /left for the engine host/);
});

test("apm-flow merge: a cancelled check is red, not pending forever", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = {
    json: (...args) => (args[0] === "pr"
      ? { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [], statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "CANCELLED" }] }
      : { state: "open", labels: [], behind_by: 0 }),
    prItems: () => [approve()],
    issueItems: () => [report("pass")],
    defaultBranch: () => "main",
  };
  assert.match((await mergeNow(engine, 30, { gh, read })).why, /checks failed/);
});

test("ci-fix: a red head with no listed red check still sends the implementer a ci-fix", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const out = ciRedEvents(engine, snapOf([prOf({ statusCheckRollup: green, checkState: "FAILURE" })]));
  assert.equal(out.length, 1);
  const [ev] = impl.readBinding(filesState(dir), 12).inbox;
  assert.equal(ev.kind, "ci-fix");
  assert.match(ev.text, /a check GitHub reports failed/);
  // A cancelled check is named.
  impl.dropStale(filesState(dir), 12, [ev.key], engine.now());
  ciRedEvents(engine, snapOf([prOf({ statusCheckRollup: [{ __typename: "CheckRun", name: "e2e", status: "COMPLETED", conclusion: "CANCELLED", databaseId: 7 }] })]));
  assert.match(impl.readBinding(filesState(dir), 12).inbox.at(-1).text, /\(e2e\)/);
});

test("heads seen: a head keeps the time the engine first saw it until it changes", () => {
  const snap = (at, head) => ({ repo: "acme/widgets", at, prs: [{ number: 30, headRefOid: head }] });
  const first = markHeadsSeen(snap("2026-12-06T10:00:00Z", H), null);
  assert.equal(first.prs[0].headSeenAt, "2026-12-06T10:00:00Z");
  assert.equal(markHeadsSeen(snap("2026-12-06T10:01:00Z", H), first).prs[0].headSeenAt, "2026-12-06T10:00:00Z");
  assert.equal(markHeadsSeen(snap("2026-12-06T10:02:00Z", H2), first).prs[0].headSeenAt, "2026-12-06T10:02:00Z");
  assert.equal(markHeadsSeen({ ...snap("2026-12-06T10:03:00Z", H), repo: "acme/other" }, first).prs[0].headSeenAt, "2026-12-06T10:03:00Z");
});

test("signals: the maintainer's feedback after an approval is a revise, not the approval", () => {
  const opts = { maintainers: ["alice"], agents: [], headSha: H };
  assert.equal(userSignal([approve(), { login: "alice", bot: false, at: "2026-12-06T10:02:00Z", body: "one more thing" }], opts).action, "revise");
  assert.equal(userSignal([{ login: "alice", bot: false, at: "2026-12-06T09:58:00Z", body: "nit" }, approve()], opts).action, "approve");
});

test("contract: Tier 0 in the providers' own rules: every role denies gh pr merge and apm-flow merge; no merge capability", () => {
  for (const provider of ["claude", "codebuddy"]) {
    for (const role of ["implementer", "verifier", "reviewer", "planner", "setup", "supervisor"]) {
      const { settings } = compile(config, role, provider, { worktree: "/w", repo: "/r", state: "/s", skills: "/k" });
      for (const r of ["Bash(gh pr merge:*)", "Bash(apm-flow merge:*)"]) assert.ok(settings.permissions.deny.includes(r), `${provider} ${role} denies ${r}`);
      assert.ok(!settings.permissions.allow.some((r) => /gh pr merge/.test(r)));
    }
  }
  assert.ok(compile(config, "implementer", "agy", { worktree: "/w", repo: "/r", state: "/s", skills: "/k" }).settings.permissions.deny.includes("command(gh pr merge)"));
  // A profile that names `merge` in a policy names an unknown capability: it compiles no allow rule for it.
  const granted = { ...config, permissions: { ...config.permissions, policies: { implement: ["read", "merge"] } } };
  const c = compile(granted, "implementer", "claude", { worktree: "/w", repo: "/r", state: "/s", skills: "/k" });
  assert.match(c.problems.join("\n"), /unknown capabilities: merge/);
  assert.ok(!c.settings?.permissions.allow.some((r) => /merge\b/.test(r) && !/git merge|engine merge-queue/.test(r)));
});

test("closeFinishedTracker: the last child merged closes its tracker, boxes ticked; an open sibling or a foreign parent leaves it (#298)", async () => {
  const { closeFinishedTracker } = await import("../workflow/lib/engine/merge.mjs");
  const tracker = "Adopt ESLint.\n\n## Children\n\n- [ ] #331 A <!-- apm:child A -->\n- [ ] #332 B <!-- apm:child B -->\n";
  const fake = (states, parentBody = tracker) => {
    const calls = [];
    const issues = { 325: { state: "open", body: parentBody }, 331: { state: states[331], body: "Do A.\n\nPart of #325." }, 332: { state: states[332], body: "Do B.\n\nPart of #325.\n\nDepends on #331" }, 400: { state: "closed", body: "No parent." } };
    return {
      calls,
      json: (...a) => {
        if (a[1] === "-X") { calls.push(`patch ${a[3]} ${a[5]}`); return {}; }
        return issues[Number(a[1].split("/").pop())];
      },
      gh: (...a) => calls.push(a.join(" ")),
      comment: (n, text) => calls.push(`comment ${n} ${text.split("\n")[1]}`),
      setState: (n, _s, v) => calls.push(`state ${n} ${v}`),
    };
  };
  const done = fake({ 331: "closed", 332: "closed" });
  assert.deepEqual(closeFinishedTracker(done, 332), [325]);
  assert.match(done.calls[0], /^patch repos\/\{owner\}\/\{repo\}\/issues\/325 body=.*- \[x\] #331 A .*- \[x\] #332 B /s);
  assert.deepEqual(done.calls.slice(1), ["comment 325 Every child issue is closed (#331, #332): the APM engine closes this tracker.", "issue close 325", "state 325 null"]);
  // AC-3: the closed sibling's box is ticked, the tracker stays open.
  const open = fake({ 331: "open", 332: "closed" });
  assert.deepEqual(closeFinishedTracker(open, 332), []);
  assert.equal(open.calls.length, 1);
  assert.match(open.calls[0], /^patch .*- \[ \] #331 A .*- \[x\] #332 B /s);
  const none = fake({ 331: "closed", 332: "closed" });
  assert.deepEqual(closeFinishedTracker(none, 400), [], "no Part of line");
  const notListed = fake({ 331: "closed", 332: "closed" }, "A tracker someone wrote.\n- [ ] #331 A\n");
  assert.deepEqual(closeFinishedTracker(notListed, 331), [], "a parent without the engine's child list is not closed");
  assert.deepEqual(notListed.calls, []);
});

// A fake gh over a mutable issue table; every write is recorded.
function trackerGh(issues) {
  const calls = [];
  return {
    calls,
    json: (...a) => {
      if (a[1] === "-X") {
        const n = Number(a[3].split("/").pop());
        issues[n].body = a[5].replace(/^body=/, "");
        calls.push(`patch ${n}`);
        return {};
      }
      return issues[Number(a[1].split("/").pop())];
    },
    gh: (...a) => {
      calls.push(a.join(" "));
      if (a[0] === "issue" && a[1] === "close") issues[Number(a[2])].state = "closed";
    },
    comment: (n) => calls.push(`comment ${n}`),
    setState: (n) => calls.push(`state ${n}`),
  };
}
const box = (n, key, done = false) => `- [${done ? "x" : " "}] #${n} T${n} <!-- apm:child ${key} -->\n`;

test("closeFinishedTracker: the last grandchild closes the child tracker and then its parent (#601)", async () => {
  const { closeFinishedTracker } = await import("../workflow/lib/engine/merge.mjs");
  const issues = {
    10: { state: "open", body: `Top.\n\n## Children\n\n${box(20, "a")}` },
    20: { state: "open", body: `Mid.\n\nPart of #10.\n\n## Children\n\n${box(30, "b", true)}${box(31, "c")}` },
    30: { state: "closed", body: "Part of #20." },
    31: { state: "closed", body: "Part of #20." },
  };
  const gh = trackerGh(issues);
  assert.deepEqual(closeFinishedTracker(gh, 31), [20, 10]);
  assert.equal(issues[20].state, "closed");
  assert.equal(issues[10].state, "closed");
  assert.match(issues[10].body, /\[x\] #20/);
  assert.deepEqual(gh.calls.filter((c) => c.startsWith("comment")), ["comment 20", "comment 10"]);
});

test("closeFinishedTracker stops at the depth limit and on a Part of cycle (#601)", async () => {
  const { closeFinishedTracker, TRACKER_DEPTH } = await import("../workflow/lib/engine/merge.mjs");
  const chain = {};
  for (let n = 1; n <= TRACKER_DEPTH + 3; n++) chain[n] = { state: "open", body: `${n > 1 ? `Part of #${n - 1}.\n\n` : ""}## Children\n\n${box(n + 1, `k${n}`)}` };
  // The chain climbs from the deepest issue: #n is Part of #n-1.
  chain[TRACKER_DEPTH + 4] = { state: "closed", body: `Part of #${TRACKER_DEPTH + 3}.` };
  assert.equal(closeFinishedTracker(trackerGh(chain), TRACKER_DEPTH + 4).length, TRACKER_DEPTH);
  const loop = { 1: { state: "open", body: `Part of #2.\n\n${box(2, "x")}` }, 2: { state: "open", body: `Part of #1.\n\n${box(1, "y")}` }, 3: { state: "closed", body: "Part of #1." } };
  loop[1].body += box(3, "z");
  const g = trackerGh(loop);
  assert.ok(closeFinishedTracker(g, 3).length <= 2, "a cycle ends");
});

test("trackerSweep retries a tracker with every box ticked, survives an unreadable child, and the cascade stops at a Manual tracker (#601)", async () => {
  const { trackerSweep, closeFinishedTracker } = await import("../workflow/lib/engine/merge.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sweep-"));
  const issues = {
    // All boxes ticked and all children closed, but the tracker is still open (a close that failed halfway).
    10: { number: 10, state: "open", labels: [], body: `Done.\n\n## Children\n\n${box(11, "a", true)}${box(12, "b", true)}` },
    11: { state: "closed", body: "" },
    12: { state: "closed", body: "" },
    // A deleted child (the read throws) does not stop the closed child's box from being ticked, and the tracker stays open.
    20: { number: 20, state: "open", labels: [], body: `Gone.\n\n## Children\n\n${box(21, "c")}${box(22, "d")}` },
    21: { state: "closed", body: "" },
  };
  const gh = trackerGh(issues);
  const read = gh.json;
  gh.json = (...a) => {
    if (a[1] !== "-X" && !issues[Number(a[1].split("/").pop())]) throw new Error("HTTP 404");
    return read(...a);
  };
  const snap = { issues: [issues[10], issues[20]] };
  assert.deepEqual(trackerSweep({ gh, dir, now: () => Date.now() }, snap), [10]);
  assert.equal(issues[10].state, "closed");
  assert.equal(issues[20].state, "open");
  assert.match(issues[20].body, /\[x\] #21 .*\[ \] #22 /s);
  // A Manual grandparent is not closed by the cascade.
  const tree = {
    1: { state: "open", labels: [{ name: "Manual" }], body: `Top.\n\n${box(2, "t")}` },
    2: { state: "open", labels: [], body: `Mid.\n\nPart of #1.\n\n${box(3, "u")}` },
    3: { state: "closed", labels: [], body: "Part of #2." },
  };
  assert.deepEqual(closeFinishedTracker(trackerGh(tree), 3), [2]);
  assert.equal(tree[1].state, "open");
});

test("trackerSweep closes a tracker whose children closed outside a merge, cascades, and leaves the rest (#601)", async () => {
  const { trackerSweep } = await import("../workflow/lib/engine/merge.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sweep-"));
  const issues = {
    10: { number: 10, state: "open", labels: [], body: `Top.\n\n## Children\n\n${box(20, "a")}` },
    20: { number: 20, state: "open", labels: [], body: `Mid.\n\nPart of #10.\n\n## Children\n\n${box(30, "b")}${box(31, "c")}` },
    30: { state: "closed", body: "Part of #20." },
    31: { state: "closed", body: "Part of #20." },
    40: { number: 40, state: "open", labels: [], body: `Half.\n\n## Children\n\n${box(41, "d")}${box(42, "e")}` },
    41: { state: "closed", body: "" },
    42: { number: 42, state: "open", labels: [], body: "" },
    50: { number: 50, state: "open", labels: [{ name: "Manual" }], body: `Mine.\n\n## Children\n\n${box(51, "f")}` },
    51: { state: "closed", body: "" },
    60: { number: 60, state: "open", labels: [], body: "Hand written.\n- [ ] #61 A\n" },
    61: { state: "closed", body: "" },
  };
  const snapOf = () => ({ issues: Object.values(issues).filter((i) => i.state === "open" && i.number) });
  const gh = trackerGh(issues);
  const engine = { gh, dir, now: () => Date.now(), dryRun: true };
  assert.deepEqual(trackerSweep(engine, snapOf()), [], "a dry run does nothing");
  assert.deepEqual(gh.calls, []);
  engine.dryRun = false;
  assert.deepEqual(trackerSweep(engine, snapOf()), [20, 10]);
  assert.equal(issues[10].state, "closed");
  assert.equal(issues[40].state, "open");
  assert.match(issues[40].body, /\[x\] #41 .*\[ \] #42 /s, "a closed child's box is ticked, the tracker stays open");
  assert.equal(issues[50].state, "open", "a Manual tracker is left alone");
  assert.equal(issues[60].state, "open", "a checklist without apm:child markers is left alone");
  const before = gh.calls.length;
  assert.deepEqual(trackerSweep(engine, snapOf()), []);
  assert.equal(gh.calls.length, before, "nothing left to do: no more writes");
  assert.deepEqual(readEvents(dir, { kind: "tracker.closed" }).map((e) => e.issue), [20, 10]);
});

// The record's two lists as one: every PR with its judgement, queued or not.
const judge = (...args) => {
  const q = mergeQueue(...args);
  return { ...q, prs: [...q.prs, ...q.holds] };
};

test("merge queue: one entry per reviewable PR with the gate's hold code, what clears it, and the approval beside the head", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const queue = (prs, snap = snapOf(prs), opts = {}) => judge(engine, snap, opts);
  const only = (pr, opts) => queue([pr], undefined, opts).prs[0];
  // Passes the gate and nothing holds it: next. Drafts and Manual PRs have no entry; an unapproved PendingReview PR does.
  assert.deepEqual(only(prOf()), { pr: 30, issue: 12, title: "Add export", head: H, approvedHead: H, approvedBy: "alice", approvedVia: "maintainer", verdictAt: "2026-12-06T09:30:00Z", verdictRun: null, decision: null, stage: "next", why: "ready: merges when its turn comes", clears: null, needsYou: false, step: null, attempts: null, until: null, outside: false, linkedBy: null, linkedIssue: null, duplicateOf: [], enqueuedAt: "2026-12-06T10:00:00.000Z", position: 1 });
  assert.deepEqual(queue([prOf({ isDraft: true })]).prs, []);
  assert.equal(only(prOf({ number: 31, labels: [{ name: "Manual" }], reviewItems: [] })).stage, "awaiting-approval");
  assert.equal(only(prOf({ number: 31, labels: [{ name: "Manual" }] })).stage, "next", "an approved Manual PR is queued like any other");
  assert.equal(only(prOf({ reviewItems: [] })).stage, "awaiting-approval");
  assert.deepEqual(queue([prOf({ labels: [], reviewItems: [] })], snapOf([prOf({ labels: [], reviewItems: [] })], [{ number: 12, labels: [] }])).prs, [], "no approval and not in PendingReview: no entry");
  // An approval of an older commit only shows beside the head; a change request on that commit takes it back.
  const stale = only(prOf({ reviewItems: [approve(H2)] }));
  assert.deepEqual([stale.stage, stale.approvedHead, stale.approvedBy, stale.head], ["stale-approval", H2, "alice", H]);
  assert.equal(stale.why, `approved older commit ${H2.slice(0, 12)}; needs approval on head ${H.slice(0, 12)}`);
  assert.equal(only(prOf({ reviewItems: [approve(H2), approve(H)] })).stage, "next", "an approval of the new head ends the stale-approval hold");
  assert.equal(only(prOf({ reviewItems: [approve(H2), { login: "alice", approved: false, changes: true, commit: H2, at: "2026-12-06T10:01:00Z" }] })).stage, "awaiting-approval");
  assert.equal(latestApproval(prOf({ reviewItems: [approve(H2, "mallory")] }), config), null);
  // The gate's reasons carry their codes; needsYou is true for a verifier question and for Blocked.
  const asked = only(prOf({ comments: [report("needs-user")] }));
  assert.deepEqual([asked.needsYou, asked.clears], [true, HOLDS["verifier-needs-user"].clears]);
  assert.equal(only(prOf({ comments: [report("fail")] })).clears, HOLDS["verifier-fail"].clears);
  assert.equal(queue([prOf({ labels: [{ name: "Blocked" }, { name: "PendingReview" }] })]).prs[0].needsYou, true);
  const pending = only(prOf({ statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: null }] }));
  assert.deepEqual([pending.stage, pending.why, pending.clears], ["waiting", "checks pending", HOLDS["checks-pending"].clears]);
  assert.equal(only(prOf({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })).stage, "held");
  // A Working hold that no engine worker can clear (Manual PR or issue, a PR outside APM) is the maintainer's; a managed one is not.
  const workingHold = (pr, issues) => queue([pr], snapOf([pr], issues)).holds[0];
  const managedWorking = workingHold(prOf({ labels: [{ name: "Working" }, { name: "PendingReview" }] }));
  assert.deepEqual([managedWorking.code, managedWorking.needsYou, managedWorking.clears], ["working", false, HOLDS.working.clears]);
  const manualPr = workingHold(prOf({ labels: [{ name: "Manual" }, { name: "Working" }, { name: "PendingReview" }] }));
  assert.deepEqual([manualPr.code, manualPr.needsYou, manualPr.why], ["working", true, "Working, but Manual: no agent hands over"]);
  assert.match(manualPr.clears, /remove Working/);
  const manualIssue = workingHold(prOf({ labels: [{ name: "Working" }, { name: "PendingReview" }] }), [{ number: 12, labels: [{ name: "Manual" }, { name: "Working" }, { name: "PendingReview" }] }]);
  assert.deepEqual([manualIssue.code, manualIssue.needsYou], ["working", true]);
  const outsideWorking = workingHold(prOf({ headRefName: "feature/export", body: "", labels: [{ name: "Working" }, { name: "PendingReview" }] }), []);
  assert.deepEqual([outsideWorking.code, outsideWorking.needsYou, outsideWorking.outside], ["working", true, true]);
  // Every gate code has a HOLDS entry.
  for (const c of ["no-head", "draft", "fork", "base", "blocked", "working", "no-approval", "later-words", "verifier-fail", "verifier-needs-user", "checks-red", "checks-pending", "no-checks"]) assert.ok(HOLDS[c], c);
  // A pause (dispatch-wide, or GitHub rate limited) holds a PR that passes the gate.
  const paused = queue([prOf()], undefined, { paused: "GitHub rate limited until X" });
  assert.deepEqual([paused.paused, paused.prs[0].stage, paused.prs[0].why], ["GitHub rate limited until X", "held", "GitHub rate limited until X"]);
  // The snapshot is dated; no snapshot gives an empty queue.
  assert.equal(paused.snapshotAt, "2026-12-06T10:05:00Z");
  assert.deepEqual([judge(engine, null).prs, judge(engine, null).snapshotAt], [[], null]);
});

test("merge queue: an implementer turn, a running verifier, a back-off and a refusal are stages; the record and the 15 minute tail are files", async (t) => {
  const gh = fakeGh({ fail: "HTTP 502: Bad Gateway" });
  const { dir, engine, advance } = engineFor(t, gh);
  const snap = snapOf([prOf()]);
  // The step fills the comment items the record reuses, so the queue needs no GitHub call.
  const items = new Map();
  const out = await mergeStep(engine, snap, { items });
  assert.equal(out[0].state, "waiting");
  assert.ok(items.has(30));
  const backing = judge(engine, snap, { outcomes: out, items }).prs[0];
  assert.deepEqual([backing.stage, backing.attempts, backing.until, backing.clears], ["backing-off", 1, out[0].until, HOLDS.backoff.clears]);
  assert.equal(MERGE_ATTEMPTS, 5);
  // A refusal on this head; a stand-alone PR needs the maintainer.
  const refused = fakeGh({ fail: "the merge commit cannot be cleanly created" });
  const r = engineFor(t, refused);
  const standalone = snapOf([prOf({ headRefName: "feature" })], []);
  await mergeStep(r.engine, standalone);
  const entry = judge(r.engine, standalone).prs[0];
  assert.deepEqual([entry.stage, entry.needsYou], ["refused", true]);
  // The bound implementer in a turn holds the merge.
  const w = engineFor(t, fakeGh());
  impl.bindAgent(filesState(w.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", w.engine.now());
  impl.postEvent(filesState(w.dir), 12, { key: "k", kind: "ci-fix", source: "engine", text: "t" }, w.engine.now());
  const hold = judge(w.engine, snap).prs[0];
  assert.deepEqual([hold.stage, hold.clears], ["waiting", HOLDS["implementer-inbox"].clears]);
  // A conflicting PR (no CI) says so, and whether the sync-main went out. An unapproved one with nothing before it too.
  const c = engineFor(t, fakeGh());
  const conflicting = judge(c.engine, snapOf([prOf({ reviewItems: [], mergeable: "CONFLICTING" })])).prs[0];
  assert.deepEqual([conflicting.stage, conflicting.why, conflicting.clears], ["waiting", "conflicting", HOLDS.conflicting.clears]);
  impl.bindAgent(filesState(c.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", c.engine.now());
  impl.postEvent(filesState(c.dir), 12, { key: "sync-main:conflict:" + H + ":x", kind: "sync-main", head: H, source: "engine", pr: 30, text: "t" }, c.engine.now());
  assert.equal(judge(c.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main sent");
  // The sync-main waits in the inbox while admission refuses it: the entry says so and why.
  impl.setRefusal(filesState(c.dir), 12, { kind: "sync-main", reasons: ["quota: claude 95%"], selfClearing: true }, c.engine.now());
  assert.equal(judge(c.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main waiting; not sent: quota: claude 95%; resumes by itself");
  impl.clearRefusal(filesState(c.dir), 12, c.engine.now());
  assert.equal(judge(c.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main sent");
  // A requeued sync-main event (own turn keeping head, or a retry: event with head null) still shows waiting + refusal and sent status.
  const rq = engineFor(t, fakeGh());
  impl.bindAgent(filesState(rq.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", rq.engine.now());
  impl.postEvent(filesState(rq.dir), 12, { key: "sync-main:conflict:" + H + ":rq", kind: "sync-main", head: H, source: "engine", pr: 30, text: "t" }, rq.engine.now());
  impl.beginTurn(filesState(rq.dir), 12, { run: "r-sync", kind: "sync-main", head: H, events: impl.readBinding(filesState(rq.dir), 12).inbox, pr: 30 }, rq.engine.now());
  impl.requeueTurn(filesState(rq.dir), { run: "r-sync", role: "implementer", phase: "sync-main", ref: { issue: 12, pr: 30 } }, "lost", rq.engine.now());
  impl.setRefusal(filesState(rq.dir), 12, { kind: "sync-main", reasons: ["quota: claude 95%"], selfClearing: true }, rq.engine.now());
  assert.equal(judge(rq.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main waiting; not sent: quota: claude 95%; resumes by itself");
  impl.clearRefusal(filesState(rq.dir), 12, rq.engine.now());
  assert.equal(judge(rq.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main sent");
  const rqNull = engineFor(t, fakeGh());
  impl.bindAgent(filesState(rqNull.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", rqNull.engine.now());
  impl.requeueTurn(filesState(rqNull.dir), { run: "r-adopted", role: "implementer", phase: "sync-main", ref: { issue: 12, pr: 30 } }, "lost", rqNull.engine.now());
  impl.setRefusal(filesState(rqNull.dir), 12, { kind: "sync-main", reasons: ["quota: claude 95%"], selfClearing: true }, rqNull.engine.now());
  assert.equal(judge(rqNull.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main waiting; not sent: quota: claude 95%; resumes by itself");
  impl.clearRefusal(filesState(rqNull.dir), 12, rqNull.engine.now());
  assert.equal(judge(rqNull.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main sent");
  // A hold only the maintainer clears keeps its own entry, and so does a stalled implementer.
  const blockedConflict = judge(c.engine, snapOf([prOf({ mergeable: "CONFLICTING", labels: [{ name: "Blocked" }, { name: "PendingReview" }] })])).prs[0];
  assert.deepEqual([blockedConflict.needsYou, blockedConflict.why], [true, "Blocked"]);
  impl.stallBinding(filesState(c.dir), 12, "needs a decision", c.engine.now());
  assert.notEqual(judge(c.engine, snapOf([prOf({ mergeable: "CONFLICTING" })])).prs[0].why, "conflicting: sync-main sent");
  // This tick's merge shows as merging; the record and the merged tail are files.
  assert.equal(judge(engine, snap, { outcomes: [{ pr: 30, state: "merged" }] }).prs[0].stage, "merging");
  recordMergeQueue(engine, snap);
  assert.equal(readMergeQueue(filesState(dir)).prs.length, 1);
  assert.equal(readMergeQueue(filesState(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mq-")))), null);
  const now = engine.now();
  appendEvent(dir, { kind: "merged", pr: 29, issue: 11, sha: "c".repeat(40) }, now - 20 * 60_000);
  appendEvent(dir, { kind: "merged", pr: 28, issue: 10, sha: "d".repeat(40) }, now - 60_000);
  appendEvent(dir, { kind: "merged", pr: 27, issue: 9, sha: "e".repeat(40) }, now - 3 * 86_400_000);
  advance(0);
  // The tail is the 2 newest merges, newest first, with no age limit (PR 29 is 20 minutes old).
  assert.deepEqual(recentMerges(filesState(dir), now).map((m) => m.pr), [28, 29]);
  // With one merge in the last day and older ones behind it, the window grows until 2 are found.
  assert.deepEqual(recentMerges(filesState(dir), now + 2 * 86_400_000).map((m) => m.pr), [28, 29]);
  assert.deepEqual(recentMerges(filesState(dir), now, 3).map((m) => m.pr), [28, 29, 27]);
  assert.match(formatMergeQueue({ ...readMergeQueue(filesState(dir)), merged: recentMerges(filesState(dir), now) }, now), /Merge queue \(snapshot .*\):\n {2}1\. PR #30 {2}backing-off[^]*Recently merged:\n {2}PR #28[^]*PR #29/);
});

test("merge queue (#1161): the read view lists a PR that merged only under merged, and renumbers the rest", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-mq-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = filesState(dir);
  const now = Date.now();
  assert.equal(queueView(state, now), null);
  const entry = (pr, position, at) => ({ pr, position, stage: pr === 5 ? "merging" : "next", enqueuedAt: new Date(at).toISOString() });
  const record = { v: 2, at: new Date(now).toISOString(), snapshotAt: null, paused: null, prs: [entry(5, 1, now - 3000), entry(6, 2, now - 2000), entry(7, 3, now - 1000)], holds: [], recent: [] };
  state.doc("merge-queue").set(record);
  // A record from an older engine has no `recentMerged`: nothing is hidden and the tail is empty.
  assert.deepEqual(queueView(state, now).merged, []);
  // The merge landed after the record was written: PR 5 is still "merging" in the record. recordMerged adds it.
  state.doc("merge-queue").set({ ...record, recentMerged: [{ pr: 5, issue: 1, title: null, sha: "a".repeat(40), at: new Date(now - 30_000).toISOString() }] });
  const view = queueView(state, now);
  assert.deepEqual(view.prs.map((e) => [e.pr, e.position]), [[6, 1], [7, 2]]);
  assert.deepEqual(view.merged.map((m) => m.pr), [5]);
  assert.equal(formatMergeQueue(view, now).includes("PR #5  merging"), false);
  // The merge step and the queue events still read the raw record.
  assert.deepEqual(readMergeQueue(state).prs.map((e) => e.pr), [5, 6, 7]);
  // A merge older than the window no longer hides an entry.
  assert.deepEqual(queueView(state, now + 20 * 60_000).prs.map((e) => e.pr), [5, 6, 7]);
});

test("merge queue: a PR with partial snapshot comments whose items were not read is unknown, not next (#409 review)", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const pr = prOf({ complete: false, comments: [] });
  const snap = snapOf([pr]);
  const e = judge(engine, snap).prs[0];
  assert.deepEqual([e.stage, e.partial, e.needsYou], ["unknown", true, false]);
  // With the full items the merge step read, the verdict decides again.
  const full = judge(engine, snap, { items: new Map([[30, [report("needs-user")]]]) }).prs[0];
  assert.deepEqual([full.stage, full.needsYou, full.partial], ["held", true, undefined]);
  // A reason that does not depend on comments is still shown.
  assert.equal(judge(engine, snapOf([prOf({ complete: false, comments: [], statusCheckRollup: [{ name: "t", status: "COMPLETED", conclusion: "FAILURE" }] })])).prs[0].stage, "held");
});

test("merge queue: an unstarted reviewer or verifier names admit's refusal, with 'resumes by itself' only for a quota or timed pause (#543)", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const entry = (extra) => judge(engine, snapOf([prOf({ reviewItems: [], ...extra })])).prs[0];
  const queued = (job, reasons, selfClearing) => fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify({ v: 1, jobs: [{ key: "k", job, at: "2026-12-06T10:00:00Z", reasons, selfClearing }] }));
  const quota = "no verifier provider available (claude paused (quota: 95% until 2026-12-12T01:29:59Z, by engine))";
  // No verdict, the verifier job refused for a quota pause.
  queued({ role: "verifier", pr: 30 }, [quota], true);
  let e = entry({ comments: [] });
  assert.deepEqual([e.stage, e.needsYou, e.why], ["waiting", false, `verifier not started: ${quota}; resumes by itself`]);
  queued({ role: "verifier", pr: 30 }, ["capacity: 3 of 3 verifier slots busy"], false);
  assert.equal(entry({ comments: [] }).why, "verifier not started: capacity: 3 of 3 verifier slots busy");
  fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify({ v: 1, jobs: [] }));
  assert.equal(entry({ comments: [] }).why, `no verifier verdict on head ${H.slice(0, 12)} yet`);
  // A reviewer slot with no run (queued) refused for a quota pause: the reviewers hold says so, with no approval hint.
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({ v: 1, pr: 30, planned: 1, sent: false, h0: H, slots: [{ i: 0, status: "queued", run: null }] }));
  const why = "no reviewer provider available (claude paused (quota: 95% until 2026-12-12T01:29:59Z, by engine))";
  queued({ role: "reviewer", pr: 30, review: { slot: 0 } }, [why], true);
  e = entry({ comments: [] });
  assert.equal(e.why, `reviewer not started: ${why}; resumes by itself`);
  assert.equal(e.clears, HOLDS.reviewers.clears);
  assert.doesNotMatch(e.why, /approval/);
  queued({ role: "reviewer", pr: 30, review: { slot: 0 } }, ["held: PR #30 (x)"], false);
  assert.match(entry({ comments: [] }).why, /reviewer not started: held: PR #30 \(x\); a maintainer approval of the current head skips them/);
});

test("the board's copy of the attempt limit (shared/panel.ts, which cannot import the engine) is the engine's", async () => {
  const { MERGE_ATTEMPTS: board } = await import("../shared/panel.ts");
  assert.equal(board, MERGE_ATTEMPTS);
});

test("merge queue: an unapproved PR waits on the first hold someone else clears; awaiting-approval only when approval is all that is missing", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const entry = (extra) => judge(engine, snapOf([prOf({ reviewItems: [], ...extra })])).prs[0];
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  const pending = [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null }];
  // Green, verified, idle: only the approval is missing.
  assert.equal(entry().stage, "awaiting-approval");
  assert.equal(judge(engine, snapOf([prOf({ reviewItems: [approve(H2)] })])).prs[0].stage, "stale-approval");
  // Each other hold, on its own.
  const cases = [
    [{ comments: [report("fail")] }, "verifier-fail"],
    [{ comments: [report("needs-user")] }, "verifier-needs-user"],
    [{ statusCheckRollup: red }, "checks-red"],
    [{ statusCheckRollup: pending }, "checks-pending"],
    [{ statusCheckRollup: [], headSeenAt: "2026-12-06T10:05:00Z" }, "no-checks"],
    [{ comments: [] }, "no-verdict"],
    [{ mergeable: "CONFLICTING" }, "conflicting"],
  ];
  for (const [extra, code] of cases) {
    const e = entry(extra);
    assert.deepEqual([e.stage, e.clears], ["waiting", HOLDS[code].clears], code);
  }
  assert.equal(entry({ comments: [report("needs-user")] }).needsYou, true);
  assert.ok(HOLDS.reviewers && HOLDS["no-verdict"]);
  // A running verifier on a head without a verdict.
  runs.createRun(dir, { v: 2, run: "v1", role: "verifier", ref: { issue: 12, pr: 30 }, state: "running", targetHead: H, backend: { kind: "memory", agentId: "ver" }, times: { admitted: new Date(engine.now()).toISOString() } }, engine.now());
  assert.equal(entry({ comments: [] }).clears, HOLDS["verifier-running"].clears);
  runs.transition(dir, "v1", "cancelled", {}, engine.now());
  // Reviewers still open come before the verifier's fail and the checks; the implementer's turn before the reviewers.
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({ v: 1, pr: 30, planned: 1, sent: false, h0: H, slots: [{ i: 0, status: "running" }] }));
  assert.equal(entry({ comments: [report("fail")], statusCheckRollup: red }).clears, HOLDS.reviewers.clears);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  impl.postEvent(filesState(dir), 12, { key: "k", kind: "ci-fix", source: "engine", text: "t" }, engine.now());
  assert.equal(entry({ comments: [report("fail")] }).clears, HOLDS["implementer-inbox"].clears);
  // The verifier's question to the maintainer comes before every hold that is not theirs.
  const asked = entry({ comments: [report("needs-user")] });
  assert.deepEqual([asked.clears, asked.needsYou], [HOLDS["verifier-needs-user"].clears, true]);
  // An approved PR keeps the gate's own codes.
  assert.equal(judge(engine, snapOf([prOf({ comments: [report("fail")] })])).prs[0].clears, HOLDS["verifier-fail"].clears);
});

test("merge queue (#544): only approved, green, mergeable PRs are in prs; every other PR's judgement is in holds", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const q = (pr, opts) => mergeQueue(engine, snapOf([pr]), opts);
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  for (const [what, pr] of [
    ["unapproved", prOf({ reviewItems: [] })],
    ["stale approval", prOf({ reviewItems: [approve(H2)] })],
    ["conflicting", prOf({ mergeable: "CONFLICTING" })],
    ["red checks", prOf({ statusCheckRollup: red })],
    ["verifier fail", prOf({ comments: [report("fail")] })],
    ["verifier needs-user", prOf({ comments: [report("needs-user")] })],
  ]) {
    const r = q(pr);
    assert.deepEqual(r.prs, [], what);
    assert.equal(r.holds.length, 1, what);
  }
  assert.equal(q(prOf()).prs[0].stage, "next");
  assert.equal(q(prOf()).holds.length, 0);
  assert.equal(q(prOf(), { paused: "dispatch paused" }).prs[0].stage, "held");
  // A Blocked PR whose only obstacle is the label stays queued as held (needs the maintainer); an unapproved one does not.
  const blocked = q(prOf({ labels: [{ name: "Blocked" }, { name: "PendingReview" }] }));
  assert.deepEqual([blocked.prs[0]?.stage, blocked.prs[0]?.needsYou], ["held", true]);
  assert.equal(q(prOf({ labels: [{ name: "Blocked" }, { name: "PendingReview" }], reviewItems: [] })).prs.length, 0);
});

test("merge queue (#544): a pause or a runtime hold does not queue a PR the implementer or a verifier still owes", (t) => {
  const w = engineFor(t, fakeGh());
  impl.bindAgent(filesState(w.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", w.engine.now());
  impl.postEvent(filesState(w.dir), 12, { key: "k", kind: "ci-fix", source: "engine", text: "t" }, w.engine.now());
  const q = mergeQueue(w.engine, snapOf([prOf()]), { paused: "GitHub rate limited until X" });
  assert.deepEqual([q.prs.length, q.holds[0].stage, q.holds[0].code], [0, "waiting", "implementer-inbox"]);
});

test("merge queue (#544): a Manual PR keeps its removal reason and its place on partial data; a v1 record's held entries are no removals", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const manual = { labels: [{ name: "Manual" }, { name: "PendingReview" }] };
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  const removed = () => readEvents(dir, { kind: "merge.queue.removed" }).map((e) => [e.pr, e.reason]);
  const tickWith = (pr) => recordMergeQueue(engine, snapOf([pr]));
  tickWith(prOf(manual));
  tickWith(prOf({ ...manual, statusCheckRollup: red }));
  assert.deepEqual(removed(), [[30, "checks-red"]]);
  tickWith(prOf(manual));
  tickWith(prOf({ ...manual, complete: false, comments: [] }));
  assert.equal(removed().length, 1, "partial data removes nobody");
  // A v1 record: `held` covered every hard gate failure, so it says nothing about the queue.
  fs.writeFileSync(path.join(dir, "merge-queue.json"), JSON.stringify({ v: 1, prs: [{ pr: 30, issue: 12, head: H, stage: "held", why: "checks failed" }, { pr: 31, issue: 13, head: H, stage: "next", why: "ready" }] }));
  recordMergeQueue(engine, snapOf([prOf({ statusCheckRollup: red })]));
  assert.deepEqual(removed().slice(1), [[31, "closed"]]);
});

test("merge queue (#544): a Manual PR is queued without a verdict, and merged; a verifier fail keeps it out", async (t) => {
  const manual = { labels: [{ name: "Manual" }, { name: "PendingReview" }] };
  const a = engineFor(t, fakeGh());
  assert.equal(mergeQueue(a.engine, snapOf([prOf({ ...manual, comments: [] })])).prs[0].stage, "next");
  assert.equal(mergeQueue(a.engine, snapOf([prOf({ ...manual, comments: [report("fail")] })])).prs.length, 0);
  const out = await mergeStep(a.engine, snapOf([prOf({ ...manual, comments: [] })]));
  assert.equal(out.at(-1).state, "merged");
  const b = engineFor(t, fakeGh());
  assert.deepEqual(await mergeStep(b.engine, snapOf([prOf({ ...manual, comments: [report("fail")] })])), []);
});

test("merge queue (#544): a PR that leaves the queue gets one removal event with its reason; a merge and partial data give none", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  const removed = () => readEvents(dir, { kind: "merge.queue.removed" }).map((e) => [e.pr, e.reason]);
  const tickWith = (pr, opts) => recordMergeQueue(engine, snapOf(pr ? [pr] : []), opts);
  for (const [pr, reason] of [
    [prOf({ mergeable: "CONFLICTING" }), "conflict"],
    [prOf({ headRefOid: H2 }), "new-head"],
    [prOf({ statusCheckRollup: red }), "checks-red"],
    [prOf({ comments: [report("fail")] }), "verifier-fail"],
    [prOf({ reviewItems: [] }), "approval-withdrawn"],
    [null, "closed"],
  ]) {
    tickWith(prOf());
    tickWith(pr);
    assert.equal(removed().at(-1)?.[1], reason, reason);
    const n = removed().length;
    tickWith(pr);
    assert.equal(removed().length, n, `${reason}: one event only`);
  }
  const before = removed().length;
  // Partial comments keep the previous place and write nothing.
  tickWith(prOf());
  const partial = tickWith(prOf({ complete: false, comments: [] }));
  assert.equal(removed().length, before);
  assert.equal(partial.prs.length, 1);
  // A merge is no removal.
  tickWith(prOf());
  tickWith(null, { outcomes: [{ pr: 30, state: "merged" }] });
  assert.equal(removed().length, before);
  // A dry run writes nothing.
  tickWith(prOf());
  engine.dryRun = true;
  tickWith(null);
  assert.equal(removed().length, before);
});

// A PR outside the agent branch scheme: its closing reference is a read-only link (a verifier, a verdict gate),
// never an implementer.
const outsidePr = (extra = {}) => prOf({ number: 523, headRefName: "fix/relay-say", labels: [], closes: [518], comments: [], ...extra });
const issues518 = [{ number: 518, labels: [], parent: null }];

test("link: a branch links an issue; a PR outside the scheme links its single open closing issue unless another open PR has it", () => {
  const snap = (prs, issues = issues518) => ({ issues, prs });
  assert.deepEqual(prLink(prOf(), snap([prOf()]), config), { issue: 12, via: "branch" });
  assert.deepEqual(prLink(outsidePr(), snap([outsidePr()]), config), { issue: 518, via: "closes" });
  assert.deepEqual(prLink(outsidePr({ closes: [] }), snap([outsidePr({ closes: [] })]), config), { issue: null, via: null });
  const two = outsidePr({ closes: [518, 519] });
  assert.deepEqual(prLink(two, snap([two], [...issues518, { number: 519, labels: [] }]), config), { issue: null, via: null }, "two issues: no link");
  const closed = outsidePr({ closes: [999] });
  assert.deepEqual(prLink(closed, snap([closed]), config), { issue: null, via: null }, "a closed issue: no link");
  const other = outsidePr({ number: 524, headRefName: "fix/other" });
  assert.deepEqual(prLink(outsidePr(), snap([outsidePr(), other]), config), { issue: null, via: null }, "another open PR closes it too");
  const byBranch = prOf({ number: 525, headRefName: "agent/issue-518", closes: [] });
  assert.deepEqual(prLink(outsidePr(), snap([outsidePr(), byBranch]), config), { issue: null, via: null }, "another open PR is on its branch");
});

test("duplicates (#589): the same issue, or a parent and its child, name each other; sibling children do not", () => {
  const issues = [{ number: 518, parent: 500 }, { number: 501, parent: 500 }, { number: 500, parent: null }, { number: 12, parent: null }];
  const a = outsidePr(); // closes 518, no branch link
  const b = prOf({ number: 522, headRefName: "agent/issue-518", closes: [518] });
  const c = prOf({ number: 600, headRefName: "agent/issue-12", closes: [] });
  const d = prOf({ number: 601, headRefName: "agent/issue-501", closes: [] });
  const draft = prOf({ number: 602, headRefName: "agent/issue-518", isDraft: true });
  // AC-1 and AC-3: 522 and 523 share 518 (branch vs closing reference); 601 is a sibling of 518 and is not flagged; the draft is ignored.
  const dup = duplicateOf({ issues, prs: [a, b, c, d, draft] }, config);
  assert.deepEqual([...dup.entries()], [[523, [522]], [522, [523]]]);
  // AC-2: a PR on the parent 500 and PRs on its children name each other, in both directions; the siblings still do not.
  const parent = prOf({ number: 700, headRefName: "agent/issue-500", closes: [] });
  const both = duplicateOf({ issues, prs: [parent, d, b] }, config);
  assert.deepEqual([...both.entries()], [[700, [522, 601]], [601, [700]], [522, [700]]]);
  // A PR with several linked issues matches through any of them: 701's branch issue is 12, but it also closes the parent 500.
  const multi = prOf({ number: 701, headRefName: "agent/issue-12", closes: [500] });
  assert.deepEqual([...duplicateOf({ issues, prs: [multi, d] }, config).entries()], [[701, [601]], [601, [701]]]);
});

test("merge gate: a PR linked only by its closing reference needs a verdict; a branch-linked agent PR still merges on approval", () => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const gate = (p) => mergeGate(p, { config, snap: snapOf([p], issues518), items: p.comments, now: NOW });
  const held = gate(outsidePr());
  assert.deepEqual([held.ok, held.wait, held.code], [false, true, "no-verdict"]);
  assert.equal(gate(outsidePr({ comments: [report("pass")] })).verdict, "pass");
  assert.equal(gate(outsidePr({ closes: [] })).verdict, "approved without a verdict", "not linked: the approval alone merges, as before");
  assert.equal(gate(prOf({ comments: [] })).verdict, "approved without a verdict");
});

test("merge gate (#587): Manual work outside the branch scheme needs no verdict; a fail, a missing approval or a normal issue still holds", async (t) => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const manualIssue = [{ number: 518, labels: [{ name: "Manual" }], parent: null }];
  const gate = (p, issues = manualIssue) => mergeGate(p, { config, snap: snapOf([p], issues), items: p.comments, now: NOW });
  // AC-1: closes a Manual issue -> no verdict needed, queue stage next, merged by the step.
  assert.deepEqual([gate(outsidePr()).ok, gate(outsidePr()).verdict], [true, "approved without a verdict"]);
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const solo = judge(engine, snapOf([outsidePr()], manualIssue)).prs[0];
  assert.equal(solo.stage, "next");
  // AC-7: the queue text no longer promises a verifier.
  assert.match(formatMergeQueue({ v: 1, prs: [solo], merged: [] }), /\[outside APM: no implementer, no verifier\]/);
  const [out] = await mergeStep(engine, snapOf([outsidePr()], manualIssue));
  assert.equal(out.state, "merged");
  // AC-2: the Manual label on the PR, closing a normal issue.
  assert.equal(gate(outsidePr({ labels: [{ name: "Manual" }] }), issues518).ok, true);
  // AC-3: a fail or needs-user verdict still holds.
  assert.equal(gate(outsidePr({ comments: [report("fail")] })).code, "verifier-fail");
  assert.equal(gate(outsidePr({ comments: [report("needs-user")] })).code, "verifier-needs-user");
  // AC-4: a normal issue, or one Manual and one normal issue, still needs a verdict.
  assert.equal(gate(outsidePr(), issues518).code, "no-verdict");
  const mixed = outsidePr({ closes: [518, 519] });
  assert.equal(gate(mixed, [...manualIssue, { number: 519, labels: [] }]).code, "no-verdict");
});

test("merge gate (#587): a waived verdict is not carried over a sync; removing Manual requires a verdict again", () => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const sync = (verdict) => ({ approval: { by: "alice", sha: H }, syncedHead: H, verdict });
  const gate = (verdict) => mergeGate(outsidePr(), { config, snap: snapOf([outsidePr()], issues518), items: [], now: NOW, sync: sync(verdict) });
  assert.equal(gate("approved without a verdict").code, "no-verdict");
  assert.equal(gate("pass").verdict, "pass");
});

test("apm-flow merge (#587): a PR closing a Manual and an unreadable issue does not merge on the partial view", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = {
    json: (...args) => {
      if (args[0] === "pr") return { number: 523, state: "OPEN", isDraft: false, headRefName: "fix/relay-say", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: green, closingIssuesReferences: [{ number: 518 }, { number: 519 }] };
      if (String(args[1]).endsWith("/519")) throw new Error("HTTP 502");
      return { state: "open", labels: [{ name: "Manual" }], behind_by: 0 };
    },
    prItems: () => [approve()],
    issueItems: () => [],
    defaultBranch: () => "main",
  };
  const out = await mergeNow(engine, 523, { gh, read });
  assert.deepEqual([out.state, /cannot read issue #519/.test(out.why)], ["not-ready", true]);
  assert.deepEqual(gh.calls.filter((c) => c.startsWith("pr merge")), []);
});

test("apm-flow merge (#587): an approved PR that closes a Manual issue merges without a verdict", async (t) => {
  const gh = fakeGh();
  const { engine } = engineFor(t, gh);
  const read = {
    json: (...args) => (args[0] === "pr"
      ? { number: 523, state: "OPEN", isDraft: false, headRefName: "fix/relay-say", headRefOid: H, baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: green, closingIssuesReferences: [{ number: 518 }] }
      : { state: "open", labels: [{ name: "Manual" }], behind_by: 0 }),
    prItems: () => [approve()],
    issueItems: () => [],
    defaultBranch: () => "main",
  };
  const out = await mergeNow(engine, 523, { gh, read });
  assert.equal(out.state, "merged");
  assert.ok(gh.calls.some((c) => c.startsWith("pr merge 523")));
});

test("merge queue: an outside PR is marked, a refusal names the cause and who acts, status prints it, duplicates name each other", async (t) => {
  const g = fakeGh({ fail: "Pull Request is not mergeable: merge conflict" });
  const { dir, engine } = engineFor(t, g);
  const a = outsidePr({ comments: [report("pass")] });
  const b = prOf({ number: 522, headRefName: "agent/issue-518", closes: [518] });
  const q = judge(engine, snapOf([a, b], [{ number: 518, labels: [{ name: "PendingReview" }], parent: null }]));
  const ea = q.prs.find((e) => e.pr === 523);
  assert.deepEqual([ea.outside, ea.linkedBy, ea.linkedIssue, ea.duplicateOf], [true, null, null, [522]], "another open PR is on #518: no closing link");
  assert.deepEqual(q.prs.find((e) => e.pr === 522).duplicateOf, [523]);
  const solo = judge(engine, snapOf([a], issues518)).prs[0];
  assert.deepEqual([solo.outside, solo.linkedBy, solo.linkedIssue, solo.duplicateOf], [true, "closes", 518, []]);
  assert.match(formatMergeQueue({ ...q, merged: [] }), /PR #523 .*\[outside APM: no implementer, no verifier\] \[duplicate of PR #522\]/);
  assert.match(formatMergeQueue({ v: 1, prs: [solo], merged: [] }), /\[outside APM: verifier via #518\]/);
  // GitHub refuses the merge: nobody is bound, so the PR goes to Blocked with who acts, and no sync-main is posted.
  const [o] = await mergeStep(engine, snapOf([a], issues518));
  assert.deepEqual([o.state, o.routed], ["refused", "blocked"]);
  assert.match(g.comments[0][1], /outside APM[\s\S]*nobody updates it for you/);
  assert.deepEqual(impl.listBindings(filesState(dir)), []);
  assert.deepEqual(readEvents(dir, { kind: "sync-main" }), []);
  const refused = judge(engine, snapOf([a], issues518)).prs[0];
  assert.deepEqual([refused.stage, refused.needsYou], ["refused", true]);
  assert.equal(refused.why, "conflicts with main: outside APM, so nobody syncs it; update the branch yourself or close it");
});

// A gh layer for the freshness check: `behind` commits behind main for any head, none for MAIN's own commit, and the
// commit API answers `commits[sha]`. The PR reads as merged after its `gh pr merge`, or always with `merged: true`.
function syncGh({ behind = 2, commits = {}, updateFails = null, noCompare = false, merged = false } = {}) {
  const g = fakeGh();
  const baseJson = g.json;
  const baseGh = g.gh;
  g.gh = (...args) => {
    const fails = typeof updateFails === "function" ? updateFails() : updateFails;
    if (args[1] === "-X" && args[2] === "PUT" && fails) {
      g.calls.push(args.join(" "));
      throw Object.assign(new Error(fails), { stderr: fails });
    }
    return baseGh(...args);
  };
  g.json = (...args) => {
    const url = args[0] === "api" ? args[1] : "";
    const compare = /compare\/main\.\.\.(\w+)$/.exec(url);
    if (compare && noCompare) return null;
    if (compare) return compare[1] === MAIN ? { status: "behind", behind_by: 0 } : { behind_by: typeof behind === "function" ? behind(compare[1]) : compare[1] === Y ? 0 : behind };
    const commit = /commits\/(\w+)$/.exec(url);
    if (commit) return commits[commit[1]] ?? null;
    if (args[0] === "pr" && args[1] === "view") return { ...baseJson(...args), state: merged || g.calls.some((c) => c.startsWith("pr merge")) ? "MERGED" : "OPEN" };
    return baseJson(...args);
  };
  return g;
}
const Y = "d".repeat(40);
const MAIN = "e".repeat(40);
const webflow = (parents = [H, MAIN], extra = {}) => ({ parents: parents.map((sha) => ({ sha })), committer: { login: "web-flow" }, commit: { verification: { verified: true } }, ...extra });

test("freshness (#624): an approved green head that is behind main is not merged: the engine asks update-branch pinned to it and records syncing", async (t) => {
  const gh = syncGh();
  const { dir, engine, advance } = engineFor(t, gh);
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(o.state, "syncing");
  assert.ok(gh.calls.includes(`api -X PUT repos/{owner}/{repo}/pulls/30/update-branch -f expected_head_sha=${H}`), gh.calls.join("\n"));
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
  const rec = readMerge(filesState(dir), 30);
  assert.deepEqual([rec.state, rec.from, rec.approval.by, rec.verdict], ["syncing", H, "alice", "pass"]);
  assert.equal(readEvents(dir, { kind: "merge.synced" }).length, 1);
  // Asked, not yet acted on: the next tick waits without asking again.
  const again = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(again[0].state, "syncing");
  assert.equal(gh.calls.filter((c) => c.includes("update-branch")).length, 1);
  // The queue shows it: it stays queued at step 1 of 3, and a syncing PR is in no hold.
  const q = mergeQueue(engine, snapOf([prOf()]));
  assert.deepEqual([q.prs[0].stage, q.prs[0].step, q.holds.length], ["syncing", { n: 1, of: 3, doing: "syncing with main" }, 0]);
  assert.ok(HOLDS.syncing.clears);
  // GitHub never acted: after SYNC_WAIT_MS the request is dropped and asked again.
  advance(11 * 60_000);
  await mergeStep(engine, snapOf([prOf()]));
  await mergeStep(engine, snapOf([prOf()]));
  assert.equal(gh.calls.filter((c) => c.includes("update-branch")).length, 2);
});

test("freshness (#624): GitHub's verified merge of the approved head with main keeps the approval and verdict; it waits for CI, then merges, with no verifier", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  const syncedPr = (extra = {}) => prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)], ...extra });
  const pending = syncedPr({ statusCheckRollup: [{ name: "test", status: "QUEUED", conclusion: null }] });
  const [w] = await mergeStep(engine, snapOf([pending]));
  assert.deepEqual([w.state, w.why], ["waiting", "checks pending"]);
  assert.equal(readMerge(filesState(dir), 30).syncedHead, Y);
  // The queue keeps the approval on the new head; no verifier job is made for it.
  assert.equal(mergeQueue(engine, snapOf([syncedPr()])).prs[0].approvedHead, Y);
  assert.deepEqual(pendingReviewJobs(engine, snapOf([syncedPr()]), []), []);
  const [m] = await mergeStep(engine, snapOf([syncedPr()]));
  assert.equal(m.state, "merged");
  assert.equal(m.approvedBy, "alice");
  assert.ok(gh.calls.includes(`pr merge 30 --squash --match-head-commit ${Y}`));
  assert.equal(readMerge(filesState(dir), 30), null);
});

// The review `apm-flow supervisor approve` posts: the maintainer's own login and the automated body marker.
const auto = (commit = H, extra = {}) => ({ ...approve(commit), body: `automated review: verified head ${commit}`, ...extra });
const supEvent = (extra = {}) => ({ kind: "supervisor.approve", pr: 30, head: H, by: "alice", ...extra });

test("merge queue (#1387): approvedVia is supervisor only when a supervisor.approve event matches the review and the head", async (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const via = (pr) => judge(engine, snapOf([pr])).prs[0].approvedVia;
  assert.equal(via(prOf()), "maintainer", "a maintainer review is the maintainer's");
  assert.equal(via(prOf({ reviewItems: [], author: { login: "alice" }, comments: [report("pass"), { body: "/approve", at: "2026-12-06T10:00:00Z", login: "alice", bot: false }] })), "maintainer", "an /approve command is the maintainer's");
  // No event: the copied text alone proves nothing.
  assert.equal(via(prOf({ reviewItems: [auto()] })), "maintainer");
  appendEvent(dir, supEvent(), engine.now());
  assert.equal(via(prOf({ reviewItems: [auto()] })), "supervisor");
  // The matching event by review id, also with a body that has no marker.
  appendEvent(dir, supEvent({ pr: 31, reviewId: "77" }), engine.now());
  assert.equal(judge(engine, snapOf([prOf({ number: 31, headRefName: "agent/issue-13", reviewItems: [{ ...approve(), id: "77" }] })], [{ number: 12, labels: [{ name: "PendingReview" }] }, { number: 13, labels: [{ name: "PendingReview" }] }])).prs[0].approvedVia, "supervisor");
  // Spoofs: the text on another head than the event's, from another login than the event's.
  assert.equal(via(prOf({ headRefOid: H2, reviewItems: [auto(H2)] })), "maintainer", "the event names another head");
  const other = engineFor(t, fakeGh());
  appendEvent(other.dir, supEvent({ by: "carol" }), other.engine.now());
  assert.equal(judge(other.engine, snapOf([prOf({ reviewItems: [auto()] })])).prs[0].approvedVia, "maintainer", "the event names another login");
});

test("merge queue (#1387): approvedVia on a stale approval and without an approval", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  appendEvent(dir, supEvent({ head: H2 }), engine.now());
  const stale = judge(engine, snapOf([prOf({ reviewItems: [auto(H2)] })])).prs[0];
  assert.deepEqual([stale.stage, stale.approvedVia], ["stale-approval", "supervisor"]);
  assert.equal(judge(engine, snapOf([prOf({ reviewItems: [] })])).prs[0].approvedVia, null);
});

test("merge queue (#1387): a Supervisor approval carried over an engine sync stays supervisor", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  appendEvent(dir, supEvent(), engine.now());
  await mergeStep(engine, snapOf([prOf({ reviewItems: [auto()] })]));
  const synced = prOf({ headRefOid: Y, reviewItems: [auto()], comments: [report("pass", H)], statusCheckRollup: [{ name: "test", status: "QUEUED", conclusion: null }] });
  await mergeStep(engine, snapOf([synced]));
  const [e] = mergeQueue(engine, snapOf([synced])).prs;
  assert.deepEqual([e.approvedHead, e.approvedVia], [Y, "supervisor"]);
});

test("freshness (#1120): after the engine merged a synced PR, a tick on the pre-merge snapshot makes no verifier", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  const syncedPr = prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)] });
  const stale = snapOf([syncedPr]);
  const [m] = await mergeStep(engine, stale);
  assert.equal(m.state, "merged");
  assert.equal(readMerge(filesState(dir), 30), null, "finish() deleted the record that carried the verdict");
  assert.deepEqual(pendingReviewJobs(engine, stale, []), [], "the snapshot still lists the PR open at the synced head");
  // A verifier routed in the same tick reaches the PR only through fill.
  const out = await fill(engine, [{ role: "verifier", issue: 12, pr: 30, cause: "test" }], stale);
  assert.deepEqual(out.started, []);
  assert.match(out.dropped[0]?.reason, /PR #30 was merged by the engine/);
});

test("freshness (#624): a carried approval still yields to the maintainer's words, a verifier fail and red CI on the synced head", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  const pr = (extra) => prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)], ...extra });
  const words = { login: "alice", bot: false, at: "2026-12-06T10:02:00Z", body: "wait, one more thing" };
  assert.deepEqual(await mergeStep(engine, snapOf([pr({ comments: [report("pass", H), words] })])), []);
  assert.deepEqual(await mergeStep(engine, snapOf([pr({ comments: [report("fail", Y)] })])), []);
  assert.deepEqual(await mergeStep(engine, snapOf([pr({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })])), []);
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
});

test("freshness (#624): a new head that is not GitHub's clean merge of the approved head needs a new approval", async (t) => {
  const cases = {
    "an agent's pushed commit": webflow([H, MAIN], { committer: { login: "claude-agent" } }),
    "a wrong first parent": webflow([MAIN, H]),
    "an unverified commit": webflow([H, MAIN], { commit: { verification: { verified: false } } }),
    "a single parent": webflow([H]),
    "a second parent that is not on main": webflow([H, "f".repeat(40)]),
  };
  for (const [name, commit] of Object.entries(cases)) {
    const gh = syncGh({ behind: 1, commits: { [Y]: commit } });
    const { dir, engine } = engineFor(t, gh);
    await mergeStep(engine, snapOf([prOf()]));
    const pr = prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)] });
    assert.deepEqual(await mergeStep(engine, snapOf([pr])), [], name);
    assert.equal(readMerge(filesState(dir), 30), null, name);
    assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")), name);
    assert.equal(mergeGate(pr, { config, snap: snapOf([pr]), items: pr.comments }).code, "no-approval", name);
  }
});

test("freshness (#624): a conflict refusal from update-branch takes the merge's refusal route: sync-main, or Blocked outside APM", async (t) => {
  const raw = "Merge conflict between base and head (HTTP 422)";
  const gh = syncGh({ updateFails: raw });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual([o.state, o.routed], ["refused", "sync-main"]);
  assert.ok(impl.readBinding(filesState(dir), 12).inbox[0].text.includes(raw));
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
  const gh2 = syncGh({ updateFails: raw });
  const e2 = engineFor(t, gh2);
  const [b] = await mergeStep(e2.engine, snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []));
  assert.deepEqual([b.state, b.routed], ["refused", "blocked"]);
  assert.ok(gh2.states.some(([n, to]) => n === 44 && to === "Blocked"));
});

const GONE = "gh: head ref does not exist (HTTP 422)";
const standalone = () => snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []);

test("merged (#1810): a tick on the pre-merge snapshot skips the PR the engine merged: no update-branch, no refusal, no card", async (t) => {
  // The merge lands on main, so the snapshot's head is now behind it and its branch is gone.
  const gh = syncGh({ behind: () => (gh.calls.some((c) => c.startsWith("pr merge")) ? 1 : 0), updateFails: () => (gh.calls.some((c) => c.startsWith("pr merge")) ? GONE : null) });
  const { dir, engine } = engineFor(t, gh);
  const [m] = await mergeStep(engine, standalone());
  assert.equal(m.state, "merged");
  const before = { calls: gh.calls.length, states: gh.states.length, comments: gh.comments.length };
  assert.deepEqual(await mergeStep(engine, standalone()), []);
  assert.ok(!gh.calls.some((c) => c.includes("update-branch")), gh.calls.join("\n"));
  assert.deepEqual({ calls: gh.calls.length, states: gh.states.length, comments: gh.comments.length }, before);
  assert.deepEqual(readEvents(dir, { kind: "merge.failed" }), []);
  assert.deepEqual(openDecisions(dir), []);
  assert.ok(!gh.states.some(([, to]) => to === "Blocked"));
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
});

test("merged (#1810): an update-branch that fails on a PR GitHub shows merged records the merge once: no card, no Blocked, no sync-main", async (t) => {
  // An issue PR with a bound implementer: no sync-main turn.
  const gh = syncGh({ updateFails: GONE, merged: true });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const [o] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(o.state, "merged");
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
  assert.equal(readEvents(dir, { kind: "merge.done" }).length, 1);
  assert.deepEqual(readEvents(dir, { kind: "merge.failed" }), []);
  assert.equal(readMerge(filesState(dir), 30), null);
  assert.ok(!(impl.readBinding(filesState(dir), 12)?.inbox ?? []).some((e) => e.kind === "sync-main"));
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
  // A stand-alone PR: no Blocked label, no blocker comment, no ask card.
  const gh2 = syncGh({ updateFails: GONE, merged: true });
  const e2 = engineFor(t, gh2);
  const [b] = await mergeStep(e2.engine, standalone());
  assert.equal(b.state, "merged");
  assert.equal(readEvents(e2.dir, { kind: "merged" }).length, 1);
  assert.deepEqual(openDecisions(e2.dir), []);
  assert.ok(!gh2.states.some(([, to]) => to === "Blocked"));
  assert.ok(!gh2.comments.some(([, body]) => /apm:blocked/.test(body)));
  // A merged event the engine already holds (older than the skip's look-back): the record goes, nothing is cleaned twice.
  appendEvent(e2.dir, { kind: "merged", pr: 45, issue: null, sha: "c".repeat(40) }, e2.engine.now() - 2 * 60 * 60_000);
  const calls = gh2.calls.length;
  const [again] = await mergeStep(e2.engine, snapOf([prOf({ number: 45, headRefName: "fix-docs" })], []));
  assert.equal(again.state, "merged");
  assert.equal(readEvents(e2.dir, { kind: "merged" }).filter((e) => e.pr === 45).length, 1);
  assert.equal(readEvents(e2.dir, { kind: "merge.done" }).filter((e) => e.pr === 45).length, 0, "no second cleanup");
  assert.equal(readMerge(filesState(e2.dir), 45), null);
  assert.ok(!gh2.calls.slice(calls).some((c) => c.includes("refs/heads")), "the branch is not deleted again");
});

test("merged (#1810): an update-branch failure whose PR facts cannot be read keeps the refusal route", async (t) => {
  const gh = syncGh({ updateFails: GONE, merged: true });
  const { engine } = engineFor(t, gh, { mergedFacts: () => { throw new Error("HTTP 502"); } });
  const [b] = await mergeStep(engine, standalone());
  assert.deepEqual([b.state, b.routed], ["refused", "blocked"]);
  assert.ok(gh.states.some(([n, to]) => n === 44 && to === "Blocked"));
});

test("merged (#1810 review): apm-flow merge during the engine's finish of the same PR leaves the cleanup to that finish", async (t) => {
  for (const state of ["merging", "merged"]) {
    // apm-flow merge read the PR open just before the engine merged it; update-branch then fails on the deleted branch.
    const gh = syncGh({ updateFails: GONE, merged: true });
    const read = { ...gh, prItems: () => [approve()], defaultBranch: () => "main", issueItems: () => [] };
    read.json = (...args) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === "44" && /headRefOid/.test(args.at(-1))) {
        return { number: 44, state: "OPEN", isDraft: false, headRefName: "fix-typo", headRefOid: H, baseRefName: "main", isCrossRepository: false, mergeable: "MERGEABLE", author: { login: "bot" }, labels: [], commits: [{ committedDate: "2026-12-06T09:00:00Z" }], statusCheckRollup: green, closingIssuesReferences: [] };
      }
      return gh.json(...args);
    };
    const { dir, engine } = engineFor(t, gh);
    // The engine's record: its finish() is under way (`merged`, cleanup running) or pending (`merging`).
    const theirs = { pr: 44, issue: null, head: H, branch: "fix-typo", base: "main", crossRepository: false, state, at: "2026-12-06T10:04:00Z", ...(state === "merged" ? { facts: { merged: true, sha: "c".repeat(40), base: "main", files: [] } } : {}) };
    editMerge(engine.state, 44, () => theirs);
    const out = await mergeNow(engine, 44, { gh, read });
    assert.equal(out.state, "merged", state);
    assert.ok(gh.calls.some((c) => c.includes("update-branch")), state);
    assert.deepEqual(readMerge(filesState(dir), 44), theirs, `${state}: the engine's record is left to its finish()`);
    assert.deepEqual(readEvents(dir, { kind: "merge.done" }), [], `${state}: no second cleanup`);
    assert.deepEqual(readEvents(dir, { kind: "merged" }), [], state);
    assert.deepEqual(readEvents(dir, { kind: "merge.failed" }), [], state);
    assert.deepEqual(openDecisions(dir), [], state);
    assert.deepEqual([gh.states, gh.comments], [[], []], state);
  }
});

test("freshness (#624): apm-flow merge applies the same check and answers not-ready syncing for a PR that is behind", async (t) => {
  const gh = syncGh();
  const read = { ...gh, prItems: () => [approve(), report("pass")], defaultBranch: () => "main", issueItems: () => [report("pass")] };
  read.json = (...args) => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "30" && args.includes("--json") && /headRefOid/.test(args.at(-1))) {
      return { number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: H, baseRefName: "main", isCrossRepository: false, mergeable: "MERGEABLE", author: { login: "bot" }, labels: [{ name: "PendingReview" }], commits: [], statusCheckRollup: green, closingIssuesReferences: [] };
    }
    return gh.json(...args);
  };
  const { dir, engine } = engineFor(t, gh);
  const out = await mergeNow(engine, 30, { gh, read });
  assert.equal(out.state, "not-ready");
  assert.match(out.why, /^syncing/);
  assert.equal(readMerge(filesState(dir), 30).state, "syncing");
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
});

test("freshness: a sync GitHub never acts on holds the PRs after it, and stalls after SYNC_ATTEMPTS requests", async (t) => {
  const H3 = "c".repeat(40);
  const gh = syncGh({ behind: (head) => (head === H3 ? 0 : 2) });
  const { dir, engine, advance } = engineFor(t, gh);
  const other = prOf({ number: 31, headRefName: "agent/issue-13", headRefOid: H3, reviewItems: [approve(H3)], comments: [] });
  const out = await mergeStep(engine, snapOf([prOf(), other]));
  assert.deepEqual(out.map((o) => o.state), ["syncing"], "the PR after the one being synced waits");
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
  for (let i = 0; i < 2; i++) {
    advance(11 * 60_000);
    const again = await mergeStep(engine, snapOf([prOf(), other]));
    assert.ok(!again.some((o) => o.pr === 31), "still held on later ticks");
  }
  assert.equal(readMerge(filesState(dir), 30).requests, 3);
  assert.deepEqual(readStalls(filesState(dir)).map((x) => [x.key, x.kind]), [["merge:30", "merge"]]);
  assert.ok(!gh.calls.some((c) => c.startsWith("pr merge")));
});

test("merge queue (#829): a merge GitHub does not show yet (checking) holds the queue; a burst of merges leaves no removal event", async (t) => {
  const H3 = "c".repeat(40);
  const other = prOf({ number: 31, headRefName: "agent/issue-13", headRefOid: H3, reviewItems: [approve(H3)], comments: [] });
  const gh = fakeGh({ merged: false });
  const { dir, engine } = engineFor(t, gh);
  const snap = snapOf([prOf(), other]);
  // The merge call succeeds, but the PR still reads OPEN (API lag): the next tick finds it unfinished.
  const first = await mergeStep(engine, snap);
  assert.deepEqual(first.map((o) => [o.pr, o.state]), [[30, "checking"]]);
  const out = await mergeStep(engine, snap);
  assert.ok(out.some((o) => o.pr === 30 && o.state === "checking"), "PR 30's merge is not shown by GitHub yet");
  assert.ok(!out.some((o) => o.pr === 31));
  assert.equal(gh.calls.filter((c) => c.startsWith("pr merge")).length, 1, "no merge call for PR 31");
  // Three PRs merged within the window: each leaves the queue without a removal event (mergedSince, not the 2-item tail).
  const q = engineFor(t, fakeGh());
  const prs = [30, 31, 32].map((n) => prOf({ number: n }));
  const before = recordMergeQueue(q.engine, snapOf(prs));
  assert.equal(before.prs.length, 3);
  for (const n of [30, 31, 32]) appendEvent(q.dir, { kind: "merged", pr: n, issue: 12, sha: "c".repeat(40) }, q.engine.now());
  recordMergeQueue(q.engine, snapOf([]));
  assert.equal(readEvents(q.dir, { kind: "merge.queue.removed" }).length, 0);
  assert.ok(dir);
});

test("merge queue (#829): a head in back-off or with an unreadable compare holds the PRs after it; a gate-failing head is passed over", async (t) => {
  const H3 = "c".repeat(40);
  const other = prOf({ number: 31, headRefName: "agent/issue-13", headRefOid: H3, reviewItems: [approve(H3)], comments: [] });
  // The head backs off after a transient failure: the second PR does not merge on the next tick.
  const flaky = fakeGh({ fail: "HTTP 502: Bad Gateway" });
  const a = engineFor(t, flaky);
  const first = await mergeStep(a.engine, snapOf([prOf(), other]));
  assert.deepEqual(first.map((o) => [o.pr, o.state]), [[30, "waiting"]]);
  const second = await mergeStep(a.engine, snapOf([prOf(), other]));
  assert.deepEqual(second.map((o) => [o.pr, o.state]), [[30, "waiting"]]);
  assert.equal(flaky.calls.filter((c) => c.startsWith("pr merge")).length, 1, "no merge call for PR 31");
  // The head's compare is unreadable: nothing merges behind it.
  const blind = syncGh({ noCompare: true });
  const b = engineFor(t, blind);
  const out = await mergeStep(b.engine, snapOf([prOf(), other]));
  assert.deepEqual(out.map((o) => [o.pr, o.state]), [[30, "waiting"]]);
  assert.ok(!blind.calls.some((c) => c.startsWith("pr merge")));
  // Each failed compare is counted on the head's record, the queue says why it holds, and SYNC_ATTEMPTS in a row is a stall.
  assert.equal(readMerge(filesState(b.dir), 30).freshFails, 1);
  assert.deepEqual(readStalls(filesState(b.dir)), []);
  const entry = mergeQueue(b.engine, snapOf([prOf(), other])).prs[0];
  assert.deepEqual([entry.pr, entry.stage], [30, "held"]);
  assert.match(mergeQueue(b.engine, snapOf([prOf(), other])).prs[0].why, /cannot tell whether head/);
  for (let i = 1; i < SYNC_ATTEMPTS; i++) await mergeStep(b.engine, snapOf([prOf(), other]));
  assert.equal(readMerge(filesState(b.dir), 30).freshFails, SYNC_ATTEMPTS);
  assert.deepEqual(readStalls(filesState(b.dir)).map((x) => [x.key, x.kind]), [["merge:30", "merge"]]);
  assert.ok(!blind.calls.some((c) => c.startsWith("pr merge")));
  // The maintainer's retry starts the count over.
  retryMerge(b.engine.state, 30, "alice", b.engine.now());
  assert.equal(readMerge(filesState(b.dir), 30).freshFails, 0);
  assert.deepEqual(readStalls(filesState(b.dir)), []);
  // A head with red checks fails the gate: it is passed over and the next PR merges.
  const red = prOf({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] });
  const c = engineFor(t, fakeGh());
  const passed = await mergeStep(c.engine, snapOf([red, other]));
  assert.equal(passed.at(-1).pr, 31);
  assert.equal(passed.at(-1).state, "merged");
});

test("freshness: a synced head keeps its carried approval through a failed or unanswered second sync", async (t) => {
  const Y2 = "9".repeat(40);
  let fails = null;
  const gh = syncGh({ behind: (head) => (head === H || head === Y2 ? 2 : head === Y ? 1 : 0), commits: { [Y]: webflow() }, updateFails: () => fails });
  const { dir, engine, advance } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  const onY = (extra = {}) => prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)], ...extra });
  // Main moved again: the second sync fails with a transient error. The pin stays, and the merge backs off.
  fails = "HTTP 502: Bad Gateway";
  await mergeStep(engine, snapOf([onY()]));
  assert.deepEqual([readMerge(filesState(dir), 30).head, readMerge(filesState(dir), 30).syncedHead, readMerge(filesState(dir), 30).state], [Y, Y, "waiting"]);
  assert.equal(mergeGate(onY(), { config, snap: snapOf([onY()]), items: onY().comments, sync: readMerge(filesState(dir), 30) }).ok, true);
  // A conflict refusal is recorded on Y, so it is not tried again and the queue says refused.
  advance(5 * 60_000);
  fails = "Merge conflict (HTTP 422)";
  await mergeStep(engine, snapOf([onY()]));
  assert.equal(readMerge(filesState(dir), 30).state, "refused");
  assert.equal(readMerge(filesState(dir), 30).head, Y);
  const puts = gh.calls.filter((c) => c.includes("update-branch")).length;
  await mergeStep(engine, snapOf([onY()]));
  assert.equal(gh.calls.filter((c) => c.includes("update-branch")).length, puts);
  assert.equal(mergeQueue(engine, snapOf([onY()])).holds[0].code, "refused");
  // The request succeeds but GitHub never makes Y2: the pin holds while it is awaited and after it times out, and it is asked again.
  fails = null;
  engine.dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-merge-"));
  engine.state = filesState(engine.dir);
  t.after(() => fs.rmSync(engine.dir, { recursive: true, force: true }));
  const gh2 = syncGh({ behind: (head) => (head === Y ? 1 : head === H ? 2 : 0), commits: { [Y]: webflow() } });
  engine.mergeGh = gh2;
  await mergeStep(engine, snapOf([prOf()]));
  await mergeStep(engine, snapOf([onY()]));
  await mergeStep(engine, snapOf([onY()]));
  assert.equal(readMerge(engine.state, 30).awaiting, true);
  assert.equal(mergeQueue(engine, snapOf([onY()])).prs[0].stage, "syncing", "awaiting: the approval still shows on the head");
  advance(11 * 60_000);
  await mergeStep(engine, snapOf([onY()]));
  assert.equal(gh2.calls.filter((c) => c.includes("update-branch")).length, 3, "asked again with the same approval");
  assert.equal(readMerge(engine.state, 30).syncedHead, Y);
});

test("merge queue (#678): a PR stays queued with a step while it syncs and while CI runs on the synced head; no removal event", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  const removed = () => readEvents(dir, { kind: "merge.queue.removed" }).length;
  recordMergeQueue(engine, snapOf([prOf()]));
  await mergeStep(engine, snapOf([prOf()]));
  const step = (snap) => recordMergeQueue(engine, snap).prs[0];
  assert.deepEqual(step(snapOf([prOf()])).step, { n: 1, of: 3, doing: "syncing with main" });
  // GitHub made the synced head and its CI is pending: step 2, still queued, still no removal.
  const pending = [{ name: "test", status: "IN_PROGRESS", conclusion: null }];
  const onY = prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)], statusCheckRollup: pending });
  await mergeStep(engine, snapOf([onY]));
  const e = step(snapOf([onY]));
  assert.deepEqual([e.stage, e.step, e.head], ["syncing", { n: 2, of: 3, doing: `waiting for CI on ${Y.slice(0, 7)}` }, Y]);
  assert.equal(mergeQueue(engine, snapOf([onY])).holds.length, 0);
  assert.equal(removed(), 0);
  // Red checks on the head since the request: its own hold, not a queued sync.
  const red = [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  assert.equal(mergeQueue(engine, snapOf([prOf({ statusCheckRollup: red })])).prs.length, 0);
  // A conflicting synced head leaves the queue.
  assert.equal(mergeQueue(engine, snapOf([{ ...onY, mergeable: "CONFLICTING" }])).prs.length, 0);
  // Other stages carry no step; a merge in flight is step 3.
  assert.equal(judge(engine, snapOf([prOf()])).prs[0].step, null);
  assert.deepEqual(judge(engine, snapOf([prOf()]), { outcomes: [{ pr: 30, state: "merged" }] }).prs[0].step, { n: 3, of: 3, doing: "merging" });
  assert.match(formatMergeQueue(mergeQueue(engine, snapOf([onY]))), /syncing \[step 2\/3: waiting for CI on/);
});

test("merge queue (#678 review): GitHub's new head before the merge step confirms it keeps the place; a synced head with red checks is checks-red, not new-head", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  const removed = () => readEvents(dir, { kind: "merge.queue.removed" }).map((e) => e.reason);
  await mergeStep(engine, snapOf([prOf()]));
  recordMergeQueue(engine, snapOf([prOf()]));
  // The head moved to Y but no merge step has confirmed it (paused, rate limited): still queued, no event, not awaiting approval.
  const onY = (extra = {}) => prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)], ...extra });
  const q = recordMergeQueue(engine, snapOf([onY()]));
  assert.deepEqual([q.prs[0].stage, q.prs[0].approvedHead, q.holds.length], ["syncing", Y, 0]);
  assert.deepEqual(removed(), []);
  // Confirmed, then red checks on the synced head: the reason is the checks, not a foreign push.
  const pending = { statusCheckRollup: [{ name: "test", status: "IN_PROGRESS", conclusion: null }] };
  await mergeStep(engine, snapOf([onY(pending)]));
  assert.equal(recordMergeQueue(engine, snapOf([onY(pending)])).prs[0].step.n, 2);
  recordMergeQueue(engine, snapOf([onY({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })]));
  assert.deepEqual(removed(), ["checks-red"]);
});

test("merge queue (#678): a foreign push on a queued PR still leaves with new-head; the merged event and recentMerges carry the title", async (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  recordMergeQueue(engine, snapOf([prOf()]));
  recordMergeQueue(engine, snapOf([prOf({ headRefOid: H2 })]));
  assert.deepEqual(readEvents(dir, { kind: "merge.queue.removed" }).map((e) => e.reason), ["new-head"]);
  const out = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(out.at(-1).state, "merged");
  assert.equal(readEvents(dir, { kind: "merged" })[0].title, "Add export");
  assert.equal(recentMerges(engine.state, engine.now())[0].title, "Add export");
  appendEvent(dir, { kind: "merged", pr: 9, issue: null, sha: "c".repeat(40) }, engine.now());
  assert.equal(recentMerges(engine.state, engine.now()).find((m) => m.pr === 9).title, null);
});

test("freshness: no verifier is started for GitHub's head before the merge step confirms it; an unreadable compare never merges", async (t) => {
  const gh = syncGh({ behind: 1, commits: { [Y]: webflow() } });
  const { dir, engine } = engineFor(t, gh);
  await mergeStep(engine, snapOf([prOf()]));
  const onY = prOf({ headRefOid: Y, reviewItems: [approve(H)], comments: [report("pass", H)] });
  assert.deepEqual(pendingReviewJobs({ ...engine, gh: null }, snapOf([onY]), []), [], "not confirmed yet: a pause or a rate limit skipped the merge step");
  assert.equal(readMerge(filesState(dir), 30).awaiting, true);
  assert.deepEqual(pendingReviewJobs({ config, gh: null, merges: readMerges(filesState(dir)) }, snapOf([onY]), []), [], "the panel passes the records, not a state directory");
  const blind = syncGh({ noCompare: true });
  const e2 = engineFor(t, blind);
  const [w] = await mergeStep(e2.engine, snapOf([prOf()]));
  assert.equal(w.state, "waiting");
  assert.match(w.why, /cannot tell whether head/);
  assert.ok(!blind.calls.some((c) => c.startsWith("pr merge")));
});

test("stand-alone PR (#694): a maintainer's plain comment after the approval does not hold the merge; a change request or /reject does; an issue PR keeps later-words", () => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const say = (item, headRefName) => {
    const pr = prOf({ headRefName, comments: [report("pass"), { login: "alice", bot: false, at: "2026-12-06T10:02:00Z", ...item }] });
    return mergeGate(pr, { config, snap: snapOf([pr], []), items: pr.comments, now: NOW });
  };
  assert.equal(say({ body: "one more thing" }, "fix-typo").ok, true);
  assert.equal(say({ body: "/reject" }, "fix-typo").ok, false);
  assert.equal(say({ body: "changed my mind, /reject" }, "fix-typo").ok, false);
  assert.equal(say({ body: "", changes: true }, "fix-typo").ok, false);
  assert.equal(say({ body: "one more thing" }, "agent/issue-12").code, "later-words");
});

test("stand-alone PR (#694): the engine lifts its own Blocked once a maintainer approves a newer head; a person's Blocked stays; the PR merges", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const refuse = async (mine) => {
    const gh = fakeGh({ fail: "Pull request is not mergeable: merge conflict" });
    gh.issue.labels = [{ name: "Blocked" }];
    gh.issueItems = () => gh.comments.map(([, body]) => ({ body, at: "2026-12-06T10:05:00Z" }));
    const w = engineFor(t, gh);
    await mergeStep(w.engine, snapOf([prOf({ number: 44, headRefName: "fix-typo" })], []));
    if (mine === false) gh.issueItems = () => [{ body: "<!-- apm:blocked -->\nhold on", at: "2026-12-06T10:06:00Z" }];
    gh.states.length = 0;
    return { gh, ...w };
  };
  const updated = () => snapOf([prOf({ number: 44, headRefName: "fix-typo", headRefOid: H2, labels: [{ name: "Blocked" }], reviewItems: [approve(H2)] })], []);
  const a = await refuse();
  await askStep(a.engine, updated());
  assert.deepEqual(a.gh.states, [[44, "PendingReview"]], "the engine's own label goes");
  await askStep(a.engine, updated());
  assert.equal(a.gh.states.length, 1, "one-shot: a label a person adds later is not lifted again");
  // The new head is refused again: the newest card is open, so the label it set stays.
  await mergeStep(a.engine, updated());
  a.gh.states.length = 0;
  await askStep(a.engine, updated());
  assert.deepEqual(a.gh.states, [], "an open card for the current head keeps Blocked");
  const b = await refuse(false);
  await askStep(b.engine, updated());
  assert.deepEqual(b.gh.states, [], "a person's blocker note keeps it");
  const c = await refuse();
  await askStep(c.engine, snapOf([prOf({ number: 44, headRefName: "fix-typo", headRefOid: H2, labels: [{ name: "Blocked" }], reviewItems: [] })], []));
  assert.deepEqual(c.gh.states, [], "no approval of the new head keeps it");
  // Once the label is gone, the next tick merges the updated head.
  const w = engineFor(t, fakeGh());
  const [o] = await mergeStep(w.engine, snapOf([prOf({ number: 44, headRefName: "fix-typo", headRefOid: H2, reviewItems: [approve(H2)] })], []));
  assert.equal(o.state, "merged");
});

test("merge queue (#694): a PR dropped by Blocked has removal reason blocked", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  recordMergeQueue(engine, snapOf([prOf()]));
  recordMergeQueue(engine, snapOf([prOf({ labels: [{ name: "Blocked" }], statusCheckRollup: red })]));
  assert.deepEqual(readEvents(dir, { kind: "merge.queue.removed" }).map((e) => e.reason), ["blocked"]);
});

test("merge queue (#535): a PR back after a removal joins at the tail, and the merge step uses the same order", async (t) => {
  const { engine, advance } = engineFor(t, fakeGh());
  const manual = [{ name: "Manual" }, { name: "PendingReview" }];
  const red = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }];
  const a = (extra = {}) => prOf({ number: 30, labels: manual, comments: [], reviewItems: [approve(H, "alice", "2026-12-06T08:00:00Z")], ...extra });
  const b = prOf({ number: 31, headRefName: "agent/issue-13", labels: manual, comments: [], reviewItems: [approve(H, "alice", "2026-12-06T09:00:00Z")] });
  const issues = [{ number: 12, labels: [{ name: "PendingReview" }] }, { number: 13, labels: [{ name: "PendingReview" }] }];
  recordMergeQueue(engine, snapOf([a()], issues));
  advance(60_000);
  recordMergeQueue(engine, snapOf([a({ statusCheckRollup: red }), b], issues));
  advance(60_000);
  const snap = snapOf([a(), b], issues);
  assert.deepEqual(recordMergeQueue(engine, snap).prs.map((e) => e.pr), [31, 30], "A re-enters behind B, not at its old approval time");
  const out = await mergeStep(engine, snap);
  assert.equal(out.at(-1).pr, 31, "the merge step takes B first, as the record shows");
});

test("merge queue (#535): FIFO by enqueuedAt with positions, one added event per entry, order kept, the merge takes the head", async (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const manual = [{ name: "Manual" }, { name: "PendingReview" }];
  const early = prOf({ number: 31, headRefName: "agent/issue-13", labels: manual, comments: [], reviewItems: [approve(H, "alice", "2026-12-06T08:00:00Z")] });
  const late = prOf({ number: 30, labels: manual, comments: [], reviewItems: [approve(H, "alice", "2026-12-06T09:00:00Z")] });
  const snap = snapOf([late, early], [{ number: 12, labels: [{ name: "PendingReview" }] }, { number: 13, labels: [{ name: "PendingReview" }] }]);
  const q = recordMergeQueue(engine, snap);
  assert.deepEqual(q.prs.map((e) => [e.pr, e.position, e.enqueuedAt]), [[31, 1, "2026-12-06T08:00:00.000Z"], [30, 2, "2026-12-06T09:00:00.000Z"]]);
  const added = () => readEvents(dir, { kind: "merge.queue.added" }).map((e) => e.pr);
  assert.deepEqual(added(), [31, 30]);
  recordMergeQueue(engine, snap);
  assert.equal(added().length, 2, "a reconcile that changes nothing adds no event");
  assert.deepEqual(readMergeQueue(engine.state).prs.map((e) => e.pr), [31, 30], "the order is kept");
  assert.match(formatMergeQueue(readMergeQueue(engine.state)), /1\. PR #31[\s\S]*2\. PR #30/);
  const out = await mergeStep(engine, snap);
  assert.equal(out.at(-1).pr, 31, "the head merges first, though it is second in the snapshot");
});

test("merge queue (#710): surfaces verifier-mismatch stall and never transfers approval across commits", (t) => {
  const { engine } = engineFor(t, fakeGh());
  recordStall(engine.state, {
    key: "verifier-mismatch:pr-30", kind: "verifier", role: "verifier", issue: 12, pr: 30, run: "v2",
    reason: "verifier head mismatch persisted on PR #30",
  }, engine.now());
  // Approval on H2 does not transfer to H; mismatch stall surfaces explicitly in holds.
  const q = mergeQueue(engine, snapOf([prOf({ headRefOid: H, comments: [], reviewItems: [approve(H2)] })]));
  assert.equal(q.prs.length, 0, "stale approval on H2 never transfers to H");
  const hold = q.holds.find((e) => e.pr === 30);
  assert.equal(hold?.code, "verifier-mismatch");
  assert.equal(hold?.needsYou, true);
  assert.equal(hold?.approvedHead, H2);
});

test("open implementer ask decision and parked binding hold mergeStep and report in mergeQueue (#703)", async (t) => {
  const { requestDecision, dismissDecisions } = await import("../workflow/lib/engine/decisions.mjs");
  const raw = "Merge conflict between base and head (HTTP 422)";
  const gh = syncGh({ updateFails: raw });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const { decision } = requestDecision(filesState(dir), {
    kind: "ask", key: "ask:run-1", target: "issue-12", ref: { issue: 12, pr: 30 }, maintainerOnly: true,
    question: "Permission denied during sync-main", options: [{ id: "reply", label: "Reply", needsNote: true, effect: "continue" }, { id: "drop", label: "Give up", effect: "drop" }],
    context: { role: "implementer", issue: 12, pr: 30 },
  }, engine.now());

  const [waiting] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.why, new RegExp(decision.id));
  assert.equal(gh.calls.length, 0, "no update-branch or merge call while ask decision is open");
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 0, "no sync-main event posted");

  const q = mergeQueue(engine, snapOf([prOf()]));
  const hold = q.holds.find((e) => e.pr === 30);
  assert.equal(hold?.code, "implementer-needs-user");
  assert.equal(hold?.decision, decision.id);
  assert.equal(hold?.needsYou, true);

  // Dismiss the decision, then park the binding on a wait: still held without posting sync-main.
  dismissDecisions(filesState(dir), (d) => d.id === decision.id, "settled", engine.now());
  impl.setWait(filesState(dir), 12, { on: "main-green", by: "maintainer", why: "waiting for main" }, engine.now());
  const [waitHold] = await mergeStep(engine, snapOf([prOf()]));
  assert.equal(waitHold.state, "waiting");
  assert.equal(mergeQueue(engine, snapOf([prOf()])).holds.find((e) => e.pr === 30)?.code, "implementer-waiting");
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 0);

  // Clear wait: now an unrelated or settled refusal routes normally.
  impl.clearWait(filesState(dir), 12, "maintainer", engine.now());
  const [refused] = await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual([refused.state, refused.routed], ["refused", "sync-main"]);
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 1);
});

test("review-fix (#703): open ask/paused/wait outranks inbox in implementerHoldOf, and held refusal does not leave permanent refused state", async (t) => {
  const { requestDecision, dismissDecisions } = await import("../workflow/lib/engine/decisions.mjs");
  const { mergePr } = await import("../workflow/lib/engine/merge.mjs");
  const raw = "Merge conflict between base and head (HTTP 422)";
  const gh = fakeGh({ fail: raw, merged: false });
  const { dir, engine } = engineFor(t, gh);
  impl.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  // Put an undrained non-maintainer event in inbox while ask decision is open.
  impl.postEvent(filesState(dir), 12, { key: `ci-fix:${H}:1`, kind: "ci-fix", head: H, source: "ci", pr: 30, text: "ci red" }, engine.now());
  const { decision } = requestDecision(filesState(dir), {
    kind: "ask", key: "ask:run-2", target: "issue-12", ref: { issue: 12, pr: 30 }, maintainerOnly: true,
    question: "Need input", options: [{ id: "reply", label: "Reply", needsNote: true, effect: "continue" }, { id: "drop", label: "Give up", effect: "drop" }],
    context: { role: "implementer", issue: 12, pr: 30 },
  }, engine.now());

  const q = mergeQueue(engine, snapOf([prOf()]));
  const hold = q.holds.find((e) => e.pr === 30);
  assert.equal(hold?.code, "implementer-needs-user", "open ask outranks undrained inbox");
  assert.equal(hold?.decision, decision.id);
  assert.equal(hold?.needsYou, true);

  // A direct refusal reaching failed() while held suppresses sync-main and clears the merge record (not stuck in refused).
  const res = await mergePr(engine, prOf(), { gh });
  assert.equal(res.routed, null);
  assert.equal(readMerge(filesState(dir), 30), null, "merge record cleared so head is not permanently skipped after hold lifts");

  // Once ask is settled and inbox cleared, mergeStep can retry and route sync-main normally.
  dismissDecisions(filesState(dir), (d) => d.id === decision.id, "settled", engine.now());
  impl.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [] }));
  const [retried] = await mergeStep(engine, snapOf([prOf()]));
  assert.deepEqual([retried.state, retried.routed], ["refused", "sync-main"]);
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 1);
});

test("trackerSweep closes a Blocked split parent when its last child closes, and clears its state (#837)", async () => {
  const { trackerSweep } = await import("../workflow/lib/engine/merge.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sweep-"));
  const issues = {
    10: { number: 10, state: "open", labels: [{ name: "Blocked" }], body: `Split.\n\n## Children\n\n${box(11, "a")}${box(12, "b")}` },
    11: { state: "closed", body: "" },
    12: { state: "closed", body: "" },
  };
  const gh = trackerGh(issues);
  assert.deepEqual(trackerSweep({ gh, dir, now: () => Date.now() }, { issues: [issues[10]] }), [10]);
  assert.equal(issues[10].state, "closed");
  assert.ok(gh.calls.includes("state 10"), "the state labels are cleared");
});

test("merge queue (#1092): an Approve anyway on the head is its approval, so the entry has an approver and queues under a pause", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const card = requestDecision(engine.state, {
    kind: "ask", key: "ask:verifier-loop:pr-30@a", target: "pr-30", ref: { issue: 12, pr: 30 }, question: "q",
    options: [{ id: "approve", label: "Approve anyway", effect: "e", maintainerOnly: true }, { id: "hold", label: "Hold", effect: "e" }],
    context: { role: "verifier-loop", issue: 12, pr: 30, head: H },
  }, Date.parse("2026-12-06T10:00:00Z")).decision;
  const failed = prOf({ reviewItems: [], comments: [report("fail")] });
  assert.equal(mergeQueue(engine, snapOf([failed]), { paused: "freeze" }).holds[0].code, "verifier-fail", "no override yet");
  decide(engine.state, card.id, "approve", { by: "alice", maintainers: ["alice"], now: Date.parse("2026-12-06T10:01:00Z") });
  markApplied(engine.state, card.id, "approve", Date.parse("2026-12-06T10:02:00Z"));
  const q = mergeQueue(engine, snapOf([failed]), { paused: "freeze" });
  assert.deepEqual(q.prs.map((e) => [e.pr, e.stage, e.approvedBy, e.approvedHead]), [[30, "held", "alice", H]]);
});

// A verifier's needs-user holds only the head it names, and a question the maintainer answered waits for the verifier.
const askReport = (head, run, at = "2026-12-06T09:30:00Z") => ({
  body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "which?", summary: "s", run, ...(head ? { head } : {}) })}\n\`\`\``,
  at, login: "alice", bot: false,
});

test("merge gate (#1254): a headless needs-user holds no head, and a verifier starts on the pushed head", (t) => {
  const NOW = Date.parse("2026-12-06T10:05:00Z");
  const headless = askReport(null, "r1");
  const onY = prOf({ headRefOid: H2, reviewItems: [approve(H2)], comments: [headless] });
  const gate = (pr, extra = {}) => mergeGate(pr, { config, snap: snapOf([pr]), items: pr.comments, now: NOW, ...extra });
  // (a) a headless question, then a push: no needs-user hold on the new head.
  assert.equal(gate(onY).ok, true);
  const { engine } = engineFor(t, fakeGh());
  const unapproved = prOf({ headRefOid: H2, reviewItems: [], comments: [headless] });
  assert.equal(mergeQueue(engine, snapOf([unapproved])).holds[0].code, "no-verdict");
  assert.deepEqual(pendingReviewJobs(engine, snapOf([unapproved]), []).map((j) => [j.role, j.pr, j.cause]), [["verifier", 30, "pending-review"]]);
  // (b) a question answered on X, a pass on X, then a push to Y: no hold on Y.
  const answered = [askReport(H, "r2", "2026-12-06T09:20:00Z"), report("pass", H, "2026-12-06T09:40:00Z")];
  assert.equal(gate(prOf({ headRefOid: H2, reviewItems: [approve(H2)], comments: answered })).ok, true);
  // (c) the engine's sync of X to Y carries the pass over; a headless question does not hide it.
  const sync = { approval: { by: "alice", sha: H, at: "2026-12-06T10:00:00Z" }, verdict: "pass" };
  const synced = gate(prOf({ headRefOid: H2, reviewItems: [], comments: [headless, report("pass", H)] }), { sync });
  assert.deepEqual([synced.ok, synced.verdict], [true, "pass"]);
  // A question that names the head still holds it.
  assert.equal(gate(prOf({ comments: [askReport(H, "r3")] })).code, "verifier-needs-user");
});

test("merge gate (#1254): a needs-user whose card is answered waits for the verifier and asks nobody again", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const comments = [askReport(H, "r4")];
  const open = requestDecision(engine.state, {
    kind: "ask", key: "ask:r4", target: "pr-30", ref: { issue: 12, pr: 30 }, run: "r4", maintainerOnly: true, question: "which?",
    options: [{ id: "A", label: "A", effect: "e" }, { id: "B", label: "B", effect: "e" }], context: { role: "verifier", run: "r4", issue: 12, pr: 30, head: H },
  }, Date.parse("2026-12-06T09:31:00Z")).decision;
  const entryOf = (pr) => judge(engine, snapOf([pr])).prs[0];
  // Card open: the maintainer is asked, approved or not.
  assert.deepEqual([entryOf(prOf({ comments })).code, entryOf(prOf({ comments })).needsYou], ["verifier-needs-user", true]);
  assert.equal(entryOf(prOf({ comments, reviewItems: [] })).code, "verifier-needs-user");
  decide(engine.state, open.id, "A", { by: "alice", maintainers: ["alice"], now: Date.parse("2026-12-06T09:40:00Z") });
  // Card answered: the verifier runs again; the PR waits for it, does not need the maintainer, and does not merge.
  const approved = entryOf(prOf({ comments }));
  assert.deepEqual([approved.code, approved.needsYou, approved.stage], ["verifier-running", false, "waiting"]);
  const unapproved = entryOf(prOf({ comments, reviewItems: [] }));
  assert.deepEqual([unapproved.code, unapproved.needsYou], ["verifier-running", false]);
  const settled = mergeGate(prOf({ comments }), { config, snap: snapOf([prOf({ comments })]), items: comments, askSettled: (run) => run === "r4" });
  assert.deepEqual([settled.ok, settled.code, settled.wait], [false, "verifier-running", true]);
  // Delivery starts a verifier for it when none runs.
  assert.deepEqual(pendingReviewJobs(engine, snapOf([prOf({ comments, reviewItems: [] })]), []).map((j) => j.role), ["verifier"]);
});

test("merge gate: a legacy headless question with an open card still holds; a card answered Give up starts no verifier", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const comments = [askReport(null, "r5")];
  const card = requestDecision(engine.state, {
    kind: "ask", key: "ask:r5", target: "pr-30", ref: { issue: 12, pr: 30 }, run: "r5", maintainerOnly: true, question: "which?",
    options: [{ id: "A", label: "A", effect: "e" }, { id: "drop", label: "Give up", effect: "e" }], context: { role: "verifier", run: "r5", issue: 12, pr: 30, head: null },
  }, Date.parse("2026-12-06T09:31:00Z")).decision;
  const entry = (pr) => judge(engine, snapOf([pr])).prs[0];
  // Approved head, open legacy card: the PR does not merge and the maintainer is asked.
  assert.deepEqual([entry(prOf({ comments })).code, entry(prOf({ comments })).needsYou], ["verifier-needs-user", true]);
  assert.equal(entry(prOf({ comments, reviewItems: [] })).code, "verifier-needs-user");
  assert.deepEqual(pendingReviewJobs(engine, snapOf([prOf({ comments, reviewItems: [] })]), []), []);
  // Answered Give up: the PR is being dropped, so no verifier starts for it.
  decide(engine.state, card.id, "drop", { by: "alice", maintainers: ["alice"], now: Date.parse("2026-12-06T09:40:00Z") });
  const dropped = [askReport(H, "r5")];
  assert.deepEqual(pendingReviewJobs(engine, snapOf([prOf({ comments: dropped, reviewItems: [] })]), []), []);
});

test("merge queue (#1342): recordMergeQueue and recordMerged maintain 26 h dayMerged without duplicates", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const now = Date.parse("2026-12-06T12:00:00Z");
  const old = now - 27 * 3600_000;
  const recent = now - 3600_000;
  engine.now = () => now;
  engine.state.events.append({ kind: "merged", pr: 1, issue: 10, base: "main", sha: "1".repeat(40), files: [] }, old);
  engine.state.events.append({ kind: "merged", pr: 2, issue: 11, base: "main", sha: "2".repeat(40), files: [] }, recent);
  const q = recordMergeQueue(engine, snapOf([]), { now });
  assert.deepEqual(q.dayMerged, [recent], "recordMergeQueue keeps only merged timestamps within LOCAL_DAY_MS");
  assert.deepEqual(readMergeQueue(engine.state).dayMerged, [recent]);
  assert.equal(recordMerged(engine, { pr: 3, issue: 12, facts: { sha: "3".repeat(40), base: "main", title: "x", files: [] } }), true);
  assert.deepEqual(readMergeQueue(engine.state).dayMerged, [recent, now], "recordMerged appends now");
  assert.equal(recordMerged(engine, { pr: 3, issue: 12, facts: { sha: "3".repeat(40), base: "main", title: "x", files: [] } }), false);
  assert.deepEqual(readMergeQueue(engine.state).dayMerged, [recent, now], "deduplicated (pr, sha) is not added twice");
});

test("merge queue (#1558): recentMerged from the tick rebuild and from recordMerged agree, and the record view equals the event view", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const now = Date.parse("2026-12-06T12:00:00Z");
  engine.now = () => now;
  const min = 60_000;
  const facts = (n) => ({ sha: String(n).repeat(40).slice(0, 40), base: "main", title: `t${n}`, files: [] });
  // Fixtures of 0, 1, 2 and 3 merges, inside and outside the 15-minute window.
  const cases = [[], [[1, 5]], [[1, 5], [2, 60 * 24 * 3]], [[1, 5], [2, 7], [3, 20]], [[1, 5], [2, 7], [3, 9]]];
  for (const merges of cases) {
    const { engine: e2 } = engineFor(t, fakeGh());
    e2.now = () => now;
    const state = e2.state;
    for (const [pr, ago] of merges) state.events.append({ kind: "merged", pr, issue: pr + 100, title: `t${pr}`, base: "main", sha: facts(pr).sha, files: [] }, now - ago * min);
    const rebuilt = recordMergeQueue(e2, snapOf([]), { now }).recentMerged;
    const byEvents = { tail: recentMerges(state, now), window: new Set(state.events.since(now - RECENT_MERGES_MS, ["merged"]).map((e) => e.pr)) };
    state.doc("merge-queue").set({ v: 2, at: new Date(now).toISOString(), snapshotAt: null, paused: null, prs: [{ pr: 1, stage: "merging", enqueuedAt: "a" }, { pr: 9, stage: "next", enqueuedAt: "b" }], holds: [], recent: [], recentMerged: rebuilt });
    const view = queueView(state, now);
    assert.deepEqual(view.merged, byEvents.tail, `tail for ${JSON.stringify(merges)}`);
    assert.deepEqual(view.prs.map((e) => e.pr), [1, 9].filter((p) => !byEvents.window.has(p)), `prs for ${JSON.stringify(merges)}`);
    assert.equal("recentMerged" in view, false);
  }
  // The tick rebuild and recordMerged give the same list for the same merges.
  engine.state.events.append({ kind: "merged", pr: 1, issue: 101, title: "t1", base: "main", sha: facts(1).sha, files: [] }, now - 30 * min);
  recordMergeQueue(engine, snapOf([]), { now });
  for (const [pr, ago] of [[2, 10], [3, 5]]) {
    engine.now = () => now - ago * min;
    recordMerged(engine, { pr, issue: pr + 100, facts: facts(pr) });
  }
  engine.now = () => now;
  const viaRecord = readMergeQueue(engine.state).recentMerged;
  assert.deepEqual(viaRecord.map((m) => m.pr), [3, 2], "newest first; PR 1 is outside the window and not among the 2 newest");
  assert.deepEqual(recordMergeQueue(engine, snapOf([]), { now }).recentMerged, viaRecord);
});

test("merge queue (#1558): the tick fills a short tail from the previous record and scans the history only without one", (t) => {
  const { engine } = engineFor(t, fakeGh());
  const now = Date.parse("2026-12-06T12:00:00Z");
  engine.now = () => now;
  const day = 86_400_000;
  const ev = (pr, ago) => engine.state.events.append({ kind: "merged", pr, issue: pr + 100, title: `t${pr}`, base: "main", sha: String(pr).repeat(40).slice(0, 40), files: [] }, now - ago);
  ev(1, 3 * day);
  ev(2, 2 * day);
  // A previous record without the field (an older engine) takes the history scan once.
  engine.state.doc("merge-queue").set({ v: 2, at: new Date(now).toISOString(), snapshotAt: null, paused: null, prs: [], holds: [], recent: [] });
  assert.deepEqual(recordMergeQueue(engine, snapOf([]), { now }).recentMerged.map((m) => m.pr), [2, 1]);
  // With the field, the tick reads only the 15-minute window and the 26 h of dayMerged: never a longer one.
  const since = engine.state.events.since.bind(engine.state.events);
  const windows = [];
  engine.state.events.since = (from, kinds) => {
    windows.push(now - from);
    return since(from, kinds);
  };
  ev(3, 5 * 60_000);
  assert.deepEqual(recordMergeQueue(engine, snapOf([]), { now }).recentMerged.map((m) => m.pr), [3, 2], "one merge in the window, one from the previous record");
  assert.equal(Math.max(...windows) <= 26 * 3600_000, true, `no scan longer than a day: ${windows}`);
  // The same merge in the window and in the previous record counts once.
  assert.deepEqual(recordMergeQueue(engine, snapOf([]), { now }).recentMerged.map((m) => m.pr), [3, 2]);
});

// resolveQueueStage is pure: each case passes the facts mergeQueue reads and the four lazy holds as stubs.
const stageOf = (over = {}) => {
  const reads = [];
  const hold = (name, value = null) => () => (reads.push(name), value);
  const { holds = {}, pr = prOf(), ...rest } = over;
  const facts = {
    done: undefined, onHead: null, unconfirmed: null, sync: null, gate: { ok: true, code: "ok" }, partial: false, outside: false, approvedHead: H, pause: null, held: false, now: 1000,
    unapprovedHold: hold("unapproved", holds.unapproved), conflictHold: hold("conflict", holds.conflict),
    implementerHoldOf: hold("implementer", holds.implementer), runningVerifier: hold("verifier", holds.verifier),
    ...rest,
  };
  return { ...resolveQueueStage(pr, facts), reads };
};
const pick = (r) => [r.stage, r.code];

test("resolveQueueStage: the merge step's own record decides first", () => {
  assert.deepEqual(pick(stageOf({ done: { state: "merged" } })), ["merging", null]);
  const merging = stageOf({ onHead: { state: "merging" } });
  assert.deepEqual(merging.step, { n: 3, of: 3, doing: "merging" });
  assert.equal(merging.why, "the merge is under way");
  const refused = stageOf({ onHead: { state: "refused", error: "boom\nmore" } });
  assert.deepEqual([...pick(refused), refused.why], ["refused", "refused", "boom"]);
  assert.match(stageOf({ onHead: { state: "refused", error: "x" }, outside: true }).why, /outside APM, so nobody updates it/);
  assert.match(stageOf({ onHead: { state: "refused", error: "merge conflict" }, outside: true }).why, /conflicts with main/);
  const unconfirmed = stageOf({ unconfirmed: { awaiting: true } });
  assert.deepEqual([...pick(unconfirmed), unconfirmed.step.n], ["syncing", "syncing", 1]);
  const awaiting = stageOf({ onHead: { awaiting: true, behind: 3 } });
  assert.deepEqual([...pick(awaiting), awaiting.step.n], ["syncing", "syncing", 1]);
  assert.match(awaiting.why, /3 commit\(s\) behind/);
  // A hold that is not a checks wait ends the sync request: it falls through to its own hold.
  assert.equal(stageOf({ onHead: { awaiting: true }, gate: { ok: false, code: "checks-red", why: "red" } }).code, "checks-red");
  const synced = stageOf({ sync: { from: H2 }, gate: { ok: false, code: "no-checks", why: "none" } });
  assert.deepEqual([...pick(synced), synced.step.n], ["syncing", "syncing", 2]);
  const backoff = stageOf({ onHead: { state: "waiting", until: new Date(5000).toISOString(), error: "net", attempts: 2 } });
  assert.deepEqual([...pick(backoff), backoff.attempts, backoff.until], ["backing-off", "backoff", 2, new Date(5000).toISOString()]);
  assert.deepEqual(pick(stageOf({ onHead: { state: "waiting", until: new Date(500).toISOString() } })), ["next", null], "an elapsed back-off is no back-off");
  assert.deepEqual(pick(stageOf({ onHead: { freshFails: 2 } })), ["held", "freshness-unknown"]);
});

test("resolveQueueStage: partial comments, the unapproved holds, conflict and the gate", () => {
  assert.deepEqual(pick(stageOf({ partial: true })), ["unknown", null]);
  assert.deepEqual(pick(stageOf({ partial: true, gate: { ok: false, code: "no-approval", why: "w" } })), ["unknown", null]);
  const noApproval = { ok: false, code: "no-approval", why: "no approval on head" };
  assert.deepEqual(pick(stageOf({ gate: noApproval, holds: { unapproved: { code: "checks-red", why: "red" } } })), ["waiting", "checks-red"]);
  const awaiting = stageOf({ gate: noApproval });
  assert.deepEqual([...pick(awaiting), awaiting.why], ["awaiting-approval", "no-approval", "no approval on head"]);
  const stale = stageOf({ gate: noApproval, approvedHead: H2 });
  assert.deepEqual(pick(stale), ["stale-approval", "no-approval"]);
  assert.match(stale.why, /approved older commit bbbbbbbbbbbb/);
  assert.deepEqual(stageOf({ gate: noApproval, approvedHead: H2 }).reads, ["unapproved"]);
  // The conflict hold is read after no-approval, and before the gate.
  assert.deepEqual(pick(stageOf({ gate: { ok: false, code: "no-verdict", why: "w" }, holds: { conflict: { code: "conflicting", why: "conflicting" } } })), ["waiting", "conflicting"]);
  assert.deepEqual(pick(stageOf({ gate: { ok: false, code: "checks-pending", why: "p", wait: true } })), ["waiting", "checks-pending"]);
  assert.deepEqual(pick(stageOf({ gate: { ok: false, code: "blocked", why: "b" } })), ["held", "blocked"]);
  // A PR outside APM with red checks and no verdict shows the red checks, which hold the verifier back.
  const failing = prOf({ statusCheckRollup: [{ __typename: "CheckRun", name: "t", status: "COMPLETED", conclusion: "FAILURE" }] });
  const gate = { ok: false, code: "no-verdict", why: "no verdict" };
  assert.deepEqual(pick(stageOf({ pr: failing, gate, outside: true })), ["held", "checks-red"]);
  assert.deepEqual(pick(stageOf({ pr: failing, gate, outside: false })), ["held", "no-verdict"]);
});

test("resolveQueueStage: an open gate ends at the implementer, verifier, hold, pause or next", () => {
  assert.deepEqual(pick(stageOf({ holds: { implementer: { code: "implementer-turn", why: "turn" } } })), ["waiting", "implementer-turn"]);
  const verifier = stageOf({ holds: { verifier: { run: "r" } } });
  assert.deepEqual([...pick(verifier), verifier.reads], ["waiting", "verifier-running", ["conflict", "implementer", "verifier"]]);
  // A passed verdict reads no verifier; a waived one does.
  assert.deepEqual(stageOf({ gate: { ok: true, code: "ok", verdict: "pass" } }).reads, ["conflict", "implementer"]);
  assert.deepEqual(stageOf({ gate: { ok: true, code: "ok", verdict: "approved without a verdict" }, holds: { verifier: { run: "r" } } }).reads, ["conflict", "implementer", "verifier"]);
  assert.deepEqual(pick(stageOf({ held: true, pause: "paused" })), ["held", "runtime-hold"]);
  const paused = stageOf({ pause: "dispatch is paused" });
  assert.deepEqual([...pick(paused), paused.why], ["held", "paused", "dispatch is paused"]);
  const next = stageOf();
  assert.deepEqual([...pick(next), next.why, next.step], ["next", null, "ready: merges when its turn comes", null]);
});

test("merge queue (#1937): an unapproved PR whose head the supervisor escalated needs you, in autopilot only", (t) => {
  const { dir, engine } = engineFor(t, fakeGh());
  const unapproved = prOf({ reviewItems: [] });
  const one = (pr = unapproved) => judge(engine, snapOf([pr])).prs[0];
  const escalate = (head) => engine.state.doc("supervisor").set({ ledger: { r1: { id: "r1", kind: "review", subject: { pr: 30, head }, acked: { by: "supervisor:a1", reason: "the approving account is the PR author", at: "2026-12-06T10:00:00Z" }, deliveries: [] } } });
  escalate(H);
  setMode(dir, "copilot");
  assert.deepEqual([one().stage, one().needsYou], ["awaiting-approval", false], "copilot: unchanged");
  setMode(dir, "autopilot");
  const hit = one();
  assert.deepEqual([hit.stage, hit.needsYou], ["awaiting-approval", true], "autopilot, escalated on this head");
  escalate(H2);
  assert.equal(one().needsYou, false, "an escalation on another head");
  engine.state.doc("supervisor").set({});
  assert.equal(one().needsYou, false, "no escalation");
  escalate(H);
  assert.equal(one(prOf({ reviewItems: [approve()] })).needsYou, false, "an approved head is not waiting on approval");
});
