// Autopilot supervisor card status derivation and bounded outcome persistence (workflow/spec/supervisor.md).
//
// Reads only local engine state (supervisor.json, supervisor-dead-letters.jsonl, supervisor-session.json, decisions,
// live permissions and snapshot.json) — never event logs, run archives, ended-run day folders, or usage files.
import { hhmm, localDateTime, resolveTimeZone, sameLocalDay } from "../../../shared/time-zone.mjs";
import { stateOf } from "./state/index.mjs";

export const SUPERVISOR_HANDLED_MS = 10 * 60_000;
export const SUPERVISOR_OUTCOME_KEEP_MS = 24 * 3600_000;
const MAX_OUTCOMES = 200;

const tsOf = (iso) => {
  if (typeof iso !== "string") return -Infinity;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : -Infinity;
};

// `extra` may add `noteMsg` (the wire message of the note: the board localizes it and falls back to `note`) and `details`
// (the raw text behind a plain note). Both stay off the object when absent.
const statusOf = (state, note = null, at = null, extra = null) => ({
  state,
  note: note ? String(note) : null,
  at: at ?? null,
  ...(extra?.noteMsg ? { noteMsg: extra.noteMsg } : {}),
  ...(extra?.details ? { details: String(extra.details) } : {}),
});

// The plain card note of a PR that the supervisor did not approve: the message key and the English fallback text. The key
// is `kit.forYou.supervisor.skipped` after a skip ack, else `kit.forYou.supervisor.approveFailed.<code>` of the gate code (`other` for a
// code that is unknown or missing, as in an older outcome).
export const SUPERVISOR_SKIP_NOTE = { key: "kit.forYou.supervisor.skipped", text: "The supervisor did not approve: {reason}. Review this PR." };
export const SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE = {
  key: "kit.forYou.supervisor.approveFailed.changes-requested-review",
  text: "{reviewer} requested changes on {head}. Approve this head, or dismiss the review.",
};
export const SUPERVISOR_FAILED_NOTES = {
  "verifier-proof": "The verifier proof is stale. Review this PR or wait for a new verifier run.",
  "head-moved": "The PR head moved while the supervisor approved it. Review the new head.",
  checks: "A check is not green. Wait for the checks, or review this PR.",
  "not-mergeable": "The PR has a conflict and cannot merge. Resolve it, then review this PR.",
  "changes-requested": "The PR has a change request. Approve this head, or dismiss the review.",
  "already-approved": "A maintainer approved this head already. The engine merges it.",
  "self-authored": "The supervisor account wrote this PR and cannot approve it. Approve it yourself.",
  "core-contract": "The core-contract check failed. See the details for the reason and review this PR.",
  other: "The supervisor could not approve this PR. Review this PR.",
};

export const SUPERVISOR_QUIET_NOTES = {
  paused: "Supervisor is paused.",
  pausedUntil: "Supervisor is paused until {time}.",
  exhausted: "Supervisor is out of quota.",
  exhaustedUntil: "Supervisor is out of quota until {time}.",
};

export function quietPendingStatus(quiet, { now = Date.now(), timeZone } = {}) {
  if (!quiet || typeof quiet !== "object") return null;
  const base = quiet.reason === "paused" ? "paused" : "exhausted";
  const untilMs = tsOf(quiet.until);
  if (Number.isFinite(untilMs)) {
    const zone = resolveTimeZone(timeZone).timeZone;
    const time = sameLocalDay(untilMs, now, zone) ? hhmm(untilMs, zone) : localDateTime(quiet.until, zone);
    const kind = `${base}Until`;
    const note = SUPERVISOR_QUIET_NOTES[kind].replace("{time}", () => time);
    return statusOf("pending", note, null, { noteMsg: { key: `kit.forYou.supervisor.quiet.${kind}`, vars: { time } } });
  }
  return statusOf("pending", SUPERVISOR_QUIET_NOTES[base], null, { noteMsg: { key: `kit.forYou.supervisor.quiet.${base}` } });
}

// The message ends the reason with its own full stop, so the reason loses its trailing sentence punctuation. The ack's
// own `reason`, when it has one, stays as the details.
function skipStatus(skipApproval, ackReason, at) {
  const reason = skipApproval.replace(/[\s.,;:!?。]+$/u, "") || skipApproval;
  // A replacer function: a string would read `$&` or `$1` in a free-text reason as a pattern.
  const text = SUPERVISOR_SKIP_NOTE.text.replace("{reason}", () => reason);
  return statusOf("escalated", text, at, { noteMsg: { key: SUPERVISOR_SKIP_NOTE.key, vars: { reason } }, details: ackReason });
}

function failedPrStatus(outcome) {
  const code = Object.hasOwn(SUPERVISOR_FAILED_NOTES, outcome.code) ? outcome.code : "other";
  if (code === "changes-requested" && typeof outcome.vars?.reviewer === "string" && outcome.vars.reviewer && typeof outcome.vars?.head === "string" && outcome.vars.head) {
    const reviewer = outcome.vars.reviewer;
    const head = outcome.vars.head;
    const text = SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE.text
      .replace("{reviewer}", () => reviewer)
      .replace("{head}", () => head);
    return statusOf("failed", text, outcome.at ?? null, {
      noteMsg: { key: SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE.key, vars: { reviewer, head } },
      details: outcome.note ?? null,
    });
  }
  return statusOf("failed", SUPERVISOR_FAILED_NOTES[code], outcome.at ?? null, {
    noteMsg: { key: `kit.forYou.supervisor.approveFailed.${code}` },
    details: outcome.note ?? null,
  });
}

// Prunes supervisor outcomes older than SUPERVISOR_OUTCOME_KEEP_MS (24h) and bounds total count.
export function pruneSupervisorOutcomes(outcomes, now = Date.now()) {
  if (!outcomes || typeof outcomes !== "object") return {};
  const kept = [];
  for (const [key, entry] of Object.entries(outcomes)) {
    if (!entry || typeof entry !== "object") continue;
    const t = tsOf(entry.at);
    if (!Number.isFinite(t)) continue;
    if (now - t > SUPERVISOR_OUTCOME_KEEP_MS) continue;
    kept.push([key, entry, t]);
  }
  if (kept.length > MAX_OUTCOMES) {
    kept.sort((a, b) => b[2] - a[2]);
    kept.length = MAX_OUTCOMES;
  }
  const out = {};
  for (const [key, entry] of kept) out[key] = entry;
  return out;
}

// Lock-safely records one supervisor gate outcome under `outcomes[key]` in `supervisor.json`.
export function recordSupervisorOutcome(stateOrDir, key, entry, now = Date.now()) {
  const at = entry?.at ?? new Date(now).toISOString();
  const nextEntry = { ...entry, at };
  stateOf(stateOrDir).doc("supervisor").update((cur) => {
    const outcomes = pruneSupervisorOutcomes(cur?.outcomes, now);
    outcomes[key] = nextEntry;
    return { ...(cur ?? {}), outcomes };
  });
  return nextEntry;
}

function decisionTitle(d, snap) {
  if (d?.title) return d.title;
  if (d?.ref?.issue) {
    const issue = snap?.issues?.find((i) => i.number === d.ref.issue);
    if (issue?.title) return issue.title;
  }
  if (d?.ref?.pr) {
    const pr = snap?.prs?.find((p) => p.number === d.ref.pr);
    if (pr?.title) return pr.title;
  }
  return null;
}

function isQuestionAskLike(ask) {
  return Boolean(ask && (ask.kind === "question" || ask.rule === "question" || ask.question));
}

function pickNewerLedger(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Math.max(a.first ?? -Infinity, tsOf(a.acked?.at), tsOf(a.dead?.at), tsOf(a.deliveries?.at(-1)));
  const tb = Math.max(b.first ?? -Infinity, tsOf(b.acked?.at), tsOf(b.dead?.at), tsOf(b.deliveries?.at(-1)));
  return tb >= ta ? b : a;
}

function statusFromAck(acked) {
  const at = acked.at ?? null;
  if (acked.by === "engine") {
    if (acked.reason === "quiet-period" || acked.reason === "quiet-period-checked") {
      return statusOf("pending", null, at);
    }
    if (acked.reason === "idle" || acked.reason === "migrated") {
      return statusOf("out-of-scope", null, at);
    }
  }
  const skip = typeof acked.skipApproval === "string" ? acked.skipApproval.trim() : "";
  if (skip) return skipStatus(skip, typeof acked.reason === "string" ? acked.reason.trim() : "", at);
  return statusOf("escalated", acked.reason || null, at);
}

function statusFromLedger(entry, deadById) {
  if (!entry) return statusOf("pending");
  if (entry.dead) {
    const dl = deadById.get(entry.id);
    return statusOf("failed", dl?.lastError ?? null, entry.dead.at ?? dl?.deadAt ?? null);
  }
  if (entry.acked) return statusFromAck(entry.acked);
  if (entry.alerted || entry.undeliveredAlerted) {
    const note = entry.undeliveredAlerted && !entry.alerted
      ? "waiting while supervisor was busy"
      : "still pending after supervisor retries";
    const at = Number.isFinite(entry.lastAlert) ? new Date(entry.lastAlert).toISOString() : null;
    return statusOf("escalated", note, at);
  }
  return statusOf("pending", null, entry.deliveries?.at(-1) ?? null);
}

function derivePermissionStatus(ask, outcome, ledgerEntry, deadById) {
  if (isQuestionAskLike(ask) || ask.run === "supervisor" || ask.run === "overseer" || ask.role === "supervisor") {
    return statusOf("out-of-scope");
  }
  if (ask.held === "intake-file") {
    if (ask.supervisor) return statusOf("escalated", ask.supervisor.note ?? null, ask.supervisor.at ?? null);
    return statusOf("out-of-scope");
  }
  const failedOutcome = outcome?.state === "failed" ? outcome : null;
  if (ask.supervisor && tsOf(ask.supervisor.at) >= tsOf(failedOutcome?.at)) {
    return statusOf("escalated", ask.supervisor.note ?? null, ask.supervisor.at ?? null);
  }
  if (failedOutcome) {
    return statusOf("failed", failedOutcome.note ?? null, failedOutcome.at ?? null);
  }
  return statusFromLedger(ledgerEntry, deadById);
}

function newestAgentRejection(d) {
  let rejections = [];
  if (Array.isArray(d.rejections)) rejections = d.rejections;
  else if (d.voided) rejections = [d.voided];
  return [...rejections].reverse().find((r) => r?.answer?.fromAgent === true) ?? null;
}

function matchingDeadBrief(d, deadBriefs) {
  const briefedAgent = d.briefed?.agentId ?? null;
  if (!briefedAgent) return null;
  const briefedAt = tsOf(d.briefed?.at);
  return deadBriefs.find((dl) => {
    if (dl.subject?.agentId !== briefedAgent) return false;
    if (!Array.isArray(dl.subject?.decisions) || !dl.subject.decisions.includes(d.id)) return false;
    if (Number.isFinite(briefedAt) && tsOf(dl.deadAt) < briefedAt) return false;
    return true;
  }) ?? null;
}

function isMaintainerOnlyDecision(d) {
  if (d.maintainerOnly) return true;
  return Array.isArray(d.options) && d.options.length > 0 && d.options.every((o) => Boolean(o.maintainerOnly));
}

function deriveDecisionStatus(d, deadBriefs) {
  if ((d.notifySupervisor ?? d.notifyOverseer) === false) return statusOf("out-of-scope");
  if (isMaintainerOnlyDecision(d)) {
    return d.recommendation
      ? statusOf("escalated", d.recommendation.why ?? null, d.recommendation.at ?? null)
      : statusOf("out-of-scope");
  }
  const agentRej = newestAgentRejection(d);
  const deadBrief = matchingDeadBrief(d, deadBriefs);
  if (agentRej && (!deadBrief || tsOf(agentRej.at) >= tsOf(deadBrief.deadAt))) {
    return statusOf("failed", agentRej.reason ?? null, agentRej.at ?? null);
  }
  if (deadBrief) return statusOf("failed", deadBrief.lastError ?? null, deadBrief.deadAt ?? null);
  if (d.recommendation) return statusOf("escalated", d.recommendation.why ?? null, d.recommendation.at ?? null);
  return statusOf("pending", null, d.briefed?.at ?? null);
}

function derivePrStatus(outcome, ledgerEntry, deadById, quietStatus = null) {
  if (outcome?.state === "handled") return statusOf("handled", outcome.note ?? null, outcome.at ?? null);
  const ledgerStatus = statusFromLedger(ledgerEntry, deadById);
  if (outcome?.state === "failed") {
    // A newer ledger status wins, and the card keeps the raw gate text of the failed approve as its details.
    if (ledgerStatus.state !== "pending" && tsOf(ledgerStatus.at) > tsOf(outcome.at)) {
      const details = [ledgerStatus.details, outcome.note].filter(Boolean).join("\n");
      return details ? { ...ledgerStatus, details } : ledgerStatus;
    }
    return failedPrStatus(outcome);
  }
  if (ledgerStatus.state === "pending" && quietStatus) {
    return statusOf("pending", quietStatus.note, ledgerStatus.at, { noteMsg: quietStatus.noteMsg });
  }
  return ledgerStatus;
}

function indexDeadLetters(deadLetters) {
  const deadById = new Map();
  const deadBriefs = [];
  for (const dl of Array.isArray(deadLetters) ? deadLetters : []) {
    if (!dl || typeof dl !== "object") continue;
    if (dl.kind === "brief") {
      deadBriefs.push(dl);
    } else if (dl.id) {
      const prev = deadById.get(dl.id);
      if (!prev || tsOf(dl.deadAt) >= tsOf(prev.deadAt)) deadById.set(dl.id, dl);
    }
  }
  deadBriefs.sort((a, b) => tsOf(b.deadAt) - tsOf(a.deadAt));
  return { deadById, deadBriefs };
}

function indexLedger(ledger) {
  const permLedger = new Map();
  const reviewLedger = new Map();
  for (const entry of Object.values(ledger ?? {})) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.kind === "permission" && entry.subject?.run && entry.subject?.request) {
      const k = `p:${entry.subject.run}:${entry.subject.request}`;
      permLedger.set(k, pickNewerLedger(permLedger.get(k), entry));
    } else if (entry.kind === "review" && Number.isSafeInteger(entry.subject?.pr) && entry.subject?.head) {
      const k = `pr:${entry.subject.pr}:${entry.subject.head}`;
      reviewLedger.set(k, pickNewerLedger(reviewLedger.get(k), entry));
    }
  }
  return { permLedger, reviewLedger };
}

function permissionOutcomeToHandled(key, entry) {
  return {
    key,
    kind: "permission",
    category: "approval",
    title: entry.title ?? entry.subject ?? null,
    summary: entry.summary ?? entry.note ?? null,
    ref: entry.ref ?? null,
    pr: entry.ref?.pr ?? null,
    head: null,
    at: entry.at,
    supervisorStatus: statusOf("handled", entry.note ?? null, entry.at),
  };
}

function prOutcomeToHandled(key, entry, snap) {
  const prNum = Number.isSafeInteger(entry.pr) ? entry.pr : (entry.ref?.pr ?? null);
  const snapPr = prNum != null ? snap?.prs?.find((p) => p.number === prNum) : null;
  const ref = entry.ref ?? (prNum != null ? { pr: prNum, issue: entry.issue ?? null } : null);
  return {
    key,
    kind: "pr",
    category: "pr",
    title: entry.title ?? snapPr?.title ?? null,
    summary: entry.summary ?? entry.note ?? null,
    ref,
    pr: prNum,
    head: entry.head ?? null,
    at: entry.at,
    supervisorStatus: statusOf("handled", entry.note ?? null, entry.at),
  };
}

function outcomeToHandled(key, entry, snap, now) {
  if (!entry || entry.state !== "handled") return null;
  const t = tsOf(entry.at);
  if (!Number.isFinite(t) || now - t > SUPERVISOR_HANDLED_MS) return null;
  if (entry.kind === "permission" || key.startsWith("p:")) return permissionOutcomeToHandled(key, entry);
  if (entry.kind === "pr" || key.startsWith("pr:")) return prOutcomeToHandled(key, entry, snap);
  return null;
}

function decisionSummary(d) {
  const opt = Array.isArray(d.options) ? d.options.find((o) => o.id === d.answer.option) : null;
  const optText = opt?.label ?? d.answer.option ?? null;
  let summary = optText;
  if (d.answer.note) summary = optText ? `${optText}: ${d.answer.note}` : d.answer.note;
  return { optText, summary: summary ?? null };
}

function decisionToHandled(d, snap, now) {
  if (!d?.id || d.answer?.fromAgent !== true) return null;
  if (d.status !== "answered" && d.status !== "applied") return null;
  const at = d.answer.at ?? d.answer.applied?.at ?? null;
  const t = tsOf(at);
  if (!Number.isFinite(t) || now - t > SUPERVISOR_HANDLED_MS) return null;
  const { optText, summary } = decisionSummary(d);
  return {
    key: `d:${d.id}`,
    kind: "decision",
    category: d.kind === "ask" ? "question" : "run",
    title: decisionTitle(d, snap),
    summary,
    ref: d.ref ?? null,
    pr: d.ref?.pr ?? null,
    head: null,
    at,
    supervisorStatus: statusOf("handled", d.answer.note ?? optText ?? null, at),
  };
}

function collectByKey({ permissions, decisionsList, outcomes, permLedger, reviewLedger, deadById, deadBriefs, quietPrStatus = null }) {
  const byKey = {};
  for (const ask of permissions) {
    if (!ask?.run || !ask?.request) continue;
    const key = `p:${ask.run}:${ask.request}`;
    byKey[key] = derivePermissionStatus(ask, outcomes[key] ?? null, permLedger.get(key) ?? null, deadById);
  }
  for (const d of decisionsList) {
    if (d?.id && d.status === "open") byKey[`d:${d.id}`] = deriveDecisionStatus(d, deadBriefs);
  }
  const prKeys = new Set(reviewLedger.keys());
  for (const key of Object.keys(outcomes)) {
    if (key.startsWith("pr:")) prKeys.add(key);
  }
  for (const key of prKeys) {
    byKey[key] = derivePrStatus(outcomes[key] ?? null, reviewLedger.get(key) ?? null, deadById, quietPrStatus);
  }
  return byKey;
}

function collectHandled({ outcomes, decisionsList, snap, now }) {
  const handled = [];
  for (const [key, entry] of Object.entries(outcomes)) {
    const item = outcomeToHandled(key, entry, snap, now);
    if (item) handled.push(item);
  }
  for (const d of decisionsList) {
    const item = decisionToHandled(d, snap, now);
    if (item) handled.push(item);
  }
  handled.sort((a, b) => tsOf(b.at) - tsOf(a.at));
  return handled;
}

// A reader of one PR head's supervisor status, from the same ledger, outcomes and dead letters as the board's inbox
// (buildSupervisorInbox), so that the merge queue and the board apply one rule. Read the doc once, ask for each PR.
export function prStatusReader({ supervisorDoc = null, deadLetters = [], now = Date.now(), timeZone } = {}) {
  const outcomes = supervisorDoc?.outcomes ?? {};
  const { deadById } = indexDeadLetters(deadLetters);
  const { reviewLedger } = indexLedger(supervisorDoc?.ledger);
  const quietStatus = quietPendingStatus(supervisorDoc?.quiet ?? null, { now, timeZone });
  return (pr, head) => {
    const key = `pr:${pr}:${head}`;
    return derivePrStatus(outcomes[key] ?? null, reviewLedger.get(key) ?? null, deadById, quietStatus);
  };
}

// Builds `{ byKey, handled, quietPrStatus? }` for autopilot mode, or `null` outside autopilot.
export function buildSupervisorInbox({
  mode,
  supervisorDoc = null,
  deadLetters = [],
  allDecisions = [],
  permissions = [],
  snap = null,
  now = Date.now(),
  timeZone,
}) {
  if (mode !== "autopilot") return null;

  const outcomes = supervisorDoc?.outcomes ?? {};
  const { deadById, deadBriefs } = indexDeadLetters(deadLetters);
  const { permLedger, reviewLedger } = indexLedger(supervisorDoc?.ledger);
  const perms = Array.isArray(permissions) ? permissions : [];
  const decisionsList = Array.isArray(allDecisions) ? allDecisions : [];
  const quietPrStatus = quietPendingStatus(supervisorDoc?.quiet ?? null, { now, timeZone });

  const byKey = collectByKey({ permissions: perms, decisionsList, outcomes, permLedger, reviewLedger, deadById, deadBriefs, quietPrStatus });
  const handled = collectHandled({ outcomes, decisionsList, snap, now });
  return { byKey, handled, ...(quietPrStatus ? { quietPrStatus } : {}) };
}
