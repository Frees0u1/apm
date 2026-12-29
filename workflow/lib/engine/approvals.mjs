// Approval decisions for the Agents line.
// One dated `approval` event per decision source, folded by shared/line-history.mjs.
// Sources: human approval (maintainer APPROVED review on the head, or a valid
// /approve command after the head was seen), human rejection (maintainer
// CHANGES_REQUESTED on the head, or /reject), the maintainer's applied
// Approve anyway on a verifier-loop card, the applied Rework on such a card
// (supervisor or human from answer.fromAgent), and a successful
// supervisor.approve. The per-tick observer records the GitHub signals next
// to recordMergeQueue and reuses the trust rules of merge.mjs (maintainers
// only, head-bound, /approve only after headSeenAt). Each decision is written
// once: the dedupe key is pr + head + source identity.
import { sameName } from "../../../shared/helpers.mjs";
import { isMaintainer, isRejectText, isSignalItem } from "../protocol.mjs";
import { signalOpts } from "../status.mjs";
import { approvalOf, readMerges } from "./merge.mjs";
import { engineState } from "./state/index.mjs";

const byAt = (a, b) => String(a.at).localeCompare(String(b.at));

// The review id of a snapshot review item, when the snapshot carries one.
const reviewIdOf = (r) => r?.reviewId ?? r?.id ?? null;

// A maintainer CHANGES_REQUESTED review on the head, newest first. Bots and
// agent-prefixed items count as context, never as signals.
export function rejectionOf(pr, config) {
  const head = pr?.headRefOid;
  const opts = signalOpts(config);
  if (!head) return null;
  const mine = (pr.reviewItems || []).filter(
    (r) => r.changes && r.commit === head && isSignalItem(r, opts),
  );
  const last = mine.sort(byAt).at(-1);
  return last ? { by: last.login, sha: head, at: last.at, id: reviewIdOf(last) } : null;
}

// A maintainer /reject after the head was seen, newest first. Trust mirrors
// approvalOf: maintainers only, no bots, no agent-prefixed items.
export function rejectCommandOf(pr, config) {
  const head = pr?.headRefOid;
  if (!head || !pr?.headSeenAt) return null;
  if (!isMaintainer(pr.author?.login, config?.maintainers ?? [])) return null;
  const opts = signalOpts(config);
  const said = (pr.comments || [])
    .filter(
      (c) =>
        isSignalItem(c, opts) &&
        isRejectText(c.body) &&
        Date.parse(c.at) > Date.parse(pr.headSeenAt),
    )
    .sort(byAt)
    .at(-1);
  return said ? { by: said.login, sha: head, at: said.at, id: null } : null;
}

// Whether a snapshot review matches a supervisor.approve record: by review id
// where one exists, else by pr + head + login + the automated body marker.
export function matchesSupervisorApprove(review, head, approvalRecord) {
  if (!review || !approvalRecord) return false;
  if (reviewIdOf(review) && approvalRecord.reviewId) {
    return String(reviewIdOf(review)) === String(approvalRecord.reviewId);
  }
  return (
    review.commit === head &&
    sameName(String(review.login ?? ""), String(approvalRecord.by ?? "")) &&
    String(review.body ?? "").includes(`automated review: verified head ${head}`)
  );
}

// Who an approval came from, for display only: "supervisor" when the maintainer review it was read from matches a
// supervisor.approve event for the same PR and the same head, else "maintainer"; null without an approval. `events` are the
// supervisor.approve records, `approval` is { by, sha, at } with sha the commit it was given on (not a synced head). A
// /approve command or an Approve anyway has no review, so it is a maintainer approval. Never read by the merge gate.
export function approvedViaOf(events, pr, approval) {
  if (!approval) return null;
  const review = (pr?.reviewItems || []).find(
    (r) => r.approved && r.commit === approval.sha && r.at === approval.at && sameName(String(r.login ?? ""), String(approval.by ?? "")),
  );
  if (!review) return "maintainer";
  const sup = events.some((e) => e.pr === pr.number && e.head === approval.sha && matchesSupervisorApprove(review, approval.sha, e));
  return sup ? "supervisor" : "maintainer";
}

// The margin under every bounded event read: an event is written when the signal it records is posted, so it is never
// older than that signal by more than clock skew.
const EVENT_READ_MARGIN_MS = 86_400_000;

// Where a read of supervisor.approve events starts (ms), or null when no open PR has an approval to look up. It is the
// oldest approval time that approvedViaOf or matchesSupervisorApprove can see on an open PR in the snapshot (a review
// or a carried approval of a merge record), minus the margin. `records` are the merge records by PR number.
function supervisorApproveSince(snap, records = {}) {
  let oldest = Infinity;
  const note = (at) => {
    const ms = Date.parse(at);
    if (ms < oldest) oldest = ms;
  };
  for (const pr of snap?.prs || []) {
    for (const r of pr.reviewItems || []) if (r.approved) note(r.at);
    const carried = records?.[String(pr.number)]?.approval?.at;
    if (carried) note(carried);
  }
  return Number.isFinite(oldest) ? oldest - EVENT_READ_MARGIN_MS : null;
}

// The supervisor.approve records of the open PRs' approvals, oldest first; no read when no PR has an approval.
export const supervisorApproveEvents = (state, snap, records = {}) => {
  const since = supervisorApproveSince(snap, records);
  if (since == null) return [];
  return state.events
    .read({ kind: "supervisor.approve", since })
    .slice()
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
};

// Whether an approval event for this dedupe identity already exists. The engine writes the event after the signal it
// records (decidedAt), so a duplicate is never older than decidedAt minus the margin; without decidedAt the log is read whole.
const hasApproval = (state, { pr, head, source, decidedAt }) => {
  const at = Date.parse(decidedAt);
  const since = Number.isFinite(at) ? at - EVENT_READ_MARGIN_MS : null;
  return state.events
    .read({ kind: "approval", since })
    .some((e) => e.pr === pr && e.head === head && e.id === source);
};

// Record one approval event once. Returns the event or null when it exists.
export function recordApprovalOnce(state, { pr, issue = null, head, by, actor, decision, reason, source, decidedAt }, now = Date.now()) {
  if (!pr || !head || !by || !source) return null;
  if (hasApproval(state, { pr, head, source, decidedAt })) return null;
  const event = {
    kind: "approval",
    pr,
    ...(issue ? { issue } : {}),
    head,
    by,
    role: actor,
    decision,
    reason,
    id: source,
    decidedAt: decidedAt ?? new Date(now).toISOString(),
  };
  state.events.append(event, now);
  return event;
}

// The per-tick observer: records GitHub approval and rejection signals once.
// Runs next to recordMergeQueue. A partial snapshot records no rejection it
// cannot see in full. Delegated approvals appear once, as Supervisor approved:
// a review matching a supervisor.approve record is skipped here because the
// approve command already recorded it.
export function recordApprovals(engine, snap, { now = engine.now() } = {}) {
  const state = engineState(engine);
  const config = engine.config ?? {};
  const out = [];
  const approved = supervisorApproveEvents(state, snap, readMerges(state));
  for (const pr of snap?.prs || []) {
    const head = pr?.headRefOid;
    if (!head) continue;
    const issue = prLinkIssue(snap, pr, config);
    // Delegated approval: the supervisor's own record already wrote one
    // approval event at approve time; skip its GitHub review here.
    const mine = approved.filter((a) => a.pr === pr.number && a.head === head);
    const approval = approvalOf(pr, config);
    // One human rejection per head: the newest of a CHANGES_REQUESTED review
    // on the head and a /reject command after the head was seen. The newest
    // signal wins: a /reject after an approval records the rejection, while
    // a plain comment after an approval records nothing (it is no pick).
    const change = pr.complete === false ? null : rejectionOf(pr, config);
    const reject = pr.complete === false ? null : rejectCommandOf(pr, config);
    const pick = [change && { ...change, reason: "changes-requested", source: change.id ? `review:${change.id}` : `changes:${change.by}:${change.at}` }, reject && { ...reject, reason: "reject", source: `reject:${reject.by}:${reject.at}` }]
      .filter(Boolean)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    if (pick && (!approval || pick.at > approval.at)) {
      const wrote = recordApprovalOnce(
        state,
        { pr: pr.number, issue, head, by: pick.by, actor: "human", decision: "rejected", reason: pick.reason, source: pick.source, decidedAt: pick.at },
        now,
      );
      if (wrote) out.push(wrote);
      continue;
    }
    if (approval) {
      const opts = signalOpts(config);
      const approveText = (config.approveCommand || "/approve").toLowerCase();
      const review = (pr.reviewItems || [])
        .filter((r) => r.approved && r.commit === head && sameName(String(r.login ?? ""), String(approval.by ?? "")) && isSignalItem(r, opts))
        .sort(byAt)
        .at(-1);
      const said = (pr.comments || [])
        .filter((c) => String(c.body || "").trim().toLowerCase() === approveText && sameName(String(c.login ?? ""), String(approval.by ?? "")) && isSignalItem(c, opts))
        .sort(byAt)
        .at(-1);
      if (!review && !said) continue;
      const delegated = review && mine.some((a) => matchesSupervisorApprove(review, head, a));
      if (!delegated) {
        const source = reviewIdOf(review) ? `review:${reviewIdOf(review)}` : `command:${approval.by}:${approval.at}`;
        const reason = review ? "review" : "command";
        const wrote = recordApprovalOnce(
          state,
          { pr: pr.number, issue, head, by: approval.by, actor: "human", decision: "approved", reason, source, decidedAt: approval.at },
          now,
        );
        if (wrote) out.push(wrote);
      }
    }
  }
  return out;
}

// The issue a PR belongs to: its branch mapping, else null here (the fold
// links a PR-only run through the merged event like the other folds).
function prLinkIssue(snap, pr, config) {
  const prefix = config?.branchPrefix ?? "agent/issue-";
  const ref = pr?.headRefName ?? "";
  if (ref.startsWith(prefix)) {
    const n = Number(ref.slice(prefix.length));
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return null;
}

// An applied verifier-loop answer as an approval event. Rework records a
// rejection attributed to the supervisor (fromAgent) or to a human; Approve
// anyway records a human approval. Recommendations, Hold, failed approvals,
// pending or reopened answers record nothing (callers only pass applied
// Rework and Approve anyway answers).
export function verifierLoopApproval(d, option) {
  if (option !== "rework" && option !== "approve") return null;
  if (!d?.answer?.applied) return null;
  if (d.answer.applied.what !== option) return null;
  const head = d.context?.head;
  const pr = d.context?.pr ?? d.ref?.pr ?? null;
  const issue = d.context?.issue ?? d.ref?.issue ?? null;
  if (!pr || !head) return null;
  const by = d.answer.by ?? "the maintainer";
  if (option === "rework") {
    return {
      pr,
      ...(issue ? { issue } : {}),
      head,
      by,
      actor: d.answer.fromAgent ? "supervisor" : "human",
      decision: "rejected",
      reason: "verifier-loop-rework",
      source: `verifier-loop:${d.id}:rework`,
      decidedAt: d.answer.at ?? d.answer.applied.at,
    };
  }
  return {
    pr,
    ...(issue ? { issue } : {}),
    head,
    by,
    actor: "human",
    decision: "approved",
    reason: "verifier-loop-approve",
    source: `verifier-loop:${d.id}:approve`,
    decidedAt: d.answer.at ?? d.answer.applied.at,
  };
}
