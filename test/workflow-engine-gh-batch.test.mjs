// Batched gh reads: one GraphQL query where the engine used several serial gh calls, with the REST path kept
// for a truncated or failed answer, and no read of labels the caller already holds.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { resolveTarget } from "../workflow/lib/engine/handback-check.mjs";
import { makePublisher } from "../workflow/lib/engine/publisher.mjs";
import { makeGh } from "../workflow/lib/github.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;

// gh behind a runner that answers by the kind of call and records every call's argv.
function runnerGh({ graphql = null, rest = {} } = {}) {
  const calls = [];
  const runner = (_cmd, args) => {
    calls.push(args.join(" "));
    if (args[0] === "api" && args[1] === "graphql") {
      if (graphql instanceof Error) throw graphql;
      return JSON.stringify(graphql ?? {});
    }
    const key = Object.keys(rest).find((k) => args.join(" ").includes(k));
    return JSON.stringify(key ? rest[key] : []);
  };
  return { calls, ...makeGh("/repo", { runner }) };
}

const author = { __typename: "User", login: "alice" };
const bot = { __typename: "Bot", login: "apm-bot" };
const comment = (body, a = author) => ({ body, createdAt: "2026-12-01T00:00:00Z", url: "https://example.test/c", author: a });
const bundleOf = (pr) => ({ data: { repository: { nameWithOwner: "acme/widgets", defaultBranchRef: { name: "main" }, pullRequest: pr } } });
const fullPr = {
  closingIssuesReferences: { totalCount: 2, nodes: [{ number: 12, state: "OPEN", repository: { nameWithOwner: "acme/widgets" }, labels: { nodes: [{ name: "Working" }] } }, { number: 13, state: "CLOSED", repository: { nameWithOwner: "other/repo" }, labels: { nodes: [] } }] },
  comments: { totalCount: 1, nodes: [comment("hello", bot)] },
  reviews: { totalCount: 2, nodes: [
    { state: "APPROVED", submittedAt: "2026-12-02T00:00:00Z", body: "ok", url: "https://example.test/r", author, commit: { oid: "a".repeat(40) }, comments: { totalCount: 1, nodes: [comment("inline")] } },
    { state: "PENDING", submittedAt: null, body: "draft", author, commit: null, comments: { totalCount: 0, nodes: [] } },
  ] },
};

test("prItems: one GraphQL call gives comments, reviews and inline comments in the REST shape (AC-1)", () => {
  const g = runnerGh({ graphql: bundleOf(fullPr) });
  const items = g.prItems(30);
  assert.equal(g.calls.length, 1);
  assert.match(g.calls[0], /^api graphql /);
  assert.deepEqual(items.map((i) => i.body), ["hello", "ok", "inline"]);
  assert.deepEqual(items[0], { body: "hello", at: "2026-12-01T00:00:00Z", login: "apm-bot[bot]", bot: true, url: "https://example.test/c" });
  assert.deepEqual([items[1].approved, items[1].changes, items[1].commit, items[1].at], [true, false, "a".repeat(40), "2026-12-02T00:00:00Z"]);
  assert.equal(items[2].approved, undefined, "an inline comment is no review");
});

test("prBundle: the default branch and the closing issues of this repository come with the items, state lowercase (AC-5)", () => {
  const b = runnerGh({ graphql: bundleOf(fullPr) }).prBundle(30);
  assert.equal(b.defaultBranch, "main");
  assert.deepEqual(b.closing, [{ number: 12, state: "open", labels: [{ name: "Working" }] }]);
});

test("prItems: a truncated connection, a GraphQL error and a missing PR read REST (AC-1)", () => {
  const rest = { "issues/30/comments": [{ body: "rest", created_at: "t", user: { login: "bob" } }] };
  const cut = (pr) => runnerGh({ graphql: bundleOf(pr), rest });
  for (const [name, g] of [
    ["comments", cut({ ...fullPr, comments: { totalCount: 101, nodes: fullPr.comments.nodes } })],
    ["reviews", cut({ ...fullPr, reviews: { totalCount: 101, nodes: fullPr.reviews.nodes } })],
    ["inline", cut({ ...fullPr, reviews: { totalCount: 1, nodes: [{ ...fullPr.reviews.nodes[0], comments: { totalCount: 101, nodes: [] } }] } })],
    ["error", runnerGh({ graphql: new Error("HTTP 502"), rest })],
    ["no repository (no GitHub origin)", runnerGh({ graphql: { data: {} }, rest })],
    ["not a PR", cut(null)],
  ]) {
    const items = g.prItems(30);
    assert.equal(items[0].body, "rest", name);
    assert.ok(g.calls.some((c) => /pulls\/30\/reviews/.test(c)) && g.calls.some((c) => /pulls\/30\/comments/.test(c)), `${name}: REST reads reviews and inline comments`);
  }
});

test("setState: known labels skip the issues/<n> read; without them it reads (AC-2)", () => {
  const g = runnerGh({ rest: { "issues/7": { labels: [{ name: "Working" }] } } });
  g.setState(7, ["Working", "PendingReview"], "PendingReview", { have: ["Working", "Size:M"] });
  assert.deepEqual(g.calls.map((c) => c.replace(/ -f .*/, "")), ["api -X POST repos/{owner}/{repo}/issues/7/labels", "api -X DELETE repos/{owner}/{repo}/issues/7/labels/Working"]);
  const live = runnerGh({ rest: { "issues/7": { labels: [{ name: "Working" }] } } });
  live.setState(7, ["Working", "PendingReview"], "PendingReview");
  assert.equal(live.calls.length, 3);
  assert.match(live.calls[0], /issues\/7$/);
  const done = runnerGh();
  done.setState(7, ["Working"], null, { have: [{ name: "Size:M" }] });
  assert.deepEqual(done.calls, [], "label objects count, and nothing is left to change");
});

// A gh double with a graphql answer and the REST reads counted.
function fakeTargetGh(repo, { restIssue = { state: "open", labels: [{ name: "Ready" }] } } = {}) {
  const calls = [];
  return {
    calls,
    graphql: () => { calls.push("graphql"); if (repo instanceof Error) throw repo; return { repository: { nameWithOwner: "acme/widgets", ...repo } }; },
    json: (...a) => {
      calls.push(a.join(" "));
      if (a[0] === "api") return /issues\/30$/.test(a[1]) ? { number: 30, pull_request: {} } : { number: Number(/issues\/(\d+)$/.exec(a[1])[1]), ...restIssue };
      return { number: 30, state: "OPEN", headRefName: "agent/issue-12", labels: [] };
    },
  };
}
const gqlPr = (extra = {}) => ({ number: 30, state: "OPEN", isDraft: false, headRefName: "agent/issue-12", headRefOid: "a".repeat(40), labels: { nodes: [{ name: "Working" }] }, closingIssuesReferences: { totalCount: 1, nodes: [{ number: 12, state: "OPEN", repository: { nameWithOwner: "acme/widgets" }, labels: { nodes: [{ name: "Working" }] } }] }, ...extra });

test("resolveTarget: a PR number resolves in one query, issue state lowercase and PR state uppercase (AC-6)", () => {
  const gh = fakeTargetGh({ issueOrPullRequest: { __typename: "PullRequest", ...gqlPr() }, pullRequests: { nodes: [] } });
  const got = resolveTarget(gh, base, 30);
  assert.deepEqual(gh.calls, ["graphql"]);
  assert.deepEqual(got.issue, { number: 12, state: "open", labels: ["Working"] });
  assert.deepEqual([got.pr.state, got.pr.headRefOid, got.pr.labels], ["OPEN", "a".repeat(40), ["Working"]]);
});

test("resolveTarget: a closing reference to another repository is not the local issue, so REST reads the local one (AC-6)", () => {
  const foreign = { totalCount: 1, nodes: [{ number: 12, state: "CLOSED", repository: { nameWithOwner: "other/repo" }, labels: { nodes: [{ name: "Manual" }] } }] };
  const gh = fakeTargetGh({ issueOrPullRequest: { __typename: "PullRequest", ...gqlPr({ headRefName: "feature/x", closingIssuesReferences: foreign }) } });
  const got = resolveTarget(gh, base, 30);
  assert.equal(gh.calls.length, 2, "one local issue read");
  assert.deepEqual([got.issue.number, got.issue.state, got.issue.labels], [12, "open", ["Ready"]]);
});

test("resolveTarget: an issue number gets its open branch PR from the same query (AC-6)", () => {
  const issue = { __typename: "Issue", number: 12, state: "CLOSED", labels: { nodes: [{ name: "Blocked" }] } };
  const gh = fakeTargetGh({ issueOrPullRequest: issue, pullRequests: { nodes: [gqlPr()] } });
  const got = resolveTarget(gh, base, 12);
  assert.deepEqual(gh.calls, ["graphql"]);
  assert.deepEqual([got.issue.state, got.pr.number, got.pr.state], ["closed", 30, "OPEN"]);
  const none = resolveTarget(fakeTargetGh({ issueOrPullRequest: issue, pullRequests: { nodes: [] } }), base, 12);
  assert.equal(none.pr, null);
});

test("resolveTarget: a branch issue the PR does not close costs one issue read; a long closing list and an error read REST (AC-6)", () => {
  const gh = fakeTargetGh({ issueOrPullRequest: { __typename: "PullRequest", ...gqlPr({ headRefName: "agent/issue-9", closingIssuesReferences: { totalCount: 0, nodes: [] } }) } });
  const got = resolveTarget(gh, base, 30);
  assert.deepEqual(gh.calls.length, 2);
  assert.deepEqual([got.issue.number, got.issue.labels], [9, ["Ready"]]);
  const long = fakeTargetGh({ issueOrPullRequest: { __typename: "PullRequest", ...gqlPr({ closingIssuesReferences: { totalCount: 11, nodes: [] } }) } });
  resolveTarget(long, base, 30);
  assert.ok(long.calls.length > 1 && long.calls[1].startsWith("api "), "REST decides");
  const broken = fakeTargetGh(new Error("HTTP 502"));
  resolveTarget(broken, base, 30);
  assert.ok(broken.calls.length > 1);
});

// ---- admission ----

const queryOf = (calls) => calls.filter((c) => c === "graphql").length;
function admitGh({ blockedBy = [], body = "", extra = {} } = {}) {
  const calls = [];
  const issue = { number: 12, state: "OPEN", title: "t", body, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", lastEditedAt: null, editor: null, author, labels: { nodes: [{ name: "Ready" }] }, blockedBy: { totalCount: blockedBy.length, nodes: blockedBy }, comments: { totalCount: 1, nodes: [comment("a plan")] } };
  return {
    calls,
    graphql: (query) => {
      calls.push("graphql");
      if (/issueOrPullRequest/.test(query)) return { repository: { n8: { state: "CLOSED" }, n9: { state: "OPEN" } } };
      return { repository: { issue: { ...issue, ...extra }, pullRequest: null } };
    },
    json: (...a) => { calls.push(a.join(" ")); return { state: "open", labels: [] }; },
    issueItems: () => { calls.push("issueItems"); return []; },
    openIssues: () => [],
  };
}
const withDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("gatherAdmitContext: the live fallback reads issue, blockers, comments and body edit in one query (AC-3)", (t) => {
  const gh = admitGh({ blockedBy: [{ number: 7, state: "OPEN" }, { number: 6, state: "CLOSED" }] });
  const ctx = gatherAdmitContext(base, withDir(t), { gh, job: { role: "implementer", issue: 12 }, now: Date.now() });
  assert.deepEqual(gh.calls, ["graphql"], "no REST read of the issue, blockers, comments or lastEditedAt");
  assert.deepEqual([...ctx.openIssues], [7], "the native blocker states came with the issue; the closed one does not block");
  assert.deepEqual([ctx.issue.state, ctx.issue.labels, ctx.issue.items.length, ctx.issue.lastEditedAt], ["open", [{ name: "Ready" }], 1, null]);
});

test("gatherAdmitContext: a body-only Depends on costs one more query for all its issues, and an unknown one counts open (AC-3)", (t) => {
  const gh = admitGh({ body: "Depends on #8\nDepends on #9\nDepends on #10" });
  const ctx = gatherAdmitContext(base, withDir(t), { gh, job: { role: "implementer", issue: 12, turn: true }, now: Date.now() });
  assert.equal(queryOf(gh.calls), 2);
  assert.deepEqual([...ctx.openIssues].sort(), [10, 9], "#8 is closed; #9 is open; #10 is unknown, so it counts open (read on its own)");
});

test("gatherAdmitContext: a long blocker list or a GraphQL error falls back to the REST reads (AC-3)", (t) => {
  const long = admitGh({ extra: { blockedBy: { totalCount: 25, nodes: [] } } });
  gatherAdmitContext(base, withDir(t), { gh: long, job: { role: "implementer", issue: 12 }, now: Date.now() });
  assert.ok(long.calls.some((c) => /issues\/12$/.test(c)), "REST reads the issue");
  const broken = { ...admitGh(), graphql: () => { throw new Error("HTTP 502"); } };
  const ctx = gatherAdmitContext(base, withDir(t), { gh: broken, job: { role: "implementer", issue: 12 }, now: Date.now() });
  assert.equal(ctx.issue.state, "open");
});

test("gatherAdmitContext: a truncated comment thread leaves the items to the REST read", (t) => {
  const gh = admitGh({ extra: { comments: { totalCount: 150, nodes: [comment("x")] } } });
  gatherAdmitContext(base, withDir(t), { gh, job: { role: "implementer", issue: 12 }, now: Date.now() });
  assert.ok(gh.calls.includes("issueItems"));
});

// ---- publishing ----

function publishGh({ prs = [], labels = { 12: ["Working"], 30: ["Working"] }, draft = true } = {}) {
  const events = [];
  const reads = [];
  return {
    events, reads,
    issueItems: () => [],
    openPrs: () => { reads.push("openPrs"); return prs; },
    comment(n) { events.push(`comment ${n}`); return JSON.stringify({ html_url: "https://example.test/c" }); },
    json(...args) {
      reads.push(args[0] === "pr" && args.includes("isDraft") ? "draft" : args.slice(0, 2).join(" "));
      if (args[0] === "api") return { state: "open", labels: (labels[Number(/issues\/(\d+)/.exec(args[1])[1])] || []).map((name) => ({ name })) };
      return args[1] === "view" && args.includes("isDraft") ? { isDraft: draft } : null;
    },
    setState(n, _s, to, opts) { events.push(`label ${n} ${to} have=${opts?.have ? opts.have.join("+") : "-"}`); },
    gh() { return ""; },
    list: () => [],
  };
}
const handover = (status, pr = null) => ({ run: `r-${status}`, role: "implementer", times: { reported: new Date(Date.now() - 60_000).toISOString() }, ref: { issue: 12, pr }, result: { v: 1, run: `r-${status}`, role: "implementer", issue: 12, pr, status, next: "verify", needs: null, summary: "s" }, delivery: { text: "Done." } });
const snapOf = (prs, at = new Date().toISOString()) => ({ at, prs });
const snapPr = { number: 30, headRefName: "agent/issue-12", isDraft: false, isCrossRepository: false };

test("publisher: a fresh snapshot finds the handover PR without gh pr list; a miss and a stale snapshot read GitHub (AC-4)", async () => {
  const fresh = publishGh({ prs: [] });
  const out = await makePublisher({ config: base, gh: fresh })(handover("awaiting-approval"), { snap: snapOf([snapPr]) });
  assert.equal(out.pr, 30);
  assert.ok(!fresh.reads.includes("openPrs"));
  const miss = publishGh({ prs: [snapPr] });
  assert.equal((await makePublisher({ config: base, gh: miss })(handover("awaiting-approval"), { snap: snapOf([]) })).pr, 30);
  assert.ok(miss.reads.includes("openPrs"), "the PR opened after the snapshot is found live");
  const stale = publishGh({ prs: [snapPr] });
  await makePublisher({ config: base, gh: stale })(handover("awaiting-approval"), { snap: snapOf([snapPr], "2020-01-01T00:00:00Z") });
  assert.ok(stale.reads.includes("openPrs"), "an old snapshot is no answer");
});

test("publisher: a snapshot taken before the run reported answers nothing: the PR lookup and the draft state read GitHub (AC-4)", async () => {
  const before = (run) => ({ ...run, times: { reported: new Date(Date.now() + 60_000).toISOString() } });
  // The agent closed PR 29 and opened PR 30 after the snapshot: the live list has only 30.
  const gh = publishGh({ prs: [snapPr] });
  const out = await makePublisher({ config: base, gh })(before(handover("awaiting-approval")), { snap: snapOf([{ ...snapPr, number: 29 }]) });
  assert.equal(out.pr, 30);
  assert.ok(gh.reads.includes("openPrs"));
  const labels = { 12: ["PendingDesign"], 30: ["PendingDesign"] };
  const draft = publishGh({ labels, draft: true });
  await makePublisher({ config: base, gh: draft })(before(handover("awaiting-approval", 30)), { snap: snapOf([snapPr]) });
  assert.ok(draft.reads.includes("draft"), "a snapshot that says Ready for review may predate a return to draft");
  assert.deepEqual(draft.events, ["comment 30"]);
  // A snapshot that finished after the report but began its fetch before it read GitHub too early.
  const slow = publishGh({ prs: [snapPr] });
  await makePublisher({ config: base, gh: slow })(handover("awaiting-approval"), { snap: { ...snapOf([{ ...snapPr, number: 29 }]), tookMs: 120_000 } });
  assert.ok(slow.reads.includes("openPrs"));
  // A run with no report time cannot be matched to a snapshot.
  const none = publishGh({ prs: [snapPr] });
  await makePublisher({ config: base, gh: none })({ ...handover("awaiting-approval"), times: undefined }, { snap: snapOf([snapPr]) });
  assert.ok(none.reads.includes("openPrs"));
});

test("publisher: each issue is read once, the draft state only for PendingDesign, and setState gets the known labels (AC-4)", async () => {
  const gh = publishGh();
  await makePublisher({ config: base, gh })(handover("awaiting-approval", 30), { snap: snapOf([snapPr]) });
  // The other `pr view` is the verdict sync's own read of the head.
  assert.deepEqual(gh.reads.filter((r) => r !== "pr view"), ["api repos/{owner}/{repo}/issues/12", "api repos/{owner}/{repo}/issues/30"], "no draft read, one read each");
  assert.deepEqual(gh.events, ["comment 30", "label 12 PendingReview have=Working", "label 30 PendingReview have=Working"]);
});

test("publisher: PendingDesign asks for the draft state, which a snapshot answers only when it says Ready for review (AC-4)", async () => {
  const labels = { 12: ["PendingDesign"], 30: ["PendingDesign"] };
  const answered = publishGh({ labels });
  await makePublisher({ config: base, gh: answered })(handover("awaiting-approval", 30), { snap: snapOf([snapPr]) });
  assert.ok(!answered.reads.includes("draft"));
  assert.deepEqual(answered.events.slice(1), ["label 12 PendingReview have=PendingDesign", "label 30 PendingReview have=PendingDesign"]);
  // The snapshot says draft: the maintainer may have changed it since, so GitHub is asked; a draft stays.
  const draft = publishGh({ labels, draft: true });
  await makePublisher({ config: base, gh: draft })(handover("awaiting-approval", 30), { snap: snapOf([{ ...snapPr, isDraft: true }]) });
  assert.ok(draft.reads.includes("draft"));
  assert.deepEqual(draft.events, ["comment 30"]);
  const accepted = publishGh({ labels, draft: false });
  await makePublisher({ config: base, gh: accepted })(handover("awaiting-approval", 30), { snap: snapOf([{ ...snapPr, isDraft: true }]) });
  assert.equal(accepted.events.length, 3);
  // Nothing PendingDesign: no draft read at all, even with no snapshot.
  const plain = publishGh();
  await makePublisher({ config: base, gh: plain })(handover("awaiting-approval", 30));
  assert.ok(!plain.reads.includes("draft"));
});
