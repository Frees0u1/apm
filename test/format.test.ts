import assert from "node:assert/strict";
import { test } from "node:test";
import { age, approvalConfirmation, enterChoice, errorText, firstLine, matchesRepo, neededPreview, reviewBadge, reviewSections, stageOf } from "../client/format.ts";
import { bodyExcerpt } from "../server/logic.ts";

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

test("Reviews badge counts actionable PRs to review and deduplicates cards", () => {
  const prs = [1, 2].map((number) => ({ repo: "o/r", number, column: "review" as const, draft: false, mine: false, selfApprove: null }));
  assert.equal(reviewBadge([], []), 0);
  assert.equal(reviewBadge(prs, []), 2);
  // A card for a listed PR adds nothing (repository compared without case).
  assert.equal(reviewBadge(prs, [{ repo: "O/R", pr: 2 }]), 2);
  // A card with no PR (a decision, a permission) and a card for a PR not listed each add one; a listed one (here PR 1) adds none.
  assert.equal(reviewBadge(prs, [{ repo: "o/r", pr: 9 }, { repo: "o/r" }, { repo: "o/r", pr: 1 }]), 4);
  // The same PR number in another repository is a different PR.
  assert.equal(reviewBadge(prs, [{ repo: "o/other", pr: 1 }]), 3);
});

test("passed PRs stay in To review, and only actionable reviews count in the badge", () => {
  const passed = { repo: "o/r", number: 1, column: "review" as const, draft: false, mine: false, selfApprove: null, verdict: "pass" as const };
  const own = { ...passed, number: 2, mine: true };
  assert.deepEqual(reviewSections([passed, own])[0].items, [passed, own]);
  assert.equal(reviewBadge([passed, own], []), 1);
  assert.equal(reviewBadge([own], []), 0);
  assert.equal(reviewBadge([{ ...own, selfApprove: "/approve" }], []), 1);
});

test("Reviews sections: To review first, revise before working, empty sections left out", () => {
  const pr = (id: number, column: "review" | "revise" | "working" | "merge") => ({ id, column });
  const all = [pr(1, "merge"), pr(2, "working"), pr(3, "review"), pr(4, "revise"), pr(5, "review")];
  const sections = reviewSections(all);
  assert.deepEqual(sections.map((s) => s.title), ["To review", "Agents revising", "Merging"]);
  assert.deepEqual(sections[0].items.map((p) => p.id), [3, 5]);
  assert.deepEqual(sections[1].items.map((p) => p.id), [4, 2]);
  assert.deepEqual(sections[2].items.map((p) => p.id), [1]);
  assert.deepEqual(reviewSections([pr(1, "working")]).map((s) => s.key), ["revising"]);
  assert.deepEqual(reviewSections([]), []);
});
