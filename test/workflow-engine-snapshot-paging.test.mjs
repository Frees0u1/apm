import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as snap from "../workflow/lib/engine/snapshot.mjs";

const author = { __typename: "User", login: "alice" };
const issueNode = (number) => ({ number, title: `Issue ${number}`, body: "", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z", author, issueType: null, labels: { nodes: [] }, comments: { totalCount: 0, nodes: [] } });
const prNode = (number) => ({
  number, title: `PR ${number}`, isDraft: false, headRefName: `agent/issue-${number}`, headRefOid: "f".repeat(40), baseRefName: "main", isCrossRepository: false,
  reviewDecision: "", updatedAt: "2026-12-05T00:00:00Z", author, labels: { nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviews: { totalCount: 0, nodes: [] },
  commits: { nodes: [{ commit: { committedDate: "2026-12-05T01:00:00Z" } }] },
});

// A fake GraphQL server: honours first/after/@include like GitHub, and records each call's variables.
function server({ issues = 0, prs = 0, withRate = false, failOnCall = 0, refuseType = false } = {}) {
  const all = { issues: Array.from({ length: issues }, (_, i) => issueNode(1000 - i)), prs: Array.from({ length: prs }, (_, i) => prNode(500 - i)) };
  const calls = [];
  const fn = (query, vars) => {
    calls.push({ withType: /issueType/.test(query), vars: { ...vars } });
    if (failOnCall && calls.length === failOnCall) throw new Error("gh: HTTP 502");
    if (refuseType && /issueType/.test(query)) throw Object.assign(new Error("no issueType"), { stderr: "Field 'issueType' doesn't exist" });
    const page = (list, first, after) => {
      const start = after ? Number(after) : 0;
      const end = Math.min(list.length, start + first);
      return { pageInfo: { hasNextPage: end < list.length, endCursor: String(end) }, nodes: list.slice(start, end) };
    };
    const repo = { defaultBranchRef: { name: "main", target: { oid: "b".repeat(40) } } };
    if (vars.issues) repo.issues = page(all.issues, vars.issuesFirst, vars.issuesAfter);
    if (vars.prs) repo.pullRequests = page(all.prs, vars.prsFirst, vars.prsAfter);
    const data = { repository: repo };
    if (withRate) data.rateLimit = { limit: 5000, remaining: 5000 - calls.length, resetAt: "2026-12-06T11:00:00Z", cost: calls.length };
    return { data };
  };
  return { fn, calls, all };
}
const fetch = (s) => snap.fetchSnapshot({ graphql: s.fn, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z") });
const numbers = (list) => list.map((x) => x.number);

// GitHub's documented cost model: each connection costs one request per parent node, summed and divided by 100
// (minimum 1). The limits come from the real query text and the page variables. This is an ESTIMATE of the model;
// GitHub reports its own figure in rateLimit.cost.
function estimate(query, vars) {
  const mult = [1];
  let sum = 1;
  let i = 0;
  let count = 1;
  let connection = false;
  let skip = false;
  while (i < query.length) {
    const c = query[i];
    if (c === "(") {
      let depth = 0;
      let j = i;
      do { if (query[j] === "(") depth++; if (query[j] === ")") depth--; j++; } while (depth > 0);
      const m = /(?:first|last):(\d+|\$\w+)/.exec(query.slice(i, j));
      if (m) { count = m[1].startsWith("$") ? vars[m[1].slice(1)] : Number(m[1]); connection = true; }
      i = j;
    } else if (query.startsWith("@include(", i)) {
      const m = /@include\(if:\$(\w+)\)/.exec(query.slice(i));
      if (!vars[m[1]]) skip = true;
      i += m[0].length;
    } else if (c === "{") {
      if (skip) {
        let depth = 0;
        do { if (query[i] === "{") depth++; if (query[i] === "}") depth--; i++; } while (depth > 0);
      } else {
        const parent = mult.at(-1);
        if (connection) sum += parent;
        mult.push(parent * count);
        i++;
      }
      count = 1; connection = false; skip = false;
    } else {
      if (c === "}") mult.pop();
      i++;
    }
  }
  return Math.max(1, Math.round(sum / 100));
}
const OLD = { issuesFirst: 50, prsFirst: 50, issues: true, prs: true };

test("snapshot cost estimate: a small repository costs under 30 and under the old limits (estimate, not GitHub's reported cost)", () => {
  const s = server({ issues: 2, prs: 0 });
  const result = fetch(s);
  assert.equal(s.calls.length, 1);
  const query = snap.snapshotQuery();
  const oldCost = estimate(query, OLD);
  const newCost = estimate(query, s.calls[0].vars);
  assert.equal(oldCost, 30, "the model reproduces the 30 points measured with 50-item pages");
  assert.equal(newCost, 6, "the docs name about 6 points");
  assert.ok(newCost < 30 && newCost < oldCost, `estimate ${newCost} vs old ${oldCost}`);
  assert.deepEqual(numbers(result.issues), [1000, 999]);
  assert.equal(snap.FIRST_PAGE < 50, true);
});

test("snapshot paging: empty lists take one page", () => {
  const s = server();
  const r = fetch(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual([r.issues, r.prs, r.pages], [[], [], 1]);
});

test("snapshot paging: an exactly full first page with no next page stops", () => {
  const s = server({ issues: snap.FIRST_PAGE, prs: snap.FIRST_PAGE });
  const r = fetch(s);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(numbers(r.issues), numbers(s.all.issues));
  assert.deepEqual(numbers(r.prs), numbers(s.all.prs));
});

test("snapshot paging: an overflowing first page continues at 50 and holds every item once", () => {
  const n = snap.FIRST_PAGE + 1 + 50 + 3;
  const s = server({ issues: n, prs: n });
  const r = fetch(s);
  assert.deepEqual(s.calls.map((c) => [c.vars.issuesFirst, c.vars.prsFirst]), [[snap.FIRST_PAGE, snap.FIRST_PAGE], [50, 50], [50, 50]]);
  assert.deepEqual(numbers(r.issues), numbers(s.all.issues));
  assert.deepEqual(numbers(r.prs), numbers(s.all.prs));
});

test("snapshot paging: unequal lists page on their own, a finished list is not read again", () => {
  for (const [issues, prs] of [[55, 3], [3, 55]]) {
    const s = server({ issues, prs });
    const r = fetch(s);
    assert.equal(s.calls.length, 2);
    const later = s.calls[1].vars;
    assert.equal(later.issues, issues > snap.FIRST_PAGE);
    assert.equal(later.prs, prs > snap.FIRST_PAGE);
    assert.deepEqual(numbers(r.issues), numbers(s.all.issues));
    assert.deepEqual(numbers(r.prs), numbers(s.all.prs));
    assert.ok(estimate(snap.snapshotQuery(), later) <= estimate(snap.snapshotQuery(), OLD));
  }
});

test("snapshot paging: the recorded call sequence for 55 issues and 3 PRs (engine trace)", () => {
  const s = server({ issues: 55, prs: 3 });
  fetch(s);
  const seq = s.calls.map((c) => ({ issuesFirst: c.vars.issuesFirst, prsFirst: c.vars.prsFirst, issuesAfter: c.vars.issuesAfter, prsAfter: c.vars.prsAfter, issues: c.vars.issues, prs: c.vars.prs, estimate: estimate(snap.snapshotQuery(), c.vars) }));
  assert.deepEqual(seq, [
    { issuesFirst: 10, prsFirst: 10, issuesAfter: null, prsAfter: null, issues: true, prs: true, estimate: 6 },
    { issuesFirst: 50, prsFirst: 50, issuesAfter: "10", prsAfter: "3", issues: true, prs: false, estimate: 2 },
  ]);
});

test("snapshot paging: the issueType retry keeps the page variables", () => {
  const s = server({ issues: 12, prs: 0, refuseType: true });
  const r = fetch(s);
  assert.equal(s.calls[0].withType, true);
  assert.equal(s.calls[1].withType, false);
  assert.deepEqual([s.calls[1].vars.issuesFirst, s.calls[1].vars.prsFirst, s.calls[1].vars.issuesAfter], [snap.FIRST_PAGE, snap.FIRST_PAGE, null]);
  assert.deepEqual(numbers(r.issues), numbers(s.all.issues));
});

test("snapshot paging: rateLimit holds the last response", () => {
  const s = server({ issues: 12, prs: 0, withRate: true });
  const r = fetch(s);
  assert.equal(s.calls.length, 2);
  assert.equal(r.rateLimit.cost, 2);
  assert.equal(r.rateLimit.remaining, 4998);
});

test("snapshot paging: a failed later page publishes nothing and keeps the previous snapshot", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-snap-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = server({ issues: 2 });
  snap.refreshSnapshot(dir, null, "/nonexistent", { graphql: first.fn, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:00:00Z") });
  const before = fs.readFileSync(path.join(dir, "snapshot.json"), "utf8");
  const failing = server({ issues: 70, failOnCall: 2 });
  assert.throws(() => snap.refreshSnapshot(dir, null, "/nonexistent", { graphql: failing.fn, repo: "acme/widgets", now: () => Date.parse("2026-12-06T10:05:00Z") }), /HTTP 502/);
  assert.equal(fs.readFileSync(path.join(dir, "snapshot.json"), "utf8"), before);
  assert.deepEqual(numbers(snap.readSnapshot(dir).issues), [1000, 999]);
});
