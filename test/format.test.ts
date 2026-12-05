import assert from "node:assert/strict";
import { test } from "node:test";
import { age, enterChoice, errorText, firstLine, matchesRepo, neededPreview, stageOf } from "../client/format.ts";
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

test("stageOf: a blocked PR waits on the maintainer, an approved PR behind another landing is queued", () => {
  const pr = { column: "working", draft: false, state: "Blocked", blocked: true, queued: null } as const;
  assert.equal(stageOf(pr), "Waiting on maintainer");
  assert.equal(stageOf({ ...pr, state: "Working", blocked: false }), "Coding");
  assert.equal(stageOf({ ...pr, column: "merge", state: "PendingReview", blocked: false }), null);
  assert.equal(stageOf({ ...pr, column: "merge", blocked: false, queued: "PR #7 is landing" }), "Queued: PR #7 is landing");
  assert.equal(stageOf({ ...pr, column: "review", blocked: false, state: "PendingReview" }), "Code review");
});
