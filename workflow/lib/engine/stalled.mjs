// The two decisions (docs/architecture-v3 section 10), opened from the stall facts (stalls.mjs) and applied by route():
//   stalled              every recorded stall: `retry` (the same implementer session, the merge, or a fresh run of the
//                        role), `fresh` (an implementer's new session on the same model, without the old conversation),
//                        `repin` (re-pin a stalled implementer to the model the active profile resolves now and start
//                        a fresh session on it), `hold` (a runtime hold on the target) or `drop` (give the work up,
//                        drop.mjs). The supervisor answers `retry` of a session that exists (an implementer, a merge)
//                        and `hold`; every option that starts a new agent, changes the model or gives the work up is
//                        the maintainer's only (the supervisor may recommend).
//   implementer-handoff  a stall that only a model change can end (the pinned provider is gone): move the issue to
//                        another model, or wait. Maintainer-only; the supervisor may recommend an option.
//   host-fault           repeated worker starts that failed on a Paseo connection error (host-health.mjs): one card for
//                        the cause, in place of the stalled card of each start. `retry` (maintainer-only) retries the held starts.
// A quota wait is never a stall: the run waits in place until the quota returns, unless the maintainer hands it off
// (control.mjs handOffRun).
// One decision per stall (its key names the stall and when it was recorded); a stall that is lifted or whose work closed
// dismisses its open decision. Each decision states the original model, the proposed one, quota now and what every
// option does. A run that stalled gets a note pointing at the decision, nothing more.
import { firstLine, shortSha } from "../../../shared/helpers.mjs";
import { engineState, stateOf } from "./state/index.mjs";
import { grantPatternForShape } from "../denial-shape.mjs";
import { patternMatchesShape, proposalShape } from "../proposal-shape.mjs";
import { hasManualLabel, issueFromBranch, modelChoice } from "../protocol.mjs";
import { resolveProvider, roleProviders } from "../providers.mjs";
import { canRunBrowser } from "../providers/index.mjs";
import { COMPLETED, verifiedFor } from "../verdict.mjs";
import { providerEnabled, runtimeGates } from "./admit.mjs";
import { blockedStep } from "./blocked.mjs";
import { allDecisions, dismissDecisions, markApplied, reopenDecision, requestDecision } from "./decisions.mjs";
import { supervisorModeOf } from "../supervisor-mode.mjs";
import { requestDrop } from "./drop.mjs";
import { approveReplacement, freshSession, moveImplementer, postEvent, readBinding, repinBinding, unstallBinding } from "./implementers.mjs";
import { prLink } from "./link.mjs";
import { outsideBlockedStep } from "./outside-blocked.mjs";
import { retryMerge } from "./merge.mjs";
import { isVerifierLoopCard } from "./verifier-loop.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { readReview, retryReviewers, reviewerHeadOf, reviewerPrOf, reviewerSlotOf } from "./reviews.mjs";
import { ACTIVE_STATES, listRuns, OPEN_STATES, readRun, updateRun } from "./runs.mjs";
import { UNKNOWN_MODEL_KEY, clearStall, readStalls, recordStall } from "./stalls.mjs";
import { clearHostFault, deferHostFault, hostFaultActive, TRANSPORT_FAULT } from "./host-health.mjs";
import { isGapRule } from "./rule-gaps.mjs";
import { FOLLOW_UP_ROLE, readOnlyProposal, stillUnresolved } from "./follow-up-missing.mjs";
import { getFollowUp, ignoreMissing } from "./follow-ups.mjs";
import { readQueue } from "./store.mjs";
import { subscriptionOf, subscriptionText } from "./subscription.mjs";
import { requestWork } from "./work.mjs";

// What a stall is about: its issue (an implementer, an orphan, a planner) or its PR (a reviewer, a merge, a verifier).
const onIssue = (s) => Boolean(s.issue) && (["implementer", "orphan", "planner"].includes(s.kind) || s.role === "implementer" || !s.pr);
const where = (s) => (onIssue(s) ? `#${s.issue}` : `PR #${s.pr}`);
const targetOf = (s) => (onIssue(s) ? `issue-${s.issue}` : `pr-${s.pr}`);
const refOf = (s) => ({ issue: s.issue ?? null, pr: s.pr ?? null });
const modelOf = (provider, model) => (provider ? `${provider}${model ? `/${model}` : ""}` : null);
export const stallDecisionKey = (s) => `stall:${s.key}@${s.at}`;

// Resolves the issue or PR title from the snapshot when available.
function titleOf(snap, s) {
  if (!snap) return null;
  if (onIssue(s)) {
    const issue = snap.issues?.find((i) => i.number === s.issue);
    if (issue?.title) return issue.title;
  }
  if (s.pr) {
    const pr = snap.prs?.find((p) => p.number === s.pr);
    if (pr?.title) return pr.title;
  }
  if (s.issue) {
    const issue = snap.issues?.find((i) => i.number === s.issue);
    if (issue?.title) return issue.title;
  }
  return null;
}

// Plain-language description of who stopped. The card title and the decision brief already name the target and its title.
function doingOf(s) {
  switch (s.kind) {
    case "implementer": return "The implementer";
    case "reviewer": return "Reviewers";
    case "verifier": return "The verifier";
    case "planner": return "The planner";
    case "merge": return "The merge";
    case "orphan": return "The work";
    case "handover-pr-drift": return "The engine's label check";
    default: return `The ${s.retry?.job?.role ?? s.kind}`;
  }
}

// Strips raw session UUIDs, run hex ids, and internal permission mode names from primary copy.
function plainReason(reason) {
  return String(reason || "stopped unexpectedly")
    .replace(/\bsession\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "the previous session")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "the previous session")
    .replace(/\s*\(\s*run\s+[0-9a-f]{6,16}\s*\)/gi, "")
    .replace(/\brun\s+[0-9a-f]{6,16}\b/gi, "run")
    .replace(/\b(accept-edits|acceptEdits|bypassPermissions|promptUnmatched|denyUnmatched|dontAsk)\b/g, "the required permission mode")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// "claude available" or "claude unavailable (quota exhausted ...)", from the same provider status admission uses.
export function quotaNow(engine, targets, now = engine.now()) {
  const status = recoveryProviderStatus(engine, now);
  return targets.filter(Boolean).map((t) => {
    const s = status(t, { startWork: false }) ?? { available: true };
    return s.available ? `${t} available` : `${t} unavailable (${s.detail ?? "no quota"})`;
  }).join(", ") || null;
}

// The stalled decision's retry option, by stall kind.
function retryOption(s, original) {
  switch (s.kind) {
    case "implementer":
      if (s.notStarted) {
        return {
          label: "Retry", labelMsg: { key: "kit.decision.option.retry.label" },
          effect: `starts the session for #${s.issue} again${original ? ` on ${original}` : ""}, once the fix named above is done`,
          effectMsg: original
            ? { key: "kit.decision.stalled.retryNotStartedOn.effect", vars: { issue: s.issue, model: original } }
            : { key: "kit.decision.stalled.retryNotStarted.effect", vars: { issue: s.issue } },
        };
      }
      return s.sessionGone
        ? {
          label: "Continue in a new session", labelMsg: { key: "kit.decision.stalled.retryNewSession.label" },
          effect: `starts a new session${original ? ` on ${original}` : ""} for #${s.issue}, carrying over the previous conversation when possible or reading the latest state from GitHub`,
          effectMsg: original
            ? { key: "kit.decision.stalled.retryNewSessionOn.effect", vars: { issue: s.issue, model: original } }
            : { key: "kit.decision.stalled.retryNewSession.effect", vars: { issue: s.issue } },
        }
        : {
          label: "Retry", labelMsg: { key: "kit.decision.option.retry.label" },
          effect: `resumes the current session${original ? ` on ${original}` : ""} for #${s.issue} to try again`,
          effectMsg: original
            ? { key: "kit.decision.stalled.retryResumeOn.effect", vars: { issue: s.issue, model: original } }
            : { key: "kit.decision.stalled.retryResume.effect", vars: { issue: s.issue } },
        };
    case "reviewer":
      return {
        label: "Retry missing reviewers", labelMsg: { key: "kit.decision.stalled.retryReviewer.label" },
        effect: `runs the missing reviewers on PR #${s.pr} again before verification`,
        effectMsg: { key: "kit.decision.stalled.retryReviewer.effect", vars: { pr: s.pr } },
      };
    case "merge":
      return {
        label: "Retry merge", labelMsg: { key: "kit.decision.stalled.retryMerge.label" },
        effect: `tries merging PR #${s.pr} again on the next check if it is still ready`,
        effectMsg: { key: "kit.decision.stalled.retryMerge.effect", vars: { pr: s.pr } },
      };
    case "orphan":
      return {
        label: "Resume work", labelMsg: { key: "kit.decision.stalled.retryOrphan.label" },
        effect: `starts an implementer on #${s.issue} to pick up from the latest state on GitHub`,
        effectMsg: { key: "kit.decision.stalled.retryOrphan.effect", vars: { issue: s.issue } },
      };
    case "handover-pr-drift":
      return {
        label: "Check the label again", labelMsg: { key: "kit.decision.stalled.retryHandoverSync.label" },
        effect: `checks the label of PR #${s.pr} against its issue again on the next tick`,
        effectMsg: { key: "kit.decision.stalled.retryHandoverSync.effect", vars: { pr: s.pr } },
      };
    default: {
      const role = s.retry?.job?.role ?? s.kind;
      const target = where(s);
      return {
        label: `Run ${role} again`, labelMsg: { key: "kit.decision.stalled.retryRole.label", vars: { role } },
        effect: `starts a fresh ${role} run for ${target} when a provider is available`,
        effectMsg: { key: "kit.decision.stalled.retryRole.effect", vars: { role, target } },
      };
    }
  }
}

// Returns a descriptive dismissal reason when a verifier or reviewer stall targeted an obsolete/unverifiable PR head
// and eligible recovery for the current head is already queued, active/in-flight, or complete; otherwise null.
function supersededStallReason(engine, snap, s, runs, queue, held) {
  if (!snap || (s.kind !== "verifier" && s.kind !== "reviewer") || !s.pr || !s.run) return null;
  const pr = snap.prs?.find((p) => p.number === s.pr);
  if (!pr?.headRefOid) return null;
  const branchIssue = s.issue ?? (engine.config?.branchPrefix ? issueFromBranch(engine.config.branchPrefix, pr.headRefName) : null);
  const link = branchIssue ? null : prLink(pr, snap, engine.config);
  const issueNum = branchIssue ?? (link?.via === "closes" ? link.issue : null);
  const issue = issueNum ? snap.issues?.find((i) => i.number === issueNum) ?? null : null;
  if (hasManualLabel(pr) || (issue && hasManualLabel(issue))) return null;
  if (held.some((h) => (h.pr && h.pr === pr.number) || (issueNum && h.issue === issueNum))) return null;
  const run = readRun(engine.state, s.run);
  if (!run) return null;
  if (run.reconciliation?.liveHead === pr.headRefOid) return null;
  const stalledHead = s.kind === "reviewer" ? reviewerHeadOf(run) : (run.targetHead ?? null);
  if (stalledHead && stalledHead === pr.headRefOid) return null;
  const headInfo = stalledHead ? `obsolete head ${shortSha(stalledHead, 12)}` : "unverifiable target head";
  const currentShort = shortSha(pr.headRefOid, 12);
  if (s.kind === "verifier") {
    const complete = runs.some((r) => r.run !== run.run && r.role === "verifier" && r.ref?.pr === pr.number &&
      r.result?.head === pr.headRefOid && COMPLETED.includes(r.result.status) && r.reconciliation?.status !== "mismatch") ||
      Boolean(verifiedFor(pr.comments || [], pr.headRefOid, engine.config));
    const active = !complete && runs.some((r) => r.run !== run.run && r.role === "verifier" && r.ref?.pr === pr.number &&
      [...ACTIVE_STATES, ...OPEN_STATES].includes(r.state) &&
      (r.state === "suspended" ? r.targetHead === pr.headRefOid : (!r.targetHead || r.targetHead === pr.headRefOid)));
    const queued = !complete && !active && queue.some((q) => q.job?.role === "verifier" && q.job?.pr === pr.number);
    if (!complete && !active && !queued) return null;
    const what = complete ? "completed" : active ? "in-flight" : "queued";
    return `superseded: verifier stall for ${headInfo} replaced by ${what} recovery on current head ${currentShort}`;
  }
  const slotIndex = reviewerSlotOf(run);
  const rec = readReview(engine.state, pr.number);
  const complete = Boolean(rec && (rec.released || (slotIndex != null
    ? ["returned", "skipped"].includes(rec.slots.find((sl) => sl.i === slotIndex)?.status)
    : rec.slots.every((sl) => ["returned", "skipped"].includes(sl.status)))));
  const active = !complete && runs.some((r) => r.run !== run.run && r.role === "reviewer" && reviewerPrOf(r) === pr.number &&
    (slotIndex == null || reviewerSlotOf(r) === slotIndex) &&
    [...ACTIVE_STATES, ...OPEN_STATES].includes(r.state) &&
    (r.state === "suspended" ? reviewerHeadOf(r) === pr.headRefOid : (!reviewerHeadOf(r) || reviewerHeadOf(r) === pr.headRefOid)));
  const queued = !complete && !active && queue.some((q) => q.job?.role === "reviewer" && reviewerPrOf(q.job) === pr.number &&
    (slotIndex == null || reviewerSlotOf(q.job) === slotIndex) &&
    (!reviewerHeadOf(q.job) || reviewerHeadOf(q.job) === pr.headRefOid));
  if (!complete && !active && !queued) return null;
  const what = complete ? "completed" : active ? "in-flight" : "queued";
  return `superseded: reviewer stall for ${headInfo} replaced by ${what} recovery on current head ${currentShort}`;
}

// True when the newest of the stall's cards is applied as a hold and none is open or answered.
function endsInHold(mine) {
  if (!mine.length || mine.some((d) => d.status === "open" || d.status === "answered")) return false;
  const last = mine[mine.length - 1];
  const what = last.answer?.applied?.what;
  return last.status === "applied" && typeof what === "string" && (what === "hold" || what.startsWith("hold:"));
}

// A stall of the bound implementer whose newest card the maintainer answered `hold`, and whose hold is gone (released
// by hand), has no card and retries nothing: the issue stays wedged. Record it again with a new `at`, so the same pass
// opens a fresh card (reviewer slots do the same in reviews.mjs, stallNeeded). Only a hold answer qualifies: a handoff
// answered `wait` stays quiet, and an open or answered card, an active hold or a Manual label leaves the stall alone.
function rerecordHeldImplementerStalls(engine, snap, held, now) {
  const { state } = engine;
  const cards = allDecisions(stateOf(engine.dir));
  for (const s of readStalls(state)) {
    if (s.kind !== "implementer" || !s.issue) continue;
    if (!endsInHold(cards.filter((d) => d.key === stallDecisionKey(s)))) continue;
    // The binding learns its PR after the stall was recorded: take the PR from it, as stallOptions does.
    const prNum = s.pr ?? readBinding(state, s.issue)?.pr ?? null;
    if (held.some((h) => h.issue === s.issue || (prNum && h.pr === prNum))) continue;
    const issue = snap.issues.find((i) => i.number === s.issue);
    const pr = prNum ? snap.prs.find((p) => p.number === prNum) : null;
    if (!issue || hasManualLabel(issue) || (pr && hasManualLabel(pr))) continue;
    const { at, ...rest } = s;
    recordStall(state, rest, now);
  }
}

// Opens the decision every stall lacks, dismisses decisions whose stall is gone, and clears stalls whose work closed
// (snapshot) or whose obsolete verifier/reviewer stall is superseded by current-head recovery. Returns the ids opened.
export function openStallDecisions(engine, snap = null, now = engine.now()) {
  const dir = engine.dir;
  const { state } = engine;
  const runs = snap ? listRuns(state) : [];
  const queue = snap ? readQueue(state) : [];
  const gates = snap && engine.store ? runtimeGates(engine.store) : null;
  const held = gates?.held ?? [];
  for (const s of readStalls(state)) {
    const closed = snap && (s.kind === "implementer"
      ? Boolean(s.issue) && !snap.issues.some((i) => i.number === s.issue) && (!s.pr || !snap.prs.some((p) => p.number === s.pr))
      : (s.pr ? !snap.prs.some((p) => p.number === s.pr) : s.issue ? !snap.issues.some((i) => i.number === s.issue) : false));
    if (closed) {
      if (s.kind === "implementer" && s.issue && readBinding(state, s.issue)?.stall) unstallBinding(state, s.issue, "engine", now, { keepCounts: true });
      clearStall(state, s.key, now, "the work closed");
      continue;
    }
    const superseded = supersededStallReason(engine, snap, s, runs, queue, held);
    if (superseded) {
      clearStall(state, s.key, now, superseded);
      dismissDecisions(stateOf(dir), (d) => d.key === stallDecisionKey(s), superseded, now);
    }
  }
  // Without readable runtime entries the engine cannot tell a released hold from an active one: record nothing.
  if (gates && !String(gates.paused.all ?? "").startsWith("runtime entries unreadable:")) rerecordHeldImplementerStalls(engine, snap, held, now);
  const stalls = readStalls(state);
  const live = new Set(stalls.map(stallDecisionKey));
  dismissDecisions(stateOf(dir), (d) => d.key?.startsWith("stall:") && !live.has(d.key), "the stall was lifted", now);
  const isRejectedUnauthorized = (d) => d.status === "applied" && d.answer?.applied?.what === "rejected-unauthorized";
  const decisions = allDecisions(stateOf(dir));
  const known = new Set(decisions.filter((d) => !isRejectedUnauthorized(d)).map((d) => d.key));
  const openByKey = new Map(decisions.filter((d) => d.status === "open").map((d) => [d.key, d]));
  const opened = [];
  const faultActive = hostFaultActive(state);
  for (const s of stalls) {
    const key = stallDecisionKey(s);
    if (s.cause === TRANSPORT_FAULT && faultActive) continue; // the fault's one card holds it (host-health.mjs)
    if (known.has(key)) {
      const openCard = openByKey.get(key) ?? null;
      if (!openCard || openCard.kind !== "stalled" || s.ask === "implementer-handoff" || s.kind !== "implementer" || !snap?.issues?.some((i) => i.number === s.issue)) continue;
      const repin = resolvedRepinTarget(engine, s, snap, gates);
      if (sameRepinTarget(openCard.context?.repin ?? null, repin)) continue;
      const d = stalledDecision(engine, s, now, snap, { repin, replaceOpenId: openCard.id, gates });
      if (!d) continue;
      opened.push(d.id);
      if (s.run && readRun(stateOf(dir), s.run)) updateRun(stateOf(dir), s.run, { note: `stalled: decision ${d.id}` }, now);
      continue;
    }
    const d = s.ask === "implementer-handoff" ? handoffDecision(engine, s, now, snap) : stalledDecision(engine, s, now, snap, { gates });
    if (!d) continue;
    opened.push(d.id);
    if (s.run && readRun(stateOf(dir), s.run)) updateRun(stateOf(dir), s.run, { note: `stalled: decision ${d.id}` }, now);
  }
  // Last, so a stall, a run or a decision opened this tick already explains its issue's Blocked.
  opened.push(...blockedStep(engine, snap, now));
  opened.push(...outsideBlockedStep(engine, snap, now));
  return opened;
}

function dropEffectMsgOf(target, issue, pr) {
  if (issue && pr) return { key: "kit.decision.stalled.dropIssuePr.effect", vars: { target, issue, pr } };
  if (issue) return { key: "kit.decision.stalled.dropIssue.effect", vars: { target, issue } };
  if (pr) return { key: "kit.decision.stalled.dropPr.effect", vars: { target, pr } };
  return { key: "kit.decision.stalled.dropTarget.effect", vars: { target } };
}

function freshOptionOf(s, original, b) {
  if (s.kind !== "implementer" || !b?.agent?.agentId) return [];
  return [{
    id: "fresh", label: "Start fresh from GitHub", labelMsg: { key: "kit.decision.stalled.fresh.label" }, maintainerOnly: true,
    effect: `archives the old session and starts a new one${original ? ` on ${original}` : ""} for #${s.issue} from the current GitHub state`,
    effectMsg: original
      ? { key: "kit.decision.stalled.freshOn.effect", vars: { issue: s.issue, model: original } }
      : { key: "kit.decision.stalled.fresh.effect", vars: { issue: s.issue } },
  }];
}

function resolveProviderSafe(config, provider) {
  try {
    return resolveProvider(config, provider);
  } catch {
    return null;
  }
}

// Resolves the active profile's current model for a stalled bound implementer when it differs from the pinned model.
// Requires the issue to be present in the snapshot (so label-based tier mappings are never guessed from models.default)
// and the pinned provider to be enabled in the active profile or draining.
function resolvedRepinTarget(engine, s, snap, gates = null) {
  if (s.kind !== "implementer" || !s.issue || !snap?.issues || !engine.config) return null;
  const b = readBinding(engine.state, s.issue);
  if (!b?.provider || !b?.model) return null;
  const draining = (gates ?? runtimeGates(engine.store ?? null)).draining;
  if (!providerEnabled(engine.config, { draining }, b.provider)) return null;
  const issue = snap.issues.find((i) => i.number === s.issue);
  const p = issue ? resolveProviderSafe(engine.config, b.provider) : null;
  if (!p) return null;
  const choice = modelChoice(issue, p, engine.config.labels || []);
  if (!choice.model || choice.model === b.model) return null;
  return { provider: b.provider, model: choice.model, thinking: choice.effort || null };
}

function sameRepinTarget(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.provider === b.provider && a.model === b.model && (a.thinking ?? null) === (b.thinking ?? null);
}

function repinOptionOf(s, repin) {
  if (s.kind !== "implementer" || !repin) return [];
  const model = modelOf(repin.provider, repin.model);
  return [{
    id: "repin", label: `Use ${model}`, labelMsg: { key: "kit.decision.stalled.repin.label", vars: { model } }, maintainerOnly: true,
    effect: `re-pins #${s.issue} to ${model} and starts a fresh session from the current GitHub state on the same branch`,
    effectMsg: { key: "kit.decision.stalled.repin.effect", vars: { issue: s.issue, model } },
  }];
}

// The options a stall offers. A retry that starts a new agent (reviewers, a fresh run of a role, an orphan's
// implementer) is the maintainer's, like a fresh session, re-pinning and giving up.
function stallOptions(engine, s, original, repin = null) {
  const ownSession = s.kind === "merge" || (s.kind === "implementer" && !s.sessionGone);
  const retry = { id: "retry", ...retryOption(s, original), ...(ownSession ? {} : { maintainerOnly: true }) };
  const b = s.issue ? readBinding(engine.state, s.issue) : null;
  const pr = s.pr ?? b?.pr ?? null;
  const fresh = freshOptionOf(s, original, b);
  const repinOpt = repinOptionOf(s, repin);
  const target = where(s);
  const gone = [s.issue ? `#${s.issue} returns to Triage` : null, pr ? `PR #${pr} is closed (branch kept)` : null].filter(Boolean).join(" and ");
  return [
    ...(s.cause === UNKNOWN_MODEL_KEY ? [] : [retry]),
    ...fresh,
    ...repinOpt,
    {
      id: "hold", label: "Park it", labelMsg: { key: "kit.decision.option.hold.label" }, subscribable: true,
      effect: `pauses ${target} so nothing runs on it until you release it (or until a chosen signal fires)`,
      effectMsg: { key: "kit.decision.option.hold.effect", vars: { target } },
    },
    {
      id: "drop", label: "Give up", labelMsg: { key: "kit.decision.option.giveUp.label" }, maintainerOnly: true,
      effect: `cancels active work on ${target}${s.issue ? ", releases its session" : ""}${gone ? `, and ${gone}` : ""}`,
      effectMsg: dropEffectMsgOf(target, s.issue, pr),
    },
    ...(onIssue(s) ? [{
      id: "close", label: "Close issue as not planned", labelMsg: { key: "kit.decision.option.close.label" }, maintainerOnly: true,
      effect: `the engine stops all work on #${s.issue}, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned`,
      effectMsg: { key: "kit.decision.option.close.effect", vars: { issue: s.issue } },
    }] : []),
  ];
}

// What the stall's run left behind: its report summary, the last error it hit, its id and the report's comment.
// Null when the stall names no run, or the run is gone.
function failureOf(engine, s) {
  const r = s.run ? readRun(engineState(engine), s.run) : null;
  if (!r) return null;
  const d = r.delivery ?? {};
  const error = [...(d.evidence ?? [])].reverse().find((e) => e?.error)?.error ?? d.backendError ?? null;
  return { summary: r.result?.summary ?? null, error: error ? firstLine(error).slice(0, 300) : null, run: r.run, report: d.published?.commentUrl ?? null, ...(r.denials?.length ? { denials: r.denials } : {}) };
}

function stalledDecision(engine, s, now, snap = null, { gates = null, repin = resolvedRepinTarget(engine, s, snap, gates), replaceOpenId = null } = {}) {
  const original = modelOf(s.provider, s.model);
  const repinModel = repin ? modelOf(repin.provider, repin.model) : null;
  const proposed = s.kind === "merge" ? null : s.kind === "implementer" ? (repinModel ?? original) : "the profile's choice when the run starts";
  const title = titleOf(snap, s);
  const who = doingOf(s);
  const reason = plainReason(s.reason);
  const res = requestDecision(engineState(engine), {
    kind: "stalled", key: stallDecisionKey(s), target: targetOf(s), ref: refOf(s), run: s.run ?? null,
    title,
    question: `${who} stopped: ${reason}.`,
    questionMsg: { key: "kit.decision.stalled.question", vars: { who, reason } },
    facts: { original, proposed, quota: s.provider ? quotaNow(engine, [s.provider], now) : "not involved", failure: failureOf(engine, s) },
    options: stallOptions(engine, s, original, repin),
    ...(replaceOpenId ? { replaceOpen: true, replaceOpenId } : {}),
    context: { stall: s.key, at: s.at, kind: s.kind, ...(s.cause ? { cause: s.cause } : {}), ...(repin ? { repin } : {}) },
  }, now);
  return replaceOpenId && !res.created ? null : res.decision;
}

// A model change for the issue's implementer: one option per other implementer provider the profile allows, and wait.
export function handoffDecision(engine, s, now = engine.now(), snap = null) {
  const b = readBinding(engine.state, s.issue);
  const pinned = b?.provider ?? s.provider;
  // Work that needs a browser moves only to a provider that can run one.
  const all = roleProviders(engine.config, "implementer").filter((t) => t !== pinned && (b?.browser !== true || canRunBrowser(t))).slice(0, 8);
  if (!all.length) return stalledDecision(engine, s, now, snap);
  const original = modelOf(pinned, b?.model ?? s.model);
  const title = titleOf(snap, s);
  const reason = plainReason(s.reason);
  const provider = original ?? pinned;
  const options = all.map((t, n) => ({
    id: `model-${n + 1}`, label: `Move to ${t}`, labelMsg: { key: "kit.decision.handoff.move.label", vars: { target: t } },
    effect: `switches #${s.issue} to ${t} and continues in a new session there`,
    effectMsg: { key: "kit.decision.handoff.move.effect", vars: { issue: s.issue, target: t } },
  }));
  return requestDecision(engineState(engine), {
    kind: "implementer-handoff", key: stallDecisionKey(s), target: `issue-${s.issue}`, ref: { issue: s.issue, pr: s.pr ?? b?.pr ?? null }, run: s.run ?? null,
    title,
    maintainerOnly: true,
    question: `The implementer cannot continue on ${provider}: ${reason}.`,
    questionMsg: { key: "kit.decision.handoff.question", vars: { provider, reason } },
    facts: { original, proposed: all.join(" or "), quota: quotaNow(engine, [pinned, ...all], now), failure: failureOf(engine, s) },
    options: [...options, {
      id: "wait", label: `Wait for ${pinned}`, labelMsg: { key: "kit.decision.handoff.wait.label", vars: { provider: pinned } },
      effect: `keeps #${s.issue} on ${pinned} until it is available again or you comment`,
      effectMsg: { key: "kit.decision.handoff.wait.effect", vars: { issue: s.issue, provider: pinned } },
    }],
    context: { stall: s.key, at: s.at, kind: s.kind, issue: s.issue, targets: Object.fromEntries(options.map((o, n) => [o.id, all[n]])) },
  }, now).decision;
}

// Applies an answered decision (route()). Returns the jobs it queues. `authorized` says whether a maintainer answered.
export function applyDecision(engine, d, { authorized, now = engine.now() }) {
  const dir = engine.dir;
  const { state } = engine;
  // An agent's answer recorded before the supervisor was switched to recommend or off is void: the maintainer decides.
  if (d.answer.fromAgent === true && supervisorModeOf(engine.config, engine.dir) !== "autopilot") {
    reopenDecision(stateOf(dir), d.id, `the supervisor is not in autopilot (${supervisorModeOf(engine.config, engine.dir)})`, now);
    return [];
  }
  const opt = d.answer.option.toLowerCase();
  const by = d.answer.by || "maintainer";
  const stall = readStalls(state).find((s) => s.key === d.context?.stall && s.at === d.context?.at) ?? null;
  const done = (what, jobs = []) => {
    markApplied(stateOf(dir), d.id, what, now);
    return jobs;
  };
  const reject = () => {
    reopenDecision(stateOf(dir), d.id, "rejected-unauthorized", now);
    return [];
  };
  if (d.kind === "implementer-handoff") {
    if (!stall) return done("ignored-lifted");
    if (!authorized) return reject();
    const issue = d.context?.issue ?? d.ref?.issue ?? null;
    const target = d.context?.targets?.[d.answer.option];
    if (!target) return done(opt);
    if (!readBinding(state, issue)) return done("ignored-unbound");
    clearStall(state, stall.key, now, `moved to ${target} by ${by}`);
    moveImplementer(engine, issue, target, { by, why: `decision ${d.id}`, pr: d.ref?.pr ?? null }, now);
    return done(`repin:${target}`);
  }
  // The Paseo connection fault: `retry` is the maintainer's (they reloaded the plugin by hand); the engine reloads nothing.
  if (d.kind === "host-fault") {
    if (opt !== "retry") {
      deferHostFault(engine, now, d.context?.since ?? null);
      return done(opt);
    }
    if (!authorized) return reject();
    markApplied(stateOf(dir), d.id, "retry", now);
    return clearHostFault(engine, `decision ${d.id} answered retry by ${by}`, now, { force: true });
  }
  // Legacy weekly quota ask: kept so a card answered before the upgrade still applies (`pause` writes a maintainer
  // pause until the reset; `continue` takes no action and does not suppress the weekly quota pause — raise
  // weeklyAskPercent to keep using the provider). New engines pause directly without opening a `quota` card.
  if (d.kind === "quota") {
    if (!authorized) return reject();
    const provider = d.context?.provider;
    if (opt !== "pause" || !provider) return done(opt);
    engine.store?.addRuntime?.({ kind: "pause", provider, ...(d.context.until ? { until: d.context.until } : {}), reason: `weekly quota (decision ${d.id})`, by });
    return done("pause");
  }
  // A quota wait's hand-off: a maintainer's answer is carried out by the quota-waits step (quota-waits.mjs); any other is reopened.
  if (d.kind === "quota-handoff") return authorized ? [] : reject();
  // Allow writes a local entry. Ignore stops new cards for this key.
  if (d.kind === "rule-gap") {
    if (!authorized) return reject();
    if (opt === "ignore") return done("ignore");
    if (opt !== "allow") return done("ignored");
    const role = d.context?.role;
    const shape = d.context?.shape;
    const rule = d.context?.rule;
    const proposed = d.context?.source === "once" ? proposalShape(shape, role)?.pattern : grantPatternForShape(shape);
    const safePattern = d.answer.pattern === undefined ? d.context?.pattern ?? proposed : d.answer.pattern;
    if (d.answer.pattern === undefined && safePattern !== proposed) return done("rejected-unsafe");
    if (d.answer.pattern !== undefined && !patternMatchesShape(safePattern, role, shape)) return done("rejected-unsafe");
    if (!role || !proposed || !safePattern || String(rule ?? "").startsWith("invariant:") || d.context?.tier === 0) {
      return done("rejected-unsafe");
    }
    // A card a deliberate deny opened (before the gap allowlist, or answered before its dismissal) writes no grant.
    if (!isGapRule(rule)) return done("rejected-not-a-gap");
    const reason = `rule-gap decision ${d.id}`;
    if (engine.store?.addPermissionEntry) {
      engine.store.addPermissionEntry({ role, match: safePattern, decision: "allow", scope: "local", by, reason });
    } else {
      engine.store?.addGrant?.({ role, pattern: safePattern, by, reason });
    }
    return done(`allow:${safePattern}`);
  }
  // A follow-up's missing items: Allow writes one local entry for each item after the read-only filter runs again.
  if (d.kind === "follow-up-missing") {
    if (!authorized) return reject();
    const cardItems = Array.isArray(d.context?.items) ? d.context.items : [];
    if (opt === "ignore") {
      if (d.context?.followUp) ignoreMissing(state, d.context.followUp, cardItems.map((i) => i.key));
      return done("ignore");
    }
    if (opt !== "allow") return done(opt === "edit" ? "edit" : "ignored");
    // The card can be older than the record: an item that was ignored or allowed since (a CLI answer) writes no second entry.
    const items = stillUnresolved(engine, getFollowUp(state, d.context?.followUp), cardItems, now);
    const patterns = items.filter((i) => i.grantable).map((i) => (readOnlyProposal(i.shape)?.pattern === i.pattern ? i.pattern : null));
    if (!patterns.length) return done("allow:none");
    if (patterns.some((p) => !p)) return done("rejected-unsafe");
    for (const match of patterns) {
      engine.store?.addPermissionEntry({ role: FOLLOW_UP_ROLE, match, decision: "allow", scope: "local", by, reason: `follow-up-missing decision ${d.id}` });
    }
    return done(`allow:${patterns.join(",")}`);
  }
  // A worker's question: a maintainer's answer is carried out by the ask step (asks.mjs); any other is reopened.
  // A verifier-loop card is the exception: only its Approve anyway option is the maintainer's (verifier-loop.mjs).
  if (d.kind === "ask") return authorized || (isVerifierLoopCard(d) && opt !== "approve") ? [] : reject();
  if (d.kind !== "stalled") return done("ignored");
  if (!stall) return done("ignored-lifted");
  if (stall.cause === UNKNOWN_MODEL_KEY && opt === "retry") return reject();
  const chosen = d.options.find((o) => o.id.toLowerCase() === opt);
  if (chosen?.maintainerOnly && !authorized) return reject();
  if (opt === "drop") {
    const b = stall.issue ? readBinding(state, stall.issue) : null;
    requestDrop(state, { issue: stall.issue ?? null, pr: stall.pr ?? b?.pr ?? null, by, decision: d.id, reason: d.answer.note || stall.reason }, now);
    return done("drop");
  }
  if (opt === "close") {
    if (!onIssue(stall)) return done("ignored");
    requestWork(dir, { action: "close", issue: stall.issue, by, reason: d.answer.note || stall.reason }, now);
    return done("close");
  }
  if (opt === "repin") {
    const repin = d.context?.repin;
    if (!stall.issue || !repin?.provider || !repin?.model) return done("ignored");
    const b = repinBinding(state, stall.issue, { provider: repin.provider, model: repin.model, thinking: repin.thinking ?? null }, by, now);
    if (!b) return done("ignored-unbound");
    freshSession(state, stall.issue, by, now);
    const pr = stall.pr ?? b.pr ?? null;
    const model = modelOf(repin.provider, repin.model);
    postEvent(state, stall.issue, {
      key: `decision:${d.id}`, kind: pr ? "revise" : "implement", source: "maintainer", pr,
      text: `The maintainer re-pinned #${stall.issue} to ${model} and started a fresh session after the stall (${stall.reason}): read the issue and its PR on GitHub, and continue the work from their current state.`,
    }, now);
    return done(`repin:${model}`);
  }
  if (opt === "fresh") {
    if (!freshSession(state, stall.issue, by, now)) return done("ignored-unbound");
    postEvent(state, stall.issue, {
      key: `decision:${d.id}`, kind: stall.pr ? "revise" : "implement", source: "maintainer", pr: stall.pr ?? null,
      text: `The maintainer started a new session on #${stall.issue} after the stall (${stall.reason}): read the issue and its PR on GitHub, and continue the work from their current state.`,
    }, now);
    return done("fresh");
  }
  if (opt === "hold") {
    const on = d.answer.on ? subscriptionOf(d.answer.on) : null;
    if (stall.cause === UNKNOWN_MODEL_KEY && !on && !authorized) return reject();
    // The release retries the stall as the engine; when that retry is the maintainer's, so is a hold that ends in it.
    if (on && !authorized && d.options.some((o) => o.id === "retry" && o.maintainerOnly)) return reject();
    engine.store?.addRuntime?.({
      kind: "hold", ...(onIssue(stall) ? { issue: stall.issue } : { pr: stall.pr }), by,
      reason: on ? `stall hold (decision ${d.id}) held until ${subscriptionText(on)}` : `stall hold (decision ${d.id})`,
      ...(on ? { release: { signal: on.signal, target: on.target, since: new Date(now).toISOString() }, decision: d.id, stall: { key: stall.key, at: stall.at } } : {}),
    });
    return done(on ? `hold:${subscriptionText(on)}` : "hold");
  }
  if (opt !== "retry") return done("ignored");
  return done("retry", retryStall(engine, stall, { by, key: `decision:${d.id}`, cause: d.id, now }));
}

// Carries a stall's retry out: lifts it and sends the work on. Returns the jobs it queues. `by` is who decided it (or
// "engine", with `why` naming the signal that released a hold); `key` makes the event it posts unique.
export function retryStall(engine, stall, { by, key, cause, why = null, now = engine.now() }) {
  const { state } = engine;
  const kind = stall.pr ? "revise" : "implement";
  switch (stall.kind) {
    case "implementer":
      if (stall.sessionGone) approveReplacement(state, stall.issue, by, now);
      unstallBinding(state, stall.issue, by, now);
      postEvent(state, stall.issue, {
        key, kind, source: "engine", pr: stall.pr ?? null,
        text: `Retry after the stall (${stall.reason}), ${why ?? `decided by ${by}`}: continue the work on #${stall.issue} from its current GitHub state.`,
      }, now);
      return [];
    case "reviewer":
      retryReviewers(state, stall.pr, by, now);
      return [];
    case "merge":
      retryMerge(state, stall.pr, by, now);
      return [];
    case "orphan":
      clearStall(state, stall.key, now, `retry by ${by}`);
      postEvent(state, stall.issue, {
        key, kind, source: "engine", pr: stall.pr ?? null,
        text: `Issue #${stall.issue} was Working on GitHub with no agent on it; ${why ?? `${by} asked to go on`}: continue it from its current GitHub state.`,
      }, now);
      approveReplacement(state, stall.issue, by, now); // the maintainer's retry is consent to a new agent
      return [];
    default:
      clearStall(state, stall.key, now, `retry by ${by}`);
      return stall.retry?.job ? [{ ...stall.retry.job, cause }] : [];
  }
}
