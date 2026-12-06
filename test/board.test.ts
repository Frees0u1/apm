import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptRefusal, newestPhase, blockerOf, bodyExcerpt, changesRequested, checksOf, cardVerdict, verdictOf, ghErrorText, selfApproved, labelEdits, mergeRepos, parseRepos, placePr, prColumn, queuedReason, prLinkedIssues, renderTemplate, signedOut } from "../server/logic.ts";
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

test("the verdict comes from the PR's Verdict labels; both labels count as fail", () => {
  assert.equal(verdictOf(["Working", "Verdict:Pass"]), "pass");
  assert.equal(verdictOf(["Verdict:Fail"]), "fail");
  assert.equal(verdictOf(["Verdict:Pass", "Verdict:Fail"]), "fail");
  assert.equal(verdictOf(["PendingReview", "verdict:pass"]), null); // exact names, as the workflow sets them
  assert.equal(verdictOf([]), null);
});

test("a card's verdict is null (no shield, placed as before) when the repository lists no verdict label", () => {
  const listed = [{ group: "state" }, { group: "verdict" }];
  assert.equal(cardVerdict(listed, ["Verdict:Fail"]), "fail");
  assert.equal(cardVerdict(listed, ["Verdict:Pass"]), "pass");
  assert.equal(cardVerdict(listed, ["PendingReview"]), "none");
  assert.equal(cardVerdict([{ group: "state" }], ["Verdict:Fail"]), null);
  assert.equal(cardVerdict([], []), null);
});

test("the verdict places a PR waiting on review or revision: fail in Revise, pass in To review", () => {
  type R = { author: { login: string }; state: string; commit?: { oid: string } };
  const col = (states: string[], verdict: "pass" | "fail" | null, extra: { isDraft?: boolean; reviews?: R[]; headRefOid?: string } = {}) =>
    prColumn({ isDraft: extra.isDraft ?? false, states, reviews: extra.reviews ?? [], headRefOid: extra.headRefOid }, "me", false, verdict);
  // The issue's table, for PRs awaiting review or revision.
  for (const states of [["PendingReview"], ["Working"], []]) assert.equal(col(states, "fail"), "revise", `fail on ${states}`);
  for (const states of [["PendingReview"], ["Working"], []]) assert.equal(col(states, "pass"), "review", `pass on ${states}`);
  assert.equal(col(["PendingReview"], null), "review");
  assert.equal(col([], null), "review");
  // Still being worked on without a verdict (a new head, or no verification yet): Working, as before.
  assert.equal(col(["Working"], null), "working");
  // Drafts, Blocked and an accepted design keep their meaning.
  assert.equal(col(["PendingDesign"], "fail", { isDraft: true }), "review");
  assert.equal(col(["Working"], "fail", { isDraft: true }), "working");
  assert.equal(col(["Working"], "pass", { isDraft: true }), "working");
  assert.equal(col(["Blocked"], "fail"), "working");
  assert.equal(col(["Blocked"], "pass"), "working");
  assert.equal(col(["PendingDesign"], "pass"), "working");
  // Pending merge is unchanged: approved at the head wins over any verdict.
  const approved = { author: { login: "me" }, state: "APPROVED", commit: { oid: "bbb" } };
  assert.equal(col(["PendingReview"], "fail", { reviews: [approved], headRefOid: "bbb" }), "merge");
  assert.equal(col(["Working"], "pass", { reviews: [approved], headRefOid: "bbb" }), "merge");
  assert.equal(col(["PendingReview"], "fail", { reviews: [approved], headRefOid: "ccc" }), "revise"); // approval on an old head
  // Logins compare in any case.
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview"], reviews: [{ author: { login: "Me" }, state: "APPROVED" }] }, "me"), "merge");
  // My change request on the head outweighs a pass; once new commits arrive, the pass counts again. A fail still
  // shows in Revise.
  const asked = (oid: string) => ({ author: { login: "me" }, state: "CHANGES_REQUESTED", commit: { oid } });
  assert.equal(col(["Working"], "pass", { headRefOid: "bbb", reviews: [asked("bbb")] }), "working");
  assert.equal(col(["Working"], "pass", { headRefOid: "bbb", reviews: [asked("aaa")] }), "review");
  assert.equal(col(["Working"], "fail", { headRefOid: "bbb", reviews: [asked("bbb")] }), "revise");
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
  assert.match(acceptRefusal(pr({ comments: [{ body: "<!-- apm:report -->\ntext\n<!-- apm:design-review -->" }] }), head)!, /no design draft posted/);
  assert.match(acceptRefusal(pr({ comments: [{ body: "```\n<!-- apm:design-review -->\n```" }] }), head)!, /no design draft posted/);
  // A report that is also a phase change: the marker on the second line counts (issue #122).
  const both = { body: "<!-- apm:report -->\n<!-- apm:design-review -->\n[claude] Revised: x" };
  assert.equal(acceptRefusal(pr({ comments: [marker("plan"), both] }), head), null);
  assert.equal(newestPhase([marker("plan"), both]), "design-review");
});

test("Reviews placement: a failed read of a PR's comments leaves the card where its labels put it", async () => {
  const fail = () => Promise.reject(new Error("HTTP 502"));
  const ctx = { me: "me", mine: true, selfApprove: "/approve" };
  const p = (states: string[], isDraft = false, verdict: "pass" | "fail" | null = null) => ({ isDraft, headRefOid: "h1", reviews: [], states, verdict });
  // My own PR: the self-approve read fails, both for a PR in review and one labeled Working.
  assert.equal(await placePr(p(["PendingReview"]), ctx, fail), "review");
  assert.equal(await placePr(p(["Working"]), ctx, fail), "working");
  assert.equal(await placePr(p(["Working"], false, "fail"), ctx, fail), "revise");
  // The read still places the card when it succeeds.
  const at = (createdAt: string, body: string, login = "me") => ({ author: { login }, body, createdAt });
  const detail = (comments: ReturnType<typeof at>[]) => async () => ({ comments, commits: [{ oid: "h1", committedDate: "2026-12-04T10:00:00Z" }] });
  assert.equal(await placePr(p(["PendingReview"]), ctx, detail([at("2026-12-04T11:00:00Z", "/approve")])), "merge");
  assert.equal(await placePr(p(["PendingReview"], false, "fail"), ctx, detail([at("2026-12-04T11:00:00Z", "/approve")])), "merge");
  // The verdict is the label: someone else's PR needs no read at all, nor does a draft.
  let reads = 0;
  const counted = async () => { reads++; return { comments: [], commits: [] }; };
  assert.equal(await placePr(p(["Working"], false, "pass"), { ...ctx, mine: false }, counted), "review");
  await placePr(p(["Working"]), { ...ctx, mine: false }, counted);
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

test("Verifying is an optional state: after PendingReview, entered by the lander, left to Working, PendingPick or Blocked", () => {
  const V = [...DEFAULT_STATES, "Verifying"];
  assert.deepEqual(boardColumns(V), ["PendingPick", "Working", "Blocked", "PendingReview", "Verifying", "Backlog", "Triage"]);
  assert.deepEqual(boardColumns(DEFAULT_STATES), ["PendingPick", "Working", "Blocked", "PendingReview", "Backlog", "Triage"]);
  const to = (from: string | null) => boardColumns(V).filter((s) => canMoveTo(from, s, V));
  assert.deepEqual(to("Verifying"), ["PendingPick", "Working", "Blocked"]);
  assert.equal(canMove("PendingReview", "Verifying", V), false); // the lander moves it, not the board
  assert.equal(canMove("Working", "Verifying", V), false);
  // A repository without the label keeps the kit's rules, and its own workflow still moves freely.
  assert.equal(canMove("Backlog", "Working", DEFAULT_STATES), false);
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

test("queuedReason: another PR's fresh merge lock queues an approved PR; its own, a stale one and none do not", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const lock = { pr: 7, fleet: false, since: "2026-12-06T11:30:00Z", seen: "2026-12-06T11:59:00Z" };
  assert.equal(queuedReason(lock, 9, now), "PR #7 is landing");
  assert.match(queuedReason({ ...lock, fleet: true }, 9, now) ?? "", /PR #7 is landing an upgrade/);
  assert.equal(queuedReason(lock, 7, now), null);
  assert.equal(queuedReason({ ...lock, seen: "2026-12-06T08:00:00Z" }, 9, now), null);
  assert.equal(queuedReason(null, 9, now), null);
});

test("a PR whose issue is blocked is not Pending merge once Blocked is among its states", () => {
  const approved = [{ author: { login: "me" }, state: "APPROVED" }];
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview"], reviews: approved }, "me"), "merge");
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview", "Blocked"], reviews: approved }, "me"), "working");
});
