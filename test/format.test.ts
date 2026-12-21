import assert from "node:assert/strict";
import { test } from "node:test";
import { age, approvalConfirmation, approvalTransitionStatus, enterChoice, errorText, firstLine, forYouClear, isMergeQueued, matchesRepo, neededPreview, reviewBadge, reviewSections, reviewsWhileVerifying, stageOf } from "../client/format.ts";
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
  assert.equal(stageOf(pr), "Waiting on maintainer");
  assert.equal(stageOf({ ...pr, state: "Working", blocked: false }), "Coding");
  assert.equal(stageOf({ ...pr, column: "merge", state: "PendingReview", blocked: false }), null);
  assert.equal(stageOf({ ...pr, column: "review", blocked: false, state: "PendingReview" }), "Code review");
});

test("approvalConfirmation: missing verifier verdict warns on regular and self-approval", () => {
  const sha = "3f9c1e2abcdef1234567890";
  const regular = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "none", headSha: sha }, sha);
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

  const own = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: "none", headSha: sha }, sha);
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
  const stalePass = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "pass", headSha: sha }, newerSha);
  assert.equal(stalePass.warning, true);
  assert.equal(stalePass.sha7, "bbb2222");
  assert.equal(stalePass.confirmKind, "warning");
  assert.equal(stalePass.confirmLabel, "Approve anyway");
});

test("approvalConfirmation: passing verdict, verdicts disabled, and draft design Accept keep accent confirmation", () => {
  const sha = "3f9c1e2abcdef1234567890";
  const passed = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: "pass", headSha: sha }, sha);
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

  const passedOwn = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: "pass", headSha: sha }, sha);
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

  const verdictsOff = approvalConfirmation({ number: 135, draft: false, mine: false, selfApprove: null, verdict: null, headSha: sha }, sha);
  assert.equal(verdictsOff.warning, false);
  assert.equal(verdictsOff.confirmKind, "accent");
  assert.equal(verdictsOff.confirmLabel, "Approve 3f9c1e2");

  const verdictsOffOwn = approvalConfirmation({ number: 135, draft: false, mine: true, selfApprove: "/approve", verdict: null, headSha: sha }, sha);
  assert.equal(verdictsOffOwn.warning, false);
  assert.equal(verdictsOffOwn.confirmKind, "accent");
  assert.equal(verdictsOffOwn.confirmLabel, "Comment /approve");
  assert.equal(verdictsOffOwn.actionKind, "own");

  const draftDesign = approvalConfirmation({ number: 135, draft: true, mine: false, selfApprove: null, verdict: "none", headSha: sha }, sha);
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

test("Reviews keeps passed and failed PR rows while the badge counts independent intervention cards", () => {
  const passed = { repo: "o/r", number: 1, column: "review" as const, draft: false, verdict: "pass" as const, mine: false };
  const failed = { ...passed, number: 2, column: "revise" as const, verdict: "fail" as const };
  const inbox = inboxSchema.parse({ repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null });
  assert.deepEqual(reviewSections([passed, failed]).map((s) => s.items), [[passed], [failed]]);
  assert.equal(reviewBadge([inbox, null]), 0);
  const decisions = [1, 2].map((pr) => ({ id: `d-${pr}`, kind: "ask", question: "q", ref: { pr }, facts: null, options: [], run: null, at: "2026-12-12T00:00:00Z", maintainerOnly: false, recommendation: null }));
  assert.equal(reviewBadge([inboxSchema.parse({ ...inbox, decisions })]), 2);
});

test("Reviews places routine verification in Working and keeps completed verdicts and manual reviews in place", () => {
  const pr = (number: number) => ({ repo: "O/R", number, column: "review" as const, draft: false, verdict: "none" as const, manual: false });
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
  const sections = reviewSections(reviewsWhileVerifying(prs, new Map([["o/r", { inbox, runs, queued }]])));
  assert.deepEqual(sections.map((s) => [s.title, s.items.map((p) => p.number)]), [["To review", [4, 5, 6]], ["Agents revising", [1, 2, 3]]]);
});

test("For you sections: To review first, transitional approval next, revise before working, empty sections left out", () => {
  const pr = (id: number, column: "review" | "revise" | "working" | "merge") => ({ id, column, repo: "o/r", number: id });
  const all = [pr(1, "merge"), pr(2, "working"), pr(3, "review"), pr(4, "revise"), pr(5, "review")];
  const sections = reviewSections(all);
  assert.deepEqual(sections.map((s) => s.title), ["To review", "Approved · Waiting for engine", "Agents revising"]);
  assert.deepEqual(sections[0].items.map((p) => p.id), [3, 5]);
  assert.deepEqual(sections[1].items.map((p) => p.id), [1]);
  assert.deepEqual(sections[2].items.map((p) => p.id), [4, 2]);
  assert.deepEqual(reviewSections([pr(1, "merge")]).map((s) => s.key), ["approving"], "a merge-column PR sits in the transitional section");
  assert.deepEqual(reviewSections([pr(1, "working")]).map((s) => s.key), ["revising"]);
  assert.deepEqual(reviewSections([]), []);
});

test("AC-6 regression: a merge-column PR with only an awaiting-approval hold for its head stays in For you", () => {
  const inbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: { snapshotAt: null, prs: [], merged: [], holds: [{ pr: 7, head: "aaa", approvedHead: null, stage: "awaiting-approval", why: "w", needsYou: false }] },
  });
  const engines = new Map([["o/r", { inbox, runs: [], queued: [] }]]);
  const prs = [{ repo: "o/r", number: 7, column: "merge" as const, draft: false, verdict: "pass" as const, manual: false, headSha: "aaa", checks: "pass" as const, state: "PendingReview" }];
  const reconciled = reviewsWhileVerifying(prs, engines);
  assert.equal(reconciled[0].column, "merge");
  const sections = reviewSections(reconciled, engines);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].key, "approving");
  assert.deepEqual(sections[0].items.map((p) => p.number), [7]);
});

test("Transitional section hides a merge-column PR the engine already queues, and labels who merges next", () => {
  const queued = new Map([["o/r", { inbox: { mergeQueue: { prs: [{ pr: 1, head: "aaa", stage: "next" }] } } }]]);
  assert.equal(isMergeQueued({ repo: "o/r", number: 1, headSha: "aaa" }, queued), true);
  assert.equal(isMergeQueued({ repo: "o/r", number: 1, headSha: "bbb" }, queued), false);
  assert.deepEqual(reviewSections([{ column: "merge", repo: "o/r", number: 1, headSha: "aaa" }], queued), [], "a queued merge shows only in the Merge queue panel");
  assert.equal(approvalTransitionStatus({ manual: false, state: "PendingReview", issues: [], verdict: "pass" }, true), "Approving…");
  assert.equal(approvalTransitionStatus({ manual: false, state: "PendingReview", issues: [], verdict: "pass" }, false), "Approved · Waiting for engine");
  assert.equal(approvalTransitionStatus({ manual: true }, false), "Approved · You merge on GitHub");
  assert.equal(approvalTransitionStatus({ manual: false, verdict: null }, false), "Approved · Maintainer merges on GitHub");
});

test("A hold-stage entry in prs is not a queued row, and a merged PR leaves the transitional section", () => {
  // An old record can store a hold (awaiting-approval, refused, ...) inside prs; the panel shows no queued row for it.
  const holdInPrs = new Map([["o/r", { inbox: { mergeQueue: { prs: [{ pr: 1, head: "aaa", stage: "awaiting-approval" }] } } }]]);
  assert.equal(isMergeQueued({ repo: "o/r", number: 1, headSha: "aaa" }, holdInPrs), false);
  assert.deepEqual(reviewSections([{ column: "merge", repo: "o/r", number: 1, headSha: "aaa" }], holdInPrs).map((s) => s.key), ["approving"]);
  // A same-tick merge lists the PR under merged while the open-PR list lags: no duplicate row.
  const merged = new Map([["o/r", { inbox: { mergeQueue: { prs: [], merged: [{ pr: 1, sha: "aaa", at: 1 }] } } }]]);
  assert.equal(isMergeQueued({ repo: "o/r", number: 1, headSha: "aaa" }, merged), true);
  assert.equal(isMergeQueued({ repo: "o/r", number: 1, headSha: "bbb" }, merged), false, "a merged sha for another head hides nothing");
  assert.deepEqual(reviewSections([{ column: "merge", repo: "o/r", number: 1, headSha: "aaa" }], merged), [], "a merged PR shows only under Recently merged");
});

test("The panel's own queue read decides the handoff once it answers", () => {
  const inboxQueued = new Map([["o/r", { inbox: { mergeQueue: { prs: [{ pr: 1, head: "aaa", stage: "next" }] } } }]]);
  const row = { column: "merge" as const, repo: "o/r", number: 1, headSha: "aaa" };
  // The panel has not answered yet: the inbox snapshot hides the transitional row.
  assert.deepEqual(reviewSections([row], inboxQueued, new Map()), [], "inbox fallback hides a queued merge");
  // The panel answered and already lists the head: one row, in the panel only.
  assert.deepEqual(reviewSections([row], inboxQueued, new Map([["o/r", { prs: [{ pr: 1, head: "aaa", stage: "next" }], merged: [] }]])), [], "panel data hides a queued merge");
  // The panel answered but its record predates the queue entry: the transitional row stays until the next poll.
  assert.deepEqual(reviewSections([row], inboxQueued, new Map([["o/r", { prs: [], merged: [] }]])).map((s) => s.key), ["approving"], "no duplicate and no gap while the panel catches up");
});

test("forYouClear shows All clear only when both reads succeed and nothing waits", () => {
  const base = { inboxLoaded: true, inboxError: false, inboxCount: 0, prsLoaded: true, prsError: false, reviewCount: 0 };
  // Empty state: no inbox cards, no To review PRs.
  assert.equal(forYouClear(base), true);
  // Review-only: a PR waits in To review.
  assert.equal(forYouClear({ ...base, reviewCount: 1 }), false);
  // Inbox-only: a Needs you card waits.
  assert.equal(forYouClear({ ...base, inboxCount: 1 }), false);
  // Revising-only or merge-queue-only: reviewCount is 0 when only revising/merge sections have rows.
  const revisingOnly = reviewSections([{ column: "revise", repo: "o/r", number: 2, headSha: "bbb" }]);
  const revisingReviewCount = revisingOnly.find((s) => s.key === "waits")?.items.length ?? 0;
  assert.equal(forYouClear({ ...base, reviewCount: revisingReviewCount }), true);
  // Loading states suppress All clear.
  assert.equal(forYouClear({ ...base, inboxLoaded: false }), false);
  assert.equal(forYouClear({ ...base, prsLoaded: false }), false);
  // Error states suppress All clear.
  assert.equal(forYouClear({ ...base, inboxError: true }), false);
  assert.equal(forYouClear({ ...base, prsError: true }), false);
});
