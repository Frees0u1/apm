// Shared, pure PR review placement classifier (zero Node imports).
// Used by the board server (server/logic.ts, server/board.ts), client live reconciliation (client/format.ts,
// client/ReviewBoard.tsx), engine panel (workflow/lib/engine/panel.mjs), and CLI status (workflow/lib/status.mjs).

export const REVIEW_STATE = "PendingReview";

// Only the server knows the workflow. Older board records have no managed flag.
export function boardPrManaged({ manual, managed, states, issues }, stateLabels) {
  if (manual) return false;
  if (stateLabels) return stateLabels.includes(REVIEW_STATE) && (states.length > 0 || issues.length > 0);
  return managed ?? (states.length > 0 || issues.length > 0);
}
export const BLOCKED_STATE = "Blocked";
export const DESIGN_STATE = "PendingDesign";
export const WORKING_STATE = "Working";

export const LIVE_RUN_STATES = new Set(["starting", "running", "waiting-permission", "awaiting-decision"]);
const MERGE_QUEUE_STAGES = new Set(["merging", "syncing", "next", "backing-off", "held"]);

function normalizeChecks(checks) {
  if (checks === "green" || checks === "pass") return "pass";
  if (checks === "red" || checks === "fail") return "fail";
  if (checks === "pending") return "pending";
  return "none";
}

function sectionForColumn(column) {
  if (column === "review") return "waits";
  if (column === "merge") return "merging";
  return "revising";
}

function matchesHead(entryHead, headSha) {
  if (!headSha) return true;
  return Boolean(entryHead) && entryHead === headSha;
}

function matchesPrOrIssue(ref, pr, issues) {
  if (!ref) return false;
  if (ref.pr != null && ref.pr === pr) return true;
  if (ref.issue != null && issues.includes(ref.issue)) return true;
  return false;
}

function reviewerGateActive(review) {
  if (!review?.planned) return false;
  const slots = review.slots ?? [];
  return slots.some((s) => !["returned", "skipped"].includes(s.status)) || !review.sent;
}

// The reason text of a merge-queue entry and, where one code gives several texts, its catalog variant and values.
function queueReason(entry, checks) {
  if (entry.stage === "merging") return { reason: "Merging" };
  if (entry.stage === "syncing") {
    return checks === "pending" ? { reason: "Waiting for CI", variant: "syncing-ci" } : { reason: "Syncing with main" };
  }
  if (entry.stage === "next") return { reason: "Next in merge queue" };
  if (entry.stage === "backing-off") return { reason: "Merge retry backoff" };
  if (entry.stage === "held") {
    return entry.why
      ? { reason: `Held: ${entry.why}`, variant: "held-why", vars: { why: entry.why } }
      : { reason: "Held in merge queue", variant: "held-queue" };
  }
  return { reason: "Merging" };
}

// Active or queued agent rework for a PR: a live non-verifier run, a binding turn, a queued
// non-verifier job or a queued inbox item. `rework` is the reason text, or null, and `reworkCode`
// is its structured placement code. Verifier activity is reported separately and never counts as rework.
function detectRework(engine, pr, issues) {
  const matchingRuns = (engine?.runs ?? []).filter((r) => LIVE_RUN_STATES.has(r.state) && matchesPrOrIssue(r.ref, pr, issues));
  const reworkRun = matchingRuns.find((r) => r.role !== "verifier") ?? null;
  const verifierLive = matchingRuns.some((r) => r.role === "verifier");

  const queued = (engine?.queued ?? []).map((j) => j?.job ?? j);
  const matchingQueued = queued.filter((j) => matchesPrOrIssue(j, pr, issues));
  const reworkQueued = matchingQueued.find((j) => j.role !== "verifier") ?? null;
  const verifierQueued = matchingQueued.some((j) => j.role === "verifier");

  const binding = engine?.binding ?? null;
  const queuedInbox = binding?.inbox?.length ? binding.inbox[0] : null;

  let rework = null;
  let reworkCode = null;
  if (reworkRun) {
    if (reworkRun.role === "reviewer") {
      rework = "Reviewing";
      reworkCode = "reviewing";
    } else {
      rework = "Agent revising";
      reworkCode = "agent-revising";
    }
  } else if (binding?.turn) {
    rework = "Agent revising";
    reworkCode = "agent-revising";
  } else if (reworkQueued) {
    if (reworkQueued.phase === "ci-fix") {
      rework = "CI fix queued";
      reworkCode = "ci-fix-queued";
    } else if (reworkQueued.phase === "sync-main") {
      rework = "Sync queued";
      reworkCode = "sync-queued";
    } else if (reworkQueued.role === "reviewer") {
      rework = "Review queued";
      reworkCode = "review-queued";
    } else {
      rework = "Fix queued";
      reworkCode = "fix-queued";
    }
  } else if (queuedInbox) {
    if (queuedInbox.kind === "ci-fix") {
      rework = "CI fix queued";
      reworkCode = "ci-fix-queued";
    } else if (queuedInbox.kind === "sync-main") {
      rework = "Sync queued";
      reworkCode = "sync-queued";
    } else if (queuedInbox.kind === "review-fix") {
      rework = "Review fix queued";
      reworkCode = "review-fix-queued";
    } else {
      rework = "Fix queued";
      reworkCode = "fix-queued";
    }
  }
  return { rework, reworkCode, verifierLive, verifierQueued };
}

/**
 * Classify an open PR into its Reviews column, section, next-action reason,
 * readiness for maintainer review, and merge-queue membership.
 *
 * Precedence (when sources disagree):
 * 1. Head-SHA staleness guard: mergeQueue entries only apply when their head matches headSha.
 * 2. Drafts: design drafts awaiting acceptance -> To review, or Agents revising while agent rework
 *    is active or queued; other drafts -> Agents revising.
 * 3. Blocked: Blocked state -> Agents revising (Needs you is independent).
 * 4. Automated work / failures (managed non-manual PRs): live/queued runs, binding turn/inbox,
 *    open reviewer gate, red CI, merge conflict, verifier failure -> Agents revising (wins over
 *    PendingReview and over a current approval).
 * 5. Merging: accepted in mergeQueue.prs for current head (preserving syncing/next/backing-off/held);
 *    holds-only records never establish membership. Without engine queue data, approved + non-failing
 *    falls back to Merging.
 * 6. Pending CI / missing verdict outside the merge queue -> Agents revising.
 * 7. To review: maintainer approval is the next action.
 */
export function placePrReview(input) {
  const {
    pr,
    headSha = null,
    isDraft = false,
    states = [],
    blocked = false,
    manual = false,
    managed = true,
    conflicting = false,
    verdict = null,
    approved = false,
    changesRequested = false,
    phase = null,
    engine = null,
  } = input;

  const checks = normalizeChecks(input.checks);
  const isBlocked = Boolean(blocked || states.includes(BLOCKED_STATE));
  const issues = Array.isArray(engine?.issues) ? engine.issues : [];

  // `reasonMsg` is the catalog message of `reason`: the key is `kit.forYou.reason.<variant or code>`.
  const result = (column, reason, code, { readyForReview = false, inMergeQueue = false, verifying = false, variant = code, vars } = {}) => ({
    column,
    section: sectionForColumn(column),
    code,
    reason,
    reasonMsg: { key: `kit.forYou.reason.${variant}`, ...(vars ? { vars } : {}) },
    readyForReview,
    inMergeQueue,
    verifying,
  });

  const heldResult = (hold) =>
    hold.why
      ? result("revise", `Held: ${hold.why}`, "held", { variant: "held-why", vars: { why: hold.why } })
      : result("revise", "Held", "held");

  // 1. Draft PRs: design drafts awaiting acceptance stay actionable in To review,
  // unless an agent is revising them (live run, binding turn, queued job or inbox item).
  if (isDraft) {
    if (isBlocked) return result("working", "Blocked", "blocked");
    const awaitingDesign = states.includes(DESIGN_STATE) || states.includes(REVIEW_STATE) || phase === "design-review";
    if (awaitingDesign) {
      const { rework: draftRework, reworkCode: draftReworkCode } = detectRework(engine, pr, issues);
      if (draftRework) return result("revise", draftRework, draftReworkCode);
      return result("review", "Design review", "design-review", { readyForReview: true });
    }
    return result("working", "Designing", "designing");
  }

  // 2. Blocked PRs wait on a maintainer decision, never Merging or To review.
  if (isBlocked) return result("working", "Blocked", "blocked");

  // Extract head-SHA-matched mergeQueue entries (stale or unknown entries are ignored).
  // A v1 merge-queue.json may store non-queue hold stages in `prs`; treat those as hold entries.
  const mqPrs = engine?.mergeQueue?.prs ?? [];
  const mqHolds = [...(engine?.mergeQueue?.holds ?? []), ...mqPrs.filter((e) => !MERGE_QUEUE_STAGES.has(e.stage))];
  const queueEntry = mqPrs.find(
    (e) => e.pr === pr && e.stage !== "unknown" && MERGE_QUEUE_STAGES.has(e.stage) && matchesHead(e.head, headSha),
  ) ?? null;
  const holdEntry = mqHolds.find(
    (e) => e.pr === pr && e.stage !== "unknown" && matchesHead(e.head, headSha),
  ) ?? null;

  // 3. Manual or unmanaged/standalone PRs preserve their supported review paths. An approved one is never a bare
  // "Approved" while the merge queue holds it for a reason of its own (such as a `Working` label): it shows the hold.
  if (manual || !managed) {
    if (conflicting) return result("revise", "Merge conflict", "conflict");
    if (verdict === "fail") return result("revise", "Verification failed", "verify-failed");
    if (checks === "fail") return result("revise", "CI failed", "ci-failed");
    if (approved) {
      if (holdEntry && !["awaiting-approval", "stale-approval"].includes(holdEntry.stage)) return heldResult(holdEntry);
      return result("merge", "Approved", "approved");
    }
    if (changesRequested && !states.includes(REVIEW_STATE)) return result("working", "Changes requested", "changes-requested");
    return result("review", "Awaiting review", "awaiting-review", { readyForReview: true });
  }

  // 4. Active or queued automated work wins over PendingReview and over a current approval.
  const { rework, reworkCode, verifierLive, verifierQueued } = detectRework(engine, pr, issues);
  const hasReviewGate = reviewerGateActive(engine?.review);

  // Active rework (implementer or reviewer) always takes precedence.
  if (rework) return result("revise", rework, reworkCode);
  if (hasReviewGate) {
    return result("revise", "Review findings pending", "review-gate");
  }

  // Verifier asked a question (needs-user) -> waits on maintainer even if CI is red.
  if (verdict === "needs-user") return result("review", "Verifier question", "verifier-question", { readyForReview: true });

  // Hard failures: red CI, merge conflict, verifier failure always go to Agents revising (even if approved).
  if (checks === "fail") return result("revise", "CI failed", "ci-failed");
  if (conflicting) return result("revise", "Merge conflict", "conflict");
  if (verdict === "fail") return result("revise", "Verification failed", "verify-failed");

  // Active or queued verifier (when current head does not already have a passing verdict).
  const inNoVerdict = Boolean(engine?.noVerdict?.some((x) => x.pr === pr));
  if (verdict !== "pass" && (verifierLive || verifierQueued || inNoVerdict)) {
    const queuedOnly = verifierQueued && !verifierLive;
    return result("working", queuedOnly ? "Verification queued" : "Verifying", queuedOnly ? "verification-queued" : "verifying", { verifying: true });
  }

  // 5. Merging: accepted into mergeQueue.prs for the current head (preserves syncing with pending CI, next, backing-off, held).
  if (queueEntry) {
    const { reason, variant, vars } = queueReason(queueEntry, checks);
    return result("merge", reason, MERGE_QUEUE_STAGES.has(queueEntry.stage) ? queueEntry.stage : "merging", { inMergeQueue: true, variant, vars });
  }

  // Head-matched hold entry: awaiting-approval / stale-approval means maintainer approval is next, unless the PR is
  // already approved at its head (`approved`): then the hold only lags a tick behind and the PR is Merging;
  // other hold stages (e.g. waiting, refused, checks) stay in Agents revising.
  if (holdEntry) {
    if (holdEntry.stage === "awaiting-approval" || holdEntry.stage === "stale-approval") {
      if (approved) return result("merge", "Approved", "approved");
      return result("review", holdEntry.stage === "stale-approval" ? "Approved an older commit" : "Awaiting approval", holdEntry.stage, { readyForReview: true });
    }
    return heldResult(holdEntry);
  }

  // Approved without a mergeQueue.prs or hold entry:
  // Without engine queue data (or no hold record), fall back to Merging if checks are not pending.
  if (approved) {
    if (checks === "pending") {
      return result("working", "Pending CI", "pending-ci");
    }
    return result("merge", "Approved", "approved");
  }

  // 6. Pending CI or missing verdict outside the merge queue stays with automated work.
  if (checks === "pending") return result("working", "Pending CI", "pending-ci");
  // With an engine merge-queue record, a missing verdict (null) is no pass: only a head-matched hold or a verifier pass
  // lists the PR. Without a record, null means verdicts are off and the PR falls through to step 7. Callers pass an
  // engine object even when no engine state exists, so the record, not the object, marks engine data.
  if (verdict === "none" || (verdict === null && engine?.mergeQueue != null)) return result("working", "Awaiting verification", "awaiting-verification");

  // Changes requested on current head (when not re-submitted with PendingReview).
  if (changesRequested && !states.includes(REVIEW_STATE)) {
    return result("working", "Changes requested", "changes-requested");
  }

  // Working state without PendingReview and without a passing verdict stays in Agents revising.
  if (states.includes(WORKING_STATE) && !states.includes(REVIEW_STATE) && verdict !== "pass") {
    return result("working", "Agent working", "agent-working");
  }

  // Other non-review states (e.g. PendingDesign after accept without PendingReview).
  if (states.length > 0 && !states.includes(REVIEW_STATE) && !states.includes(WORKING_STATE)) {
    return result("working", "In progress", "in-progress");
  }

  // 7. To review: green checks, no conflict, passing verdict (or verdicts off), no active/queued work.
  return result("review", "Awaiting approval", "awaiting-approval", { readyForReview: true });
}
