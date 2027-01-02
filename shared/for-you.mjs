// Shared, pure For you classifier (zero Node imports).
// Turns one repository's open PR facts and engine inbox, runs, queued jobs and noVerdict into
// `{ needsYou: { items, counts, total }, inFlight }`.
// Used by the board server, CLI status (`workflow/lib/status.mjs`) and shared panel helpers.
import { LIVE_RUN_STATES, placePrReview } from "./review-placement.mjs";
import { isMachineDecision } from "./machine.mjs";

export const FOR_YOU_CATEGORIES = ["question", "approval", "run", "pr", "followUp"];

// A follow-up gives one item when its latest report needs the maintainer (`needs-attention` or `done`) and came
// strictly after `seenAt`. The key holds the report time, so a later report is a new card.
const FOLLOW_UP_ATTENTION = new Set(["needs-attention", "done"]);
function classifyFollowUps(followUps = [], isAutopilot) {
  const items = [];
  for (const f of followUps) {
    const report = Array.isArray(f.reports) ? f.reports.at(-1) : null;
    if (!report || !FOLLOW_UP_ATTENTION.has(report.status)) continue;
    const seen = f.seenAt ? Date.parse(f.seenAt) : NaN;
    if (Number.isFinite(seen) && !(Date.parse(report.at) > seen)) continue;
    items.push({
      key: `f:${f.id}:${report.at}`,
      category: "followUp",
      kind: "followUp",
      followUp: { id: f.id, title: f.title, subject: f.subject ?? null },
      report,
      ...(isAutopilot ? { supervisorStatus: OUT_OF_SCOPE } : {}),
    });
  }
  return items.sort((a, b) => String(b.report.at).localeCompare(String(a.report.at)));
}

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

function waitKindForQueuedJob(job) {
  if (job?.phase === "ci-fix") return "ci-fix";
  if (job?.phase === "sync-main") return "sync";
  if (job?.phase === "review-fix") return "review-fix";
  if (job?.role === "reviewer") return "review";
  return "fix";
}

function waitKindForInboxItem(item) {
  if (item?.kind === "ci-fix") return "ci-fix";
  if (item?.kind === "sync-main") return "sync";
  if (item?.kind === "review-fix") return "review-fix";
  return "fix";
}

// The wait of a queued row: its kind, its 1-based place in the engine queued list
// (null for a binding inbox item) and the first admission refusal (or null).
// The position follows queue.json order and never sorts.
function matchesQueuedJob(job, pr, issues) {
  if (!job) return false;
  if (job.pr != null && job.pr === pr) return true;
  if (job.issue != null && issues.includes(job.issue)) return true;
  return false;
}
// A raw queue.json entry keeps its admission refusal at the top level (`reasons` beside `job`,
// as `normalizeQueued` in workflow/lib/engine/cli.mjs reads it); a flat entry keeps it on the job.
const firstReasonsOf = (rawEntry, job) => {
  if (Array.isArray(rawEntry?.reasons)) return rawEntry.reasons;
  if (Array.isArray(job?.reasons)) return job.reasons;
  return [];
};
const firstFactOf = (rawEntry, job) => {
  if (Array.isArray(rawEntry?.reasonFacts)) return rawEntry.reasonFacts[0] ?? null;
  if (Array.isArray(job?.reasonFacts)) return job.reasonFacts[0] ?? null;
  return null;
};
const withFact = (base, fact) => (fact ? { ...base, fact } : base);
function waitForQueued(engine, pr, issues) {
  const raw = Array.isArray(engine?.queued) ? engine.queued : [];
  const flat = raw.map((j) => j?.job ?? j);
  const idx = flat.findIndex((j) => j && j.role !== "verifier" && matchesQueuedJob(j, pr, issues));
  if (idx >= 0) {
    const job = flat[idx];
    const reasons = firstReasonsOf(raw[idx], job);
    const fact = firstFactOf(raw[idx], job);
    return withFact({ kind: waitKindForQueuedJob(job), position: idx + 1, why: reasons.length ? reasons[0] : null }, fact);
  }
  const inboxItem = engine?.binding?.inbox?.length ? engine.binding.inbox[0] : null;
  if (inboxItem) {
    const facts = engine?.binding?.refusal?.reasonFacts;
    const fact = Array.isArray(facts) && facts.length ? (facts[0] ?? null) : null;
    return withFact({ kind: waitKindForInboxItem(inboxItem), position: null, why: null }, fact);
  }
  return null;
}

function prIssuesOf(p) {
  if (Array.isArray(p.issues)) return [...p.issues];
  if (Array.isArray(p.engine?.issues)) return [...p.engine.issues];
  return [];
}

const OUT_OF_SCOPE = { state: "out-of-scope", note: null, at: null };
const PENDING = { state: "pending", note: null, at: null };

function permissionSupervisorStatus(ask, supervisorInbox) {
  const key = `p:${ask.run}:${ask.request}`;
  const hit = supervisorInbox?.byKey?.[key];
  if (hit) return hit;
  const isQuestion = ask.kind === "question" || ask.rule === "question" || Boolean(ask.question);
  if (isQuestion || ask.run === "supervisor" || ask.run === "overseer" || ask.role === "supervisor") return OUT_OF_SCOPE;
  if (ask.held === "intake-file") {
    if (ask.supervisor) return { state: "escalated", note: ask.supervisor.note ?? null, at: ask.supervisor.at ?? null };
    return OUT_OF_SCOPE;
  }
  if (ask.supervisor) return { state: "escalated", note: ask.supervisor.note ?? null, at: ask.supervisor.at ?? null };
  return PENDING;
}

function decisionSupervisorStatus(d, supervisorInbox) {
  const hit = supervisorInbox?.byKey?.[`d:${d.id}`];
  if (hit) return hit;
  if ((d.notifySupervisor ?? d.notifyOverseer) === false) return OUT_OF_SCOPE;
  const allOptsMaintainerOnly = Array.isArray(d.options) && d.options.length > 0 && d.options.every((o) => Boolean(o.maintainerOnly));
  if (d.maintainerOnly || allOptsMaintainerOnly) {
    if (d.recommendation) return { state: "escalated", note: d.recommendation.why ?? null, at: d.recommendation.at ?? null };
    return OUT_OF_SCOPE;
  }
  if (d.recommendation) return { state: "escalated", note: d.recommendation.why ?? null, at: d.recommendation.at ?? null };
  return PENDING;
}

function prSupervisorStatus(p, placed, headSha, supervisorInbox) {
  const outOfScope = Boolean(p.isDraft)
    || placed.code === "design-review"
    || placed.code === "verifier-question"
    || Boolean(p.manual)
    || p.managed === false
    || placed.code === "awaiting-review"
    || !headSha;
  if (outOfScope) return OUT_OF_SCOPE;
  const hit = supervisorInbox?.byKey?.[`pr:${p.pr}:${headSha}`];
  if (hit) return hit;
  // The maintainer account wrote this PR and the supervisor cannot approve it: no entry means nothing to show.
  return p.mine === true ? OUT_OF_SCOPE : (supervisorInbox?.quietPrStatus ?? PENDING);
}

function classifyInbox(permissions, decisions, isAutopilot, supervisorInbox) {
  const questionItems = [];
  const approvalItems = [];
  const runItems = [];

  for (const ask of permissions) {
    // Same test as isQuestionAsk (workflow/lib/engine/answer-target.mjs): an older ask carries only rule "question".
    const isQuestion = ask.kind === "question" || ask.rule === "question" || Boolean(ask.question);
    const category = isQuestion ? "question" : "approval";
    const item = {
      key: `p:${ask.run}:${ask.request}`,
      category,
      kind: "permission",
      ask,
      ...(isAutopilot ? { supervisorStatus: permissionSupervisorStatus(ask, supervisorInbox) } : {}),
    };
    if (isQuestion) questionItems.push(item);
    else approvalItems.push(item);
  }

  for (const decision of decisions) {
    const isAsk = decision.kind === "ask";
    const category = isAsk ? "question" : "run";
    const item = {
      key: `d:${decision.id}`,
      category,
      kind: "decision",
      decision,
      ...(isAutopilot ? { supervisorStatus: decisionSupervisorStatus(decision, supervisorInbox) } : {}),
    };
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

function reviewersFactsOf(review) {
  if (!review || !review.planned) return null;
  const slots = Array.isArray(review.slots) ? review.slots : [];
  const open = slots.filter((s) => s && s.status !== "returned" && s.status !== "skipped");
  if (!open.length) return null;
  return { open: open.length, planned: review.planned, statuses: open.map((s) => s.status) };
}

function inboxFactsOf(binding) {
  if (!binding?.inbox?.length) return null;
  const kinds = [...new Set(binding.inbox.map((e) => e?.kind).filter(Boolean))];
  const facts = Array.isArray(binding.refusal?.reasonFacts) ? binding.refusal.reasonFacts : [];
  return { count: binding.inbox.length, kinds, refusal: facts.length ? (facts[0] ?? null) : null };
}

const baseMergeFacts = (mergeEntry, position, paused) => ({
  why: mergeEntry.why ?? null,
  clears: mergeEntry.clears ?? null,
  until: mergeEntry.until ?? null,
  step: mergeEntry.step ?? null,
  attempts: mergeEntry.attempts ?? null,
  position,
  paused: paused ?? null,
});
const attachStructuredFacts = (out, mergeEntry, engine) => {
  if (mergeEntry.code != null) out.code = mergeEntry.code;
  const reviewers = reviewersFactsOf(engine?.review);
  if (reviewers) out.reviewers = reviewers;
  const inbox = inboxFactsOf(engine?.binding);
  if (inbox) out.inbox = inbox;
  return out;
};
function mergeFactsFor(queueEntry, holdEntry, prNum, ctx, engine = null) {
  const mergeEntry = queueEntry ?? holdEntry;
  if (!mergeEntry) return null;
  const position = queueEntry ? (ctx?.queuePositions?.get(prNum) ?? queueEntry.position ?? null) : null;
  return attachStructuredFacts(baseMergeFacts(mergeEntry, position, ctx?.mergeQueue?.paused ?? null), mergeEntry, engine);
}

// The Approved stamp fact (docs/design.md 2.3.2a). Set only while the approval holds at the current head: a merge entry
// whose `approvedHead` differs from the head gives none (a stale approval). The stages that follow an approval stamp
// without a record; a `held` row needs a head-matched record. The stage rule comes first: a head-matched record on a
// `ci-failed`, `conflict` or `blocked` row (the engine keeps `approvedHead` on every hold) gives no fact. `by` and `via`
// stay null when the record lacks them. `head` is the head the fact holds at, so a client that shows another head drops it.
const APPROVED_STAGES = new Set(["approved", "next", "syncing", "merging", "backing-off"]);
function approvalOf(stage, entry, headSha) {
  const head = headSha ?? entry?.head ?? null;
  const at = entry?.approvedHead ?? null;
  if (at && head && at !== head) return null;
  const matched = Boolean(at && head && at === head);
  if (!(APPROVED_STAGES.has(stage) || (stage === "held" && matched))) return null;
  return { by: matched ? entry.approvedBy ?? null : null, via: matched ? entry.approvedVia ?? null : null, head };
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
  // A `Working` hold that no agent can clear (Manual or outside, needsYou) has no rework either: red CI or a conflict on
  // such a PR must not hide it.
  const noAgent = entry.outside || (entry.code === "working" && entry.needsYou);
  const activeRework = placed.column === "revise" && placed.code !== "held" && !noAgent;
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
    // Only the row the supervisor handled draws a stamp (client/NeedsYou.tsx); a PR that still waits on the maintainer has none.
    const supervisorStatus = ctx.isAutopilot ? prSupervisorStatus(p, placed, headSha, ctx.supervisorInbox) : null;
    const approval = supervisorStatus?.state === "handled" ? approvalOf("held", holdEntry ?? queueEntry, headSha) : null;
    return {
      needsYouItem: {
        key: `pr:${prNum}`,
        category: "pr",
        kind: "pr",
        pr: prNum,
        title,
        reason: placed.reason,
        reasonMsg: placed.reasonMsg,
        code: placed.code,
        draft: Boolean(p.isDraft),
        issues,
        updatedAt,
        hold: holdEntry,
        ...(approval ? { approval } : {}),
        ...(supervisorStatus ? { supervisorStatus } : {}),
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
        // The bare hold `why` is free engine text: the client shows it as it is.
        ...(holdForNeedsYou.why ? {} : { reasonMsg: placed.reasonMsg }),
        entry: holdForNeedsYou,
        ...(ctx.isAutopilot ? { supervisorStatus: OUT_OF_SCOPE } : {}),
      },
    };
  }

  const stage = stageForCode(placed.code);
  const approval = approvalOf(stage, queueEntry ?? holdEntry, headSha);
  return {
    inFlightEntry: {
      index,
      queueEntry,
      row: {
        pr: prNum,
        title,
        stage,
        reason: placed.reason,
        reasonMsg: placed.reasonMsg,
        position: 0,
        merge: mergeFactsFor(queueEntry, holdEntry, prNum, ctx, engine),
        wait: stage === "queued" ? waitForQueued(engine, prNum, issues) : null,
        issues,
        updatedAt,
        ...(approval ? { approval } : {}),
      },
    },
  };
}

function appendOrphanHolds(prItems, seenPrs, mqPrs, mergeQueue, isAutopilot) {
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
      ...(entry.why ? {} : { reasonMsg: { key: "kit.forYou.reason.held" } }),
      entry,
      ...(isAutopilot ? { supervisorStatus: OUT_OF_SCOPE } : {}),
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

function filterHandled(isAutopilot, supervisorInbox, items) {
  if (!isAutopilot || !Array.isArray(supervisorInbox?.handled) || !supervisorInbox.handled.length) return [];
  const activeKeys = new Set(items.map((it) => it.key));
  const activePrs = new Set(items.filter((it) => it.kind === "pr" || it.kind === "mergeHold").map((it) => it.pr));
  return newestFirst(
    supervisorInbox.handled.filter((h) => h && !activeKeys.has(h.key) && !(h.kind === "pr" && h.pr != null && activePrs.has(h.pr))),
    (h) => h.at,
  );
}

// The supervisor states that still wait on the supervisor or are done: such a card stays in the list but adds no count
// (workflow/spec/merge.md, section 3b). A card with no supervisor status (idle, copilot, older feed) counts.
const UNCOUNTED_STATES = new Set(["pending", "handled"]);

// The per-category counts and the total of Needs you items: one pass, used by the server feed and the client after a local drop.
export function countNeedsYou(items) {
  const counts = Object.fromEntries(FOR_YOU_CATEGORIES.map((c) => [c, 0]));
  for (const it of items) if (!UNCOUNTED_STATES.has(it.supervisorStatus?.state)) counts[it.category]++;
  const total = FOR_YOU_CATEGORIES.reduce((n, c) => n + counts[c], 0);
  return { counts, total };
}

// The optional facts of a Recently merged row that the record carries: the diff facts, the priority, the Epic tag and the
// rework count. A fact the record lacks stays out, so a record of an older engine keeps its shape.
const MERGED_FACTS = ["commits", "additions", "deletions", "priority", "epic", "rework"];
const mergedFacts = (m) => Object.fromEntries(MERGED_FACTS.filter((k) => m[k] != null).map((k) => [k, m[k]]));

function liveIssues(prs, runs) {
  const linked = new Set(prs.flatMap(prIssuesOf));
  const rows = new Map();
  for (const { ref, role, state, title, agentId } of runs) {
    const issue = ref?.issue;
    if (!issue || ref.pr != null || linked.has(issue) || !LIVE_RUN_STATES.has(state)) continue;
    if (role !== "planner" && role !== "implementer") continue;
    if (rows.get(issue)?.stage === "coding") continue;
    const stage = role === "implementer" ? "coding" : "planning";
    rows.set(issue, { issue, stage, title: title ?? null, agentId: agentId ?? null });
  }
  return [...rows.values()].sort((a, b) => a.stage.localeCompare(b.stage) || a.issue - b.issue);
}

// The board shows a machine decision on the Machine page only (docs/board.md). The CLI has no such page, so the filter is opt-in.
const boardDecisions = (input, decisions) => (input?.excludeMachineDecisions ? decisions.filter((d) => !isMachineDecision(d)) : decisions);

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
    supervisorMode = null,
    supervisorInbox = null,
  } = input ?? {};

  const isAutopilot = supervisorMode === "autopilot";
  const followUpItems = classifyFollowUps(input?.followUps, isAutopilot);
  const { questionItems, approvalItems, runItems } = classifyInbox(permissions, boardDecisions(input, decisions), isAutopilot, supervisorInbox);
  const { mqPrs, mqHolds, queuePositions } = buildQueueIndex(mergeQueue);
  const ctx = { mergeQueue, runs, queued, noVerdict, bindings, reviews, mqPrs, mqHolds, queuePositions, isAutopilot, supervisorInbox };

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

  appendOrphanHolds(prItems, seenPrs, mqPrs, mergeQueue, isAutopilot);

  const itemAt = (item) => (item.kind === "permission" ? item.ask?.at : item.decision?.at);
  const items = [
    ...newestFirst(questionItems, itemAt),
    ...newestFirst(approvalItems, itemAt),
    ...newestFirst(runItems, itemAt),
    ...prItems,
    ...followUpItems,
  ];
  const { counts, total } = countNeedsYou(items);
  const handled = filterHandled(isAutopilot, supervisorInbox, items);

  // The 2 newest merges of the record's tail. A PR in this list never shows in In flight.
  const recentlyMerged = (Array.isArray(mergeQueue?.merged) ? mergeQueue.merged : [])
    .filter((m) => Number.isFinite(m?.pr))
    .map((m) => ({ pr: m.pr, title: m.title ?? null, sha: m.sha ?? null, at: typeof m.at === "number" ? new Date(m.at).toISOString() : String(m.at), ...mergedFacts(m) }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 2);
  const mergedPrs = new Set(recentlyMerged.map((m) => m.pr));

  return {
    needsYou: { items, handled, counts, total },
    inFlight: sortInFlight(inFlightEntries.filter((e) => !mergedPrs.has(e.row.pr))),
    inFlightIssues: liveIssues(prs, runs),
    recentlyMerged,
  };
}
