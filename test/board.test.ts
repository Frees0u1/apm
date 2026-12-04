import assert from "node:assert/strict";
import { test } from "node:test";
import { blockerOf, bodyExcerpt, checksOf, ghErrorText, selfApproved, labelEdits, mergeRepos, parseRepos, prColumn, renderTemplate, signedOut } from "../server/logic.ts";
import { BLOCKED_TEMPLATE, configSchema, markerRegex, unblockProblem, unblockTarget, uniqRepos, upgradeConfig } from "../shared/contracts.ts";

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

test("blocker comment: template rendering", () => {
  const body = renderTemplate(BLOCKED_TEMPLATE, { reason: " Needs a decision \n", needed: "Pick A or B; also {reason} stays literal" });
  assert.equal(body.split("\n")[0], "<!-- apm:blocked -->");
  assert.match(body, /\*\*Reason\*\*\n\nNeeds a decision\n/);
  assert.match(body, /Pick A or B; also \{reason\} stays literal/);
});

test("blocker comment: newest marker comment wins, marker line stripped", () => {
  const re = markerRegex("<!-- (blocked|agent:needs-user)");
  const c = (body: string) => ({ body });
  assert.equal(blockerOf([c("<!-- blocked -->\nold"), c("plain reply"), c("<!-- agent:needs-user -->\n**Reason**\nnew")], re)?.body, "**Reason**\nnew");
  assert.equal(blockerOf([c("mentions <!-- blocked --> later\nx"), c("no marker")], re), null);
  assert.equal(blockerOf([], re), null);
});

test("blocked config: defaults, and the template must start with the marker", () => {
  const d = configSchema.parse({});
  assert.equal(d.blocked.label, "Blocked");
  assert.deepEqual(d.stateLabels, ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "Blocked"]);
  assert.equal(unblockTarget(d), "PendingPick");
  assert.ok(markerRegex(d.blocked.markerPattern).test("<!-- apm:needs-user -->") && markerRegex(d.blocked.markerPattern).test("<!-- apm:blocked -->"));
  assert.ok(d.stateLabels.includes("Blocked"));
  assert.ok(!configSchema.safeParse({ blocked: { template: "{reason} {needed}" } }).success);
  assert.ok(!configSchema.safeParse({ blocked: { markerPattern: "(" } }).success);
  assert.ok(configSchema.safeParse({ blocked: { label: "Waiting" } }).success);
});

test("config: a legacy single repo is read as repos, repos wins, empty stays empty", () => {
  assert.deepEqual(configSchema.parse({ repo: "acme/widgets" }).repos, ["acme/widgets"]);
  assert.deepEqual(configSchema.parse({ repo: "acme/old", repos: ["acme/a", "acme/b"] }).repos, ["acme/a", "acme/b"]);
  assert.deepEqual(configSchema.parse({ repo: "" }).repos, []);
  assert.deepEqual(configSchema.parse({}).repos, []);
  assert.ok(!("repo" in (upgradeConfig({ repo: "acme/widgets" }) as object)));
  assert.ok(!configSchema.safeParse({ repos: ["not a repo"] }).success);
});

test("merge per repository: partial failure is reported, total failure throws the real reason", async () => {
  const ok = (v: number[]) => Promise.resolve(v);
  const bad = (m: string) => Promise.reject(new Error(m));
  const some = mergeRepos(["a/x", "a/y", "a/z"], await Promise.allSettled([ok([1, 2]), bad("HTTP 502"), ok([3])]));
  assert.deepEqual(some, { items: [1, 2, 3], errors: [{ repo: "a/y", message: "HTTP 502" }] });
  const all = await Promise.allSettled([bad("gh is not signed in"), bad("other")]);
  assert.throws(() => mergeRepos(["a/x", "a/y"], all), /gh is not signed in/);
  assert.deepEqual(mergeRepos([], []), { items: [], errors: [] });
});

test("config: duplicate repositories are dropped, case-insensitively, first spelling kept", () => {
  assert.deepEqual(uniqRepos(["Acme/Widgets", "acme/widgets", "acme/docs", "acme/docs"]), ["Acme/Widgets", "acme/docs"]);
  assert.deepEqual(configSchema.parse({ repos: ["acme/a", "ACME/A", "acme/b"] }).repos, ["acme/a", "acme/b"]);
});

test("unblock target: explicit, else the first non-blocked state; must be a different state label", () => {
  const states = ["Blocked", "Todo", "Doing"];
  assert.equal(unblockTarget(configSchema.parse({ stateLabels: states })), "Todo");
  assert.equal(unblockTarget(configSchema.parse({ stateLabels: states, blocked: { unblockTo: "Doing" } })), "Doing");
  assert.equal(unblockTarget(configSchema.parse({ stateLabels: ["Blocked"] })), null);
  // A stale unblockTo still parses (boards keep working) and falls back; saving reports it.
  const stale = configSchema.parse({ stateLabels: states, blocked: { unblockTo: "Gone" } });
  assert.equal(unblockTarget(stale), "Todo");
  assert.ok(unblockProblem(stale));
  assert.ok(unblockProblem(configSchema.parse({ stateLabels: states, blocked: { unblockTo: "Blocked" } })));
  assert.equal(unblockProblem(configSchema.parse({ stateLabels: states, blocked: { unblockTo: "Doing" } })), null);
});

test("issue body excerpt: HTML comments dropped, whole paragraphs up to the limit", () => {
  assert.equal(bodyExcerpt("<!-- template -->\nShort body."), "Short body.");
  assert.equal(bodyExcerpt("  <!-- only a comment -->  "), null);
  const long = ["A".repeat(300), "B".repeat(250), "C".repeat(200)].join("\n\n");
  assert.equal(bodyExcerpt(long), ["A".repeat(300), "B".repeat(250)].join("\n\n"));
  assert.equal(bodyExcerpt("X".repeat(700)), "X".repeat(600) + "…");
});

test("issue body excerpt: HTML tags and images removed, alt text kept", () => {
  assert.equal(bodyExcerpt('<img width="400" alt="Board screenshot" src="https://x/y.png">\nCards overflow on phones.'), "Board screenshot\nCards overflow on phones.");
  assert.equal(bodyExcerpt("![](https://x/y.png)\n\nFix the crash."), "Fix the crash.");
  assert.equal(bodyExcerpt("![trace](https://x/t.png) Crash on open"), "trace Crash on open");
  assert.equal(bodyExcerpt("<details><summary>Logs</summary>\n\nstack\n</details>\nReal text"), "Logs\n\nstack\n\nReal text");
});

test("gh errors: GitHub's specific reason beats the HTTP summary", () => {
  const summary = "gh: Unprocessable Entity (HTTP 422)\n";
  const cases: [string, string][] = [
    ['{"message":"Unprocessable Entity","errors":["Can not approve your own pull request"]}', "Can not approve your own pull request"],
    ['{"message":"Validation Failed","errors":[{"resource":"Issue","code":"custom","message":"Label does not exist"},{"code":"missing"}]}', "Label does not exist"],
    ['{"message":"Not Found","documentation_url":"https://docs.github.com/rest"}', "Not Found"],
    ["not json at all", "gh: Unprocessable Entity (HTTP 422)"],
    ["", "gh: Unprocessable Entity (HTTP 422)"],
  ];
  for (const [stdout, want] of cases) assert.equal(ghErrorText(summary, stdout), want, stdout);
  // the signed-out text still reaches signedOut() unchanged when there is no body
  assert.ok(signedOut(ghErrorText("To get started with GitHub CLI, please run:  gh auth login")));
});

test("own PR self-approve: my newest exact command comment must be newer than the head commit", () => {
  const head = "2026-12-04T10:00:00Z";
  const c = (login: string, body: string, createdAt: string) => ({ author: { login }, body, createdAt });
  assert.equal(selfApproved([], "me", "/approve", head), false);
  assert.equal(selfApproved([c("me", "/approve", "2026-12-04T09:00:00Z")], "me", "/approve", head), false); // older than head
  assert.equal(selfApproved([c("me", "/approve", "2026-12-04T11:00:00Z")], "me", "/approve", head), true);
  assert.equal(selfApproved([c("bot", "/approve", "2026-12-04T11:00:00Z")], "me", "/approve", head), false); // others ignored
  assert.equal(selfApproved([c("Me", "  /APPROVE \n", "2026-12-04T11:00:00Z")], "me", "/approve", head), true); // case, whitespace
  assert.equal(selfApproved([c("me", "/approve please", "2026-12-04T11:00:00Z")], "me", "/approve", head), false); // not exact
  assert.equal(selfApproved([c("me", "/approve", "2026-12-04T11:00:00Z")], "me", "", head), false); // feature off
});

test("selfApprove config: trimmed, single line, empty allowed", () => {
  assert.equal(configSchema.parse({}).selfApprove, "/approve");
  assert.equal(configSchema.parse({ selfApprove: "  /lgtm " }).selfApprove, "/lgtm");
  assert.equal(configSchema.parse({ selfApprove: "" }).selfApprove, "");
  assert.ok(!configSchema.safeParse({ selfApprove: "/approve\nnow" }).success);
});
