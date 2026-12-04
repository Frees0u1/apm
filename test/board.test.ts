import assert from "node:assert/strict";
import { test } from "node:test";
import { checksOf, labelEdits, parseRepos, prColumn, signedOut } from "../server/logic.ts";

const S = ["Backlog", "Todo", "Doing"];

test("moving swaps only the state label and keeps the others", () => {
  assert.deepEqual(labelEdits(S, ["bug", "Backlog"], "Doing"), ["--add-label", "Doing", "--remove-label", "Backlog"]);
  assert.deepEqual(labelEdits(S, ["Todo", "Doing"], "Doing"), ["--remove-label", "Todo"]); // repairs an issue with two states
  assert.deepEqual(labelEdits(S, ["Doing"], "Doing"), []);
  assert.deepEqual(labelEdits(S, [], "Todo"), ["--add-label", "Todo"]);
});

test("PRs are columned by my latest verdict; comments are not verdicts", () => {
  const r = (login: string, state: string) => ({ author: { login }, state });
  assert.equal(prColumn({ isDraft: true, reviews: [r("me", "APPROVED")] }, "me"), "draft");
  assert.equal(prColumn({ isDraft: false, reviews: [r("me", "CHANGES_REQUESTED"), r("me", "APPROVED"), r("me", "COMMENTED")] }, "me"), "approved");
  assert.equal(prColumn({ isDraft: false, reviews: [r("me", "APPROVED"), r("me", "CHANGES_REQUESTED")] }, "me"), "changes");
  assert.equal(prColumn({ isDraft: false, reviews: [r("other", "APPROVED")] }, "me"), "review");
  assert.equal(prColumn({ isDraft: false, reviews: [{ author: null, state: "APPROVED" }] }, "me"), "review");
});

test("check rollup", () => {
  assert.equal(checksOf([]), "none");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }]), "fail");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }]), "pending");
  assert.equal(checksOf([{ conclusion: "SUCCESS" }, { state: "SUCCESS" }, { conclusion: "SKIPPED" }]), "pass");
});

test("gh signed-out stderr is recognised, other failures are not", () => {
  const cases: [string, boolean][] = [
    ["To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.", true],
    ["You are not logged into any GitHub hosts. To log in, run: gh auth login", true],
    ["no oauth token found for github.com account someone", true],
    ["HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login", true],
    ["GraphQL: Could not resolve to a Repository with the name 'owner/name'. (repository)", false],
    ["HTTP 502: Bad Gateway (https://api.github.com/graphql)", false],
    ["gh: Not Found (HTTP 404)", false],
    ["failed to run git: fatal: not a git repository", false],
  ];
  for (const [stderr, want] of cases) assert.equal(signedOut(stderr), want, stderr);
});

test("repos: recently pushed first, never-pushed last, capped", () => {
  const line = (name: string, pushedAt: string | null) => JSON.stringify({ name, private: false, pushedAt });
  const out = [line("o/old", "2025-01-01T00:00:00Z"), line("o/empty", null), line("o/new", "2026-11-30T00:00:00Z"), ""].join("\n");
  assert.deepEqual(parseRepos(out).map((r) => r.name), ["o/new", "o/old", "o/empty"]);
  assert.deepEqual(parseRepos(out, 1).map((r) => r.name), ["o/new"]);
  assert.deepEqual(parseRepos(""), []);
});
