import assert from "node:assert/strict";
import { test } from "node:test";
import { age, approvalConfirmation, bannerLead, enterChoice, errorText, firstLine, formatSummaryCheck, formatSummaryStats, matchesRepo, neededPreview, reviewsWhileVerifying, stageOf } from "../client/format.ts";
import { createI18n, t } from "../client/i18n/index.ts";
import en from "../client/i18n/catalogs/en.ts";
import zhCN from "../client/i18n/catalogs/zh-CN.ts";
import { bodyExcerpt } from "../server/logic.ts";
import { inboxSchema, runsFeedSchema } from "../shared/panel.ts";

test("card age is compact and rounds down", () => {
  const now = Date.parse("2026-12-04T12:00:00Z");
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  assert.equal(age(ago(0), now), "0m");
  assert.equal(age(ago(12), now), "12m");
  assert.equal(age(ago(5 * 60 + 59), now), "5h");
  assert.equal(age(ago(6 * 1440), now), "6d");
  assert.equal(age(ago(15 * 1440), now), "2w");
  assert.equal(age(new Date(now + 60_000).toISOString(), now), "0m"); // clock skew

  // With a translator: English stays byte-identical, zh-CN localizes every unit.
  assert.equal(age(ago(12), now, t), "12m");
  assert.equal(age(ago(5 * 60 + 59), now, t), "5h");
  assert.equal(age(ago(6 * 1440), now, t), "6d");
  assert.equal(age(ago(15 * 1440), now, t), "2w");
  const zh = createI18n([en, zhCN]);
  zh.setLanguage("zh-CN");
  assert.equal(age(ago(0), now, zh.t), "0 分钟");
  assert.equal(age(ago(12), now, zh.t), "12 分钟");
  assert.equal(age(ago(5 * 60 + 59), now, zh.t), "5 小时");
  assert.equal(age(ago(6 * 1440), now, zh.t), "6 天");
  assert.equal(age(ago(15 * 1440), now, zh.t), "2 周");
});

test("bannerLead strips a trailing CJK full stop only when detail follows", () => {
  assert.equal(bannerLead("无法加载 PR。", "GitHub returned 502"), "无法加载 PR");
  assert.equal(bannerLead("无法加载 PR。"), "无法加载 PR。");
  assert.equal(bannerLead("Couldn't load PRs", "GitHub returned 502"), "Couldn't load PRs");
});

test("formatSummaryStats and formatSummaryCheck localize facts without losing unknown states", () => {
  const zh = createI18n([en, zhCN]);
  zh.setLanguage("zh-CN");
  assert.equal(formatSummaryStats({ additions: 10, deletions: 2, changedFiles: 1 }, t), "+10 −2 · 1 file");
  assert.equal(formatSummaryStats({ additions: 10, deletions: 2, changedFiles: 3 }, t), "+10 −2 · 3 files");
  assert.equal(formatSummaryStats({ additions: 10, deletions: 2, changedFiles: 3 }, zh.t), "+10 −2 · 3 个文件");
  assert.equal(formatSummaryCheck({ name: "build", state: "success" }, t), "build: success");
  assert.equal(formatSummaryCheck({ name: "build", state: "success" }, zh.t), "build：通过");
  assert.equal(formatSummaryCheck({ name: "ci/custom", state: "in_progress" }, zh.t), "ci/custom：运行中");
  assert.equal(formatSummaryCheck({ name: "ci/custom", state: "unknown_word" }, zh.t), "ci/custom：unknown_word");
});

test("repo search matches every term in owner/name, case-insensitive", () => {
  assert.ok(matchesRepo("acme/Widgets", ""));
  assert.ok(matchesRepo("acme/Widgets", "widg"));
  assert.ok(matchesRepo("acme/Widgets", "ACME wid"));
  assert.ok(!matchesRepo("acme/Widgets", "acme docs"));
});

test("Enter in the repo picker prefers a real match over typed text", () => {
  assert.equal(enterChoice(["acme/widgets"], "acme/widg", true), "acme/widgets");
  assert.equal(enterChoice([], "acme/other", true), "acme/other");
  assert.equal(enterChoice([], "acme", false), null);
  assert.equal(enterChoice(["acme/a", "acme/b"], "acme/", false), null);
});

test("blocked card preview shows the Needed section as plain text", () => {
  assert.equal(neededPreview("**Reason**\n\nNo token.\n\n**Needed**\n\nPick `A` or B.\nThen reply."), "Pick A or B. Then reply.");
  assert.equal(neededPreview("## Reason\nx\n## Needed\nA decision\n## Notes\nignore me"), "A decision");
  assert.equal(neededPreview("Just *one* paragraph"), "Just one paragraph");
  assert.equal(neededPreview("**Needed**\n"), "Needed");
});

test("first line of an issue body, as plain text", () => {
  assert.equal(firstLine("\n## Goal\nRest"), "Goal");
  assert.equal(firstLine("---\n**Make** the `board` fast\n"), "Make the board fast");
  assert.equal(firstLine(""), "");
});

test("card first line, from the server's cleaned excerpt, skips images and HTML", () => {
  assert.equal(firstLine(bodyExcerpt("![](https://x/y.png)\n<details><summary>Why</summary>\nBecause</details>")!), "Why");
  assert.equal(firstLine(bodyExcerpt('<img src="a.png">\n\n## Goal\nShip it')!), "Goal");
});

test("error text drops the RPC transport wrapper", () => {
  assert.equal(errorText("Request failed: gh: Unprocessable Entity (HTTP 422) requestType=plugin.rpc.invoke.request code=handler_error"), "Unprocessable Entity (HTTP 422)");
  assert.equal(errorText("Request failed: You can't approve your own pull request. (requestType=plugin.rpc.invoke.request code=handler_error)"), "You can't approve your own pull request.");
  assert.equal(errorText("gh is not signed in"), "gh is not signed in");
  assert.equal(errorText("Plain reason"), "Plain reason");
});

test("stageOf: a blocked PR waits on the maintainer; an approved PR has no stage (the engine merges it)", () => {
  const pr = { column: "working", draft: false, state: "Blocked", blocked: true } as const;
  assert.equal(stageOf(pr, t), "Waiting on maintainer");
  assert.equal(stageOf({ ...pr, state: "Working", blocked: false }, t), "Coding");
  assert.equal(stageOf({ ...pr, column: "merge", state: "PendingReview", blocked: false }, t), null);
  assert.equal(stageOf({ ...pr, column: "review", blocked: false, state: "PendingReview" }, t), "Code review");
});

test("approvalConfirmation: missing verifier verdict warns on regular and self-approval", () => {
  const sha = "3f9c1e2abcdef1234567890";
  const regular = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "none", headSha: sha }, sha, t);
  assert.deepEqual(regular, {
    warning: true,
    notice: "No verifier verdict for this commit",
    sha7: "3f9c1e2",
    comment: null,
    confirmKind: "warning",
    confirmLabel: "Approve anyway",
    confirmA11y: "Approve anyway: PR #135 at commit 3f9c1e2 (no verifier verdict)",
    actionKind: "approve",
  });

  const own = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: "none", headSha: sha }, sha, t);
  assert.deepEqual(own, {
    warning: true,
    notice: "No verifier verdict for this commit",
    sha7: "3f9c1e2",
    comment: "/approve",
    confirmKind: "warning",
    confirmLabel: "Approve anyway",
    confirmA11y: "Approve anyway: comment /approve on your PR #135 at commit 3f9c1e2 (no verifier verdict)",
    actionKind: "own",
  });

  // Summary loaded a newer head commit than the PR card's passing verdict: treat as no verdict.
  const newerSha = "bbb2222abcdef1234567890";
  const stalePass = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "pass", headSha: sha }, newerSha, t);
  assert.equal(stalePass.warning, true);
  assert.equal(stalePass.sha7, "bbb2222");
  assert.equal(stalePass.confirmKind, "warning");
  assert.equal(stalePass.confirmLabel, "Approve anyway");
});

test("approvalConfirmation: passing verdict, verdicts disabled, and draft design Accept keep accent confirmation", () => {
  const sha = "3f9c1e2abcdef1234567890";
  const passed = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "pass", headSha: sha }, sha, t);
  assert.deepEqual(passed, {
    warning: false,
    notice: null,
    sha7: "3f9c1e2",
    comment: null,
    confirmKind: "accent",
    confirmLabel: "Approve 3f9c1e2",
    confirmA11y: "Approve PR #135 at commit 3f9c1e2",
    actionKind: "approve",
  });

  const passedOwn = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: "pass", headSha: sha }, sha, t);
  assert.deepEqual(passedOwn, {
    warning: false,
    notice: null,
    sha7: "3f9c1e2",
    comment: "/approve",
    confirmKind: "accent",
    confirmLabel: "Comment /approve",
    confirmA11y: "Comment /approve on your PR #135 at commit 3f9c1e2",
    actionKind: "own",
  });

  const verdictsOff = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: null, headSha: sha }, sha, t);
  assert.equal(verdictsOff.warning, false);
  assert.equal(verdictsOff.confirmKind, "accent");
  assert.equal(verdictsOff.confirmLabel, "Approve 3f9c1e2");

  const verdictsOffOwn = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: null, headSha: sha }, sha, t);
  assert.equal(verdictsOffOwn.warning, false);
  assert.equal(verdictsOffOwn.confirmKind, "accent");
  assert.equal(verdictsOffOwn.confirmLabel, "Comment /approve");
  assert.equal(verdictsOffOwn.actionKind, "own");

  const draftDesign = approvalConfirmation({ number: 135, draft: true, mine: false, selfApprove: null, verdict: "none", headSha: sha }, sha, t);
  assert.deepEqual(draftDesign, {
    warning: false,
    notice: null,
    sha7: "3f9c1e2",
    comment: null,
    confirmKind: "accent",
    confirmLabel: "Accept 3f9c1e2",
    confirmA11y: "Accept design PR #135 at commit 3f9c1e2",
    actionKind: "accept",
  });
});

test("Reviews places routine verification in Working and keeps completed verdicts and manual reviews in place", () => {
  const pr = (number: number) => ({ repo: "O/R", number, column: "review" as const, draft: false, verdict: "none" as const, manual: false, managed: true });
  const pending = { pr: 1, issue: null, title: null, since: null };
  const inbox = inboxSchema.parse({ repo: "o/r", decisions: [], permissions: [], noVerdict: [pending, { ...pending, pr: 4 }, { ...pending, pr: 5 }], error: null });
  const { runs, queued } = runsFeedSchema.parse({
    repo: "o/r", error: null,
    runs: [{ run: "v1", role: "verifier", ref: { pr: 3 }, state: "running", attempt: 1, provider: "codex", model: null, startedBy: { kind: "engine" }, times: {}, note: null, agentId: null, result: null, delivery: null, routed: null }],
    queued: [{ role: "verifier", pr: 2, reasons: [], attempt: 1, at: null }],
  });
  const passed = { ...pr(4), verdict: "pass" as const };
  const manual = { ...pr(5), manual: true };
  const noVerdictsRepo = { ...pr(6), verdict: null };
  const prs = [pr(1), pr(2), pr(3), passed, manual, noVerdictsRepo];
  const reconciled = reviewsWhileVerifying(prs, new Map([["o/r", { inbox, runs, queued }]]));
  assert.deepEqual(reconciled.map((p) => [p.number, p.column]), [[1, "working"], [2, "working"], [3, "working"], [4, "review"], [5, "review"], [6, "working"]]);
  // #2729: with engine data, a missing verdict (null) is no pass, so PR 6 waits on the verifier until a head-matched hold lists it.
});

test("AC-6 regression: a merge-column PR with only an awaiting-approval hold for its head stays in the merge column", () => {
  const inbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: { snapshotAt: null, prs: [], merged: [], holds: [{ pr: 7, head: "aaa", approvedHead: null, stage: "awaiting-approval", why: "w", needsYou: false }] },
  });
  const engines = new Map([["o/r", { inbox, runs: [], queued: [] }]]);
  const prs = [{ repo: "o/r", number: 7, column: "merge" as const, draft: false, verdict: "pass" as const, manual: false, headSha: "aaa", checks: "pass" as const, state: "PendingReview" }];
  const reconciled = reviewsWhileVerifying(prs, engines);
  assert.equal(reconciled[0].column, "merge");
});
