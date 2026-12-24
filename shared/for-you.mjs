// Shared, pure For you classifier (zero Node imports).
// Turns one repository's open PR facts and engine inbox, runs, queued jobs and noVerdict into
// `{ needsYou: { items, counts, total }, inFlight }`.
// Used by the board server, CLI status (`workflow/lib/status.mjs`) and shared panel helpers.
import { placePrReview } from "./review-placement.mjs";

export const FOR_YOU_CATEGORIES = ["question", "approval", "run", "pr"];

// In-flight stages ordered by distance to merge (closest first).
export const IN_FLIGHT_STAGES = [
  "merging",
  "syncing",
  "next",
  "backing-off",
  "held",
  "approved",
  "verifying",
  "pending-ci",
  "queued",
  "reviewing",
  "coding",
  "conflict",
  "ci-failed",
  "verify-failed",
  "changes-requested",
  "designing",
  "blocked",
];

const STAGE_RANK = new Map(IN_FLIGHT_STAGES.map((stage, idx) => [stage, idx]));
const MERGE_QUEUE_STAGES = new Set(["merging", "syncing", "next", "backing-off", "held"]);

const CODE_TO_STAGE = {
  merging: "merging",
  syncing: "syncing",
  next: "next",
  "backing-off": "backing-off",
  held: "held",
  approved: "approved",
  verifying: "verifying",
  "verification-queued": "verifying",
  "awaiting-verification": "verifying",
  "pending-ci": "pending-ci",
  "fix-queued": "queued",
  "ci-fix-queued": "queued",
  "sync-queued": "queued",
  "review-queued": "queued",
  "review-fix-queued": "queued",
  reviewing: "reviewing",
  "review-gate": "reviewing",
  "agent-revising": "coding",
  "agent-working": "coding",
  "in-progress": "coding",
  conflict: "conflict",
  "ci-failed": "ci-failed",
  "verify-failed": "verify-failed",
  "changes-requested": "changes-requested",
  designing: "designing",
  blocked: "blocked",
};

// FIFO order for merge-queue entries: `position`, else `enqueuedAt`, then PR number.
export function queueCompare(a, b) {
  const atA = a.enqueuedAt ? Date.parse(a.enqueuedAt) : NaN;
  const atB = b.enqueuedAt ? Date.parse(b.enqueuedAt) : NaN;
  return (a.position ?? Infinity) - (b.position ?? Infinity)
    || (Number.isFinite(atA) && Number.isFinite(atB) ? atA - atB : 0)
    || a.pr - b.pr;
}

function matchesHead(entryHead, headSha) {
  if (!headSha) return true;
  return Boolean(entryHead) && entryHead === headSha;
}

function resolveBinding(bindings, pr, issues) {
  if (!bindings) return null;
  if (typeof bindings === "function") return bindings(pr, issues) ?? null;
  if (bindings instanceof Map) {
    for (const issue of issues) {
      if (bindings.has(issue)) return bindings.get(issue) ?? null;
    }
    return null;
  }
  if (Array.isArray(bindings)) {
    return bindings.find((b) => b && ((b.issue != null && issues.includes(b.issue)) || (b.pr != null && b.pr === pr))) ?? null;
  }
  return null;
}

function resolveReview(reviews, pr) {
  if (!reviews) return null;
  if (typeof reviews === "function") return reviews(pr) ?? null;
  if (reviews instanceof Map) return reviews.get(pr) ?? null;
  if (Array.isArray(reviews)) return reviews.find((r) => r?.pr === pr) ?? null;
  return null;
}

function newestFirst(items, getAt) {
  return [...items].sort((a, b) => String(getAt(b) ?? "").localeCompare(String(getAt(a) ?? "")));
}

function stageForCode(code) {
  return Object.hasOwn(CODE_TO_STAGE, code) ? CODE_TO_STAGE[code] : "coding";
}

function prIssuesOf(p) {
  if (Array.isArray(p.issues)) return [...p.issues];
  if (Array.isArray(p.engine?.issues)) return [...p.engine.issues];
  return [];
}

function classifyInbox(permissions, decisions) {
  const questionItems = [];
  const approvalItems = [];
  const runItems = [];

  for (const ask of permissions) {
    // Same test as isQuestionAsk (workflow/lib/engine/answer-target.mjs): an older ask carries only rule "question".
    const isQuestion = ask.kind === "question" || ask.rule === "question" || Boolean(ask.question);
    const category = isQuestion ? "question" : "approval";
    const item = { key: `p:${ask.run}:${ask.request}`, category, kind: "permission", ask };
    if (isQuestion) questionItems.push(item);
    else approvalItems.push(item);
  }

  for (const decision of decisions) {
    const isAsk = decision.kind === "ask";
    const category = isAsk ? "question" : "run";
    const item = { key: `d:${decision.id}`, category, kind: "decision", decision };
    if (isAsk) questionItems.push(item);
    else runItems.push(item);
  }

  return { questionItems, approvalItems, runItems };
}

function buildQueueIndex(mergeQueue) {
  const mqPrs = mergeQueue?.prs ?? [];
  const mqHolds = [...(mergeQueue?.holds ?? []), ...mqPrs.filter((e) => !MERGE_QUEUE_STAGES.has(e.stage))];
  const orderedQueue = mqPrs
    .filter((e) => e.stage !== "unknown" && MERGE_QUEUE_STAGES.has(e.stage))
    .slice()
    .sort(queueCompare);
  const queuePositions = new Map();
  orderedQueue.forEach((e, idx) => {
    queuePositions.set(e.pr, e.position ?? (idx + 1));
  });
  return { mqPrs, mqHolds, queuePositions };
}

function mergeFactsFor(queueEntry, holdEntry, prNum, queuePositions, paused) {
  const mergeEntry = queueEntry ?? holdEntry;
  if (!mergeEntry) return null;
  const position = queueEntry ? (queuePositions.get(prNum) ?? queueEntry.position ?? null) : null;
  return {
    why: mergeEntry.why ?? null,
    until: mergeEntry.until ?? null,
    step: mergeEntry.step ?? null,
    attempts: mergeEntry.attempts ?? null,
    position,
    paused: paused ?? null,
  };
}

function buildPrEngine(p, prNum, issues, ctx) {
  const base = p.engine ?? {};
  return {
    ...base,
    mergeQueue: base.mergeQueue !== undefined ? base.mergeQueue : ctx.mergeQueue,
    runs: base.runs !== undefined ? base.runs : ctx.runs,
    queued: base.queued !== undefined ? base.queued : ctx.queued,
    noVerdict: base.noVerdict !== undefined ? base.noVerdict : ctx.noVerdict,
    binding: base.binding !== undefined ? base.binding : resolveBinding(ctx.bindings, prNum, issues),
    review: base.review !== undefined ? base.review : resolveReview(ctx.reviews, prNum),
    issues,
  };
}

function findQueueEntries(ctx, prNum, headSha) {
  const queueEntry = ctx.mqPrs.find(
    (e) => e.pr === prNum && e.stage !== "unknown" && MERGE_QUEUE_STAGES.has(e.stage) && matchesHead(e.head, headSha),
  ) ?? null;
  const holdEntry = ctx.mqHolds.find(
    (e) => e.pr === prNum && e.stage !== "unknown" && matchesHead(e.head, headSha),
  ) ?? null;
  return { queueEntry, holdEntry };
}

function needsYouHoldFor(placed, holdEntry, queueEntry) {
  // CLI needsYou hold rule (workflow/lib/status.mjs): a head-matched merge hold with needsYou surfaces in Needs you
  // when the PR is not in the merge column and has no active rework. An outside-APM PR has no implementer to do
  // rework, so its hold waits on the maintainer.
  const entry = holdEntry ?? queueEntry;
  if (!entry || !entry.needsYou || placed.column === "merge") return null;
  const activeRework = placed.column === "revise" && placed.code !== "held" && !entry.outside;
  return activeRework ? null : entry;
}

function classifyPr(p, index, ctx) {
  const prNum = p.pr;
  const issues = prIssuesOf(p);
  const headSha = p.headSha ?? null;
  const title = p.title ?? null;
  const updatedAt = p.updatedAt ?? null;

  const engine = buildPrEngine(p, prNum, issues, ctx);
  const placed = placePrReview({ ...p, pr: prNum, headSha, engine });
  const { queueEntry, holdEntry } = findQueueEntries(ctx, prNum, headSha);

  if (placed.readyForReview) {
    return {
      needsYouItem: {
        key: `pr:${prNum}`,
        category: "pr",
        kind: "pr",
        pr: prNum,
        title,
        reason: placed.reason,
        code: placed.code,
        draft: Boolean(p.isDraft),
        issues,
        updatedAt,
        hold: holdEntry,
      },
    };
  }

  const holdForNeedsYou = needsYouHoldFor(placed, holdEntry, queueEntry);
  if (holdForNeedsYou) {
    return {
      needsYouItem: {
        key: `pr:${prNum}`,
        category: "pr",
        kind: "mergeHold",
        pr: prNum,
        title: title ?? holdForNeedsYou.title ?? null,
        reason: holdForNeedsYou.why || placed.reason,
        entry: holdForNeedsYou,
      },
    };
  }

  return {
    inFlightEntry: {
      index,
      queueEntry,
      row: {
        pr: prNum,
        title,
        stage: stageForCode(placed.code),
        reason: placed.reason,
        position: 0,
        merge: mergeFactsFor(queueEntry, holdEntry, prNum, ctx.queuePositions, ctx.mergeQueue?.paused),
        issues,
        updatedAt,
      },
    },
  };
}

function appendOrphanHolds(prItems, seenPrs, mqPrs, mergeQueue) {
  for (const entry of [...mqPrs, ...(mergeQueue?.holds ?? [])]) {
    if (!entry || !entry.needsYou || entry.stage === "unknown") continue;
    if (seenPrs.has(entry.pr)) continue;
    seenPrs.add(entry.pr);
    prItems.push({
      key: `pr:${entry.pr}`,
      category: "pr",
      kind: "mergeHold",
      pr: entry.pr,
      title: entry.title ?? null,
      reason: entry.why || "Held",
      entry,
    });
  }
}

function sortInFlight(entries) {
  entries.sort((a, b) => {
    const stageDiff = (STAGE_RANK.get(a.row.stage) ?? IN_FLIGHT_STAGES.length)
      - (STAGE_RANK.get(b.row.stage) ?? IN_FLIGHT_STAGES.length);
    if (stageDiff !== 0) return stageDiff;
    if (Boolean(a.queueEntry) !== Boolean(b.queueEntry)) {
      return a.queueEntry ? -1 : 1;
    }
    if (a.queueEntry && b.queueEntry) {
      const qDiff = queueCompare(a.queueEntry, b.queueEntry);
      if (qDiff !== 0) return qDiff;
    }
    return a.index - b.index;
  });
  return entries.map((entry, idx) => ({ ...entry.row, position: idx }));
}

export function classifyForYou(input = {}) {
  const {
    prs = [],
    decisions = [],
    permissions = [],
    mergeQueue = null,
    runs = [],
    queued = [],
    noVerdict = [],
    bindings = null,
    reviews = null,
  } = input ?? {};

  const { questionItems, approvalItems, runItems } = classifyInbox(permissions, decisions);
  const { mqPrs, mqHolds, queuePositions } = buildQueueIndex(mergeQueue);
  const ctx = { mergeQueue, runs, queued, noVerdict, bindings, reviews, mqPrs, mqHolds, queuePositions };

  const prItems = [];
  const seenPrs = new Set();
  const inFlightEntries = [];

  for (let i = 0; i < prs.length; i++) {
    const p = prs[i];
    if (seenPrs.has(p.pr)) continue;
    seenPrs.add(p.pr);
    const classified = classifyPr(p, i, ctx);
    if (classified.needsYouItem) prItems.push(classified.needsYouItem);
    else inFlightEntries.push(classified.inFlightEntry);
  }

  appendOrphanHolds(prItems, seenPrs, mqPrs, mergeQueue);

  const itemAt = (item) => (item.kind === "permission" ? item.ask?.at : item.decision?.at);
  const items = [
    ...newestFirst(questionItems, itemAt),
    ...newestFirst(approvalItems, itemAt),
    ...newestFirst(runItems, itemAt),
    ...prItems,
  ];
  const counts = {
    question: questionItems.length,
    approval: approvalItems.length,
    run: runItems.length,
    pr: prItems.length,
  };
  const total = counts.question + counts.approval + counts.run + counts.pr;

  // The 2 newest merges of the record's tail. A PR in this list never shows in In flight.
  const recentlyMerged = (Array.isArray(mergeQueue?.merged) ? mergeQueue.merged : [])
    .filter((m) => Number.isFinite(m?.pr))
    .map((m) => ({ pr: m.pr, title: m.title ?? null, sha: m.sha ?? null, at: typeof m.at === "number" ? new Date(m.at).toISOString() : String(m.at) }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 2);
  const mergedPrs = new Set(recentlyMerged.map((m) => m.pr));

  return {
    needsYou: { items, counts, total },
    inFlight: sortInFlight(inFlightEntries.filter((e) => !mergedPrs.has(e.row.pr))),
    recentlyMerged,
  };
}
