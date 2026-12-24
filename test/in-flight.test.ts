// For you › In flight as the client shows it (client/in-flight.ts): pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { inFlightFacts, inFlightShown } from "../client/in-flight.ts";
import { needsPrKeys } from "../client/needs-you.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import type { InFlightRow } from "../shared/panel.ts";

const NOW = Date.parse("2026-12-24T10:00:00Z");
const REPO = "acme/widgets";
const row = (pr: number, stage: InFlightRow["stage"], merge: InFlightRow["merge"] = null): InFlightRow =>
  ({ pr, title: `Change ${pr}`, stage, reason: "", position: 0, merge, issues: [], updatedAt: null });
const merge = (over: Partial<NonNullable<InFlightRow["merge"]>> = {}) => ({ why: null, until: null, step: null, attempts: null, position: null, paused: null, ...over });
const prs = (rows: ReturnType<typeof inFlightShown>) => rows.map((x) => x.row.pr);

test("AC-4: In flight keeps the server order, and a PR in Needs you is never an In flight row", () => {
  const H = "a".repeat(40);
  const forYou = classifyForYou({
    prs: [
      { pr: 1, headSha: H, states: ["Working"], managed: true, checks: "pending", verdict: "none" },
      { pr: 2, headSha: H, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass" },
      { pr: 3, headSha: H, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", approved: true },
      { pr: 4, headSha: H, states: ["PendingReview"], managed: true, checks: "fail", verdict: "none" },
    ],
    mergeQueue: { prs: [{ pr: 3, head: H, stage: "next", position: 1, why: "ready", needsYou: false }], holds: [], merged: [] },
  } as unknown as Parameters<typeof classifyForYou>[0]);
  const sources = [{ repo: REPO, needsYou: forYou.needsYou, inFlight: forYou.inFlight }];
  const shown = inFlightShown(sources, needsPrKeys(sources), []);
  assert.deepEqual(prs(shown), forYou.inFlight.map((r) => r.pr), "the rows are the server's, in its order");
  assert.equal(prs(shown)[0], 3, "the queued PR leads: it is closest to merge");
  const needs = needsPrKeys(sources);
  assert.ok(needs.size > 0, "PR 2 waits on the maintainer");
  for (const x of shown) assert.ok(!needs.has(`${REPO}#${x.row.pr}`), `PR ${x.row.pr} shows in one group only`);
});

test("inFlightShown: a row that Needs you also shows is left out (no PR in two places)", () => {
  const sources = [{ repo: REPO, inFlight: [row(1, "merging"), row(2, "coding")] }];
  assert.deepEqual(prs(inFlightShown(sources, new Set([`${REPO}#2`]), [])), [1]);
});

test("inFlightShown: a PR the user just approved shows as Approved at its stage's place until a push places it", () => {
  const sources = [{ repo: REPO, inFlight: [row(1, "merging"), row(2, "next"), row(5, "coding")] }];
  const acted = [{ repo: REPO, number: 9, title: "Fix it", optimistic: "approve" as const }];
  const shown = inFlightShown(sources, new Set(), acted);
  assert.deepEqual(prs(shown), [1, 2, 9, 5], "after the queue, before the agent work");
  assert.equal(shown[2].row.stage, "approved");
  assert.equal(shown[2].row.title, "Fix it");
  // A push that placed the PR wins: the PR shows once, at the server's place.
  const placed = inFlightShown([{ repo: REPO, inFlight: [row(9, "next"), row(5, "coding")] }], new Set(), acted);
  assert.deepEqual(prs(placed), [9, 5]);
  assert.equal(placed[0].row.stage, "next");
  // A revise request goes back to its agent; a PR without an act, or one Needs you still shows, adds nothing.
  assert.equal(inFlightShown(sources, new Set(), [{ ...acted[0], optimistic: "revise" as const }]).find((x) => x.row.pr === 9)?.row.stage, "changes-requested");
  assert.deepEqual(prs(inFlightShown(sources, new Set(), [{ repo: REPO, number: 9, title: "Fix it" }])), [1, 2, 5]);
  assert.deepEqual(prs(inFlightShown(sources, new Set([`${REPO}#9`]), acted)), [1, 2, 5]);
});

test("inFlightShown: no rows before the first push, even for a just-acted PR; the repository match is case-blind", () => {
  const acted = [{ repo: REPO, number: 9, title: "Fix it", optimistic: "approve" as const }];
  assert.deepEqual(inFlightShown([{ repo: REPO, inFlight: null }], new Set(), acted), []);
  assert.deepEqual(prs(inFlightShown([{ repo: REPO, inFlight: [] }], new Set(), [{ ...acted[0], repo: "ACME/Widgets" }])), [9], "the repository name is case-blind");
});

test("AC-5: a merge-queue row shows its step, retry, reason, attempts and the queue's pause once each", () => {
  assert.deepEqual(inFlightFacts("coding", null, NOW), []);
  assert.deepEqual(inFlightFacts("next", merge({ position: 2 }), NOW), [], "the chip and the position say it");
  assert.deepEqual(inFlightFacts("syncing", merge({ step: { n: 1, of: 3, doing: "syncing with main" } }), NOW), ["1/3 syncing with main"]);
  const until = new Date(NOW + 4 * 60_000 - 1000).toISOString();
  assert.deepEqual(inFlightFacts("backing-off", merge({ until, why: "base branch moved", attempts: 2 }), NOW), ["retry in 4 m", "base branch moved", "attempt 2 of 5"]);
  assert.deepEqual(inFlightFacts("held", merge({ why: "a runtime hold" }), NOW), ["a runtime hold"]);
  assert.deepEqual(inFlightFacts("held", merge({ why: "main is red", paused: "main is red" }), NOW), ["main is red"], "a held reason that is the pause shows once");
  assert.deepEqual(inFlightFacts("next", merge({ paused: "main is red" }), NOW), ["paused: main is red"]);
  assert.deepEqual(inFlightFacts("merging", merge({ why: "merging now" }), NOW), [], "only a hold or a back-off shows its reason");
});
