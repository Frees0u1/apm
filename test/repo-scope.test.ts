import assert from "node:assert/strict";
import { test } from "node:test";
import { issuesShown, issuesView, pickRepo, prsView, scopeIssues, scopePrs } from "../client/repo-scope.ts";
import { viewSchema, type Issue, type Pr } from "../shared/contracts.ts";

const issue = (repo: string, number: number) => ({ repo, number }) as Issue;
const pr = (repo: string, number: number) => ({ repo, number }) as Pr;

const issues = {
  issues: [issue("a/one", 1), issue("b/two", 2), issue("a/one", 3)],
  errors: [{ repo: "a/one", message: "boom" }, { repo: "b/two", message: "bang" }],
  states: ["Backlog", "Working", "Blocked", "Waiting"],
  repoStates: { "a/one": ["Backlog", "Working", "Blocked"], "b/two": ["Working", "Waiting"] },
  blocked: "Blocked",
  blockedLabels: ["Blocked"],
  supervisors: [{ repo: "a/one", agentId: "s1" }, { repo: "b/two", agentId: "s2" }],
};

test("pickRepo: the saved repository when listed, else the first, '' when none", () => {
  assert.equal(pickRepo(["a/one", "b/two"], "b/two"), "b/two");
  assert.equal(pickRepo(["a/one", "b/two"], "B/Two"), "b/two");
  assert.equal(pickRepo(["a/one", "b/two"], "gone/repo"), "a/one");
  assert.equal(pickRepo(["a/one", "b/two"], ""), "a/one");
  assert.equal(pickRepo(["a/one", "b/two"], null), "a/one");
  assert.equal(pickRepo([], "a/one"), "");
});

test("scopeIssues: issues, errors, supervisor and columns come only from the selected repository", () => {
  const one = scopeIssues(issues, "a/one");
  assert.deepEqual(one.issues.map((i) => i.number), [1, 3]);
  assert.deepEqual(one.errors, [{ repo: "a/one", message: "boom" }]);
  assert.deepEqual(one.supervisors, [{ repo: "a/one", agentId: "s1" }]);
  assert.deepEqual(one.states, ["Backlog", "Working", "Blocked"]);
  assert.deepEqual(Object.keys(one.repoStates), ["a/one"]);
  const two = scopeIssues(issues, "b/two");
  assert.deepEqual(two.issues.map((i) => i.number), [2]);
  assert.deepEqual(two.states, ["Working", "Waiting"]);
  assert.deepEqual(Object.keys(two.repoStates), ["b/two"]);
});

test("scopeIssues: the blocked label is the repository's own", () => {
  assert.equal(scopeIssues(issues, "a/one").blocked, "Blocked");
  assert.deepEqual(scopeIssues(issues, "a/one").blockedLabels, ["Blocked"]);
  assert.equal(scopeIssues(issues, "b/two").blocked, null);
  assert.deepEqual(scopeIssues(issues, "b/two").blockedLabels, []);
});

test("scopeIssues: a repository whose workflow could not be read keeps the union of states", () => {
  const broken = scopeIssues({ ...issues, repoStates: { "b/two": ["Working"] } }, "a/one");
  assert.deepEqual(broken.states, issues.states);
  assert.equal(broken.blocked, "Blocked");
  assert.deepEqual(broken.issues.map((i) => i.number), [1, 3]);
});

test("scopePrs: pull requests, errors and supervisor come only from the selected repository", () => {
  const prs = {
    prs: [pr("a/one", 10), pr("b/two", 11), pr("b/two", 12)],
    errors: [{ repo: "a/one", message: "boom" }],
    supervisors: [{ repo: "b/two", agentId: "s2" }],
  };
  const two = scopePrs(prs, "b/two");
  assert.deepEqual(two.prs.map((p) => p.number), [11, 12]);
  assert.deepEqual(two.errors, []);
  assert.deepEqual(two.supervisors, [{ repo: "b/two", agentId: "s2" }]);
  assert.deepEqual(scopePrs(prs, "a/one").errors, [{ repo: "a/one", message: "boom" }]);
});

test("viewSchema: the saved repository loads; a document from before (collapsed lanes) still loads with none chosen", () => {
  assert.deepEqual(viewSchema.parse({ repo: "a/one" }), { repo: "a/one" });
  assert.deepEqual(viewSchema.parse({ collapsed: ["a/one"] }), { repo: "" });
  assert.deepEqual(viewSchema.parse({}), { repo: "" });
});

const preview = (repo: string) => ({ repo, preview: { at: new Date().toISOString(), prs: [{ number: 1, title: "t", url: "u" }] } });
const okData = { errors: [] };

test("prsView: a preview shows while the full list has not answered or failed; a successful full read replaces it, empty included (AC-2, AC-4)", () => {
  const base = { failed: false, loading: true, repo: "a/one", preview: preview("a/one") };
  assert.equal(prsView({ ...base, data: undefined }).kind, "preview");
  assert.equal(prsView({ ...base, data: undefined, preview: undefined }).kind, "loading");
  assert.equal(prsView({ ...base, data: okData, loading: false }).kind, "full");
  assert.equal(prsView({ ...base, data: okData, loading: false, preview: undefined }).kind, "full");
});

test("prsView: a login or list failure and an error of the repository keep the preview over retained rows (AC-3)", () => {
  const base = { loading: false, repo: "a/one", preview: preview("a/one") };
  assert.equal(prsView({ ...base, data: okData, failed: true }).kind, "preview");
  assert.equal(prsView({ ...base, data: { errors: [{ message: "bad config" }] }, failed: false }).kind, "preview");
  assert.equal(prsView({ ...base, data: undefined, failed: true }).kind, "preview");
  assert.equal(prsView({ ...base, data: undefined, failed: true, preview: undefined }).kind, "none");
  assert.equal(prsView({ ...base, data: undefined, failed: true, preview: { repo: "a/one", preview: null } }).kind, "none");
});

test("prsView: a preview read for another repository never shows (AC-4)", () => {
  const view = prsView({ data: undefined, failed: false, loading: true, repo: "b/two", preview: preview("a/one") });
  assert.equal(view.kind, "loading");
  assert.equal(prsView({ data: undefined, failed: true, loading: false, repo: "A/One", preview: preview("a/one") }).kind, "preview");
});

test("prsView: an answer that does not cover the selected repository is no answer for it, and an old preview does not show", () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const pv = { repo: "b/two", preview: { at, prs: [{ number: 1, title: "t", url: "u" }] } };
  const base = { failed: false, loading: false, repo: "b/two", preview: pv };
  assert.equal(prsView({ ...base, data: { errors: [], repos: ["a/one"] } }).kind, "preview");
  assert.equal(prsView({ ...base, data: { errors: [], repos: ["a/one"] }, preview: undefined }).kind, "loading");
  assert.equal(prsView({ ...base, data: { errors: [], repos: ["B/Two"] } }).kind, "full");
  const old = { repo: "b/two", preview: { at: new Date(Date.now() - 16 * 60_000).toISOString(), prs: [] } };
  assert.equal(prsView({ ...base, failed: true, data: undefined, preview: old }).kind, "none");
  assert.equal(prsView({ ...base, failed: true, data: undefined, now: Date.parse(at) + 15 * 60_000 }).kind, "preview");
  assert.equal(prsView({ ...base, failed: true, data: undefined, now: Date.parse(at) + 15 * 60_000 + 1 }).kind, "none");
});

const issuePreviewOf = (repo: string, at = new Date().toISOString()) => ({ repo, preview: { at, issues: [issue(repo, 1)], states: ["Working"], repoStates: { [repo]: ["Working"] }, blocked: null, blockedLabels: [] } });

test("issuesView: a preview shows while the full list has not answered or failed; a successful full read replaces it, empty included (AC-2)", () => {
  const base = { failed: false, loading: true, repo: "a/one", preview: issuePreviewOf("a/one") };
  assert.equal(issuesView({ ...base, data: undefined }).kind, "preview");
  assert.equal(issuesView({ ...base, data: undefined, preview: undefined }).kind, "loading");
  assert.equal(issuesView({ ...base, data: okData, loading: false }).kind, "full");
  assert.equal(issuesView({ ...base, data: okData, loading: false, preview: undefined }).kind, "full");
});

test("issuesView: a read failure and an error of the repository keep the preview over retained rows (AC-3)", () => {
  const base = { loading: false, repo: "a/one", preview: issuePreviewOf("a/one") };
  assert.equal(issuesView({ ...base, data: okData, failed: true }).kind, "preview");
  assert.equal(issuesView({ ...base, data: { errors: [{ message: "bad config" }] }, failed: false }).kind, "preview");
  assert.equal(issuesView({ ...base, data: undefined, failed: true, preview: undefined }).kind, "none");
  assert.equal(issuesView({ ...base, data: undefined, failed: true, preview: { repo: "a/one", preview: null } }).kind, "none");
});

test("issuesShown: a failed read with no usable preview shows no retained card, only the error entries (AC-3)", () => {
  const list = { issues: [issue("a/one", 1)], errors: [] as { repo: string; message: string }[], repos: ["a/one"] };
  const withError = { ...list, errors: [{ repo: "a/one", message: "boom" }] };
  const pv = { issues: [issue("a/one", 2)] };
  assert.equal(issuesShown("full", null, list, []), list);
  assert.equal(issuesShown("loading", null, list, []), undefined);
  // none: a retained full list from before the failure must not draw its cards (and so enable their actions).
  assert.equal(issuesShown("none", null, list, []), undefined);
  assert.deepEqual((issuesShown("none", null, withError, []) as { issues: unknown[] }).issues, []);
  assert.deepEqual(issuesShown("none", null, withError, [])?.errors, withError.errors);
  // preview: the snapshot cards with the list's error entries.
  const shown = issuesShown("preview", pv, withError, []);
  assert.deepEqual((shown as { issues: unknown[] }).issues, pv.issues);
  assert.deepEqual(shown?.errors, withError.errors);
});

test("issuesView: a preview of another repository, an answer that does not cover the repository and an old preview never show (AC-3)", () => {
  assert.equal(issuesView({ data: undefined, failed: false, loading: true, repo: "b/two", preview: issuePreviewOf("a/one") }).kind, "loading");
  assert.equal(issuesView({ data: undefined, failed: true, loading: false, repo: "A/One", preview: issuePreviewOf("a/one") }).kind, "preview");
  const at = new Date(Date.now() - 60_000).toISOString();
  const base = { failed: false, loading: false, repo: "b/two", preview: issuePreviewOf("b/two", at) };
  assert.equal(issuesView({ ...base, data: { errors: [], repos: ["a/one"] } }).kind, "preview");
  assert.equal(issuesView({ ...base, data: { errors: [], repos: ["B/Two"] } }).kind, "full");
  const old = issuePreviewOf("b/two", new Date(Date.now() - 16 * 60_000).toISOString());
  assert.equal(issuesView({ ...base, failed: true, data: undefined, preview: old }).kind, "none");
  assert.equal(issuesView({ ...base, failed: true, data: undefined, now: Date.parse(at) + 15 * 60_000 }).kind, "preview");
  assert.equal(issuesView({ ...base, failed: true, data: undefined, now: Date.parse(at) + 15 * 60_000 + 1 }).kind, "none");
});
