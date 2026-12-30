import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  classifyForYou,
  FOR_YOU_CATEGORIES,
  IN_FLIGHT_STAGES,
  queueCompare,
  type ForYouFollowUpItem,
  type ForYouPrInput,
} from "../shared/for-you.mjs";
import {
  forYouSchema,
  type Ask,
  type Decision,
  type MergeEntry,
} from "../shared/panel.ts";
import { placePrReview } from "../shared/review-placement.mjs";

const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const OLD = "0000000000000000000000000000000000000000";

function makeDecision(overrides: Partial<Decision> & { id: string; kind: string }): Decision {
  return {
    title: null,
    question: `Question for ${overrides.id}`,
    facts: null,
    options: [
      { id: "A", label: "Continue", effect: "continues" },
      { id: "B", label: "Hold", effect: "holds" },
    ],
    ref: null,
    run: null,
    at: "2026-12-24T00:00:00.000Z",
    maintainerOnly: true,
    recommendation: null,
    ...overrides,
  };
}

function makeAsk(overrides: Partial<Ask> & { run: string; request: string }): Ask {
  return {
    role: "implementer",
    provider: "claude",
    model: "opus",
    ref: null,
    agentId: null,
    subject: "npm test",
    rule: null,
    pattern: null,
    at: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

function makeMergeEntry(overrides: Partial<MergeEntry> & { pr: number; stage: MergeEntry["stage"] }): MergeEntry {
  return {
    head: H1,
    approvedHead: H1,
    why: overrides.stage,
    needsYou: false,
    ...overrides,
  };
}

test("AC-1: shared/for-you.mjs has zero Node imports and handles empty input", () => {
  const src = readFileSync(new URL("../shared/for-you.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from\s+["']node:/);
  assert.doesNotMatch(src, /require\s*\(/);

  const empty = classifyForYou({});
  assert.deepEqual(empty, {
    needsYou: {
      items: [],
      handled: [],
      counts: { question: 0, approval: 0, run: 0, pr: 0, followUp: 0 },
      total: 0,
    },
    inFlight: [],
    inFlightIssues: [],
    recentlyMerged: [],
  });
  assert.deepEqual(forYouSchema.parse(empty), empty);
});

test("Live issue work follows coding priority and stops at an open PR", () => {
  const run = (issue: number, role = "planner", state = "running") => ({
    ref: { issue, pr: null }, role, state, title: "Work", agentId: "a",
  });
  const runs = [run(1), run(4), run(4, "implementer"), run(2, "implementer"), run(3), run(5, "reviewer"), run(6, "planner", "done")];
  const result = classifyForYou({ runs, prs: [{ pr: 8, title: "Fix", issues: [3], headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" }] });
  assert.deepEqual(result.inFlightIssues.map(r => [r.issue, r.stage]), [[2, "coding"], [4, "coding"], [1, "planning"]]);
});

test("AC-2 & AC-3: Needs you categories, order (question, approval, run, pr), newest-first sorting, keys, counts, total, and Zod validation", () => {
  const decisions: Decision[] = [
    makeDecision({ id: "d-ask-old", kind: "ask", at: "2026-12-24T01:00:00.000Z", ref: { issue: 10, pr: 110 } }),
    makeDecision({ id: "d-stalled", kind: "stalled", at: "2026-12-24T01:01:00.000Z" }),
    makeDecision({ id: "d-quota", kind: "quota", at: "2026-12-24T01:02:00.000Z" }),
    makeDecision({ id: "d-quota-handoff", kind: "quota-handoff", at: "2026-12-24T01:03:00.000Z" }),
    makeDecision({ id: "d-impl-handoff", kind: "implementer-handoff", at: "2026-12-24T01:04:00.000Z" }),
    makeDecision({ id: "d-host-fault", kind: "host-fault", at: "2026-12-24T01:05:00.000Z" }),
    makeDecision({ id: "d-rule-gap", kind: "rule-gap", at: "2026-12-24T01:06:00.000Z" }),
    makeDecision({ id: "d-unknown", kind: "some-future-kind", at: "2026-12-24T01:07:00.000Z" }),
  ];

  const permissions: Ask[] = [
    makeAsk({ run: "r1", request: "q1", kind: "question", at: "2026-12-24T01:10:00.000Z" }),
    makeAsk({
      run: "r2",
      request: "q2",
      at: "2026-12-24T01:05:00.000Z",
      question: { questions: [{ question: "Which option?", options: [], multiSelect: false, allowFreeText: true }] },
    }),
    makeAsk({ run: "r3", request: "p1", kind: "permission", at: "2026-12-24T01:01:00.000Z" }),
    makeAsk({ run: "r4", request: "p2", held: "intake-file", at: "2026-12-24T01:09:00.000Z" }),
  ];

  const prs: ForYouPrInput[] = [
    {
      pr: 201,
      title: "Ready PR",
      headSha: H1,
      states: ["PendingReview"],
      checks: "pass",
      verdict: "pass",
      issues: [101],
      updatedAt: "2026-12-24T00:10:00.000Z",
    },
    {
      pr: 202,
      title: "Held PR needing maintainer",
      headSha: H1,
      states: ["PendingReview"],
      checks: "pass",
      verdict: "pass",
      approved: true,
      issues: [102],
      updatedAt: "2026-12-24T00:11:00.000Z",
    },
    {
      pr: 203,
      title: "Outside APM PR with red CI and needsYou hold",
      headSha: H1,
      states: ["PendingReview"],
      checks: "fail",
      verdict: "pass",
      issues: [],
      updatedAt: "2026-12-24T00:12:00.000Z",
    },
    {
      pr: 204,
      title: "Managed PR with active rework and needsYou hold -> In flight (CLI rule)",
      headSha: H1,
      states: ["PendingReview"],
      checks: "fail",
      verdict: "pass",
      issues: [104],
      updatedAt: "2026-12-24T00:13:00.000Z",
    },
  ];

  const mergeQueue = {
    paused: null,
    prs: [],
    holds: [
      makeMergeEntry({ pr: 202, stage: "refused", why: "branch protection", needsYou: true }),
      makeMergeEntry({ pr: 203, stage: "refused", why: "outside APM checks failed", needsYou: true, outside: true }),
      makeMergeEntry({ pr: 204, stage: "refused", why: "CI failed", needsYou: true, outside: false }),
      makeMergeEntry({ pr: 299, title: "Orphan hold PR", stage: "refused", why: "manual release needed", needsYou: true }),
    ],
  };

  const result = classifyForYou({
    prs,
    decisions,
    permissions,
    mergeQueue,
    runs: [{ role: "implementer", state: "running", ref: { pr: 204, issue: 104 } }],
  });

  // Validate full output with Zod schema (AC-2).
  assert.doesNotThrow(() => forYouSchema.parse(result));

  // Category counts and total.
  assert.deepEqual(FOR_YOU_CATEGORIES, ["question", "approval", "run", "pr", "followUp"]);
  assert.deepEqual(result.needsYou.counts, {
    question: 3, // d-ask-old, r1:q1, r2:q2
    approval: 2, // r3:p1, r4:p2
    run: 7, // 6 known run kinds + 1 unknown kind
    pr: 4, // 201 (ready), 202 (needsYou hold), 203 (outside-APM hold), 299 (orphan hold)
    followUp: 0,
  });
  assert.equal(result.needsYou.total, 16);
  assert.equal(result.needsYou.items.length, 16);

  // Category order: question, approval, run, pr.
  const categories = result.needsYou.items.map((i) => i.category);
  assert.deepEqual(categories, [
    "question", "question", "question",
    "approval", "approval",
    "run", "run", "run", "run", "run", "run", "run",
    "pr", "pr", "pr", "pr",
  ]);

  // Inside question, approval, run: newest first; stable unique keys.
  assert.deepEqual(
    result.needsYou.items.slice(0, 3).map((i) => i.key),
    ["p:r1:q1", "p:r2:q2", "d:d-ask-old"],
  );
  assert.deepEqual(
    result.needsYou.items.slice(3, 5).map((i) => i.key),
    ["p:r4:p2", "p:r3:p1"],
  );
  assert.deepEqual(
    result.needsYou.items.slice(5, 12).map((i) => i.key),
    ["d:d-unknown", "d:d-rule-gap", "d:d-host-fault", "d:d-impl-handoff", "d:d-quota-handoff", "d:d-quota", "d:d-stalled"],
  );
  // PRs keep input order, followed by orphan needsYou hold.
  assert.deepEqual(
    result.needsYou.items.slice(12).map((i) => i.key),
    ["pr:201", "pr:202", "pr:203", "pr:299"],
  );

  // Managed PR 204 with active rework moved to In flight per CLI rule (deliberate change from old inboxItems).
  assert.deepEqual(result.inFlight.map((r) => r.pr), [204]);
  assert.equal(result.inFlight[0].stage, "coding");
});

test("AC-3 edge: stale needsYou hold for an older commit is ignored", () => {
  const result = classifyForYou({
    prs: [
      {
        pr: 302,
        title: "Newer head",
        headSha: H2,
        states: ["PendingReview"],
        checks: "pending",
        verdict: "none",
      },
    ],
    mergeQueue: {
      paused: null,
      prs: [],
      holds: [
        makeMergeEntry({ pr: 302, head: OLD, stage: "refused", why: "stale hold", needsYou: true }),
      ],
    },
  });
  assert.equal(result.needsYou.counts.pr, 0);
  assert.deepEqual(result.inFlight.map((r) => [r.pr, r.stage, r.merge]), [[302, "pending-ci", null]]);
});

test("AC-3 edge: a PR gives at most one item even when readyForReview and holding a needsYou entry", () => {
  const result = classifyForYou({
    prs: [
      {
        pr: 301,
        title: "Stale approval PR",
        headSha: H2,
        states: ["PendingReview"],
        checks: "pass",
        verdict: "pass",
      },
    ],
    mergeQueue: {
      paused: null,
      prs: [],
      holds: [
        makeMergeEntry({ pr: 301, head: H2, approvedHead: H1, stage: "stale-approval", why: "approved older commit", needsYou: true }),
      ],
    },
  });
  assert.equal(result.needsYou.counts.pr, 1);
  assert.equal(result.needsYou.items[0].key, "pr:301");
  assert.equal(result.needsYou.items[0].kind, "pr");
  assert.equal(result.inFlight.length, 0);
});

test("AC-4: all 17 In flight stages ordered by distance to merge, FIFO next positions, and merge-queue facts on row", () => {
  const prs: ForYouPrInput[] = [
    // Deliberately scrambled order (reverse / mixed) to verify stage sorting.
    { pr: 17, title: "Blocked PR", headSha: H1, blocked: true, states: ["Blocked"] },
    { pr: 16, title: "Designing draft", headSha: H1, isDraft: true, states: ["Working"] },
    { pr: 15, title: "Changes requested", headSha: H1, states: [], changesRequested: true, checks: "pass", verdict: "pass" },
    { pr: 14, title: "Verify failed", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "fail" },
    { pr: 13, title: "CI failed", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "pass" },
    { pr: 12, title: "Conflict", headSha: H1, states: ["PendingReview"], checks: "pass", conflicting: true, verdict: "pass" },
    { pr: 11, title: "Coding", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", issues: [111] },
    { pr: 10, title: "Reviewing", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
    { pr: 9, title: "Queued fix", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
    { pr: 8, title: "Pending CI", headSha: H1, states: ["PendingReview"], checks: "pending", verdict: "pass" },
    { pr: 7, title: "Verifying", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "none" },
    { pr: 6, title: "Approved no queue", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 5, title: "Held in queue", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 4, title: "Backing off", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 32, title: "Next third", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 31, title: "Next second", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 2, title: "Syncing", headSha: H1, states: ["PendingReview"], checks: "pending", verdict: "pass", approved: true },
    { pr: 1, title: "Merging", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
  ];

  const mergeQueue = {
    paused: "main is red",
    prs: [
      makeMergeEntry({ pr: 1, stage: "merging", why: "merging now", step: { n: 2, of: 3, doing: "squash merge" }, position: 1, enqueuedAt: "2026-12-24T00:01:00.000Z" }),
      makeMergeEntry({ pr: 2, stage: "syncing", why: "syncing with main", step: { n: 1, of: 3, doing: "syncing" }, position: 2, enqueuedAt: "2026-12-24T00:02:00.000Z" }),
      makeMergeEntry({ pr: 32, stage: "next", why: "waiting in queue", enqueuedAt: "2026-12-24T00:04:00.000Z" }),
      makeMergeEntry({ pr: 31, stage: "next", why: "waiting in queue", enqueuedAt: "2026-12-24T00:03:00.000Z" }),
      makeMergeEntry({
        pr: 4,
        stage: "backing-off",
        why: "transient GitHub 502",
        until: "2026-12-24T01:30:00.000Z",
        attempts: 2,
        enqueuedAt: "2026-12-24T00:05:00.000Z",
      }),
      makeMergeEntry({ pr: 5, stage: "held", why: "main is red", enqueuedAt: "2026-12-24T00:06:00.000Z" }),
    ],
    holds: [],
  };

  const result = classifyForYou({
    prs,
    mergeQueue,
    runs: [
      { role: "implementer", state: "running", ref: { pr: 11, issue: 111 } },
      { role: "reviewer", state: "running", ref: { pr: 10 } },
      { role: "verifier", state: "running", ref: { pr: 7 } },
    ],
    queued: [{ role: "implementer", phase: "ci-fix", pr: 9 }],
  });

  assert.doesNotThrow(() => forYouSchema.parse(result));
  assert.equal(result.needsYou.total, 0);

  // Every one of the 17 IN_FLIGHT_STAGES is present in exact order.
  const stages = result.inFlight.map((r) => r.stage);
  const uniqueStages = [...new Set(stages)];
  assert.deepEqual(uniqueStages, [...IN_FLIGHT_STAGES]);

  // Exact PR order including FIFO between the two `next` PRs (31 enqueued before 32).
  assert.deepEqual(
    result.inFlight.map((r) => r.pr),
    [1, 2, 31, 32, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
  );
  // Sort positions are 0..17.
  assert.deepEqual(
    result.inFlight.map((r) => r.position),
    result.inFlight.map((_, idx) => idx),
  );

  // Queue positions on `next` rows (1-based FIFO order: 1=merging, 2=syncing, 3=pr31, 4=pr32).
  const next1 = result.inFlight.find((r) => r.pr === 31)!;
  const next2 = result.inFlight.find((r) => r.pr === 32)!;
  assert.equal(next1.merge?.position, 3);
  assert.equal(next2.merge?.position, 4);

  // Back-off and paused facts travel on the row.
  const backoff = result.inFlight.find((r) => r.pr === 4)!;
  assert.deepEqual(backoff.merge, {
    why: "transient GitHub 502",
    clears: null,
    until: "2026-12-24T01:30:00.000Z",
    step: null,
    attempts: 2,
    position: 5,
    paused: "main is red",
  });

  const held = result.inFlight.find((r) => r.pr === 5)!;
  assert.equal(held.merge?.why, "main is red");
  assert.equal(held.merge?.paused, "main is red");

  const merging = result.inFlight.find((r) => r.pr === 1)!;
  assert.deepEqual(merging.merge?.step, { n: 2, of: 3, doing: "squash merge" });
});

test("AC-4 regression: sortInFlight stays transitive when a stage mixes queued and non-queued entries", () => {
  const result = classifyForYou({
    prs: [
      { pr: 10, title: "Held in queue pos 2", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
      { pr: 20, title: "Held outside queue", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
      { pr: 5, title: "Held in queue pos 1", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    ],
    mergeQueue: {
      paused: null,
      prs: [
        makeMergeEntry({ pr: 10, stage: "held", position: 2, why: "paused" }),
        makeMergeEntry({ pr: 5, stage: "held", position: 1, why: "paused" }),
      ],
      holds: [
        makeMergeEntry({ pr: 20, stage: "waiting", why: "waiting for check", needsYou: false }),
      ],
    },
  });

  assert.deepEqual(result.inFlight.map((r) => [r.pr, r.stage, r.merge?.position]), [
    [5, "held", 1],
    [10, "held", 2],
    [20, "held", null],
  ]);
  assert.deepEqual(result.inFlight.map((r) => r.position), [0, 1, 2]);
});

test("AC-5: PR moves from In flight -> Needs you -> In flight across lifecycle transitions", () => {
  const basePr: ForYouPrInput = {
    pr: 500,
    title: "Lifecycle PR",
    headSha: H1,
    states: ["PendingReview"],
    checks: "pass",
    verdict: "pass",
    issues: [499],
  };

  // 1. Active rework (binding turn) -> In flight (`coding`).
  const step1 = classifyForYou({
    prs: [basePr],
    bindings: [{ issue: 499, turn: { kind: "revise" } }],
  });
  assert.equal(step1.needsYou.counts.pr, 0);
  assert.deepEqual(step1.inFlight.map((r) => [r.pr, r.stage]), [[500, "coding"]]);

  // 2. Rework ends, PR waits on review -> Needs you (`pr`).
  const step2 = classifyForYou({ prs: [basePr] });
  assert.equal(step2.needsYou.counts.pr, 1);
  assert.equal(step2.needsYou.items[0].key, "pr:500");
  assert.equal(step2.inFlight.length, 0);

  // 3. A fix is queued -> back to In flight (`queued`).
  const step3 = classifyForYou({
    prs: [basePr],
    queued: [{ role: "implementer", phase: "revise", pr: 500, issue: 499 }],
  });
  assert.equal(step3.needsYou.counts.pr, 0);
  assert.deepEqual(step3.inFlight.map((r) => [r.pr, r.stage]), [[500, "queued"]]);
});

test("AC-5: mixed fixture invariant — every input PR is in exactly one group, while non-PR cards may still name an In flight PR", () => {
  const prs: ForYouPrInput[] = [
    { pr: 601, title: "To review", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
    { pr: 602, title: "Design draft", headSha: H1, isDraft: true, states: ["PendingDesign"] },
    { pr: 603, title: "Running implementer with ask card", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", issues: [6003] },
    { pr: 604, title: "In merge queue", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 605, title: "Held needsYou", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    { pr: 606, title: "Review gate active", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
    { pr: 607, title: "No verdict tracked", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "none" },
  ];

  const result = classifyForYou({
    prs,
    decisions: [
      // Ask decision referencing PR 603 which is also In flight: allowed because this is a `question` card, not a `pr` row.
      makeDecision({ id: "d-603", kind: "ask", ref: { issue: 6003, pr: 603 } }),
    ],
    mergeQueue: {
      paused: null,
      prs: [makeMergeEntry({ pr: 604, stage: "merging" })],
      holds: [makeMergeEntry({ pr: 605, stage: "refused", why: "needs approval", needsYou: true })],
    },
    runs: [{ role: "implementer", state: "running", ref: { pr: 603, issue: 6003 } }],
    reviews: [{ pr: 606, planned: 1, sent: false, slots: [{ status: "running" }] }],
    noVerdict: [{ pr: 607 }],
  });

  assert.doesNotThrow(() => forYouSchema.parse(result));

  const needsYouPrs = new Set(
    result.needsYou.items
      .filter((i): i is Extract<typeof i, { category: "pr" }> => i.category === "pr")
      .map((i) => i.pr),
  );
  const inFlightPrs = new Set(result.inFlight.map((r) => r.pr));

  for (const p of prs) {
    const inNeeds = needsYouPrs.has(p.pr);
    const inFlight = inFlightPrs.has(p.pr);
    assert.notEqual(inNeeds, inFlight, `PR #${p.pr} must be in exactly one group (needsYou=${inNeeds}, inFlight=${inFlight})`);
  }

  // PR 603 is inFlight while its agent's question card is in Needs you (`question`).
  assert.equal(inFlightPrs.has(603), true);
  assert.equal(result.needsYou.items.some((i) => i.category === "question" && i.key === "d:d-603"), true);
});

test("AC-6: placePrReview results include structured code, and queueCompare orders the queue FIFO", () => {
  assert.equal(placePrReview({ pr: 1, headSha: H1, checks: "fail", verdict: "pass", states: ["PendingReview"] }).code, "ci-failed");
  assert.equal(placePrReview({ pr: 2, headSha: H1, conflicting: true, checks: "pass", verdict: "pass", states: ["PendingReview"] }).code, "conflict");
  assert.equal(
    placePrReview({ pr: 3, headSha: H1, states: ["PendingReview"], engine: { queued: [{ role: "implementer", pr: 3 }] } }).code,
    "fix-queued",
  );
  assert.equal(
    placePrReview({ pr: 4, headSha: H1, states: ["PendingReview"], engine: { runs: [{ role: "implementer", state: "running", ref: { pr: 4 } }] } }).code,
    "agent-revising",
  );

  const queue = {
    prs: [
      makeMergeEntry({ pr: 40, stage: "next", enqueuedAt: "2026-12-24T00:03:00.000Z" }),
      makeMergeEntry({ pr: 10, stage: "merging", position: 1, enqueuedAt: "2026-12-24T00:01:00.000Z" }),
      makeMergeEntry({ pr: 20, stage: "next", enqueuedAt: "2026-12-24T00:02:00.000Z" }),
    ],
  };

  assert.deepEqual([...queue.prs].sort(queueCompare).map((e) => e.pr), [10, 20, 40]);
});

test("AC-5 (#2484): classifyForYou passes the optional row facts of the record and leaves an absent fact out", () => {
  const out = classifyForYou({
    mergeQueue: { prs: [], holds: [], merged: [
      { pr: 8, title: "All", sha: null, at: "2026-12-24T10:00:00Z", commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 },
      { pr: 7, title: "Legacy", sha: "a".repeat(40), at: "2026-12-24T09:00:00Z" },
    ] },
  } as unknown as Parameters<typeof classifyForYou>[0]);
  assert.deepEqual(out.recentlyMerged[0], { pr: 8, title: "All", sha: null, at: "2026-12-24T10:00:00Z", commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 });
  assert.deepEqual(Object.keys(out.recentlyMerged[1]), ["pr", "title", "sha", "at"], "a legacy record keeps its exact shape");
  assert.deepEqual(forYouSchema.parse(out).recentlyMerged, out.recentlyMerged);
});

test("AC-2 (#1882): classifyForYou returns the 2 newest merges, newest first, and no merged PR is an In flight row", () => {
  const H = "a".repeat(40);
  const merged = (pr: number, at: string) => ({ pr, issue: null, title: `Change ${pr}`, sha: `${pr}`.repeat(7).slice(0, 40), at });
  const out = classifyForYou({
    prs: [{ pr: 1, headSha: H, states: ["Working"], managed: true, checks: "pending", verdict: "none" }, { pr: 2, headSha: H, states: ["Working"], managed: true, checks: "pending", verdict: "none" }],
    mergeQueue: { prs: [], holds: [], merged: [merged(2, "2026-12-24T09:00:00Z"), merged(7, "2026-12-24T09:30:00Z"), merged(6, "2026-12-24T08:00:00Z")] },
  } as unknown as Parameters<typeof classifyForYou>[0]);
  assert.deepEqual(out.recentlyMerged.map((m) => m.pr), [7, 2], "at most 2, newest first");
  assert.deepEqual(out.recentlyMerged[0], { pr: 7, title: "Change 7", sha: out.recentlyMerged[0].sha, at: "2026-12-24T09:30:00Z" });
  assert.deepEqual(out.inFlight.map((r) => r.pr), [1], "PR 2 merged, so it is no In flight row");
  assert.deepEqual(forYouSchema.parse(out).recentlyMerged, out.recentlyMerged);
  assert.deepEqual(classifyForYou({}).recentlyMerged, [], "no merge gives an empty list");
  assert.deepEqual(forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: [] }).recentlyMerged, [], "an older model has no field");
});

test("AC-1, AC-2, AC-5 (#1910): autopilot attaches supervisorStatus and handled without inflating total; idle/copilot omit them", () => {
  const supervisorInbox = {
    byKey: {
      "p:r1:a1": { state: "escalated" as const, note: "check host", at: "2026-12-24T01:00:00.000Z" },
      "d:d-1": { state: "failed" as const, note: "send failed", at: "2026-12-24T01:01:00.000Z" },
      [`pr:10:${H1}`]: { state: "handled" as const, note: "approved", at: "2026-12-24T01:02:00.000Z" },
    },
    handled: [
      {
        key: "p:r9:done1",
        kind: "permission" as const,
        category: "approval" as const,
        title: "npm test",
        summary: "Allowed once",
        ref: { issue: 9, pr: null },
        pr: null,
        head: null,
        at: "2026-12-24T01:05:00.000Z",
        supervisorStatus: { state: "handled" as const, note: "ok", at: "2026-12-24T01:05:00.000Z" },
      },
      {
        key: `pr:10:${H1}`,
        kind: "pr" as const,
        category: "pr" as const,
        title: "PR 10",
        summary: "Approved PR",
        ref: { pr: 10, issue: 1 },
        pr: 10,
        head: H1,
        at: "2026-12-24T01:06:00.000Z",
        supervisorStatus: { state: "handled" as const, note: "approved", at: "2026-12-24T01:06:00.000Z" },
      },
      {
        key: `pr:99:${H2}`,
        kind: "pr" as const,
        category: "pr" as const,
        title: "PR 99",
        summary: "Approved PR 99",
        ref: { pr: 99, issue: 2 },
        pr: 99,
        head: H2,
        at: "2026-12-24T01:04:00.000Z",
        supervisorStatus: { state: "handled" as const, note: "ok", at: "2026-12-24T01:04:00.000Z" },
      },
    ],
  };

  const input = {
    permissions: [makeAsk({ run: "r1", request: "a1" })],
    decisions: [makeDecision({ id: "d-1", kind: "stalled", maintainerOnly: false })],
    prs: [
      { pr: 10, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", managed: true },
      { pr: 11, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", managed: true, mine: true },
      { pr: 12, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "pass", verdict: "none", managed: true },
    ] as ForYouPrInput[],
    supervisorMode: "autopilot" as const,
    supervisorInbox,
  };

  const auto = classifyForYou(input);
  assert.deepEqual(forYouSchema.parse(auto), auto);
  assert.equal(auto.needsYou.total, 4, "a handled card adds no count");
  assert.equal(auto.needsYou.items.every((it) => Boolean(it.supervisorStatus)), true);
  assert.equal(auto.needsYou.items.find((it) => it.key === "p:r1:a1")?.supervisorStatus?.state, "escalated");
  assert.equal(auto.needsYou.items.find((it) => it.key === "d:d-1")?.supervisorStatus?.state, "failed");
  assert.equal(auto.needsYou.items.find((it) => it.key === "pr:10")?.supervisorStatus?.state, "handled");
  assert.equal(auto.needsYou.items.find((it) => it.key === "pr:11")?.supervisorStatus?.state, "out-of-scope", "mine PR with no inbox entry is out-of-scope");
  const escalated = { state: "escalated" as const, note: "the approving account is the PR author", at: "2026-12-24T01:07:00.000Z" };
  const withEntry = classifyForYou({ ...input, supervisorInbox: { ...supervisorInbox, byKey: { ...supervisorInbox.byKey, [`pr:11:${H1}`]: escalated, [`pr:12:${H1}`]: escalated } } });
  assert.deepEqual(withEntry.needsYou.items.find((it) => it.key === "pr:11")?.supervisorStatus, escalated, "mine PR shows its escalated inbox entry");
  assert.equal(withEntry.needsYou.items.find((it) => it.key === "pr:12")?.supervisorStatus?.state, "out-of-scope", "a draft stays out-of-scope even with an entry");
  assert.equal(auto.needsYou.items.find((it) => it.key === "pr:12")?.supervisorStatus?.state, "out-of-scope", "draft PR is out-of-scope");
  assert.deepEqual(auto.needsYou.handled?.map((h) => h.key), ["p:r9:done1", `pr:99:${H2}`], "open PR 10 is not duplicated in handled; newest first");

  for (const mode of ["copilot", "idle"] as const) {
    const out = classifyForYou({ ...input, supervisorMode: mode, supervisorInbox });
    assert.equal(out.needsYou.items.every((it) => !("supervisorStatus" in it)), true, `${mode} omits supervisorStatus`);
    assert.deepEqual(out.needsYou.handled, [], `${mode} keeps handled empty`);
  }
});

test("#1938 AC-3/AC-5: an approved Manual PR with a Working hold is never a bare approved: Needs you shows the hold and what clears it", () => {
  const hold = makeMergeEntry({
    pr: 1931, head: H1, approvedHead: H1, stage: "held", why: "Working, but Manual: no agent hands over",
    clears: "you remove Working, or hand the issue back to APM", needsYou: true,
  });
  const prInput = { pr: 1931, title: "Release", headSha: H1, manual: true, approved: true, states: ["Working", "PendingReview"], checks: "pass" as const, verdict: "pass" as const };
  const placed = placePrReview({ ...prInput, engine: { mergeQueue: { prs: [], holds: [hold] } } });
  assert.deepEqual([placed.code, placed.reason], ["held", `Held: ${hold.why}`]);
  const result = classifyForYou({ prs: [prInput], mergeQueue: { paused: null, prs: [], holds: [hold] } });
  assert.deepEqual(result.needsYou.items.map((it) => [it.key, it.kind]), [["pr:1931", "mergeHold"]]);
  assert.equal(result.inFlight.length, 0);
  // Without the hold record an approved Manual PR stays approved; an awaiting-approval hold does not hide it either.
  assert.equal(placePrReview({ ...prInput, engine: null }).code, "approved");
  assert.equal(placePrReview({ ...prInput, engine: { mergeQueue: { prs: [], holds: [{ ...hold, stage: "awaiting-approval" }] } } }).code, "approved");
});

test("#1938 AC-4: a managed Working hold with needsYou false stays In flight and carries why and clears", () => {
  const hold = makeMergeEntry({ pr: 1932, head: H1, approvedHead: H1, stage: "held", why: "still Working", clears: "the implementer hands over", needsYou: false });
  const result = classifyForYou({
    prs: [{ pr: 1932, title: "Managed", headSha: H1, approved: true, states: ["Working", "PendingReview"], checks: "pass", verdict: "pass" }],
    mergeQueue: { paused: null, prs: [], holds: [hold] },
  });
  assert.equal(result.needsYou.items.length, 0);
  assert.deepEqual(result.inFlight.map((r) => [r.pr, r.merge?.why, r.merge?.clears]), [[1932, "still Working", "the implementer hands over"]]);
});

test("#1938 review: a Manual PR with a no-agent Working hold and red CI, a verifier fail or a conflict is still a Needs you mergeHold", () => {
  const hold = { ...makeMergeEntry({
    pr: 1933, head: H1, approvedHead: H1, stage: "held", why: "Working, but Manual: no agent hands over",
    clears: "you remove Working, or hand the issue back to APM", needsYou: true,
  }), code: "working" };
  const base = { pr: 1933, title: "Manual", headSha: H1, manual: true, approved: true, states: ["Working", "PendingReview"] };
  for (const extra of [{ checks: "fail" as const }, { verdict: "fail" as const }, { conflicting: true }]) {
    const result = classifyForYou({ prs: [{ ...base, ...extra }], mergeQueue: { paused: null, prs: [], holds: [hold] } });
    assert.deepEqual(result.needsYou.items.map((it) => [it.key, it.kind]), [["pr:1933", "mergeHold"]], JSON.stringify(extra));
    assert.equal(result.inFlight.length, 0);
  }
  // A managed PR with real rework (needsYou false) is unchanged: still In flight.
  const managed = { ...hold, needsYou: false };
  const out = classifyForYou({ prs: [{ ...base, manual: false, checks: "fail" as const }], mergeQueue: { paused: null, prs: [], holds: [managed] } });
  assert.equal(out.needsYou.items.length, 0);
});

test("#2146 AC-4: a follow-up card for an unseen needs-attention or done report, and the counts", () => {
  const rep = (status: string, at: string) => ({ at, run: null, status, summary: `s ${status}`, changes: [], action: null });
  const base = { id: "fu-1", title: "Does #12 land?", subject: 12 };
  const model = (followUps: unknown[], supervisorMode: "autopilot" | null = null) => classifyForYou({ followUps: followUps as never, supervisorMode });
  const cards = (m: ReturnType<typeof classifyForYou>) => m.needsYou.items.filter((i): i is ForYouFollowUpItem => i.kind === "followUp");

  // An unseen needs-attention or done report is one card with the key of its time.
  for (const status of ["needs-attention", "done"]) {
    const m = model([{ ...base, seenAt: null, reports: [rep("on-track", "2026-12-26T08:00:00Z"), rep(status, "2026-12-26T09:00:00Z")] }]);
    assert.deepEqual(cards(m).map((i) => i.key), ["f:fu-1:2026-12-26T09:00:00Z"], status);
    assert.deepEqual(m.needsYou.counts, { question: 0, approval: 0, run: 0, pr: 0, followUp: 1 });
    assert.equal(m.needsYou.total, 1);
    assert.deepEqual(cards(m)[0].followUp, { id: "fu-1", title: "Does #12 land?", subject: 12 });
  }
  // A record without seenAt (an older engine) counts as unseen.
  assert.equal(cards(model([{ id: "fu-2", title: "t", reports: [rep("done", "2026-12-26T09:00:00Z")] }])).length, 1);
  // Seen: no card, also when the report has the same time as the mark.
  assert.equal(cards(model([{ ...base, seenAt: "2026-12-26T09:00:01Z", reports: [rep("needs-attention", "2026-12-26T09:00:00Z")] }])).length, 0);
  assert.equal(cards(model([{ ...base, seenAt: "2026-12-26T09:00:00Z", reports: [rep("done", "2026-12-26T09:00:00Z")] }])).length, 0);
  // A later report after the mark is a card again.
  const later = model([{ ...base, seenAt: "2026-12-26T09:00:01Z", reports: [rep("needs-attention", "2026-12-26T09:00:00Z"), rep("done", "2026-12-26T10:00:00Z")] }]);
  assert.deepEqual(cards(later).map((i) => i.key), ["f:fu-1:2026-12-26T10:00:00Z"]);
  // The latest report decides: on-track and unknown give no card, and so does a record with no report.
  for (const status of ["on-track", "unknown"]) assert.equal(cards(model([{ ...base, seenAt: null, reports: [rep("needs-attention", "2026-12-26T08:00:00Z"), rep(status, "2026-12-26T09:00:00Z")] }])).length, 0, status);
  assert.equal(model([{ ...base, seenAt: null, reports: [] }]).needsYou.total, 0);
  // Autopilot: every active card carries a status, and a follow-up is out of the supervisor's scope.
  const auto = model([{ ...base, seenAt: null, reports: [rep("done", "2026-12-26T09:00:00Z")] }], "autopilot");
  assert.equal(cards(auto)[0].supervisorStatus?.state, "out-of-scope");
  // Newest report first.
  const two = model([{ ...base, seenAt: null, reports: [rep("done", "2026-12-26T08:00:00Z")] }, { id: "fu-2", title: "t", seenAt: null, reports: [rep("done", "2026-12-26T09:00:00Z")] }]);
  assert.deepEqual(cards(two).map((i) => i.key), ["f:fu-2:2026-12-26T09:00:00Z", "f:fu-1:2026-12-26T08:00:00Z"]);
});

test("#2527 AC-3: a queued row carries wait with kind, queue position and refusal; a feed without wait still parses", () => {
  const out = classifyForYou({
    prs: [
      { pr: 53, title: "Queued fix", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" },
      { pr: 54, title: "Queued ci-fix", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" },
    ],
    queued: [
      { role: "implementer", phase: "revise", pr: 53, issue: 530, attempt: 1, at: "2026-12-24T10:00:00.000Z", reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false },
      { role: "implementer", phase: "ci-fix", pr: 54, issue: 540, attempt: 1, at: "2026-12-24T10:01:00.000Z", reasons: [], selfClearing: false },
    ],
  });
  assert.doesNotThrow(() => forYouSchema.parse(out));
  const byPr = new Map(out.inFlight.map((r) => [r.pr, r]));
  assert.deepEqual(byPr.get(53)?.wait, { kind: "fix", position: 1, why: "capacity: 2 of 2 implementer slots busy" });
  assert.deepEqual(byPr.get(54)?.wait, { kind: "ci-fix", position: 2, why: null });
  // A raw queue.json entry keeps its refusal beside `job`, not on it (workflow/lib/engine/cli.mjs `normalizeQueued`).
  const wrapped = classifyForYou({
    prs: [{ pr: 60, title: "Wrapped", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" }],
    queued: [{ job: { role: "implementer", phase: "sync-main", pr: 60, issue: 600 }, at: "2026-12-24T10:00:00.000Z", reasons: ["quota: codex paused"], selfClearing: true }],
  });
  assert.deepEqual(wrapped.inFlight[0].wait, { kind: "sync", position: 1, why: "quota: codex paused" });
  // A refused review-fix turn shows Review fix, not Fix.
  const reviewFix = classifyForYou({
    prs: [{ pr: 61, title: "Review fix refused", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" }],
    queued: [{ role: "implementer", phase: "review-fix", pr: 61, issue: 610, attempt: 1, at: "2026-12-24T10:00:00.000Z", reasons: [], selfClearing: false }],
  });
  assert.deepEqual(reviewFix.inFlight[0].wait, { kind: "review-fix", position: 1, why: null });
  // The position follows queue.json order and never sorts.
  const rev = classifyForYou({
    prs: [
      { pr: 53, title: "Queued fix", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" },
      { pr: 54, title: "Queued ci-fix", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none" },
    ],
    queued: [
      { role: "implementer", phase: "ci-fix", pr: 54, issue: 540, attempt: 1, at: "2026-12-24T10:01:00.000Z", reasons: [], selfClearing: false },
      { role: "implementer", phase: "revise", pr: 53, issue: 530, attempt: 1, at: "2026-12-24T10:00:00.000Z", reasons: ["capacity: busy"], selfClearing: false },
    ],
  });
  const revByPr = new Map(rev.inFlight.map((r) => [r.pr, r]));
  assert.equal(revByPr.get(54)?.wait?.position, 1);
  assert.equal(revByPr.get(53)?.wait?.position, 2);
  // A binding inbox item has no queue place.
  const inbox = classifyForYou({
    prs: [{ pr: 55, title: "Queued inbox", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none", issues: [550] }],
    bindings: [{ issue: 550, turn: null, inbox: [{ kind: "sync-main" }] }],
  });
  assert.deepEqual(inbox.inFlight[0].wait, { kind: "sync", position: null, why: null });
  // A feed without wait still parses with the default.
  assert.deepEqual(forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: [{ pr: 1, title: "T", stage: "queued", reason: "", position: 0, merge: null, issues: [] }] }).inFlight[0].wait, null);
});

test("AC-6 (#2623): the two example cards of #2614 carry a structured fact for each text part", () => {
  const capacityFact = { kind: "capacity" as const, role: "implementer", busy: 5, cap: 5, provider: null, window: null, percent: null, threshold: null, resetsAt: null, by: null };
  const pausedFact = { kind: "paused" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: null, percent: null, threshold: null, resetsAt: null, by: "engine" };
  const quotaFact = { kind: "quota" as const, role: "implementer", busy: null, cap: null, provider: "codex", window: "5-hour", percent: 100, threshold: 90, resetsAt: "2026-12-30T16:50:44.000Z", by: null };
  const result = classifyForYou({
    prs: [
      { pr: 2610, title: "Transfer the supervisor claim", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "none", issues: [2610] },
      { pr: 2609, title: "Have the Autopilot supervisor diagnose", headSha: H1, states: ["PendingReview"], checks: "fail", verdict: "none", issues: [2609] },
    ],
    mergeQueue: {
      paused: null,
      prs: [],
      holds: [
        makeMergeEntry({ pr: 2610, head: H1, stage: "waiting", code: "reviewers", why: "waiting for 1 of 1 reviewer (running); a maintainer approval of the current head skips them", clears: "the reviewers report and the implementer addresses their findings", needsYou: false }),
        makeMergeEntry({ pr: 2609, head: H1, stage: "waiting", code: "implementer-inbox", why: "the implementer has 2 event(s) waiting (review-fix, sync-main); not sent: capacity: 5 of 5 implementer slots busy; paused: codex (quota: 5-hour 91% >= 90%); quota: codex unavailable (5-hour 100% >= 90%)", clears: "the implementer handles its waiting events", needsYou: false }),
      ],
    },
    reviews: [{ pr: 2610, planned: 1, sent: false, slots: [{ status: "running" }] }],
    bindings: [{ issue: 2609, pr: 2609, turn: null, inbox: [{ kind: "review-fix" }, { kind: "sync-main" }], refusal: { reasons: ["capacity: 5 of 5 implementer slots busy", "paused: codex (quota: 5-hour 91% >= 90%)", "quota: codex unavailable (5-hour 100% >= 90%)"], reasonFacts: [capacityFact, pausedFact, quotaFact] } }],
    queued: [{ role: "implementer", phase: "sync-main", pr: 2609, issue: 2609, attempt: 1, at: "2026-12-24T10:00:00.000Z", reasons: ["capacity: 5 of 5 implementer slots busy"], reasonFacts: [capacityFact], selfClearing: false }],
  });
  assert.doesNotThrow(() => forYouSchema.parse(result));
  const byPr = new Map(result.inFlight.map((r) => [r.pr, r]));
  const card1 = byPr.get(2610)!;
  assert.equal(card1.stage, "reviewing");
  assert.equal(card1.merge?.code, "reviewers");
  assert.deepEqual(card1.merge?.reviewers, { open: 1, planned: 1, statuses: ["running"] });
  assert.equal(card1.merge?.clears, "the reviewers report and the implementer addresses their findings");
  const card2 = byPr.get(2609)!;
  assert.equal(card2.stage, "queued");
  assert.equal(card2.merge?.code, "implementer-inbox");
  assert.equal(card2.wait?.position, 1);
  assert.equal(card2.wait?.kind, "sync");
  assert.deepEqual(card2.wait?.fact, capacityFact);
  assert.deepEqual(card2.merge?.inbox?.count, 2);
  assert.deepEqual(card2.merge?.inbox?.kinds, ["review-fix", "sync-main"]);
  assert.deepEqual(card2.merge?.inbox?.refusal, capacityFact);
  assert.equal(card2.merge?.clears, "the implementer handles its waiting events");
});
