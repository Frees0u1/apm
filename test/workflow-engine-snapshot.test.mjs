import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { scan, summarize } from "../workflow/lib/status.mjs";
import * as snap from "../workflow/lib/engine/snapshot.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/nonexistent" };

const author = (login, bot = false) => ({ __typename: bot ? "Bot" : "User", login });
const issueNode = (number, labels, comments = [], extra = {}) => ({
  number, title: `Issue ${number}`, body: "", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z", author: author("alice"),
  issueType: null, labels: { nodes: labels.map((name) => ({ name })) }, comments: { totalCount: comments.length, nodes: comments }, ...extra,
});
const prNode = (number, branch, { comments = [], reviews = [], ...extra } = {}) => ({
  number, title: `PR ${number}`, isDraft: false, headRefName: branch, headRefOid: "f".repeat(40), baseRefName: "main", isCrossRepository: false,
  reviewDecision: "", updatedAt: "2026-12-05T00:00:00Z", author: author("apm-bot", true), labels: { nodes: [{ name: "PendingReview" }] },
  comments: { totalCount: comments.length, nodes: comments }, reviews: { totalCount: reviews.length, nodes: reviews },
  commits: { nodes: [{ commit: { committedDate: "2026-12-05T01:00:00Z" } }] }, ...extra,
});

// Two pages of issues, one of PRs; the first query fails on issueType like an older GitHub would.
function fakeGraphql() {
  const calls = [];
  const fn = (query, vars) => {
    calls.push({ query, vars });
    if (/issueType/.test(query)) throw Object.assign(new Error("gh: Field 'issueType' doesn't exist on type 'Issue'"), { stderr: "Field 'issueType' doesn't exist" });
    const repo = { defaultBranchRef: { name: "main", target: { oid: "b".repeat(40) } } };
    if (vars.issues) {
      repo.issues = vars.issuesAfter
        ? { pageInfo: { hasNextPage: false, endCursor: "i2" }, nodes: [issueNode(5, ["PendingPick"], [], { issueType: undefined })] }
        : { pageInfo: { hasNextPage: true, endCursor: "i1" }, nodes: [issueNode(3, ["Working"], [{ body: "hi", createdAt: "2026-12-05T02:00:00Z", author: author("alice") }]), issueNode(4, ["PendingPick"], [{ body: "x", createdAt: "2026-12-05T02:00:00Z", author: author("alice") }], { comments: { totalCount: 80, nodes: [] } })] };
    }
    if (vars.prs) {
      repo.pullRequests = { pageInfo: { hasNextPage: false, endCursor: "p1" }, nodes: [prNode(30, "agent/issue-3", {
        comments: [{ body: "<!-- apm:report -->", createdAt: "2026-12-05T03:00:00Z", author: author("apm-bot", true) }],
        reviews: [{ state: "APPROVED", submittedAt: "2026-12-05T04:00:00Z", body: "", author: author("alice"), commit: { oid: "f".repeat(40) }, comments: { totalCount: 1, nodes: [{ body: "nit", createdAt: "2026-12-05T04:00:00Z", author: author("alice") }] } }, { state: "PENDING", submittedAt: null, body: "", author: author("alice"), commit: null, comments: { totalCount: 0, nodes: [] } }],
      })] };
    }
    return { data: { repository: repo } };
  };
  return { fn, calls };
}

test("snapshot: pages one query, drops issueType when GitHub lacks it, keeps REST shapes and bot logins", () => {
  const g = fakeGraphql();
  const s = snap.fetchSnapshot({ graphql: g.fn, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z") });
  assert.equal(g.calls.length, 3); // one refused with issueType, then two pages
  assert.equal(g.calls[2].vars.prs, false);
  assert.equal(g.calls[2].vars.issuesAfter, "i1");
  assert.deepEqual(s.issues.map((i) => i.number), [3, 4, 5]);
  assert.equal(s.defaultBranch, "main");
  assert.equal(s.defaultBranchOid, "b".repeat(40));
  assert.match(snap.snapshotQuery(), /defaultBranchRef\{name target\{oid \.\.\. on Commit\{statusCheckRollup/);
  assert.match(snap.snapshotQuery(), /isCrossRepository mergeable /);
  assert.equal(s.prs[0].mergeable, "UNKNOWN", "a node without the field is UNKNOWN");
  assert.equal(snap.normalizePr({ ...prNode(31, "agent/issue-4"), mergeable: "CONFLICTING" }).mergeable, "CONFLICTING");
  assert.match(snap.snapshotQuery(), /closingIssuesReferences\(first:10\)\{nodes\{number\}\}/);
  assert.deepEqual(snap.normalizePr({ ...prNode(32, "fix/x"), closingIssuesReferences: { nodes: [{ number: 518 }] } }).closes, [518]);
  assert.deepEqual(snap.normalizePr(prNode(33, "fix/y")).closes, [], "a node without references closes nothing");
  assert.equal(s.issues[0].complete, true);
  assert.equal(s.issues[1].complete, false); // 80 comments, none fetched
  const pr = s.prs[0];
  assert.equal(pr.author.login, "apm-bot[bot]");
  assert.equal(pr.comments[0].login, "apm-bot[bot]");
  assert.equal(pr.comments[0].bot, true);
  assert.equal(pr.reviewItems.length, 2); // the approval and its inline comment; the pending review is left out
  assert.equal(pr.reviewItems.find((r) => r.approved).commit, "f".repeat(40));
  assert.equal(pr.headAt, "2026-12-05T01:00:00Z");
  assert.equal(pr.complete, true);
  assert.equal(s.at, "2026-12-06T10:00:00.000Z");
});

test("snapshot: snapshotGh answers from the snapshot and falls through for what it lacks; freshness is checked", (t) => {
  const s = snap.fetchSnapshot({ graphql: fakeGraphql().fn, repo: "acme/widgets", now: () => Date.now() });
  const live = [];
  const gh = { issueItems: (n) => (live.push(`items ${n}`), []), prItems: (n) => (live.push(`pr ${n}`), []), headAt: (n) => (live.push(`head ${n}`), null), defaultBranch: () => "main", json: () => null };
  const sg = snap.snapshotGh(gh, s);
  assert.equal(sg.openIssues().length, 3);
  assert.equal("items" in sg.openIssues()[0], false);
  assert.equal(sg.openPrs()[0].headRefOid, "f".repeat(40));
  assert.equal(sg.issueItems(3)[0].body, "hi");
  assert.equal(sg.prItems(30).length, 3);
  sg.issueItems(4); // incomplete: live
  assert.deepEqual(live, ["items 4"]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-snap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(snap.freshSnapshot(dir), null);
  snap.writeSnapshot(dir, s);
  assert.ok(snap.freshSnapshot(dir, { repo: "acme/widgets" }));
  assert.equal(snap.freshSnapshot(dir, { repo: "other/repo" }), null);
  assert.equal(snap.freshSnapshot(dir, { now: Date.parse(s.at) + snap.SNAPSHOT_MAX_AGE_MS + 1 }), null);

  // scan() runs unchanged on the snapshot.
  const sum = summarize(scan({ ...config, maintainers: ["alice"] }, sg));
  assert.deepEqual(sum.nextUp.map((i) => i.number), [4, 5]);
});

test("scan: a PR carries its CI state, conflict and phase for the Your review rule", () => {
  const pr = (number, extra) => ({ number, title: `P${number}`, headRefName: `agent/issue-${number}`, headRefOid: "a".repeat(40), baseRefName: "main", isCrossRepository: false, isDraft: false, reviewDecision: "", author: { login: "bot" }, labels: [], ...extra });
  const gh = { openIssues: () => [], openPrs: () => [pr(1, { statusCheckRollup: [{ __typename: "CheckRun", name: "t", status: "COMPLETED", conclusion: "FAILURE" }] }), pr(2, { mergeable: "CONFLICTING", checkState: "SUCCESS" }), pr(3, { isDraft: true })], prItems: (n) => (n === 3 ? [{ body: "<!-- apm:design-review -->", at: "2026-12-05T00:00:00Z", login: "bot", bot: true }] : []), headAt: () => null, defaultBranch: () => "main" };
  const prs = scan({ ...config, maintainers: ["alice"] }, gh).prs;
  assert.deepEqual(prs.map((p) => [p.ci, p.conflicting, p.phase, p.verdict]), [["red", false, null, null], ["green", true, null, null], ["none", false, "design-review", null]]);
  const approval = (commit) => ({ body: "", at: "2026-12-05T00:00:00Z", login: "alice", bot: false, approved: true, commit });
  gh.prItems = (n) => (n === 1 ? [approval("a".repeat(40))] : n === 2 ? [approval("b".repeat(40))] : []);
  assert.deepEqual(scan({ ...config, maintainers: ["alice"] }, gh).prs.map((p) => p.approved), [true, false, false], "an approval counts for its own head only");
  gh.prItems = (n) => (n === 3 ? [{ body: "<!-- apm:design-review -->", at: "2026-12-05T00:00:00Z", login: "bot", bot: true }] : []);
  assert.deepEqual(summarize(scan({ ...config, maintainers: ["alice"] }, gh)).awaitingReview.map((p) => p.number), [3]);
});

test("snapshot: ghGraphql passes strings with -f, booleans with -F, and leaves nulls out", () => {
  let args;
  const q = snap.ghGraphql({ gh: (...a) => ((args = a), '{"data":{}}') });
  assert.deepEqual(q("query{x}", { owner: "acme", flag: true, after: null }), { data: {} });
  assert.deepEqual(args, ["api", "graphql", "-f", "query=query{x}", "-f", "owner=acme", "-F", "flag=true"]);
});
