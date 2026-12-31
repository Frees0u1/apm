import assert from "node:assert/strict";
import test from "node:test";
import { placePrReview, type PrPlacementInput } from "../shared/review-placement.mjs";
import { inboxSchema, runsFeedSchema } from "../shared/panel.ts";
import { createApplied } from "../client/applied.ts";
import { reconcileReviews } from "../client/format.ts";
import { classifyForYou } from "../shared/for-you.mjs";

const H1 = "bdb9585d00000000000000000000000000000001";
const H2 = "10bd02ea00000000000000000000000000000002";
const H3 = "cf2f95af00000000000000000000000000000003";
const OLD = "0000000000000000000000000000000000000old";

test("AC-1 regressions: #681 (approved + red CI), #687 (PendingReview + red CI + queued ci-fix), #716 (fresh pass + active revise)", () => {
  // Approved PR with red CI and a checks hold -> Agents revising (not Merging)
  const r681 = placePrReview({
    repo: "Frees0u1/apm",
    pr: 681,
    headSha: H1,
    states: ["PendingReview"],
    checks: "fail",
    verdict: "pass",
    approved: true,
    engine: {
      mergeQueue: {
        prs: [],
        holds: [{ pr: 681, head: H1, stage: "waiting", why: "CI failed", needsYou: false }],
      },
    },
  });
  assert.equal(r681.section, "revising");
  assert.equal(r681.column, "revise");
  assert.equal(r681.inMergeQueue, false);
  assert.equal(r681.readyForReview, false);

  // Unapproved PendingReview PR with red CI, no verdict, and queued ci-fix -> Agents revising (not To review)
  const r687 = placePrReview({
    repo: "Frees0u1/apm",
    pr: 687,
    headSha: H2,
    states: ["PendingReview"],
    checks: "fail",
    verdict: "none",
    approved: false,
    engine: {
      queued: [{ role: "implementer", phase: "ci-fix", pr: 687, issue: 686 }],
      issues: [686],
    },
  });
  assert.equal(r687.section, "revising");
  assert.equal(r687.column, "revise");
  assert.equal(r687.readyForReview, false);

  // Fresh verifier pass + active implementer revise run -> Agents revising
  const r716 = placePrReview({
    repo: "Frees0u1/apm",
    pr: 716,
    headSha: H3,
    states: ["PendingReview"],
    checks: "pass",
    verdict: "pass",
    approved: false,
    engine: {
      runs: [{ role: "implementer", state: "running", ref: { pr: 716, issue: 715 } }],
      mergeQueue: {
        prs: [],
        holds: [{ pr: 716, head: H3, stage: "awaiting-approval", why: "awaiting approval", needsYou: false }],
      },
      issues: [715],
    },
  });
  assert.equal(r716.section, "revising");
  assert.equal(r716.column, "revise");
  assert.equal(r716.readyForReview, false);
});

test("AC-2 table-driven placement matrix: queued/running, stale records, conflict, pending CI, verdicts, drafts, queue vs holds", () => {
  const cases: { name: string; input: PrPlacementInput; section: string; column: string; ready: boolean; inQueue: boolean }[] = [
    {
      name: "queued implementer fix (binding inbox)",
      input: { pr: 10, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", engine: { binding: { inbox: [{ kind: "revise" }] } } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "running implementer fix (binding turn)",
      input: { pr: 11, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", engine: { binding: { turn: { kind: "revise" } } } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "merge conflict overrides approval",
      input: { pr: 12, headSha: H1, states: ["PendingReview"], checks: "pass", conflicting: true, verdict: "pass", approved: true },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "pending CI outside merge queue -> Agents revising",
      input: { pr: 13, headSha: H1, states: ["PendingReview"], checks: "pending", verdict: "pass" },
      section: "revising", column: "working", ready: false, inQueue: false,
    },
    {
      name: "pending CI inside merge queue syncing -> Merging",
      input: {
        pr: 14, headSha: H1, states: ["PendingReview"], checks: "pending", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [{ pr: 14, head: H1, stage: "syncing", why: "waiting for CI" }], holds: [] } },
      },
      section: "merging", column: "merge", ready: false, inQueue: true,
    },
    {
      name: "verifier failure -> Agents revising",
      input: { pr: 15, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "fail" },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "fresh Pass + green CI -> To review",
      input: { pr: 16, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
      section: "waits", column: "review", ready: true, inQueue: false,
    },
    {
      name: "design draft awaiting acceptance -> To review",
      input: { pr: 17, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none" },
      section: "waits", column: "review", ready: true, inQueue: false,
    },
    {
      name: "#1062: design draft with a live implementer run -> Agents revising",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { runs: [{ state: "running", role: "implementer", ref: { pr: 1062 } }] } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "design draft with a binding turn -> Agents revising",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { binding: { turn: { kind: "revise" } } } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "design draft with a queued implementer job -> Agents revising",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { queued: [{ role: "implementer", pr: 1062 }] } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "design draft with a queued inbox item -> Agents revising",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { binding: { inbox: [{ kind: "revise" }] } } },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "first-pass draft (Working) with a live implementer run keeps working / Designing",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["Working"], checks: "none", verdict: "none", engine: { runs: [{ state: "running", role: "implementer", ref: { pr: 1062 } }] } },
      section: "revising", column: "working", ready: false, inQueue: false,
    },
    {
      name: "design draft with only a live verifier stays in To review",
      input: { pr: 1062, headSha: H1, isDraft: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { runs: [{ state: "running", role: "verifier", ref: { pr: 1062 } }], queued: [{ role: "verifier", pr: 1062 }] } },
      section: "waits", column: "review", ready: true, inQueue: false,
    },
    {
      name: "blocked design draft with live rework stays Blocked",
      input: { pr: 1062, headSha: H1, isDraft: true, blocked: true, states: ["PendingDesign"], checks: "none", verdict: "none", engine: { runs: [{ state: "running", role: "implementer", ref: { pr: 1062 } }] } },
      section: "revising", column: "working", ready: false, inQueue: false,
    },
    {
      name: "merge queue membership: merging",
      input: {
        pr: 18, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [{ pr: 18, head: H1, stage: "merging" }], holds: [] } },
      },
      section: "merging", column: "merge", ready: false, inQueue: true,
    },
    {
      name: "merge queue membership: next",
      input: {
        pr: 19, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [{ pr: 19, head: H1, stage: "next" }], holds: [] } },
      },
      section: "merging", column: "merge", ready: false, inQueue: true,
    },
    {
      name: "merge queue membership: backing-off",
      input: {
        pr: 20, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [{ pr: 20, head: H1, stage: "backing-off" }], holds: [] } },
      },
      section: "merging", column: "merge", ready: false, inQueue: true,
    },
    {
      name: "merge queue membership: queue-eligible held in prs",
      input: {
        pr: 21, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [{ pr: 21, head: H1, stage: "held", why: "paused" }], holds: [] } },
      },
      section: "merging", column: "merge", ready: false, inQueue: true,
    },
    {
      name: "holds-only record never establishes Merging membership",
      input: {
        pr: 22, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true,
        engine: { mergeQueue: { prs: [], holds: [{ pr: 22, head: H1, stage: "refused", why: "branch protection", needsYou: true }] } },
      },
      section: "revising", column: "revise", ready: false, inQueue: false,
    },
    {
      name: "stale mergeQueue entry for older head cannot place newer head into Merging",
      input: {
        pr: 23, headSha: H2, states: ["PendingReview"], checks: "pending", verdict: "none", approved: false,
        engine: { mergeQueue: { prs: [{ pr: 23, head: OLD, stage: "merging" }], holds: [] } },
      },
      section: "revising", column: "working", ready: false, inQueue: false,
    },
    {
      name: "stale awaiting-approval hold for older head cannot place newer unverified head into To review",
      input: {
        pr: 24, headSha: H2, states: ["PendingReview"], checks: "pass", verdict: "none", approved: false,
        engine: { mergeQueue: { prs: [], holds: [{ pr: 24, head: OLD, stage: "awaiting-approval" }] } },
      },
      section: "revising", column: "working", ready: false, inQueue: false,
    },
  ];

  for (const c of cases) {
    const got = placePrReview(c.input);
    assert.equal(got.section, c.section, `${c.name}: section`);
    assert.equal(got.column, c.column, `${c.name}: column`);
    assert.equal(got.readyForReview, c.ready, `${c.name}: readyForReview`);
    assert.equal(got.inMergeQueue, c.inQueue, `${c.name}: inMergeQueue`);
    assert.ok(got.reason.length > 0, `${c.name}: reason non-empty`);
  }
});

test("a stale-approval hold says an older commit was approved; an awaiting-approval hold says awaiting approval", () => {
  const input = (stage: string) => ({
    pr: 25, headSha: H2, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: false,
    engine: { mergeQueue: { prs: [], holds: [{ pr: 25, head: H2, stage }] } },
  }) as unknown as PrPlacementInput;
  assert.equal(placePrReview(input("stale-approval")).reason, "Approved an older commit");
  assert.equal(placePrReview(input("awaiting-approval")).reason, "Awaiting approval");
});

test("AC-3 lifecycle transition: red CI -> repair -> verify -> Pass -> approve -> merge, with independent Needs you", () => {
  const base = { repo: "O/R", pr: 681, headSha: H1, states: ["PendingReview"] };
  const steps = [
    { name: "red CI", input: { ...base, checks: "fail" as const, verdict: "none" as const }, want: "revising" },
    { name: "queued ci-fix", input: { ...base, checks: "fail" as const, verdict: "none" as const, engine: { queued: [{ role: "implementer", phase: "ci-fix", pr: 681 }] } }, want: "revising" },
    { name: "running ci-fix", input: { ...base, checks: "pending" as const, verdict: "none" as const, engine: { runs: [{ role: "implementer", state: "running", ref: { pr: 681 } }] } }, want: "revising" },
    { name: "verifying", input: { ...base, headSha: H2, checks: "pass" as const, verdict: "none" as const, engine: { runs: [{ role: "verifier", state: "running", ref: { pr: 681 } }] } }, want: "revising" },
    { name: "fresh Pass", input: { ...base, headSha: H2, checks: "pass" as const, verdict: "pass" as const }, want: "waits" },
    {
      name: "approved & syncing in merge queue",
      input: {
        ...base, headSha: H2, checks: "pending" as const, verdict: "pass" as const, approved: true,
        engine: { mergeQueue: { prs: [{ pr: 681, head: H2, stage: "syncing" }], holds: [] } },
      },
      want: "merging",
    },
  ];
  for (const s of steps) assert.equal(placePrReview(s.input).section, s.want, s.name);

  // Needs you badge independence: red CI / rework / verification / Pass add 0; real human hold adds 1.
  const quietInbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [{ pr: 681, issue: 680, title: "Fix", since: null }], error: null,
    mergeQueue: {
      snapshotAt: null, prs: [], merged: [],
      holds: [{ pr: 681, head: H1, approvedHead: H1, stage: "waiting", why: "CI failed", needsYou: false }],
    },
  });
  // The badge is the For you model's Needs you total (shared/for-you.mjs).
  const badge = (i: typeof quietInbox) => classifyForYou({ decisions: i.decisions, permissions: i.permissions, noVerdict: i.noVerdict, mergeQueue: i.mergeQueue } as never).needsYou.total;
  assert.equal(badge(quietInbox), 0);

  const actionableInbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: {
      snapshotAt: null, prs: [], merged: [],
      holds: [{ pr: 681, head: H1, approvedHead: H1, stage: "refused", why: "branch protection", needsYou: true }],
    },
  });
  assert.equal(badge(actionableInbox), 1);
});

test("#2729: with engine data a null verdict is no pass; a head-matched hold or a pass lists the PR", () => {
  const base = { pr: 2729, headSha: H2, states: ["PendingReview"], checks: "pass" as const, verdict: null };
  const noEntry = { mergeQueue: { prs: [{ pr: 2729, head: H1, stage: "next" }], holds: [] } };
  const w = placePrReview({ ...base, engine: noEntry });
  assert.equal(w.readyForReview, false);
  assert.equal(w.code, "awaiting-verification");
  assert.equal(placePrReview({ ...base, verdict: "none", engine: noEntry }).readyForReview, false);
  // A hold for an older head does not list the PR on the new head.
  const old = placePrReview({ ...base, engine: { mergeQueue: { prs: [], holds: [{ pr: 2729, head: H1, stage: "awaiting-approval" }] } } });
  assert.equal(old.readyForReview, false);
  // A head-matched hold or a verifier pass lists it.
  const hold = placePrReview({ ...base, engine: { mergeQueue: { prs: [], holds: [{ pr: 2729, head: H2, stage: "awaiting-approval" }] } } });
  assert.equal(hold.readyForReview, true);
  assert.equal(placePrReview({ ...base, verdict: "pass", engine: noEntry }).readyForReview, true);
  // No engine data: verdicts off keeps the old placement.
  assert.equal(placePrReview({ ...base }).readyForReview, true);
  // An engine object with no merge-queue record (what the board passes when no engine state exists) is no engine data.
  assert.equal(placePrReview({ ...base, engine: { mergeQueue: null, runs: [], queued: [] } }).readyForReview, true);
});

test("AC-4 fallbacks: mixed repos, missing engine data, Manual, standalone, verdicts off, stale client snapshot", () => {
  // Manual PR stays in To review when unapproved and non-failing.
  assert.equal(placePrReview({ pr: 30, headSha: H1, manual: true, checks: "pending", verdict: "none" }).section, "waits");
  // Standalone / unmanaged PR stays in To review.
  assert.equal(placePrReview({ pr: 31, headSha: H1, managed: false, checks: "pending", verdict: null }).section, "waits");
  // Repo with verdicts disabled (verdict: null) goes to To review when green.
  assert.equal(placePrReview({ pr: 32, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: null }).section, "waits");
  // Missing engine data: approved + green falls back to Merging.
  assert.equal(placePrReview({ pr: 33, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true, engine: null }).section, "merging");

  // Client live reconciliation across mixed repos: stale mergeQueue for older head cannot move newer head;
  // live red CI / queued ci-fix demotes To review / Merging into Agents revising.
  const inbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: {
      snapshotAt: null, prs: [], merged: [],
      holds: [{ pr: 681, head: H1, approvedHead: H1, stage: "waiting", why: "CI failed", needsYou: false }],
    },
  });
  const { runs, queued } = runsFeedSchema.parse({
    repo: "o/r", error: null,
    runs: [{ run: "r1", role: "implementer", ref: { pr: 716 }, state: "running", attempt: 1, provider: "agy", model: null, startedBy: { kind: "engine" }, times: {}, note: null, agentId: null, result: null, delivery: null, routed: null }],
    queued: [{ role: "implementer", phase: "ci-fix", pr: 687, reasons: [], attempt: 1, at: null }],
  });
  const reconciled = reconcileReviews(
    [
      { repo: "O/R", number: 681, column: "merge" as const, draft: false, verdict: "pass" as const, manual: false, headSha: H1, checks: "fail" as const, state: "PendingReview" },
      { repo: "O/R", number: 687, column: "review" as const, draft: false, verdict: "none" as const, manual: false, headSha: H2, checks: "fail" as const, state: "PendingReview" },
      { repo: "O/R", number: 716, column: "review" as const, draft: false, verdict: "pass" as const, manual: false, headSha: H3, checks: "pass" as const, state: "PendingReview" },
      { repo: "Other/Repo", number: 5, column: "review" as const, draft: false, verdict: null, manual: false, headSha: H1, checks: "pass" as const, state: null },
    ],
    new Map([["o/r", { inbox, runs, queued }]]),
  );
  const byNum = new Map(reconciled.map((p) => [p.number, p.column]));
  assert.equal(byNum.get(681), "revise");
  assert.equal(byNum.get(687), "revise");
  assert.equal(byNum.get(716), "revise");
  assert.equal(byNum.get(5), "review");
});

test("review-fix regressions: wrapped queue.json jobs, missing entry.head, role precedence, and merge->review demotion", () => {
  // 1. Wrapped queue.json job shape { key, job: { role, phase, issue, pr } }
  const wrapped = placePrReview({
    pr: 687, headSha: H2, states: ["PendingReview"], checks: "pass", verdict: "pass",
    engine: { queued: [{ job: { role: "implementer", phase: "ci-fix", pr: 687, issue: 686 } }], issues: [686] },
  });
  assert.equal(wrapped.column, "revise");
  assert.equal(wrapped.reason, "CI fix queued");

  // 2. Missing entry.head must not match a known headSha
  const missingHeadMerge = placePrReview({
    pr: 10, headSha: H2, states: ["PendingReview"], checks: "pending", verdict: "none",
    engine: { mergeQueue: { prs: [{ pr: 10, stage: "merging" }], holds: [] } },
  });
  assert.equal(missingHeadMerge.inMergeQueue, false);
  assert.equal(missingHeadMerge.section, "revising");

  const missingHeadHold = placePrReview({
    pr: 11, headSha: H2, states: ["PendingReview"], checks: "pass", verdict: "none",
    engine: { mergeQueue: { prs: [], holds: [{ pr: 11, stage: "awaiting-approval" }] } },
  });
  assert.equal(missingHeadHold.readyForReview, false);

  // 3. Verifier run/job earlier in array must not mask implementer rework run/job
  const maskedRun = placePrReview({
    pr: 716, headSha: H3, states: ["PendingReview"], checks: "pass", verdict: "pass",
    engine: {
      runs: [
        { role: "verifier", state: "running", ref: { pr: 716 } },
        { role: "implementer", state: "running", ref: { pr: 716 } },
      ],
    },
  });
  assert.equal(maskedRun.column, "revise");
  assert.equal(maskedRun.readyForReview, false);

  const maskedQueued = placePrReview({
    pr: 717, headSha: H3, states: ["PendingReview"], checks: "pass", verdict: "pass",
    engine: {
      queued: [
        { job: { role: "verifier", pr: 717 } },
        { job: { role: "implementer", phase: "revise", pr: 717 } },
      ],
    },
  });
  assert.equal(maskedQueued.column, "revise");
  assert.equal(maskedQueued.readyForReview, false);

  // 7. Client live reconciliation keeps a server merge against a lagging stale-approval hold (the engine has not
  // seen the approval of the current head yet); a real rework signal still demotes it.
  const staleInbox = inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: {
      snapshotAt: null, prs: [], merged: [],
      holds: [{ pr: 90, head: H1, approvedHead: OLD, stage: "stale-approval", why: "approved older commit", needsYou: false }],
    },
  });
  const kept = reconcileReviews(
    [{ repo: "O/R", number: 90, column: "merge" as const, draft: false, verdict: "pass" as const, manual: false, headSha: H1, checks: "pass" as const, state: "PendingReview" }],
    new Map([["o/r", { inbox: staleInbox, runs: [], queued: [] }]]),
  );
  assert.equal(kept[0].column, "merge");
});

// Optimistic Approve / own approval: the overlay's Merging column survives a lagging awaiting-approval hold.
const recon = (prs: unknown[], engines: unknown) => reconcileReviews(prs as never[], engines as never) as unknown as { column: string; reason?: string }[];
test("an optimistic approval stays in Merging against a lagging hold, but not against real rework", () => {
  const prBase = { repo: "O/R", number: 91, draft: false, verdict: "pass" as const, manual: false, headSha: H1, checks: "pass" as const, state: "PendingReview" };
  const inbox = (stage: "awaiting-approval" | "stale-approval") => inboxSchema.parse({
    repo: "o/r", decisions: [], permissions: [], noVerdict: [], error: null,
    mergeQueue: { snapshotAt: null, prs: [], merged: [], holds: [{ pr: 91, head: H1, approvedHead: stage === "stale-approval" ? OLD : null, stage, why: "w", needsYou: false }] },
  });
  const lag = (stage: "awaiting-approval" | "stale-approval") => new Map([["o/r", { inbox: inbox(stage), runs: [], queued: [] }]]);
  const toReview = { ...prBase, column: "review" as const };
  const approvedHead = { kind: "approve" as const, headSha: H1 };

  // AC-1: overlaid approve / own stays in merge for both lagging holds, and carries no stale reason: the shared placement
  // puts an approved PR with a lagging approval hold in the merge column itself.
  for (const kind of ["approve", "own"] as const) {
    for (const stage of ["awaiting-approval", "stale-approval"] as const) {
      const a = createApplied();
      a.prAct(toReview as never, { kind, headSha: H1 });
      const out = recon(a.overlayPrs({ prs: [toReview as never] }).prs as never[], lag(stage));
      assert.equal(out[0].column, "merge", `${kind}/${stage}`);
      assert.equal(out[0].reason, "Approved");
    }
  }

  // AC-2: a refused approval is dropped and the card is back in review.
  const b = createApplied();
  const id = b.prAct(toReview as never, approvedHead);
  b.drop(id);
  assert.equal(recon(b.overlayPrs({ prs: [toReview as never] }).prs as never[], lag("awaiting-approval"))[0].column, "review");

  // AC-3: red CI or running rework still demotes; a head change drops the overlay.
  const c = createApplied();
  c.prAct(toReview as never, approvedHead);
  const red = { ...toReview, checks: "fail" as const };
  assert.equal(recon(c.overlayPrs({ prs: [red as never] }).prs as never[], lag("awaiting-approval"))[0].column, "revise");
  const rework = new Map([["o/r", { inbox: inbox("awaiting-approval"), runs: [{ role: "implementer", state: "running", ref: { pr: 91 } }], queued: [] }]]);
  assert.equal(recon(c.overlayPrs({ prs: [toReview as never] }).prs as never[], rework as never)[0].column, "revise");
  const moved = { ...toReview, headSha: H2 };
  assert.equal((c.overlayPrs({ prs: [moved as never] }).prs[0] as unknown as { column: string }).column, "review");

  // A server merge stays in the merge column against a lagging approval hold, even after the overlay settled.
  assert.equal(reconcileReviews([{ ...prBase, column: "merge" as const }], lag("stale-approval"))[0].column, "merge");
  assert.equal(reconcileReviews([{ ...prBase, column: "merge" as const }], lag("awaiting-approval"))[0].column, "merge");
});
