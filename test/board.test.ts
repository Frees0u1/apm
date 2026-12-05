import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptRefusal, blockerOf, bodyExcerpt, changesRequested, checksOf, verdictPassed, ghErrorText, selfApproved, labelEdits, mergeRepos, parseRepos, placePr, prColumn, prLinkedIssues, renderTemplate, signedOut } from "../server/logic.ts";
import { BLOCKED_TEMPLATE, boardColumns, canMove, canMoveTo, columnOf, DEFAULT_STATES, DEFAULT_WORKFLOW, dropTarget, issueStage, moveRefusal, importLegacy, markerRegex, settingsSchema, STALE_DESIGN, unblockProblem, unblockTarget, uniqRepos, upgradeConfig, workflowSchema } from "../shared/contracts.ts";
import { parseLegacy } from "../server/config.ts";
import { resolveWorkflow } from "../server/workflow.ts";

const S = ["Backlog", "Todo", "Doing"];

test("moving swaps only the state label and keeps the others", () => {
  assert.deepEqual(labelEdits(S, ["bug", "Backlog"], "Doing"), ["--add-label", "Doing", "--remove-label", "Backlog"]);
  assert.deepEqual(labelEdits(S, ["Todo", "Doing"], "Doing"), ["--remove-label", "Todo"]); // repairs an issue with two states
  assert.deepEqual(labelEdits(S, ["Doing"], "Doing"), []);
  assert.deepEqual(labelEdits(S, [], "Todo"), ["--add-label", "Todo"]);
});

test("prLinkedIssues extracts issue numbers from branch prefix and same-repo closing keywords", () => {
  assert.deepEqual(prLinkedIssues("acme/widgets", "agent/issue-72", "Summary\n\nCloses #72\nFixes #10", "agent/issue-"), [72, 10]);
  assert.deepEqual(prLinkedIssues("acme/widgets", "feat/other", "Resolves: Acme/Widgets#15 and closes other/repo#99", "agent/issue-"), [15]);
  assert.deepEqual(prLinkedIssues("acme/widgets", "feat/url", "Fixes https://github.com/acme/widgets/issues/21 and closes https://github.com/other/repo/issues/22", "agent/issue-"), [21]);
  assert.deepEqual(prLinkedIssues("acme/widgets", "agent/issue-72-extra", "", "agent/issue-"), []);
  assert.deepEqual(prLinkedIssues("acme/widgets", "custom/5", "", "custom/"), [5]);
});

test("Reviews columns: to review by state label and draft, working otherwise, pending merge once approved", () => {
  const r = (login: string, state: string) => ({ author: { login }, state });
  const col = (isDraft: boolean, state: string | null, reviews: { author: { login: string } | null; state: string }[] = [], selfOk = false) =>
    prColumn({ isDraft, states: state ? [state] : [], reviews }, "me", selfOk);
  assert.equal(col(false, "PendingReview"), "review"); // code review
  assert.equal(col(true, "PendingDesign"), "review"); // design review
  assert.equal(col(true, "PendingReview"), "review"); // design review, as the issue names it
  assert.equal(col(true, "Working"), "working"); // designing
  assert.equal(col(true, null), "working");
  assert.equal(col(false, "Working"), "working"); // coding
  assert.equal(col(false, "Blocked"), "working");
  assert.equal(col(false, null), "review"); // a repository outside the workflow: open PRs wait on review, as before
  // Changes requested is not its own column: revised and waiting again, it is to review; being revised, working.
  assert.equal(col(false, "PendingReview", [r("me", "APPROVED"), r("me", "CHANGES_REQUESTED")]), "review");
  assert.equal(col(false, "Working", [r("me", "CHANGES_REQUESTED")]), "working");
  assert.equal(col(false, "PendingReview", [r("me", "CHANGES_REQUESTED"), r("me", "APPROVED"), r("me", "COMMENTED")]), "merge");
  assert.equal(col(false, "Working", [r("me", "APPROVED")]), "merge");
  assert.equal(col(false, "PendingReview", [r("other", "APPROVED")]), "review");
  assert.equal(col(false, "PendingReview", [{ author: null, state: "APPROVED" }]), "review");
  assert.equal(col(false, "PendingReview", [], true), "merge"); // my own PR, approved with the comment
  assert.equal(col(true, "PendingDesign", [r("me", "APPROVED")], true), "review"); // a draft is never pending merge
  // Blocked: waiting on a maintainer decision, so an approval does not make it ready to merge.
  assert.equal(col(false, "Blocked", [r("me", "APPROVED")]), "working");
  assert.equal(col(false, "Blocked", [], true), "working");
  // Two state labels (a half-done swap): waiting on review wins.
  assert.equal(prColumn({ isDraft: false, states: ["Working", "PendingReview"], reviews: [] }, "me"), "review");
});

test("without a state label, a change request waits on the author until new commits arrive", () => {
  const asked = (oid: string) => ({ author: { login: "me" }, state: "CHANGES_REQUESTED", commit: { oid } });
  const col = (reviews: { author: { login: string }; state: string; commit?: { oid: string } }[]) =>
    prColumn({ isDraft: false, states: [], headRefOid: "bbb", reviews }, "me");
  assert.equal(col([asked("bbb")]), "working");
  assert.equal(col([asked("aaa")]), "review"); // revised
  assert.equal(col([{ author: { login: "me" }, state: "CHANGES_REQUESTED" }]), "working");
  // With the label, the label decides even on the same head (the agent may revise by replying).
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview"], headRefOid: "bbb", reviews: [asked("bbb")] }, "me"), "review");
});

test("the latest trusted verifier verdict, newer than the head commit, says whether it passed", () => {
  const report = (role: string, status: string) => "<!-- apm:report -->\nDetails\n\n```apm-report\n" + JSON.stringify({ v: 1, role, status }) + "\n```";
  const c = (body: string, createdAt: string, login = "me") => ({ body, createdAt, author: { login } });
  const trusted = (login: string) => ["me", "alice"].includes(login.toLowerCase());
  const passed = (comments: ReturnType<typeof c>[]) => verdictPassed(comments, "2026-12-04T10:00:00Z", trusted);
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T11:00:00Z")]), true);
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T11:00:00Z", "Alice")]), true);
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T09:00:00Z")]), false); // before the head
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T11:00:00Z"), c(report("verifier", "fail"), "2026-12-04T12:00:00Z")]), false);
  assert.equal(passed([c(report("verifier", "fail"), "2026-12-04T11:00:00Z"), c(report("verifier", "pass"), "2026-12-04T12:00:00Z")]), true);
  // Other roles' reports and a run that could not finish are not verdicts.
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T11:00:00Z"), c(report("implementer", "awaiting-approval"), "2026-12-04T12:00:00Z"), c(report("verifier", "failed"), "2026-12-04T13:00:00Z")]), true);
  assert.equal(passed([c("<!-- apm:report -->\n```apm-report\nnot json\n```", "2026-12-04T11:00:00Z"), c("pass", "2026-12-04T11:00:00Z")]), false);
  assert.equal(passed([c(report("verifier", "pass").replace(/\n/g, "\r\n"), "2026-12-04T11:00:00Z")]), true);
  // Forged or quoted: a stranger's report, a report without the marker, a ghost author.
  assert.equal(passed([c(report("verifier", "pass"), "2026-12-04T11:00:00Z", "stranger")]), false);
  assert.equal(passed([c(report("verifier", "pass").replace("<!-- apm:report -->\n", "As quoted:\n"), "2026-12-04T11:00:00Z")]), false);
  assert.equal(verdictPassed([{ body: report("verifier", "pass"), createdAt: "2026-12-04T11:00:00Z", author: null }], "2026-12-04T10:00:00Z", trusted), false);
});

test("a passing verdict puts an open PR in to review whatever its label; never a draft, never past pending merge", () => {
  const approved = { author: { login: "me" }, state: "APPROVED" };
  assert.equal(prColumn({ isDraft: false, states: ["Working"], reviews: [] }, "me", false, true), "review");
  assert.equal(prColumn({ isDraft: true, states: ["Working"], reviews: [] }, "me", false, true), "working");
  // Only Working: PendingDesign (a design just accepted) and Blocked keep their meaning.
  assert.equal(prColumn({ isDraft: false, states: ["PendingDesign"], reviews: [] }, "me", false, true), "working");
  assert.equal(prColumn({ isDraft: false, states: ["Blocked"], reviews: [] }, "me", false, true), "working");
  // Logins compare in any case.
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview"], reviews: [{ author: { login: "Me" }, state: "APPROVED" }] }, "me"), "merge");
  assert.equal(prColumn({ isDraft: false, states: ["Working"], reviews: [approved] }, "me", false, true), "merge");
  // My change request on the head outweighs an earlier pass; once new commits arrive, the pass counts again.
  const asked = (oid: string) => ({ author: { login: "me" }, state: "CHANGES_REQUESTED", commit: { oid } });
  assert.equal(prColumn({ isDraft: false, states: ["Working"], headRefOid: "bbb", reviews: [asked("bbb")] }, "me", false, true), "working");
  assert.equal(prColumn({ isDraft: false, states: ["Working"], headRefOid: "bbb", reviews: [asked("aaa")] }, "me", false, true), "review");
});

test("changes requested follows my latest verdict; comments are not verdicts", () => {
  const r = (login: string, state: string) => ({ author: { login }, state });
  assert.equal(changesRequested([r("me", "APPROVED"), r("me", "CHANGES_REQUESTED"), r("me", "COMMENTED")], "me"), true);
  assert.equal(changesRequested([r("me", "CHANGES_REQUESTED"), r("me", "APPROVED")], "me"), false);
  assert.equal(changesRequested([r("other", "CHANGES_REQUESTED")], "me"), false);
});

test("an approval covers the commit it was given on: once the head moves, the PR is back in review", () => {
  const approved = (oid: string) => ({ author: { login: "me" }, state: "APPROVED", commit: { oid } });
  const col = (reviews: { author: { login: string }; state: string; commit?: { oid: string } | null }[]) =>
    prColumn({ isDraft: false, states: ["PendingReview"], headRefOid: "bbb", reviews }, "me");
  assert.equal(col([approved("bbb")]), "merge");
  assert.equal(col([approved("aaa")]), "review");
  assert.equal(col([{ author: { login: "me" }, state: "APPROVED" }]), "merge");
  assert.equal(col([{ author: { login: "me" }, state: "APPROVED", commit: null }]), "review");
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
  const d = workflowSchema.parse({});
  assert.equal(d.blocked.label, "Blocked");
  assert.deepEqual(d.stateLabels, ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "Blocked"]);
  assert.equal(unblockTarget(d), "PendingPick");
  assert.ok(markerRegex(d.blocked.markerPattern).test("<!-- apm:needs-user -->") && markerRegex(d.blocked.markerPattern).test("<!-- apm:blocked -->"));
  assert.ok(d.stateLabels.includes("Blocked"));
  assert.ok(!workflowSchema.safeParse({ blocked: { template: "{reason} {needed}" } }).success);
  assert.ok(!workflowSchema.safeParse({ blocked: { markerPattern: "(" } }).success);
  assert.ok(workflowSchema.safeParse({ blocked: { label: "Waiting" } }).success);
});

test("legacy file: a single repo is read as repos, repos wins, empty stays empty", () => {
  const legacy = (o: object) => parseLegacy(JSON.stringify(o));
  assert.deepEqual(legacy({ repo: "acme/widgets" }).repos, ["acme/widgets"]);
  assert.deepEqual(legacy({ repo: "acme/old", repos: ["acme/a", "acme/b"] }).repos, ["acme/a", "acme/b"]);
  assert.deepEqual(legacy({ repo: "" }).repos, []);
  assert.deepEqual(legacy({}).repos, []);
  assert.ok(!("repo" in (upgradeConfig({ repo: "acme/widgets" }) as object)));
  assert.throws(() => legacy({ repos: ["not a repo"] }));
  assert.throws(() => parseLegacy("{not json"));
});

test("legacy file: imported once, only gh and repos, never over settings already made", () => {
  const empty = settingsSchema.parse({});
  // Workflow keys of the old file are dropped: they now live in each repository's .github/apm.yml.
  const found = parseLegacy(JSON.stringify({ repos: ["acme/widgets"], ghUser: "bot", ghPath: "/opt/gh", stateLabels: ["Todo"], selfApprove: "/ok" }));
  assert.deepEqual(found, { repos: ["acme/widgets"], ghUser: "bot", ghPath: "/opt/gh" });
  assert.deepEqual(importLegacy(empty, found), { ...empty, repos: ["acme/widgets"], ghUser: "bot", ghPath: "/opt/gh", legacyImported: true });
  // No file: nothing imported, but it is not looked for again.
  assert.deepEqual(importLegacy(empty, null), { ...empty, legacyImported: true });
  const mine = { ...empty, repos: ["acme/docs"] };
  assert.deepEqual(importLegacy(mine, found), { ...mine, legacyImported: true });
});

test("repository workflow: missing file means defaults without an error", () => {
  assert.deepEqual(resolveWorkflow(null), { workflow: DEFAULT_WORKFLOW, error: null });
});

test("repository workflow: a partial file overrides only what it sets", () => {
  const { workflow, error } = resolveWorkflow([
    "maintainers: [alice]",
    "approveCommand: /ship",
    "board: {unblockTo: Todo}",
    "labels:",
    "  - {name: Todo, group: state, color: '0E8A16'}",
    "  - {name: Blocked, group: state, color: 'B60205'}",
    "  - {name: 'Priority:P1', group: priority, color: 'D93F0B'}",
  ].join("\n"));
  assert.equal(error, null);
  assert.deepEqual(workflow.stateLabels, ["Todo", "Blocked"]);
  assert.equal(workflow.selfApprove, "/ship");
  assert.equal(unblockTarget(workflow), "Todo");
  assert.equal(workflow.verdictPattern, DEFAULT_WORKFLOW.verdictPattern);
  assert.equal(workflow.blocked.template, BLOCKED_TEMPLATE);
  assert.deepEqual(workflow.maintainers, ["alice"]);
});

test("repository workflow: invalid values fall back per key with a visible error; broken YAML falls back entirely", () => {
  const bad = resolveWorkflow("approveCommand: \"/a\\nb\"\nboard:\n  verdictPattern: \"(\"\n  unblockTo: Nowhere\n  blockedTemplate: \"no marker\"\n");
  assert.deepEqual(bad.workflow, DEFAULT_WORKFLOW);
  for (const key of ["approveCommand", "board.verdictPattern", "board.unblockTo", "board.blockedTemplate"]) assert.match(bad.error!, new RegExp(key.replace(".", "\\.")), key);
  const mixed = resolveWorkflow("approveCommand: /ship\nboard: {verdictPattern: \"[\"}\n");
  assert.equal(mixed.workflow.selfApprove, "/ship");
  assert.match(mixed.error!, /board\.verdictPattern/);
  for (const text of ["labels: [", "- just\n- a list\n"]) {
    const r = resolveWorkflow(text);
    assert.deepEqual(r.workflow, DEFAULT_WORKFLOW);
    assert.match(r.error!, /not valid YAML/);
  }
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
  assert.deepEqual(settingsSchema.parse({ repos: ["acme/a", "ACME/A", "acme/b"] }).repos, ["acme/a", "acme/b"]);
});

test("unblock target: explicit, else the first non-blocked state; must be a different state label", () => {
  const states = ["Blocked", "Todo", "Doing"];
  assert.equal(unblockTarget(workflowSchema.parse({ stateLabels: states })), "Todo");
  assert.equal(unblockTarget(workflowSchema.parse({ stateLabels: states, blocked: { unblockTo: "Doing" } })), "Doing");
  assert.equal(unblockTarget(workflowSchema.parse({ stateLabels: ["Blocked"] })), null);
  // A stale unblockTo still parses (boards keep working) and falls back; saving reports it.
  const stale = workflowSchema.parse({ stateLabels: states, blocked: { unblockTo: "Gone" } });
  assert.equal(unblockTarget(stale), "Todo");
  assert.ok(unblockProblem(stale));
  assert.ok(unblockProblem(workflowSchema.parse({ stateLabels: states, blocked: { unblockTo: "Blocked" } })));
  assert.equal(unblockProblem(workflowSchema.parse({ stateLabels: states, blocked: { unblockTo: "Doing" } })), null);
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

test("Accept: only a design draft, or an accepted design whose label move failed; never an ordinary code review", () => {
  const head = "abc123";
  const marker = (m: string) => ({ body: `<!-- apm:${m} -->\n[claude] text` });
  const pr = (o: Partial<Parameters<typeof acceptRefusal>[0]> = {}) => ({
    number: 7, isDraft: true, state: "OPEN", headRefOid: head, labels: ["PendingDesign"], comments: [marker("plan"), marker("design-review")], ...o,
  });
  assert.equal(acceptRefusal(pr(), head), null);
  assert.equal(acceptRefusal(pr({ labels: ["PendingReview"] }), head), null);
  // An accepted design whose label move failed: Ready for review, still labeled, newest marker still design-review.
  assert.equal(acceptRefusal(pr({ isDraft: false }), head), null);
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingReview"] }), head), null);
  // An ordinary code review (newest marker awaiting-approval) is refused, labeled PendingReview or PendingDesign.
  const review = [marker("design-review"), marker("plan"), marker("awaiting-approval")];
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingReview"], comments: review }), head), "#7 is already ready for review.");
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingDesign"], comments: review }), head), "#7 is already ready for review.");
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingReview"], comments: [] }), head), "#7 is already ready for review.");
  // Accepted and relabeled already.
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["Working"] }), head), "#7 is already ready for review.");
  assert.equal(acceptRefusal(pr({ state: "CLOSED" }), head), "#7 is no longer open.");
  assert.match(acceptRefusal(pr({ labels: ["Working"] }), head)!, /not waiting on design review any more/);
  assert.equal(acceptRefusal(pr({ headRefOid: "def456" }), head), STALE_DESIGN);
  assert.match(acceptRefusal(pr({ comments: [marker("plan")] }), head)!, /no design draft posted for review/);
  // A marker quoted inside a comment does not count.
  assert.match(acceptRefusal(pr({ comments: [{ body: "see <!-- apm:design-review -->" }] }), head)!, /no design draft posted/);
});

test("Reviews placement: a failed read of a PR's comments leaves the card where its labels put it", async () => {
  const fail = () => Promise.reject(new Error("HTTP 502"));
  const ctx = { me: "me", mine: true, selfApprove: "/approve", trusted: (l: string) => l === "me" };
  const p = (states: string[], isDraft = false) => ({ isDraft, headRefOid: "h1", reviews: [], states });
  // My own PR: the self-approve read fails, both for a PR in review and one labeled Working.
  assert.equal(await placePr(p(["PendingReview"]), ctx, fail), "review");
  assert.equal(await placePr(p(["Working"]), ctx, fail), "working");
  // Someone else's PR labeled Working: the verdict read fails.
  assert.equal(await placePr(p(["Working"]), { ...ctx, mine: false }, fail), "working");
  // The reads still place the card when they succeed.
  const at = (createdAt: string, body: string, login = "me") => ({ author: { login }, body, createdAt });
  const detail = (comments: ReturnType<typeof at>[]) => async () => ({ comments, commits: [{ oid: "h1", committedDate: "2026-12-04T10:00:00Z" }] });
  assert.equal(await placePr(p(["PendingReview"]), ctx, detail([at("2026-12-04T11:00:00Z", "/approve")])), "merge");
  const pass = "<!-- apm:report -->\n```apm-report\n{\"v\":1,\"role\":\"verifier\",\"status\":\"pass\"}\n```";
  assert.equal(await placePr(p(["Working"]), { ...ctx, mine: false }, detail([at("2026-12-04T11:00:00Z", pass)])), "review");
  // No read where it cannot move the card: a draft, or someone else's PR in review.
  let reads = 0;
  const counted = async () => { reads++; return { comments: [], commits: [] }; };
  await placePr(p(["PendingDesign"], true), ctx, counted);
  await placePr(p(["PendingReview"]), { ...ctx, mine: false }, counted);
  assert.equal(reads, 0);
});

test("selfApprove config: trimmed, single line, empty allowed", () => {
  assert.equal(workflowSchema.parse({}).selfApprove, "/approve");
  assert.equal(workflowSchema.parse({ selfApprove: "  /lgtm " }).selfApprove, "/lgtm");
  assert.equal(workflowSchema.parse({ selfApprove: "" }).selfApprove, "");
  assert.ok(!workflowSchema.safeParse({ selfApprove: "/approve\nnow" }).success);
});

test("Tasks columns: kit states in board order, PendingDesign folded into Working, other states after in config order", () => {
  assert.deepEqual(boardColumns(DEFAULT_STATES), ["PendingPick", "Working", "Blocked", "PendingReview", "Backlog", "Triage"]);
  assert.deepEqual(boardColumns(["Done", "Triage", "PendingPick", "Later", "Archive"]), ["PendingPick", "Triage", "Done", "Later", "Archive"]);
  // Without Working, PendingDesign keeps its own column (after the kit's ordered ones).
  assert.deepEqual(boardColumns(["PendingDesign", "PendingPick"]), ["PendingPick", "PendingDesign"]);
  // Several repositories: each folds by its own states.
  assert.deepEqual(boardColumns(DEFAULT_STATES, ["PendingPick", "PendingDesign"]), ["PendingPick", "Working", "Blocked", "PendingReview", "Backlog", "Triage", "PendingDesign"]);
  assert.equal(columnOf("PendingDesign", DEFAULT_STATES), "Working");
  assert.equal(columnOf("PendingDesign", ["PendingDesign"]), "PendingDesign");
  assert.equal(columnOf("Blocked", DEFAULT_STATES), "Blocked");
  assert.equal(issueStage("PendingDesign", DEFAULT_STATES), "Design");
  assert.equal(issueStage("Working", DEFAULT_STATES), "Coding");
  assert.equal(issueStage("Blocked", DEFAULT_STATES), null);
  assert.equal(issueStage("PendingDesign", ["PendingDesign"]), null); // its own column says it
  assert.equal(issueStage(null, DEFAULT_STATES), null);
});

test("Tasks moves follow the state machine in workflow/spec/states.md", () => {
  const K = DEFAULT_STATES;
  const to = (from: string | null) => boardColumns(K).filter((s) => canMoveTo(from, s, K));
  assert.deepEqual(to("Backlog"), ["PendingPick", "Blocked"]);
  assert.deepEqual(to("Triage"), ["PendingPick", "Blocked", "Backlog"]);
  assert.deepEqual(to("PendingPick"), ["Working", "Blocked"]);
  assert.deepEqual(to("Working"), ["Blocked", "PendingReview"]);
  assert.deepEqual(to("PendingDesign"), ["Working", "Blocked"]); // Move to Working: the design accepted, or feedback
  assert.equal(dropTarget("PendingDesign", "Working", K), false); // but a drop on its own column is no move
  assert.equal(dropTarget("PendingDesign", "Blocked", K), true);
  assert.equal(dropTarget("Working", "Working", K), false);
  assert.deepEqual(to("PendingReview"), ["Working", "Blocked", "Triage"]); // Triage: /reject
  assert.deepEqual(to("Blocked"), ["PendingPick", "Working"]);
  assert.deepEqual(to(null), ["Blocked", "Backlog", "Triage"]);
  // The server checks the step on the issue's fresh labels.
  assert.equal(moveRefusal(K, ["bug", "Backlog"], "Working"), "The workflow does not allow Backlog → Working.");
  assert.equal(moveRefusal(K, ["Backlog"], "PendingPick"), null);
  assert.equal(moveRefusal(K, ["Backlog"], "Backlog"), null); // already there: nothing to refuse
  assert.equal(moveRefusal(K, [], "Working"), "The workflow does not allow No state → Working.");
  assert.equal(moveRefusal(K, ["Backlog", "Working"], "PendingReview"), null); // two states: the move repairs it
  assert.equal(canMove("PendingDesign", "Working", K), true);
  assert.equal(canMove("Working", "PendingDesign", K), true);
  assert.equal(canMove("Backlog", "Working", K), false);
  assert.equal(canMove("PendingReview", "Backlog", K), false);
  assert.equal(canMove("Working", "Working", K), false);
  // States outside the kit are not restricted.
  const extra = [...K, "Done"];
  assert.equal(canMove("Done", "Backlog", extra), true);
  assert.equal(canMove("PendingReview", "Done", extra), true);
  assert.equal(canMove(null, "Done", extra), true);
  assert.equal(canMove("Backlog", "Working", extra), false);
  // A workflow without all of the kit's states moves freely, so no card is stuck; a column it lacks is no target.
  const own = ["Triage", "Working", "PendingReview"];
  assert.equal(canMove("Triage", "Working", own), true);
  assert.deepEqual(boardColumns(own).filter((s) => canMoveTo("Triage", s, own)), ["Working", "PendingReview"]);
  assert.equal(canMoveTo("Working", "Blocked", own), false);
  // Another repository's PendingDesign column is no target for a repository that folds it into Working.
  assert.equal(canMoveTo("Working", "PendingDesign", K), false);
  assert.equal(canMoveTo("Triage", "PendingDesign", ["Triage", "PendingDesign"]), true); // no Working: its own column
});
