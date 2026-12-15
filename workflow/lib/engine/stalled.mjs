// The two decisions (docs/architecture-v3 section 10), opened from the stall facts (stalls.mjs) and applied by route():
//   stalled              every recorded stall: `retry` (the same implementer session, the merge, or a fresh run of the
//                        role), `fresh` (an implementer's new session on the same model, without the old conversation),
//                        `hold` (a runtime hold on the target) or `drop` (give the work up, drop.mjs). The overseer
//                        answers `retry` of a session that exists (an implementer, a merge) and `hold`; every option that
//                        starts a new agent or gives the work up is the maintainer's only (the overseer may recommend).
//   implementer-handoff  a stall that only a model change can end (the pinned provider is gone): move the issue to
//                        another model, or wait. Maintainer-only; the overseer may recommend an option.
// A quota wait is never a stall: the run waits in place until the quota returns, unless the maintainer hands it off
// (control.mjs handOffRun).
// One decision per stall (its key names the stall and when it was recorded); a stall that is lifted or whose work closed
// dismisses its open decision. Each decision states the original model, the proposed one, quota now and what every
// option does. A run that stalled gets a note pointing at the decision, nothing more.
import { engineState, stateOf } from "./state/index.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { roleProviders } from "../providers.mjs";
import { COMPLETED, verifiedFor } from "../verdict.mjs";
import { runtimeGates } from "./admit.mjs";
import { blockedStep } from "./blocked.mjs";
import { allDecisions, dismissDecisions, markApplied, overseerModeOf, reopenDecision, requestDecision } from "./decisions.mjs";
import { requestDrop } from "./drop.mjs";
import { approveReplacement, freshSession, moveImplementer, postEvent, readBinding, unstallBinding } from "./implementers.mjs";
import { prLink } from "./link.mjs";
import { retryMerge } from "./merge.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { readReview, retryReviewers, reviewerHeadOf, reviewerPrOf, reviewerSlotOf } from "./reviews.mjs";
import { ACTIVE_STATES, listRuns, OPEN_STATES, readRun, updateRun } from "./runs.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { readQueue } from "./store.mjs";
import { subscriptionOf, subscriptionText } from "./subscription.mjs";

// What a stall is about: its issue (an implementer, an orphan, a planner) or its PR (a reviewer, a merge, a verifier).
const onIssue = (s) => Boolean(s.issue) && (["implementer", "orphan", "planner"].includes(s.kind) || s.role === "implementer" || !s.pr);
const where = (s) => (onIssue(s) ? `#${s.issue}` : `PR #${s.pr}`);
const targetOf = (s) => (onIssue(s) ? `issue-${s.issue}` : `pr-${s.pr}`);
const refOf = (s) => ({ issue: s.issue ?? null, pr: s.pr ?? null });
const modelOf = (provider, model) => (provider ? `${provider}${model ? `/${model}` : ""}` : null);
const stallDecisionKey = (s) => `stall:${s.key}@${s.at}`;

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
      return s.sessionGone
        ? { label: "Replace the session on the same model", effect: `the stall is lifted, the turn budgets start over and #${s.issue}'s next turn goes to a replacement session${original ? ` on ${original}` : ""} that carries the old conversation where the backend can fork it, else reads the issue's state on GitHub` }
        : { label: "Retry the same implementer", effect: `the stall is lifted, the turn budgets start over and #${s.issue}'s bound session${original ? ` on ${original}` : ""} takes the next turn (should it be gone by then, the issue stalls again for the maintainer)` };
    case "reviewer":
      return { label: "Retry the missing reviewers", effect: `every missing reviewer of PR #${s.pr} starts again with two more attempts on the profile's reviewer providers; the verifier still waits for them` };
    case "merge":
      return { label: "Retry the merge", effect: `the merge back-off starts over and the engine merges PR #${s.pr} on its next tick if the merge gate still passes` };
    case "orphan":
      return { label: "Start the implementer", effect: `#${s.issue} gets an implementer turn on the profile's implementer model, which reads the issue's state on GitHub` };
    default: {
      const role = s.retry?.job?.role ?? s.kind;
      return { label: `Run the ${role} again`, effect: `a fresh ${role} run for ${where(s)} starts once admission allows it, on the first provider of the profile with quota` };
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
  const headInfo = stalledHead ? `obsolete head ${String(stalledHead).slice(0, 12)}` : "unverifiable target head";
  const currentShort = String(pr.headRefOid).slice(0, 12);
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

// Opens the decision every stall lacks, dismisses decisions whose stall is gone, and clears stalls whose work closed
// (snapshot) or whose obsolete verifier/reviewer stall is superseded by current-head recovery. Returns the ids opened.
export function openStallDecisions(engine, snap = null, now = engine.now()) {
  const dir = engine.dir;
  const { state } = engine;
  const runs = snap ? listRuns(state) : [];
  const queue = snap ? readQueue(state) : [];
  const held = snap && engine.store ? runtimeGates(engine.store).held : [];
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
  const stalls = readStalls(state);
  const live = new Set(stalls.map(stallDecisionKey));
  dismissDecisions(stateOf(dir), (d) => d.key?.startsWith("stall:") && !live.has(d.key), "the stall was lifted", now);
  const isRejectedUnauthorized = (d) => d.status === "applied" && d.answer?.applied?.what === "rejected-unauthorized";
  const known = new Set(allDecisions(stateOf(dir)).filter((d) => !isRejectedUnauthorized(d)).map((d) => d.key));
  const opened = [];
  for (const s of stalls) {
    const key = stallDecisionKey(s);
    if (known.has(key)) continue;
    const d = s.ask === "implementer-handoff" ? handoffDecision(engine, s, now) : stalledDecision(engine, s, now);
    if (!d) continue;
    opened.push(d.id);
    if (s.run && readRun(stateOf(dir), s.run)) updateRun(stateOf(dir), s.run, { note: `stalled: decision ${d.id}` }, now);
  }
  // Last, so a stall, a run or a decision opened this tick already explains its issue's Blocked.
  opened.push(...blockedStep(engine, snap, now));
  return opened;
}

// The options a stall offers. A retry that starts a new agent (reviewers, a fresh run of a role, an orphan's
// implementer) is the maintainer's, like a fresh session and giving up.
function stallOptions(engine, s, original) {
  const ownSession = s.kind === "merge" || (s.kind === "implementer" && !s.sessionGone);
  const retry = { id: "retry", ...retryOption(s, original), ...(ownSession ? {} : { maintainerOnly: true }) };
  const b = s.issue ? readBinding(engine.state, s.issue) : null;
  const pr = s.pr ?? b?.pr ?? null;
  const fresh = s.kind === "implementer" && b?.agent?.agentId ? [{
    id: "fresh", label: "Start a new session on the same model", maintainerOnly: true,
    effect: `the stall is lifted, the turn budgets start over and #${s.issue}'s next turn goes to a new session${original ? ` on ${original}` : ""} that reads the issue's state on GitHub instead of the old conversation; the old session is archived`,
  }] : [];
  const gone = [s.issue ? `#${s.issue} goes back to Triage with a comment` : null, pr ? `PR #${pr} is closed with a comment (its branch is kept)` : null].filter(Boolean).join(" and ");
  return [
    retry,
    ...fresh,
    { id: "hold", label: `Hold ${where(s)}`, subscribable: true, effect: `${where(s)} gets a runtime hold, so the engine starts nothing on it until the maintainer releases it (apm-flow hold release); the stall stays recorded. With --on <signal>[:<number>] the engine releases the hold itself when the signal holds and retries the stall once` },
    { id: "drop", label: `Give up ${where(s)}`, maintainerOnly: true, effect: `every live run on ${where(s)} is cancelled and its agents archived${s.issue ? `, #${s.issue}'s implementer session is released` : ""}, ${gone}; the stall ends` },
  ];
}

// What the stall's run left behind: its report summary, the last error it hit, its id and the report's comment.
// Null when the stall names no run, or the run is gone.
function failureOf(engine, s) {
  const r = s.run ? readRun(engineState(engine), s.run) : null;
  if (!r) return null;
  const d = r.delivery ?? {};
  const error = [...(d.evidence ?? [])].reverse().find((e) => e?.error)?.error ?? d.backendError ?? null;
  return { summary: r.result?.summary ?? null, error: error ? String(error).split("\n")[0].slice(0, 300) : null, run: r.run, report: d.published?.commentUrl ?? null, ...(r.denials?.length ? { denials: r.denials } : {}) };
}

function stalledDecision(engine, s, now) {
  const original = modelOf(s.provider, s.model);
  const proposed = s.kind === "merge" ? null : s.kind === "implementer" ? original : "the profile's choice when the run starts";
  return requestDecision(engineState(engine), {
    kind: "stalled", key: stallDecisionKey(s), target: targetOf(s), ref: refOf(s), run: s.run ?? null,
    question: `${where(s)} stalled: ${s.reason}.`,
    facts: { original, proposed, quota: s.provider ? quotaNow(engine, [s.provider], now) : "not involved", failure: failureOf(engine, s) },
    options: stallOptions(engine, s, original),
    context: { stall: s.key, at: s.at, kind: s.kind },
  }, now).decision;
}

// A model change for the issue's implementer: one option per other implementer provider the profile allows, and wait.
export function handoffDecision(engine, s, now = engine.now()) {
  const b = readBinding(engine.state, s.issue);
  const pinned = b?.provider ?? s.provider;
  const all = roleProviders(engine.config, "implementer").filter((t) => t !== pinned).slice(0, 8);
  if (!all.length) return stalledDecision(engine, s, now);
  const original = modelOf(pinned, b?.model ?? s.model);
  const options = all.map((t, n) => ({
    id: `model-${n + 1}`, label: `Move #${s.issue} to ${t}`,
    effect: `#${s.issue} is pinned to ${t}; its next turn goes to a session on ${t} that carries the old conversation where the backend can fork it, else reads the issue's state on GitHub`,
  }));
  return requestDecision(engineState(engine), {
    kind: "implementer-handoff", key: stallDecisionKey(s), target: `issue-${s.issue}`, ref: { issue: s.issue, pr: s.pr ?? b?.pr ?? null }, run: s.run ?? null,
    maintainerOnly: true,
    question: `#${s.issue} is pinned to ${original ?? pinned}, and ${s.reason}.`,
    facts: { original, proposed: all.join(" or "), quota: quotaNow(engine, [pinned, ...all], now), failure: failureOf(engine, s) },
    options: [...options, {
      id: "wait", label: `Keep ${pinned} and wait`,
      effect: `nothing changes: #${s.issue} stays on ${pinned} and stalled until the provider is usable again or the maintainer comments`,
    }],
    context: { stall: s.key, at: s.at, kind: s.kind, issue: s.issue, targets: Object.fromEntries(options.map((o, n) => [o.id, all[n]])) },
  }, now).decision;
}

// Applies an answered decision (route()). Returns the jobs it queues. `authorized` says whether a maintainer answered.
export function applyDecision(engine, d, { authorized, now = engine.now() }) {
  const dir = engine.dir;
  const { state } = engine;
  // An agent's answer recorded before the overseer was switched to recommend or off is void: the maintainer decides.
  if (d.answer.fromAgent === true && overseerModeOf(engine.config, engine.dir) !== "on") {
    reopenDecision(stateOf(dir), d.id, `the supervisor is not in autopilot (${overseerModeOf(engine.config, engine.dir)})`, now);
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
  // A weekly quota ask: `pause` stops new runs on the provider until the reset (a maintainer's pause), `continue` nothing.
  if (d.kind === "quota") {
    if (!authorized) return reject();
    const provider = d.context?.provider;
    if (opt !== "pause" || !provider) return done(opt);
    engine.store?.addRuntime?.({ kind: "pause", provider, ...(d.context.until ? { until: d.context.until } : {}), reason: `weekly quota (decision ${d.id})`, by });
    return done("pause");
  }
  // A worker's question: a maintainer's answer is carried out by the ask step (asks.mjs); any other is reopened.
  if (d.kind === "ask") return authorized ? [] : reject();
  if (d.kind !== "stalled") return done("ignored");
  if (!stall) return done("ignored-lifted");
  const chosen = d.options.find((o) => o.id.toLowerCase() === opt);
  if (chosen?.maintainerOnly && !authorized) return reject();
  if (opt === "drop") {
    const b = stall.issue ? readBinding(state, stall.issue) : null;
    requestDrop(state, { issue: stall.issue ?? null, pr: stall.pr ?? b?.pr ?? null, by, decision: d.id, reason: d.answer.note || stall.reason }, now);
    return done("drop");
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
      return [];
    default:
      clearStall(state, stall.key, now, `retry by ${by}`);
      return stall.retry?.job ? [{ ...stall.retry.job, cause }] : [];
  }
}
