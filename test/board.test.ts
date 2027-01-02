import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { acceptRefusal, requestChangesPayload, requestChangesRefusal, newestPhase, designSinceOf, designMayWait, blockerOf, bodyExcerpt, changesRequested, checksOf, cardVerdict, trustedLogins, verdictComment, verdictOf, ghErrorText, selfApproved, labelEdits, mergeRepos, parseRepos, placePr, prColumn, prLinkedIssues, renderTemplate, signedOut } from "../server/logic.ts";
import { splitTrackers } from "../shared/trackers.ts";
import { BLOCKED_TEMPLATE, breakdownOf, epicOf, issueSchema, keyOf, type Issue, activeImplementerRun, boardColumns, canMove, canMoveTo, columnOf, DEFAULT_STATES, DEFAULT_WORKFLOW, dropTarget, requestChangesPr, STALE_HEAD, ISSUE_CARD_ACTIONS_ORDER, issuePrimaryAction, issueStage, linkedPrForIssue, moveRefusal, importLegacy, closingWorkFor, issueSheetActions, pausedLine, pausedWorkFor, progressPercent, runWorkControls, workControls, markerRegex, settingsSchema, STALE_DESIGN, startWorkRefusal, unblockProblem, unblockTarget, uniqRepos, upgradeConfig, workflowSchema, workingRunForIssue, type EngineStatus, type Inbox, type Pr, type RepoEngineSnapshot, type RunRow, type RuntimeEntry } from "../shared/contracts.ts";
import { alreadyRunningDescription, waitForRunAgent } from "../client/startWorkFlow.ts";
import { defaultCardInnerWidth, estimateFooterWidth, footerFitsAgents, widerLabel } from "../client/footer-fit.ts";
import { t as translate } from "../client/i18n/index.ts";
import { parseLegacy } from "../server/config.ts";
import { resolveWorkflow } from "../server/workflow.ts";

// The publisher module has no type declarations; only commentBody is needed here.
const publisherModule: string = "../workflow/lib/engine/comment-body.mjs";
const { commentBody } = (await import(publisherModule)) as { commentBody: (text: string, report: object) => string };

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

test("Reviews columns: a PR to review while its implementer runs a turn is being revised; other columns stay (#450)", async () => {
  const { columnWhileTurn } = await import("../server/logic.ts");
  assert.equal(columnWhileTurn("review", true), "revise");
  assert.equal(columnWhileTurn("review", false), "review");
  for (const c of ["revise", "working", "merge"] as const) assert.equal(columnWhileTurn(c, true), c);
});

test("Reviews columns: a PR the engine is still preparing (reviewers out, findings unsent, review fix pending) is not a PR to review", async () => {
  const { enginePreparing } = await import("../server/logic.ts");
  const done = { planned: 1, sent: true, slots: [{ status: "returned" }] };
  assert.equal(enginePreparing(null, null), false);
  assert.equal(enginePreparing({ turn: null, inbox: [] }, done), false);
  assert.equal(enginePreparing(null, { planned: 2, sent: false, slots: [{ status: "returned" }, { status: "running" }] }), true);
  assert.equal(enginePreparing(null, { planned: 1, sent: false, slots: [{ status: "returned" }] }), true);
  assert.equal(enginePreparing({ inbox: [{ kind: "review-fix" }] }, done), true);
  assert.equal(enginePreparing({ turn: { kind: "review-fix" } }, done), true);
});

test("Reviews columns: to review by state label and draft, working otherwise, pending merge once approved", () => {
  const r = (login: string, state: string) => ({ author: { login }, state });
  const col = (isDraft: boolean, state: string | null, reviews: { author: { login: string } | null; state: string }[] = [], selfOk = false) =>
    prColumn({ isDraft, states: state ? [state] : [], reviews }, "me", selfOk);
  assert.equal(col(false, "PendingReview"), "review"); // code review
  assert.equal(col(true, "DesignReview"), "review"); // design review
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
  assert.equal(col(true, "DesignReview", [r("me", "APPROVED")], true), "review"); // a draft is never pending merge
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

test("the latest verdict is the newest verifier report on the head, however long its preamble", () => {
  const rep = (status: string, head: string, role = "verifier") =>
    `<!-- apm:report -->\nVerifying the screenshots now.\n\n![Image](file:///x/${"a".repeat(80)}.png)\n\n### Verdict\n${status}\n\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role, status, head })}\n\`\`\``;
  const re = /verdict|review/i;
  const h = "1".repeat(40);
  const trusted = trustedLogins(["me", "Acme-Maintainer"], "apm-bot");
  const by = (login: string, body: string) => ({ author: { login }, body });
  const bot = (body: string) => by("apm-bot", body);
  const comments = [bot(rep("fail", h)), bot(rep("fail", h)), bot(rep("pass", h))];
  assert.equal(verdictComment(comments, h, ["Verdict:Pass"], re, trusted), comments[2].body, "the Pass past character 80 wins over the earlier Fails");
  // A report for another head or role is not the verdict.
  const mixed = [bot(rep("fail", h)), bot(rep("pass", "2".repeat(40))), bot(rep("pass", h, "implementer"))];
  assert.equal(verdictComment(mixed, h, ["Verdict:Fail"], re, trusted), mixed[0].body);
  // A report that disagrees with the engine's label is skipped, and reports never enter the pattern fallback.
  assert.equal(verdictComment([bot(rep("pass", h))], h, ["Verdict:Fail"], re, trusted), null);
  // Head A failed, head B has no verifier report yet: no stale Fail, no reviewer report.
  const reviewer = bot(`<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ role: "reviewer", status: "reviewed", head: h })}\n\`\`\``);
  assert.equal(verdictComment([bot(rep("fail", "2".repeat(40))), reviewer], h, [], re, trusted), null);
  // Only trusted authors: a stranger's forged report is ignored, with or without a label; maintainers and the App count.
  assert.equal(verdictComment([by("mallory", rep("pass", h))], h, [], re, trusted), null);
  assert.equal(verdictComment([by("mallory", rep("pass", h)), bot(rep("fail", h))], h, ["Verdict:Fail"], re, trusted), rep("fail", h));
  assert.equal(verdictComment([by("acme-maintainer", rep("pass", h))], h, [], re, trusted), rep("pass", h));
  assert.equal(verdictComment([by("apm-bot[bot]", rep("pass", h))], h, [], re, trusted), rep("pass", h));
  // A later verifier needs-user (the engine cleared the label) wins over the older Pass.
  const asked = bot(`<!-- apm:report -->\nNeed an answer.\n\n\`\`\`apm-report\n${JSON.stringify({ role: "verifier", status: "needs-user" })}\n\`\`\``);
  assert.equal(verdictComment([bot(rep("pass", h)), asked], h, [], re, trusted), asked.body);
  // No verifier report on the head: a plain comment whose whole body matches the pattern decides.
  const old = [by("me", `${"x".repeat(200)}\nreview: looks fine`), by("me", "unrelated")];
  assert.equal(verdictComment(old, h, [], re, trusted), old[0].body);
  assert.equal(verdictComment([by("me", "unrelated")], h, [], re, trusted), null);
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
  assert.equal(col(["DesignReview"], "fail", { isDraft: true }), "review");
  assert.equal(col(["Working"], "fail", { isDraft: true }), "working");
  assert.equal(col(["Working"], "pass", { isDraft: true }), "working");
  assert.equal(col(["Blocked"], "fail"), "working");
  assert.equal(col(["Blocked"], "pass"), "working");
  assert.equal(col(["DesignReview"], "pass"), "working");
  // A failed verdict keeps an approved PR in Revise (Agents revising); a passing verdict lets it merge.
  const approved = { author: { login: "me" }, state: "APPROVED", commit: { oid: "bbb" } };
  assert.equal(col(["PendingReview"], "fail", { reviews: [approved], headRefOid: "bbb" }), "revise");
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
  assert.deepEqual(d.stateLabels, ["Backlog", "Triage", "Ready", "Working", "DesignReview", "PendingReview", "Blocked"]);
  assert.equal(unblockTarget(d), "Ready");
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
  assert.deepEqual(resolveWorkflow(null), { workflow: DEFAULT_WORKFLOW, error: null, warning: null });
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
    ['{"message":"Unprocessable Entity","errors":["Pull request is not open"]}', "Pull request is not open"], // a review on a merged PR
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

test("Revise: a Request changes review on the head seen; blank text, your own PR and a moved head are refused", () => {
  const pr = { number: 7, state: "open", author: "Dev", me: "me", head: "abc" };
  assert.equal(requestChangesRefusal({ ...pr, state: "closed" }, "abc", "x"), "#7 is no longer open."); // merged or closed
  assert.equal(requestChangesRefusal(pr, "abc", "Rename the flag"), null);
  assert.equal(requestChangesRefusal(pr, "abc", "  \n "), "Write what to change.");
  assert.equal(requestChangesRefusal({ ...pr, author: "ME" }, "abc", "x"), "You can't request changes on your own pull request.");
  assert.equal(requestChangesRefusal(pr, "def", "x"), STALE_HEAD);
  assert.deepEqual(JSON.parse(requestChangesPayload("abc", " Rename the flag\n")), { commit_id: "abc", event: "REQUEST_CHANGES", body: "Rename the flag" });
  assert.equal(requestChangesPr.input.safeParse({ repo: "o/r", number: 1, headSha: "abc", body: "   " }).success, false);
  assert.equal(requestChangesPr.input.safeParse({ repo: "o/r", number: 1, headSha: "abc", body: " fix " }).success, true);
});

test("Accept: only a design draft, or an accepted design whose label move failed; never an ordinary code review", () => {
  const head = "abc123";
  const marker = (m: string) => ({ body: `<!-- apm:${m} -->\n[claude] text` });
  const pr = (o: Partial<Parameters<typeof acceptRefusal>[0]> = {}) => ({
    number: 7, isDraft: true, state: "OPEN", headRefOid: head, labels: ["DesignReview"], comments: [marker("plan"), marker("design-review")], ...o,
  });
  assert.equal(acceptRefusal(pr(), head), null);
  assert.equal(acceptRefusal(pr({ labels: ["PendingReview"] }), head), null);
  // An accepted design whose label move failed: Ready for review, still labeled, newest marker still design-review.
  assert.equal(acceptRefusal(pr({ isDraft: false }), head), null);
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingReview"] }), head), null);
  // An ordinary code review (newest marker awaiting-approval) is refused, labeled PendingReview or DesignReview.
  const review = [marker("design-review"), marker("plan"), marker("awaiting-approval")];
  assert.equal(acceptRefusal(pr({ isDraft: false, labels: ["PendingReview"], comments: review }), head), "#7 is already ready for review.");
  assert.match(acceptRefusal(pr({ isDraft: false, labels: ["DesignReview"], comments: review }), head)!, /already accepted/);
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
  // A report that is also a phase change: the marker on the second line counts.
  const both = { body: "<!-- apm:report -->\n<!-- apm:design-review -->\n[claude] Revised: x" };
  assert.equal(acceptRefusal(pr({ comments: [marker("plan"), both] }), head), null);
  assert.equal(newestPhase([marker("plan"), both]), "design-review");
  // A comment the engine publisher produced for an implementer's design-review report.
  const report = { v: 1, run: "r1", role: "implementer", issue: 7, pr: 7, status: "design-review", next: "maintainer", needs: null, summary: "draft" } as const;
  const published = { body: commentBody("[claude] Design.", report) };
  assert.equal(acceptRefusal(pr({ comments: [marker("plan"), published] }), head), null);
});

test("Reviews placement: a failed read of a PR's comments leaves the card where its labels put it", async () => {
  const fail = () => Promise.reject(new Error("HTTP 502"));
  const ctx = { me: "me", mine: true, selfApprove: "/approve" };
  const p = (states: string[], isDraft = false, verdict: "pass" | "fail" | null = null) => ({ isDraft, headRefOid: "h1", reviews: [], states, verdict });
  // My own PR: the self-approve read fails, both for a PR in review and one labeled Working.
  assert.deepEqual(await placePr(p(["PendingReview"]), ctx, fail), { column: "review", approved: false });
  assert.equal((await placePr(p(["Working"]), ctx, fail)).column, "working");
  assert.equal((await placePr(p(["Working"], false, "fail"), ctx, fail)).column, "revise");
  // The read still places the card when it succeeds.
  const at = (createdAt: string, body: string, login = "me") => ({ author: { login }, body, createdAt });
  const detail = (comments: ReturnType<typeof at>[]) => async () => ({ comments, commits: [{ oid: "h1", committedDate: "2026-12-04T10:00:00Z" }] });
  assert.deepEqual(await placePr(p(["PendingReview"]), ctx, detail([at("2026-12-04T11:00:00Z", "/approve")])), { column: "merge", approved: true });
  // A red verdict moves the card to Agents revising, and the approval stays a fact of its own.
  assert.deepEqual(await placePr(p(["PendingReview"], false, "fail"), ctx, detail([at("2026-12-04T11:00:00Z", "/approve")])), { column: "revise", approved: true });
  // My Approve review on the head commit is an approval; one on an older commit is not.
  const reviewed = (oid: string) => ({ ...p(["PendingReview"]), reviews: [{ author: { login: "me" }, state: "APPROVED", commit: { oid } }] });
  assert.equal((await placePr(reviewed("h1"), { ...ctx, mine: false }, fail)).approved, true);
  assert.equal((await placePr(reviewed("h0"), { ...ctx, mine: false }, fail)).approved, false);
  // The verdict is the label: someone else's PR needs no read at all, nor does a draft.
  let reads = 0;
  const counted = async () => { reads++; return { comments: [], commits: [] }; };
  assert.equal((await placePr(p(["Working"], false, "pass"), { ...ctx, mine: false }, counted)).column, "review");
  await placePr(p(["Working"]), { ...ctx, mine: false }, counted);
  await placePr(p(["DesignReview"], true), ctx, counted);
  await placePr(p(["PendingReview"]), { ...ctx, mine: false }, counted);
  assert.equal(reads, 0);
});

test("selfApprove config: trimmed, single line, empty allowed", () => {
  assert.equal(workflowSchema.parse({}).selfApprove, "/approve");
  assert.equal(workflowSchema.parse({ selfApprove: "  /lgtm " }).selfApprove, "/lgtm");
  assert.equal(workflowSchema.parse({ selfApprove: "" }).selfApprove, "");
  assert.ok(!workflowSchema.safeParse({ selfApprove: "/approve\nnow" }).success);
});

test("Tasks columns: kit states in board order, DesignReview folded into Working, other states after in config order", () => {
  assert.deepEqual(boardColumns(DEFAULT_STATES), ["Ready", "Working", "Blocked", "PendingReview", "Backlog", "Triage"]);
  assert.deepEqual(boardColumns(["Done", "Triage", "Ready", "Later", "Archive"]), ["Ready", "Triage", "Done", "Later", "Archive"]);
  // Without Working, DesignReview keeps its own column (after the kit's ordered ones).
  assert.deepEqual(boardColumns(["DesignReview", "Ready"]), ["Ready", "DesignReview"]);
  // Several repositories: each folds by its own states.
  assert.deepEqual(boardColumns(DEFAULT_STATES, ["Ready", "DesignReview"]), ["Ready", "Working", "Blocked", "PendingReview", "Backlog", "Triage", "DesignReview"]);
  assert.equal(columnOf("DesignReview", DEFAULT_STATES), "Working");
  assert.equal(columnOf("DesignReview", ["DesignReview"]), "DesignReview");
  assert.equal(columnOf("Blocked", DEFAULT_STATES), "Blocked");
  assert.equal(issueStage("DesignReview", DEFAULT_STATES), "Design");
  assert.equal(issueStage("Working", DEFAULT_STATES), "Coding");
  assert.equal(issueStage("Blocked", DEFAULT_STATES), null);
  assert.equal(issueStage("DesignReview", ["DesignReview"]), null); // its own column says it
  assert.equal(issueStage(null, DEFAULT_STATES), null);
});

test("Tasks moves follow the state machine in workflow/spec/states.md", () => {
  const K = DEFAULT_STATES;
  const to = (from: string | null) => boardColumns(K).filter((s) => canMoveTo(from, s, K));
  assert.deepEqual(to("Backlog"), ["Ready", "Blocked"]);
  assert.deepEqual(to("Triage"), ["Ready", "Blocked", "Backlog"]);
  assert.deepEqual(to("Ready"), ["Working", "Blocked"]);
  assert.deepEqual(to("Working"), ["Blocked", "PendingReview"]);
  assert.deepEqual(to("DesignReview"), ["Working", "Blocked"]); // Move to Working: the design accepted, or feedback
  assert.equal(dropTarget("DesignReview", "Working", K), false); // but a drop on its own column is no move
  assert.equal(dropTarget("DesignReview", "Blocked", K), true);
  assert.equal(dropTarget("Working", "Working", K), false);
  assert.deepEqual(to("PendingReview"), ["Working", "Blocked", "Triage"]); // Triage: /reject
  assert.deepEqual(to("Blocked"), ["Ready", "Working"]);
  assert.deepEqual(to(null), ["Ready", "Blocked", "Backlog", "Triage"]);
  // The server checks the step on the issue's fresh labels.
  assert.equal(moveRefusal(K, ["bug", "Backlog"], "Working"), "The workflow does not allow Backlog → Working.");
  assert.equal(moveRefusal(K, ["Backlog"], "Ready"), null);
  assert.equal(moveRefusal(K, ["Backlog"], "Backlog"), null); // already there: nothing to refuse
  assert.equal(moveRefusal(K, [], "Working"), "The workflow does not allow No state → Working.");
  assert.equal(moveRefusal(K, ["Backlog", "Working"], "PendingReview"), null); // two states: the move repairs it
  assert.equal(canMove("DesignReview", "Working", K), true);
  assert.equal(canMove("Working", "DesignReview", K), true);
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
  // Another repository's DesignReview column is no target for a repository that folds it into Working.
  assert.equal(canMoveTo("Working", "DesignReview", K), false);
  assert.equal(canMoveTo("Triage", "DesignReview", ["Triage", "DesignReview"]), true); // no Working: its own column
});

test("a PR whose issue is blocked is not Pending merge once Blocked is among its states", () => {
  const approved = [{ author: { login: "me" }, state: "APPROVED" }];
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview"], reviews: approved }, "me"), "merge");
  assert.equal(prColumn({ isDraft: false, states: ["PendingReview", "Blocked"], reviews: approved }, "me"), "working");
});

test("Tasks card primary button: state-to-button table, custom states, Blocked with/without waiting items, and Start now refusals", () => {
  const K = DEFAULT_STATES;
  const issue = (state: string | null, over: { number?: number; blocker?: { body: string; author: string; createdAt: string; url: string } | null } = {}) => ({
    repo: "acme/widgets",
    number: over.number ?? 191,
    state,
    blocker: over.blocker ?? null,
  });
  const baseStatus = (over: Partial<EngineStatus> = {}): EngineStatus => ({
    repo: "acme/widgets",
    at: "2026-12-06T12:00:00Z",
    host: { checkout: "/src/widgets", running: true, lastTick: Date.now(), error: null },
    error: null,
    panel: {
      health: { host: "mira", lastTick: "2026-12-06T12:00:00Z" },
      stale: false,
      supervisor: null,
      preflight: null,
      profile: { name: "default", overrides: 0 },
      providers: [{ name: "claude", allowed: true, running: [], pause: null, quota: null, status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null } }],
      capacity: [{ role: "implementer", active: 0, max: 2 }],
      attention: 0,
      queue: 0,
      narrative: null,
      outbox: [],
      watch: { at: null, digest: null, facts: [] },
      models: [],
    },
    pauses: [],
    overrides: [],
    openDecisions: 0,
    counts: { runs: 0, waits: 0 },
    ...over,
  });
  const emptyInbox: Inbox = { repo: "acme/widgets", decisions: [], permissions: [], noVerdict: [], mergeQueue: null, error: null };
  const engine = (over: Partial<RepoEngineSnapshot> = {}): RepoEngineSnapshot => ({
    status: baseStatus(),
    inbox: emptyInbox,
    runs: [],
    runtime: [],
    ...over,
  });

  // Ready for no state, Triage, Backlog.
  assert.deepEqual(issuePrimaryAction(issue(null), K, engine()), { kind: "ready", label: "Ready", to: "Ready" });
  assert.deepEqual(issuePrimaryAction(issue("Triage"), K, engine()), { kind: "ready", label: "Ready", to: "Ready" });
  assert.deepEqual(issuePrimaryAction(issue("Backlog"), K, engine()), { kind: "ready", label: "Ready", to: "Ready" });

  // Ready -> Start now (enabled when admitted, disabled with reason when refused).
  assert.deepEqual(issuePrimaryAction(issue("Ready"), K, engine()), { kind: "start", label: "Start now", disabledReason: null });
  const paused: RuntimeEntry = { id: "p1", kind: "pause", at: "2026-12-06T11:00:00Z", by: "alice", reason: "release freeze" };
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ status: baseStatus({ pauses: [paused] }) }))?.text ?? "", /paused: release freeze/);
  assert.deepEqual(startWorkRefusal("acme/widgets", 191, engine({ status: baseStatus({ pauses: [paused] }) }))?.reasons.map((r) => [r.kind, r.msg.key]), [["paused", "kit.cards.refusal.paused"]]);
  const held: RuntimeEntry = { id: "h1", kind: "hold", at: "2026-12-06T11:00:00Z", by: "alice", issue: 191, reason: "waiting on spec" };
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ runtime: [held] }))?.text ?? "", /held: #191 \(waiting on spec\)/);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ runtime: [held] }))?.reasons[0].kind, "held");
  assert.equal(startWorkRefusal("acme/widgets", 192, engine({ runtime: [held] })), null);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ runtime: [{ ...held, expired: true }] })), null);
  const deferred: RuntimeEntry = { id: "d1", kind: "defer", at: "2026-12-06T11:00:00Z", by: "alice", issue: 191, reason: "next sprint" };
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ runtime: [deferred] }))?.text ?? "", /deferred: #191 \(next sprint\)/);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ runtime: [deferred] }))?.reasons[0].kind, "held");
  const liveRun: RunRow = {
    run: "r9", role: "implementer", phase: "implement", ref: { issue: 191, pr: null }, state: "running", attempt: 1,
    provider: "claude", model: "sonnet", startedBy: { kind: "engine" }, times: { admitted: "2026-12-06T11:00:00Z" },
    note: null, agentId: "a1", result: null, delivery: null, routed: null,
  };
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ runs: [liveRun] }))?.text ?? "", /already running: #191 implementer \(run r9\)/);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ runs: [liveRun] }))?.reasons[0].kind, "cant-start");
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ runs: [{ ...liveRun, state: "recorded" }] })), null);
  // When the engine snapshot already has a live implementer run, Ready shows Open agent directly.
  for (const state of ["queued", "starting", "running", "waiting"]) {
    assert.deepEqual(issuePrimaryAction(issue("Ready"), K, engine({ runs: [{ ...liveRun, state }] })), { kind: "open-agent", label: "Open agent" });
    assert.equal(activeImplementerRun([{ ...liveRun, state }], 191)?.state, state);
  }
  assert.deepEqual(issuePrimaryAction(issue("Ready"), K, engine({ runs: [{ ...liveRun, state: "recorded" }] })), { kind: "start", label: "Start now", disabledReason: null });
  assert.deepEqual(issuePrimaryAction(issue("Ready"), K, engine({ runs: [{ ...liveRun, role: "verifier" }] })), { kind: "start", label: "Start now", disabledReason: null });
  const fullStatus = baseStatus({ panel: { ...baseStatus().panel!, capacity: [{ role: "implementer", active: 2, max: 2 }] } });
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ status: fullStatus }))?.text ?? "", /capacity: 2 of 2 implementer slots busy/);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ status: fullStatus }))?.reasons[0].kind, "capacity");
  const quotaStatus = baseStatus({
    panel: {
      ...baseStatus().panel!,
      providers: [{
        name: "claude", allowed: true, running: [], pause: null,
        quota: { error: null, windows: [{ name: "5h", usedPercent: 95, resetsAt: "2026-12-06T18:00:00Z" }] },
        status: { available: false, kind: "threshold", detail: "5h 95%", pausePercent: 90, resetsAt: "2026-12-06T18:00:00Z" },
      }],
    },
  });
  assert.match(startWorkRefusal("acme/widgets", 191, engine({ status: quotaStatus }))?.text ?? "", /no implementer provider available.*claude 5h 95%/);
  assert.equal(startWorkRefusal("acme/widgets", 191, engine({ status: quotaStatus }))?.reasons[0].kind, "quota");
  const noCheckoutStatus = baseStatus({ host: null, panel: null });
  const noCheckout = startWorkRefusal("acme/widgets", 191, engine({ status: noCheckoutStatus }));
  assert.match(noCheckout?.text ?? "", /No checkout of acme\/widgets/);
  assert.deepEqual(noCheckout?.reasons.map((r) => [r.kind, r.msg.key]), [["cant-start", "kit.cards.noCheckout"]]);

  // Working, DesignReview, PendingReview.
  assert.deepEqual(issuePrimaryAction(issue("Working"), K, engine()), { kind: "open-agent", label: "Open agent" });
  assert.deepEqual(issuePrimaryAction(issue("DesignReview"), K, engine()), { kind: "review-design", label: "Review design" });
  assert.deepEqual(issuePrimaryAction(issue("PendingReview"), K, engine()), { kind: "review", label: "Review" });

  // Blocked: Answer when blocker comment, decision, or permission waits; otherwise Ready.
  const blocker = { body: "**Needed**\nChoose A or B", author: "apm-bot", createdAt: "2026-12-06T11:00:00Z", url: "https://github.com/acme/widgets/issues/191#issuecomment-1" };
  assert.deepEqual(issuePrimaryAction(issue("Blocked", { blocker }), K, engine()), { kind: "answer", label: "Answer", target: "blocked" });
  const decisionInbox: Inbox = { ...emptyInbox, decisions: [{ id: "d1", kind: "stalled", question: "Split?", facts: null, options: [{ id: "retry", label: "Retry", effect: "runs again" }], ref: { issue: 191 }, run: "r1", at: "2026-12-06T11:00:00Z", maintainerOnly: false, recommendation: null }] };
  assert.deepEqual(issuePrimaryAction(issue("Blocked"), K, engine({ inbox: decisionInbox })), { kind: "answer", label: "Answer", target: "apm" });
  const permInbox: Inbox = { ...emptyInbox, permissions: [{ run: "r1", request: "req1", role: "implementer", provider: "claude", model: null, ref: { issue: 191 }, agentId: "a1", subject: "git push", rule: "ask", pattern: null, at: "2026-12-06T11:00:00Z" }] };
  assert.deepEqual(issuePrimaryAction(issue("Blocked"), K, engine({ inbox: permInbox })), { kind: "answer", label: "Answer", target: "apm" });
  assert.deepEqual(issuePrimaryAction(issue("Blocked"), K, engine()), { kind: "ready", label: "Ready", to: "Ready" });
  // A task-breakdown parent waits on its children: neither Answer nor Ready.
  assert.equal(issuePrimaryAction({ ...issue("Blocked", { blocker }), breakdown: { done: 1, total: 2 } }, K, engine()), null);
  const checklist = "Split.\n\n## Children\n\n- [x] #11 A <!-- apm:child A -->\n- [ ] #12 B <!-- apm:child B -->\n- [ ] hand written #13\n";
  assert.deepEqual(breakdownOf(checklist), { done: 1, total: 2 });
  assert.equal(breakdownOf("No checklist."), null);
  assert.equal(breakdownOf(null), null);

  // An epic has no primary button, in any state; epicOf lists its items from the tracker checklist.
  const epic = { parked: false, done: 0, total: 1, items: [{ number: 11, title: "A", state: "Ready", breakdown: null }] };
  assert.equal(issuePrimaryAction({ ...issue("Backlog"), epic }, K, engine()), null);
  assert.equal(issuePrimaryAction({ ...issue("Blocked", { blocker }), epic }, K, engine()), null);
  const open = new Map([[11, { title: "A now", state: "Ready", breakdown: null }], [12, { title: "B", state: "Blocked", breakdown: { done: 1, total: 2 } }]]);
  assert.deepEqual(epicOf(`${checklist}- [x] #14 Gone <!-- apm:child D -->\n`, open), {
    parked: false, done: 1, total: 3, items: [
      { number: 11, title: "A now", state: "Ready", breakdown: null },
      { number: 12, title: "B", state: "Blocked", breakdown: { done: 1, total: 2 } },
      { number: 14, title: "Gone", state: "closed", breakdown: null },
    ],
  });
  // A hand-filed epic has no checklist: it is still an epic (no button), with no items.
  assert.deepEqual(epicOf("No checklist.", open), { parked: false, done: 0, total: 0, items: [] });
  assert.deepEqual(epicOf(null, open), { parked: false, done: 0, total: 0, items: [] });
  // The Epic:Parked label sets parked; an issue with no such label, and data with no field, read as released.
  assert.equal(epicOf(checklist, open, true).parked, true);
  assert.equal(issueSchema.shape.epic.parse({ done: 0, total: 0, items: [] })?.parked, false);
  assert.equal(issuePrimaryAction({ ...issue("Backlog"), epic: epicOf("No checklist.", open) }, K, engine()), null);
  // The epic card's percent: rounded, and none for an epic with no items.
  assert.deepEqual([[0, 3], [1, 3], [2, 3], [3, 3], [0, 0]].map(([d, t]) => progressPercent(d, t)), [0, 33, 67, 100, null]);

  // Paused work: Resume is the primary action, ahead of Blocked's Answer and Ready; the hold entry's words show on the card.
  const pausedHold: RuntimeEntry = { id: "h2", kind: "hold", at: "2026-12-06T11:00:00Z", by: "alice", reason: "release freeze", issue: 191, paused: true };
  assert.equal(pausedWorkFor([pausedHold], 191)?.by, "alice");
  assert.equal(pausedWorkFor([pausedHold], 192), null);
  assert.equal(pausedWorkFor([{ ...pausedHold, paused: undefined }], 191), null, "a plain hold is not a pause");
  assert.equal(pausedWorkFor([{ ...pausedHold, expired: true }], 191), null);
  assert.deepEqual(issuePrimaryAction(issue("Blocked", { blocker }), K, engine({ runtime: [pausedHold] })), { kind: "resume", label: "Resume" });
  assert.deepEqual(issuePrimaryAction(issue("Blocked"), K, engine({ runtime: [pausedHold] })), { kind: "resume", label: "Resume" });
  // A close that has not finished leaves its hold up, marked `closing`: no pause, no Resume, no controls.
  const closingHold: RuntimeEntry = { ...pausedHold, reason: "superseded", closing: true };
  assert.equal(pausedWorkFor([closingHold], 191), null);
  assert.equal(closingWorkFor([closingHold], 191)?.reason, "superseded");
  assert.equal(issuePrimaryAction(issue("Blocked", { blocker }), K, engine({ runtime: [closingHold] })), null);
  assert.deepEqual(workControls(issue("Working"), K, engine({ runtime: [closingHold] })), { pause: false, resume: false, close: false });
  assert.deepEqual(runWorkControls([closingHold], 191, "running"), { pause: false, resume: false, close: false });
  assert.equal(pausedLine(closingHold, "2h"), "Closing, asked by alice 2h ago: superseded");
  // The run sheet offers controls only for a run in flight (suspended counts) or for paused work, never for a finished run.
  assert.deepEqual(runWorkControls([], 191, "running"), { pause: true, resume: false, close: true });
  assert.deepEqual(runWorkControls([], 191, "suspended"), { pause: true, resume: false, close: true });
  assert.deepEqual(runWorkControls([], 191, "recorded"), { pause: false, resume: false, close: false });
  assert.deepEqual(runWorkControls([pausedHold], 191, "recorded"), { pause: false, resume: true, close: true });
  assert.deepEqual(workControls(issue("Backlog"), K, engine({ runs: [{ ...liveRun, state: "suspended" }] })), { pause: true, resume: false, close: true });
  assert.equal(pausedLine(pausedHold, "2h"), "Paused by alice 2h ago: release freeze");
  assert.equal(pausedLine({ by: "alice" }, "2h"), "Paused by alice 2h ago");
  // Pause for work in flight, Resume for paused work, Close for any open kit issue, nothing outside the kit's workflow.
  assert.deepEqual(workControls(issue("Triage"), K, engine()), { pause: false, resume: false, close: true });
  assert.deepEqual(workControls(issue("Working"), K, engine()), { pause: true, resume: false, close: true });
  assert.deepEqual(workControls(issue("PendingReview"), K, engine()), { pause: true, resume: false, close: true });
  assert.deepEqual(workControls(issue("Backlog"), K, engine({ runs: [liveRun] })), { pause: true, resume: false, close: true });
  assert.deepEqual(workControls(issue("Triage"), K, engine(), true), { pause: true, resume: false, close: true });
  assert.deepEqual(workControls(issue("Blocked"), K, engine({ runtime: [pausedHold] })), { pause: false, resume: true, close: true });
  assert.deepEqual(workControls(issue("Working"), ["Todo", "Doing", "Done"], engine()), { pause: false, resume: false, close: false });

  // Custom states and custom workflows show no primary button.
  assert.equal(issuePrimaryAction(issue("QA"), [...K, "QA"], engine()), null);
  assert.equal(issuePrimaryAction(issue("Todo"), ["Todo", "Doing", "Done"], engine()), null);
  assert.equal(issuePrimaryAction(issue(null), ["Todo", "Doing", "Done"], engine()), null);
});

test("Tasks card helpers: linkedPrForIssue, workingRunForIssue, and action row layout order", () => {
  const mkPr = (over: Partial<Pr>): Pr => ({
    repo: "acme/widgets", number: 10, title: "PR", url: "https://github.com/acme/widgets/pull/10", author: "bot",
    column: "review", approved: false, draft: false, changes: false, verdict: "pass", checks: "pass", state: "PendingReview",
    blocked: false, headSha: "abc1234", updatedAt: "2026-12-06T12:00:00Z", mine: false, selfApprove: null,
    issues: [191], blocker: null, progress: null, agents: [], manual: false, conflicting: false, designSince: null, ...over,
  });
  const draftPr = mkPr({ number: 11, draft: true, state: "DesignReview" });
  const reviewPr = mkPr({ number: 12, draft: false, column: "review" });
  assert.equal(linkedPrForIssue([reviewPr, draftPr], "acme/widgets", 191, true)?.number, 11);
  assert.equal(linkedPrForIssue([draftPr, reviewPr], "acme/widgets", 191, false)?.number, 12);
  assert.equal(linkedPrForIssue([reviewPr], "acme/widgets", 999, false), null);

  const mkRun = (over: Partial<RunRow>): RunRow => ({
    run: "r1", role: "implementer", phase: "implement", ref: { issue: 191, pr: null }, state: "recorded",
    attempt: 1, provider: "claude", model: "sonnet", startedBy: { kind: "engine" },
    times: { admitted: "2026-12-06T11:00:00Z" }, note: null, agentId: null, result: null, delivery: null, routed: null, ...over,
  });
  assert.equal(workingRunForIssue([mkRun({ run: "old", state: "recorded" }), mkRun({ run: "live", state: "running" })], 191)?.run, "live");
  assert.equal(workingRunForIssue([mkRun({ run: "old", state: "recorded" })], 191)?.run, "old");
  assert.equal(workingRunForIssue([], 191), null);

  // Layout order: agent avatars, Move, then the primary button as the right-most control.
  assert.deepEqual(ISSUE_CARD_ACTIONS_ORDER, ["agents", "move", "primary"]);
  const screenSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../client/TaskBoard.tsx"), "utf8");
  const cardMatch = screenSrc.match(/function IssueCard[\s\S]*?\n\}\n\n\/\/ The tags under the title/);
  assert.ok(cardMatch, "IssueCard exists in client/TaskBoard.tsx");
  const cardBody = cardMatch[0];
  const agentsPos = cardBody.indexOf("<AgentRow");
  const movePos = cardBody.indexOf('accessibilityLabel={t("tasks.card.moveA11y", { number: issue.number })}');
  const primaryPos = cardBody.indexOf("accessibilityLabel={primaryA11y}");
  assert.ok(agentsPos > 0 && movePos > agentsPos && primaryPos > movePos, "IssueCard renders AgentRow, then Move, then primary button");

  // Move stays a (disabled) button; its chevron sits beside the label, with no hidden wider label that reserves space.
  assert.match(cardBody, /disabled=\{p\.moving\}/);
  assert.match(cardBody, /\{p\.moving \? t\("tasks\.card\.moving"\) : t\("tasks\.card\.move"\)\}/);
  assert.deepEqual([translate("tasks.card.move"), translate("tasks.card.moving")], ["Move", "Moving…"]);
  assert.doesNotMatch(cardBody, /<Meta>Moving…<\/Meta>/);
  assert.doesNotMatch(screenSrc, /StableLabel|opacity: 0/);

  // The empty Tasks state has one New request button that opens the compose sheet and renders nothing without the Requests context.
  assert.match(screenSrc, /empty=\{<EmptyTasks \/>\}/);
  const emptyMatch = screenSrc.match(/function EmptyTasks[\s\S]*?\n\}\n/);
  assert.ok(emptyMatch, "EmptyTasks exists");
  assert.match(emptyMatch[0], /useRequests\(\)/);
  assert.match(emptyMatch[0], /requests \? <Btn kind="accent"[^\n]*t\("requests\.compose\.title"\)[^\n]*requests\.compose\(\)/);
  assert.equal(translate("requests.compose.title"), "New request");

  // The Blocked sheet does not open the phone keyboard: Reply takes focus on wide only.
  const blockedMatch = screenSrc.match(/label=\{t\("tasks\.reply\.label"\)\}[^\n]*/);
  assert.ok(blockedMatch, "BlockedSheet renders the Reply input");
  assert.match(blockedMatch[0], /autoFocus=\{Platform\.OS === "web" && !compact\}/);

  // A run with no issue uses the same time column as the timeline.
  const briefSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../client/TaskBrief.tsx"), "utf8");
  const singleRun = briefSrc.match(/function SingleRun[\s\S]*?\n\}\n/);
  assert.ok(singleRun, "SingleRun exists in client/TaskBrief.tsx");
  assert.match(singleRun[0], /width: TIME_W/);
  assert.doesNotMatch(singleRun[0], /width: 44/);
});

test("Move sheet work actions: rows follow workControls and manual, and call the card's old handlers", () => {
  const both = { pause: true, resume: false, close: true };
  assert.deepEqual(issueSheetActions(both, false).map((a) => a.label), ["Pause", "Close work", "Take over manually"]);
  assert.deepEqual(issueSheetActions({ pause: false, resume: true, close: true }, true).map((a) => a.label), ["Resume", "Close work", "Hand back to APM"]);
  assert.deepEqual(issueSheetActions({ pause: false, resume: false, close: false }, false).map((a) => a.kind), ["manual"]);

  const src = fs.readFileSync(path.resolve(import.meta.dirname, "../client/TaskBoard.tsx"), "utf8");
  const card = src.match(/function IssueCard[\s\S]*?\n\}\n\n\/\/ The tags under the title/)![0];
  for (const gone of ["Pause #", "Close #", "manualTitle", "onToggleManual", "onCloseWork", "onPause"]) assert.ok(!card.includes(gone), `the card no longer has ${gone}`);
  const sheet = src.match(/<Sheet title=\{picking \? `#\$\{picking\.number\}`[\s\S]*?<\/Sheet>/)?.[0];
  assert.ok(sheet, "the Move sheet is titled #n");
  for (const call of ['workWrite(picking, "Pause")', 'workWrite(picking, "Resume")', 'dispatch({ type: "askClose", target: { repo: picking.repo, issue: picking.number } })',
    'handBack.begin({ repo: picking.repo, number: picking.number, kind: "issue" })', "manualMut.mutate({ repo: picking.repo, number: picking.number, manual: true })"]) {
    assert.ok(sheet.includes(call), `the sheet calls ${call}`);
  }
  assert.equal(card.match(/\.\.\.footerTarget/g)?.length, 2);
  assert.match(card, /footerTarget = touch \? touchBox : \{ height: 24 \}/);
  // Wide: the two footer controls' hitSlops add up to at most the 8px gap.
  assert.equal(card.match(/hitSlop=\{touch \? undefined : 4\}/g)?.length, 2);
  // A pending take-over or hand-back disables both toggle rows.
  assert.ok(sheet.includes('(a.kind === "manual" || a.kind === "hand-back") && togglingManual.includes(keyOf(picking))'));
});

test("already-running Start now dialog: copy, bounded agent readiness polling, early end, and cancellation", async () => {
  assert.match(alreadyRunningDescription(translate, 228, "queued", "r1"), /already queued \(run r1\)\. Wait for its conversation/);
  assert.match(alreadyRunningDescription(translate, 228, "starting", "r1"), /already starting \(run r1\)\. Wait for its conversation/);
  assert.match(alreadyRunningDescription(translate, 228, "running", "r1"), /already running \(run r1\)\. Open its conversation/);
  assert.equal(alreadyRunningDescription(translate, 228, "running", null), "An implementer for #228 is already running. Open its conversation?");

  // 1. Polls through queued -> starting (with a transient error) -> running with agentId.
  let t = 0;
  let calls = 0;
  const states = [
    { run: { state: "queued", backend: null } },
    new Error("transient"),
    { run: { state: "starting", backend: { kind: "paseo", agentId: null } } },
    { run: { state: "running", backend: { kind: "paseo", agentId: "agent-228" } } },
  ];
  const ready = await waitForRunAgent({
    repo: "acme/widgets",
    run: "r1",
    initialState: "queued",
    pollMs: 400,
    timeoutMs: 2_000,
    now: () => t,
    sleep: async (ms) => { t += ms; },
    getRun: async () => {
      const next = states[calls++];
      if (next instanceof Error) throw next;
      return next as { run: Record<string, unknown> };
    },
  });
  assert.deepEqual(ready, { status: "ready", agentId: "agent-228" });
  assert.equal(calls, 4);

  // 2. Ends early without waiting out timeout when run becomes terminal without agentId.
  let endedTime = 0;
  const ended = await waitForRunAgent({
    repo: "acme/widgets",
    run: "r2",
    initialState: "starting",
    pollMs: 400,
    timeoutMs: 10_000,
    now: () => endedTime,
    sleep: async (ms) => { endedTime += ms; },
    getRun: async () => ({ run: { state: "failed", backend: null } }),
  });
  assert.deepEqual(ended, { status: "ended", state: "failed" });
  assert.equal(endedTime, 0);

  // 3. Bounded timeout returns last known state.
  let timeoutTime = 0;
  const timedOut = await waitForRunAgent({
    repo: "acme/widgets",
    run: "r3",
    initialState: "queued",
    pollMs: 400,
    timeoutMs: 1_000,
    now: () => timeoutTime,
    sleep: async (ms) => { timeoutTime += ms; },
    getRun: async () => ({ run: { state: "starting", backend: null } }),
  });
  assert.deepEqual(timedOut, { status: "timeout", state: "starting" });
  assert.equal(timeoutTime, 1_000);

  // 4. Cancellation stops polling cleanly.
  const ctl = new AbortController();
  const aborted = await waitForRunAgent({
    repo: "acme/widgets",
    run: "r4",
    initialState: "queued",
    signal: ctl.signal,
    pollMs: 5_000,
    timeoutMs: 10_000,
    getRun: async () => {
      ctl.abort();
      return { run: { state: "starting", backend: null } };
    },
  });
  assert.deepEqual(aborted, { status: "aborted" });

  // TaskBoard.tsx renders AlreadyRunningDialog for startMut's alreadyRunning response.
  const screenSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../client/TaskBoard.tsx"), "utf8");
  assert.match(screenSrc, /if \(r\.alreadyRunning\)/);
  assert.match(screenSrc, /<AlreadyRunningDialog/);
  const dialogSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../client/AlreadyRunningDialog.tsx"), "utf8");
  assert.match(dialogSrc, /t\("tasks\.alreadyRunning\.title"\)/);
  assert.match(dialogSrc, /t\("tasks\.alreadyRunning\.openAgent"\)/);
  assert.match(dialogSrc, /label=\{t\("tasks\.alreadyRunning\.openRun"\)\}/);
  assert.deepEqual(
    [translate("tasks.alreadyRunning.title"), translate("tasks.alreadyRunning.openAgent"), translate("tasks.alreadyRunning.openRun")],
    ["Implementer already running", "Open agent", "Open run"],
  );
});

test("designSinceOf: the newest apm:design-review marker's time; none once another phase follows or with no marker", () => {
  const c = (body: string, createdAt: string) => ({ body, createdAt });
  const review = c("<!-- apm:design-review -->\n[claude] Design", "2026-12-18T08:00:00Z");
  assert.equal(designSinceOf([review]), "2026-12-18T08:00:00Z");
  assert.equal(designSinceOf([review, c("LGTM. No change requested.", "2026-12-18T09:00:00Z")]), "2026-12-18T08:00:00Z", "a plain comment is no marker");
  assert.equal(designSinceOf([review, c("<!-- apm:design-review -->", "2026-12-18T09:00:00Z")]), "2026-12-18T09:00:00Z");
  assert.equal(designSinceOf([review, c("<!-- apm:awaiting-approval -->", "2026-12-18T09:00:00Z")]), null);
  assert.equal(designSinceOf([]), null);
});

test("designSinceOf: a maintainer comment after the marker means the draft no longer waits for them", () => {
  const review = { body: "<!-- apm:design-review -->", createdAt: "2026-12-18T08:00:00Z", login: "bot" };
  const isMaintainer = (l: string) => l === "alice";
  assert.equal(designSinceOf([review, { body: "ok but change X", createdAt: "2026-12-18T09:00:00Z", login: "alice" }], isMaintainer), null);
  assert.equal(designSinceOf([review, { body: "note", createdAt: "2026-12-18T09:00:00Z", login: "bot" }], isMaintainer), "2026-12-18T08:00:00Z");
  assert.equal(designSinceOf([{ body: "early", createdAt: "2026-12-18T07:00:00Z", login: "alice" }, review], isMaintainer), "2026-12-18T08:00:00Z");
});

test("designMayWait: only an idle, unblocked DesignReview draft can show the design wait", () => {
  const base = { isDraft: true, blocked: false, labels: ["DesignReview"], pr: 7, issues: [3], runs: [], queued: [], binding: null };
  assert.equal(designMayWait(base), true);
  assert.equal(designMayWait({ ...base, isDraft: false }), false, "not a draft");
  assert.equal(designMayWait({ ...base, labels: ["PendingReview"] }), false, "not DesignReview");
  assert.equal(designMayWait({ ...base, blocked: true }), false, "a Blocked draft");
  for (const state of ["running", "starting", "suspended"]) {
    assert.equal(designMayWait({ ...base, runs: [{ state, ref: { pr: 7 } }] }), false, `${state} run on the PR`);
    assert.equal(designMayWait({ ...base, runs: [{ state, ref: { issue: 3 } }] }), false, `${state} run on the issue`);
  }
  assert.equal(designMayWait({ ...base, runs: [{ state: "running", ref: { pr: 8 } }, { state: "published", ref: { pr: 7 } }] }), true, "another PR, or a finished run");
  assert.equal(designMayWait({ ...base, queued: [{ job: { pr: 7 } }] }), false, "a queued job");
  assert.equal(designMayWait({ ...base, queued: [{ issue: 3 }] }), false, "a queued job on the issue");
  assert.equal(designMayWait({ ...base, binding: { turn: { kind: "revise" } } }), false, "a bound turn");
  assert.equal(designMayWait({ ...base, binding: { wait: { on: "main-green" } } }), false, "a bound wait");
  assert.equal(designMayWait({ ...base, binding: { inbox: [{ kind: "revise" }] } }), false, "a queued message");
  assert.equal(designMayWait({ ...base, binding: { inbox: [] } }), true);
});

test("splitTrackers puts epics and standalone split parents in trackers, hides Backlog and Blocked epic items, and fails open without data (#2205 AC-1, AC-2, AC-4)", () => {
  const card = (repo: string, number: number, state: string | null, over: Partial<Pick<Issue, "epic" | "breakdown">> = {}) => ({ repo, number, state, epic: null, breakdown: null, ...over });
  const epicOn = (items: [number, string][]) => ({ parked: false, done: 0, total: items.length, items: items.map(([number, state]) => ({ number, title: `T${number}`, state, breakdown: null })) });
  const issues = [
    card("b/r", 12, "Ready"), card("a/r", 30, "Backlog", { epic: epicOn([[12, "Ready"], [13, "Backlog"], [14, "Blocked"], [15, "Working"]]) }),
    card("a/r", 13, "Backlog"), card("a/r", 14, "Blocked", { breakdown: { done: 0, total: 2 } }), card("a/r", 15, "Working"), card("a/r", 12, "Ready"),
    card("a/r", 20, "Blocked", { breakdown: { done: 1, total: 2 } }), card("a/r", 21, "Ready"), card("a/r", 5, "Backlog", { epic: epicOn([]) }),
    // The same numbers in another repository: its Backlog issue 13 is no item of the epic in a/r, so it stays.
    card("b/r", 13, "Backlog"), card("b/r", 2, "Backlog", { epic: epicOn([[12, "Ready"]]) }),
  ];
  const { trackers, rest } = splitTrackers(issues, ["Blocked"]);
  // Trackers: by repository, then number. The split item 14 is on the epic card, so it has no card of its own. Item 20 is standalone.
  assert.deepEqual(trackers.map((i) => keyOf(i)), ["a/r#5", "a/r#20", "a/r#30", "b/r#2"]);
  // Hidden: a/r 13 (Backlog item) and a/r 14 (Blocked item). Kept: Ready and Working items, and 13 of the other repository.
  assert.deepEqual(rest.map((i) => keyOf(i)), ["b/r#12", "a/r#15", "a/r#12", "a/r#21", "b/r#13"]);
  // The item's own state decides: a Ready item the board just moved to Blocked is hidden at once, and the epic row follows it.
  const moved = splitTrackers([card("a/r", 1, "Backlog", { epic: epicOn([[2, "Ready"]]) }), card("a/r", 2, "Blocked")], ["Blocked"]);
  assert.deepEqual(moved.rest, []);
  assert.equal(moved.trackers[0].epic?.items[0].state, "Blocked");
  // No tracker data: every issue stays where it is.
  const plain = [card("a/r", 1, "Backlog"), card("a/r", 2, "Blocked"), card("a/r", 3, null)];
  assert.deepEqual(splitTrackers(plain, ["Blocked"]), { trackers: [], rest: plain });
  // An epic whose body lists no items hides nothing.
  assert.deepEqual(splitTrackers([card("a/r", 1, "Backlog", { epic: epicOn([]) }), card("a/r", 2, "Backlog")], ["Blocked"]).rest.map((i) => i.number), [2]);
});

test("Tasks IssueCard puts stage and WaitingChip in IssueTags and keeps a single-row footer (#2901)", () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, "../client/TaskBoard.tsx"), "utf8");
  const card = src.match(/function IssueCard[\s\S]*?\n\}\n\n\/\/ The empty Tasks state/)?.[0];
  const tags = src.match(/function IssueTags[\s\S]*?\n\}\n\n\/\/ Blocked card preview/)?.[0];
  assert.ok(card && tags, "IssueCard and IssueTags exist in client/TaskBoard.tsx");

  // Stage chip and WaitingChip live in IssueTags, not in the footer row.
  assert.match(card, /<IssueTags issue=\{issue\} stage=\{stage\} waiting=\{waiting\} \/>/);
  assert.doesNotMatch(card, /\{stage \? <Chip label=\{stage\} \/> : null\}/);
  assert.doesNotMatch(card, /<WaitingChip waiting=\{waiting\} \/>/);
  assert.match(tags, /cardTags\(issue\.chips, stage\)/);
  assert.match(tags, /\{stage \? <Chip label=\{stage\} \/> : null\}/);
  assert.match(tags, /<WaitingChip waiting=\{waiting\} \/>/);

  // WaitingChip is not nested inside an `accessible` wrapper (so its own tooltip and accessibilityLabel stay intact)
  // and remains mounted when no static tags exist (so its exit fade completes).
  const outerAccessible = tags.match(/return \(\s*<View accessible\b/);
  assert.equal(outerAccessible, null, "IssueTags outer container must not mask WaitingChip with accessible");
  // WaitingChip keeps one tree position whatever hasStaticTags is, so it never remounts (no second entry spring, exit fade kept).
  assert.doesNotMatch(tags, /if \(!hasStaticTags\) return/);
  assert.equal((tags.match(/<WaitingChip /g) ?? []).length, 1, "one WaitingChip element in IssueTags");
  assert.match(tags, /\{hasStaticTags \? \(\s*<View accessible[\s\S]*?\) : null\}\s*<WaitingChip waiting=\{waiting\} \/>/);

  // Footer row is non-wrapping and keeps at least space[2] (8 px) between Move and the primary action.
  const footerStart = card.indexOf("onFooterLayout");
  assert.ok(footerStart > 0, "IssueCard tracks footer layout width");
  const footer = card.slice(footerStart);
  assert.match(footer, /flexWrap: "nowrap"/);
  assert.doesNotMatch(footer, /flexWrap: "wrap"/);
  assert.match(footer, /gap: compact \? space\[2\] \+ optical : space\[2\]/);

  // AgentRow placement measures the wider Move label, so it does not change while a move runs.
  assert.match(card, /widerLabel\(t\("tasks\.card\.move"\), t\("tasks\.card\.moving"\)\)/);
  // The number never shrinks; the right group and the Move text shrink when the fixed controls overflow.
  assert.doesNotMatch(footer, /<Meta shrink/);
  assert.match(footer, /flexShrink: 1, minWidth: 0/);
  assert.match(footer, /color: c\.foregroundMuted, flexShrink: 1 \}\}>\{p\.moving/);
});

test("footerFitsAgents keeps a one-row footer at 244 px and 272 px in en and zh-CN (#2901)", () => {
  const inner244 = defaultCardInnerWidth(false, 244);
  const inner272 = defaultCardInnerWidth(false, 272);
  assert.equal(inner244, 214);
  assert.equal(inner272, 242);

  // Without agents: every standard card type fits inside both 244 px and 272 px columns.
  for (const [numberText, moveLabel, primaryLabel] of [
    ["#43", "Move", "Start now"],
    ["#43", "变更状态", "立即开始"],
    ["#44", "Move", "Open agent"],
    ["#44", "变更状态", "打开 Agent"],
    ["#45", "Move", "Review"],
    ["#45", "变更状态", "评审"],
    ["#46", "Move", "Answer"],
    ["#46", "变更状态", "回答"],
    ["#47", "Move", "Resume"],
    ["#47", "变更状态", "恢复"],
    ["#52", "变更状态", "评审设计"],
  ] as const) {
    const est = estimateFooterWidth({
      innerWidth: inner244, numberText, moveLabel, primaryLabel,
      shownAgents: 0, hiddenAgents: 0, touch: false, compact: false,
    });
    assert.ok(est.withoutAgents <= inner244, `${numberText} ${moveLabel} ${primaryLabel} (${est.withoutAgents}px) fits 244 px column (${inner244}px)`);
  }

  // Moving state: the wider label is measured, so placement is the same at rest and during a move.
  assert.equal(widerLabel("Move", "Moving…"), "Moving…");
  assert.equal(widerLabel("变更状态", "正在变更状态…"), "正在变更状态…");
  for (const [moveLabel, numberText, primaryLabel] of [
    ["Moving…", "#2901", "Review"], ["Moving…", "#2901", "Start now"],
  ] as const) {
    const est = estimateFooterWidth({ innerWidth: inner244, numberText, moveLabel, primaryLabel, shownAgents: 0, hiddenAgents: 0, touch: false, compact: false });
    assert.ok(est.withoutAgents <= inner244, `en moving ${primaryLabel} (${est.withoutAgents}px) fits ${inner244}px`);
  }
  // The longest actions during a move are estimated over 214 px (the estimate is conservative): the Move text and the right
  // group shrink (flexShrink 1) and the number keeps its width, so the row stays one row. The overflow stays small.
  for (const [moveLabel, primaryLabel] of [["正在变更状态…", "评审设计"], ["Moving…", "Review design"], ["Moving…", "Open agent"]] as const) {
    const over = estimateFooterWidth({ innerWidth: inner244, numberText: "#2901", moveLabel, primaryLabel, shownAgents: 0, hiddenAgents: 0, touch: false, compact: false }).withoutAgents - inner244;
    assert.ok(over <= 30, `${moveLabel} + ${primaryLabel} overflows the estimate by ${over}px, small enough for the Move text to absorb`);
  }
  // Reviewer scenario: 1 agent + Review in en at 244 px. Rest label fits, moving label does not; the wider label gives one answer.
  const rest = footerFitsAgents({ innerWidth: inner244, numberText: "#2901", moveLabel: "Move", primaryLabel: "Review", shownAgents: 1, hiddenAgents: 0, touch: false, compact: false });
  const moving = footerFitsAgents({ innerWidth: inner244, numberText: "#2901", moveLabel: "Moving…", primaryLabel: "Review", shownAgents: 1, hiddenAgents: 0, touch: false, compact: false });
  assert.notEqual(rest, moving, "the two labels disagree, so the caller must pass the wider one (client/TaskBoard.tsx IssueCard)");

  // Working card with 4 agents (2 shown + "+2") moves AgentRow above the footer at both 244 px and 272 px.
  const widths: number[] = [inner244, inner272];
  for (const [moveLabel, primaryLabel] of [["Move", "Open agent"], ["变更状态", "打开 Agent"]] as const) {
    for (const w of widths) {
      assert.equal(footerFitsAgents({
        innerWidth: w, numberText: "#44", moveLabel, primaryLabel,
        shownAgents: 2, hiddenAgents: 2, touch: false, compact: false,
      }), false, `4 agents must move above footer at innerWidth=${w} (${moveLabel})`);
    }
  }

  // 1 agent on Working fits in the 272 px column, and moves above the footer at 244 px when the row overflows.
  assert.equal(footerFitsAgents({
    innerWidth: inner272, numberText: "#44", moveLabel: "Move", primaryLabel: "Open agent",
    shownAgents: 1, hiddenAgents: 0, touch: false, compact: false,
  }), true);
  assert.equal(footerFitsAgents({
    innerWidth: inner244, numberText: "#44", moveLabel: "变更状态", primaryLabel: "打开 Agent",
    shownAgents: 1, hiddenAgents: 0, touch: false, compact: false,
  }), false);

  // 1 agent with a short action (Review) fits even in a 244 px column.
  assert.equal(footerFitsAgents({
    innerWidth: inner244, numberText: "#45", moveLabel: "Move", primaryLabel: "Review",
    shownAgents: 1, hiddenAgents: 0, touch: false, compact: false,
  }), true);

  // Read-only preview (no Move or primary action) keeps even 4 agents in the footer at 244 px.
  assert.equal(footerFitsAgents({
    innerWidth: inner244, numberText: "#44", moveLabel: null, primaryLabel: null,
    shownAgents: 2, hiddenAgents: 2, touch: false, compact: false,
  }), true);

  // Phone (compact/touch): 1 agent fits in the 306 px inner width; 4 agents move above the footer.
  const phoneInner = defaultCardInnerWidth(true);
  assert.equal(footerFitsAgents({
    innerWidth: phoneInner, numberText: "#44", moveLabel: "变更状态", primaryLabel: "打开 Agent",
    shownAgents: 1, hiddenAgents: 0, touch: true, compact: true,
  }), true);
  assert.equal(footerFitsAgents({
    innerWidth: phoneInner, numberText: "#44", moveLabel: "变更状态", primaryLabel: "打开 Agent",
    shownAgents: 2, hiddenAgents: 2, touch: true, compact: true,
  }), false);
});
