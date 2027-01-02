// One engine tick: snapshot -> reconcile -> collect -> route -> fill -> signals -> health.
// Deterministic code with no LLM context. Every step catches its own error, so one failing step never stops the
// others, and the health record says what failed.
// engine = {
//   dir, config, repo,
//   backends: { [kind]: backend }   launcher backends (backend.mjs); runs are reconciled by the backend of their kind
//   launcher: { backend, build(job, decision, run) -> { prompt, cwd, title } } | null
//                                    null: the engine admits ready work but starts nothing; it queues a `ready` signal
//                                    for the supervisor instead (only when a slot is free)
//   publisher: async (run) -> { published: true, ... } | null   (publisher.mjs; without one, reports stay `reported` and
//                                    are routed as they are)
//   store: the ConfigStore (runtime layer: pauses, holds, deferrals) | null
//   providerStatus(target, {role, startWork}) -> { available, detail } | null   (null: from the cached Paseo
//                                    usage report, quota.mjs)
//   github: { refresh() -> snapshot } | null                 null: the cached snapshot is used
//   gh: the live gh helper (for scan() on the snapshot) | null
//   mergeGh: the gh layer (or an async function returning it) the engine merges with, the App identity; null: the
//                                    engine merges nothing (merge.mjs)
//   mergedFacts(pr) -> { merged, sha, base, files } | null   (merge.mjs; default: read with mergeGh)
//   startGraceMs (default 120 s), reasks (default 2), now()
// Delivery (collect, the verifier timeout, the PendingReview rule) lives in delivery.mjs.
// }
import os from "node:os";
import { setGhStep, withGhMeter } from "../github.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { hasActiveTest } from "../test-slot.mjs";
import { allowsFindingResults, formatLine, routeOf } from "../report.mjs";
import { acquireLease, LEASE, LEASE_MS, quiescedTick, releaseLease } from "./lease.mjs";
import { scan, signalKeys, summarize } from "../status.mjs";
import { admit, gatherAdmitContext } from "./admit.mjs";
import { stateFromAgent } from "./backend.mjs";
import { buildHealth, configWarningsOf, hardOffTick, legacyLabelWarnings, pauseSignalsFor, stateWarningOf } from "./control.mjs";
import { askTimeouts } from "./asktimeout.mjs";
import { confineStale, confineWorktree, sharedFolders } from "./confine.mjs";
import { editSession, readSession } from "../supervisor-session.mjs";
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { heartbeatStale } from "../../../shared/snapshot-age.mjs";
import { decide, fixedRecord, isActive, readActivity, settle } from "./snapshot-policy.mjs";
import { parseTarget } from "../providers.mjs";
import { denialsClause, evidenceText } from "./evidence.mjs";
import { collect, excludeOutbox, heldRun, pendingReviewJobs, recordFindingResults, routeVerifierReconciliation, stopRedVerifiers, verifierTimeouts } from "./delivery.mjs";
import { publish, PUBLISH_SIGNAL_AFTER } from "./publisher.mjs";
import { syncHandoverPrs } from "./handover-sync.mjs";
import { openFollowUpMissingCard } from "./follow-up-missing.mjs";
import { getFollowUp, recordFollowUpReport, scheduleStep, unknownReport } from "./follow-ups.mjs";
import { emitNotify } from "../notify.mjs";
import { nonBlockingStep } from "./non-blocking.mjs";
export { publish, PUBLISH_SIGNAL_AFTER };
import { answeredDecisions } from "./decisions.mjs";
import { openRuleGapDecisions } from "./rule-gaps.mjs";
import { mergeStep, trackerSweep } from "./merge.mjs";
import { recordApprovals } from "./approvals.mjs";
import { recordMergeQueue } from "./merge-queue.mjs";
import { cleanClosedIssues } from "./cleanup.mjs";
import { closedSyncMainRuns, reconcileClosedSyncMainStalls } from "./post-merge.mjs";
import { planJobs, readyFromSnapshot, readySkipped, sizeFromPlans } from "./planning.mjs";
import { makeDuplicateChecker } from "./duplicate-work.mjs";
export { readyFromSnapshot };
import { reviewStep } from "./reviews.mjs";
import { applyDecision, openStallDecisions } from "./stalled.mjs";
import { UNKNOWN_MODEL_KEY, recordStall } from "./stalls.mjs";
import { evaluateHostHealth, stallCauseOf } from "./host-health.mjs";
import { syncHostLoadPause } from "./host-load.mjs";
import { holdReleaseStep, waitPatch, stallRecheck, stallReplies, waitStep } from "./stall-lift.mjs";
import { briefSupervisor, brokerSupervisor, findSupervisor } from "./supervisor-agent.mjs";
import { retireStaleCards } from "./supervisor-cards.mjs";
import { updateWatch } from "./watch.mjs";
import { INCOMPATIBLE_STATE_VERSION, STATE_VERSION, upgradeState } from "./upgrade.mjs";
import { dropStep } from "./drop.mjs";
import { askStep, authorizedMaintainer, settleAsks, stageAcceptStep } from "./asks.mjs";
import { quotaWaitStep } from "./quota-waits.mjs";
import { workStep } from "./work.mjs";
import { settleLoopCards, verifierFailJob } from "./verifier-loop.mjs";
import { reconcileQuotaBlockedIssues } from "../ops.mjs";
import { brokerRequests, noteBypass, reconcileBoundSessions } from "./permissions.mjs";
export { noteBypass };
import { isEngineQuotaDispatchPause, refreshBlockedUsage, refreshQuota, syncEngineQuotaPause } from "./quota.mjs";
import { dispatchContinuation, doctorRetryJob, expireQuotaProbes, quotaRetryJob, reconcileHistoricalQuotaRuns, recoveryProviderStatus, resumeSuspended, sessionPolicy, settleQuotaProbes } from "./recovery.mjs";
import { pruneCheckouts } from "./checkouts.mjs";
import { pruneRunLeftovers } from "./leftovers.mjs";
import { ACTIVE_STATES, listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { recordReused } from "./worktree-start.mjs";
import { defaultGit, worktreeLeftovers } from "./worktrees.mjs";
import { autoResumeUnpushed, boundHandle, browserPinned, UNKNOWN, endTurn, listBindings, markSplit, readBinding, recordHandover, requeueTurn, settleHandover, stallBinding } from "./implementers.mjs";
import { enqueue } from "./signals.mjs";
import { settleSignals } from "./signal-expiry.mjs";
import { failedChecks, isRateLimitError, readSnapshot, snapshotGh } from "./snapshot.mjs";
import { ciRedEvents, conflictEvents } from "./snapshot-events.mjs";
import { readQueue } from "./store.mjs";
export { readQueue };
import { engineState, retention, stateOf } from "./state/index.mjs";
import { updateActivity } from "./state/activity.mjs";
import { enqueueJobs, fill, promoteBacklog, recordDispatchOrder } from "./queue.mjs";
import { recordCardFacts } from "./card-facts.mjs";
import { activeDispatchPause, adoptOrphans, stopClosedWork, stopManualWork } from "./work-stops.mjs";
import { createAgent, failSettled, sendToBound, startFailure } from "./launch.mjs";

export const DEFAULT_INTERVAL_SECONDS = 30;
export const DEFAULT_MIN_TICK_GAP_SECONDS = 10;
export const DEFAULT_SLOW_TICK_SECONDS = 60;
// The key of a `ready` signal: a PR's job by its PR, an issue's by its issue, so neither collides with the other.
export const readyKey = (job) => `ready:${job.role}:${job.pr ? `pr-${job.pr}` : `issue-${job.issue}`}`;
export { collect, reask, reportMatches } from "./delivery.mjs";
const LIVE = ["starting", "running", "waiting"];

// A fresh run of the same role and target (a retry): admission picks its provider.
const jobOf = (r, extra = {}) => ({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, ...extra });

// A deploy can change the compiled rules of a role while its session lives on; the settings file it was confined with
// then keeps the old rules. Each tick rewrites the file of a live run when it differs from the current compile (and writes
// nothing otherwise). A file that cannot be read stays untouched (doctor names it), and a folder two live runs share is
// skipped, so one role never overwrites the rules of another.
// A session reads its settings file once, at start: the rewritten file reaches only a session that starts after it. So the
// run record (and the supervisor's session record) gets `rulesRefreshedAt`, which doctor shows until the session is replaced.
function refreshConfinement(engine, runs, now) {
  const shared = sharedFolders(runs);
  for (const r of runs) {
    if (!r.cwd || shared.has(r.cwd)) continue;
    try {
      if (!confineStale(engine.config, r, r.cwd)?.stale) continue;
      const confined = confineWorktree(engine.config, r, r.cwd);
      if (!confined) continue;
      engineState(engine).events.append({ kind: "run.confine", run: r.run, file: confined.file, problems: confined.problems, refreshed: true }, now);
      if (!confined.problems?.length) updateRun(engineState(engine), r.run, { rulesRefreshedAt: new Date(now).toISOString() }, now);
    } catch (e) {
      ignore("a refresh that fails costs only this tick's refresh: doctor names the stale file", e);
    }
  }
}

// The same for the supervisor the engine created, whose file sits in the primary checkout (only the rules every role shares
// are written there, and its allow list stays). A maintainer's own claimed session and a label-fallback agent are not the
// engine's: it never writes for them.
async function refreshSupervisorConfinement(engine, backend, now) {
  try {
    const found = await findSupervisor(engine, backend, now);
    const provider = found?.view?.provider;
    if (!provider || found.isClaim || readSession(engine.dir)?.agent?.agentId !== found.handle.agentId) return;
    const r = { role: "supervisor", provider: parseTarget(provider).provider };
    if (!confineStale(engine.config, r, engine.config.root)?.stale) return;
    const confined = confineWorktree(engine.config, r, engine.config.root, { keepAllow: true });
    if (!confined) return;
    engineState(engine).events.append({ kind: "supervisor.confine", file: confined.file, problems: confined.problems, refreshed: true }, now);
    if (!confined.problems?.length) editSession(engine.dir, (cur) => (cur?.agent?.agentId === found.handle.agentId ? { ...cur, agent: { ...cur.agent, rulesRefreshedAt: new Date(now).toISOString() } } : undefined), now);
  } catch (e) {
    ignore("a refresh that fails costs only this tick's refresh: doctor names the stale file", e);
  }
}

// A starting run whose create intent survived (no agent under its label): retry the create, or settle the failure.
async function continueStartIntent(ctx, r) {
  const { engine, snap, rateLimited, now, out } = ctx;
  const { job } = r.startIntent;
  // A start retry waits for its delay; this only runs after backend.list answered.
  if (r.retryAt && now < r.retryAt) return;
  // The retries are used up and the host answered with no agent under this run's label: the last create failed.
  if (r.startSettling) {
    out.push({ run: r.run, from: r.state, to: failSettled(engine, r, now).state });
    return;
  }
  if (heldRun(engine, snap, r, now, { rateLimited })) return;
  const impl = r.role === "implementer";
  const d = admitIntent(ctx, r, job);
  if (impl && d.ok && job.handoffFrom?.agentId && await askBoundFirst(ctx, r, job)) return;
  // The create intent survives a lost reply or a restart: the agent is created now (same idempotency key).
  if (!d.ok || !(impl || sessionPolicy(engine.config, d, r.role) === r.sessionPolicy)) return;
  await createStartIntent(ctx, r);
}

// The admission of a start intent's own run (it holds its slot, so the count is taken back), pinned for an implementer.
function admitIntent(ctx, r, job) {
  const { engine, skillsDrift, now } = ctx;
  const status = recoveryProviderStatus(engine, now);
  const gates = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store, job, now, providerStatus: (target, opts) => status(target, { ...opts, resumeRun: r.run }), skillsDrift });
  gates.active[r.role]--;
  return admit({ ...job, provider: r.provider, model: r.model, effort: r.thinking, continuation: true, resumeRun: r.run, ...(r.role === "implementer" ? { pinned: true } : {}) }, gates);
}

// A replacement implementer intent (it names the session it replaces): the bound session is asked again first,
// so a session the backend could not see last tick (a disconnect) takes its turn instead of being replaced.
// True when that settled the run for this tick.
async function askBoundFirst(ctx, r, job) {
  const { engine, backend, out } = ctx;
  const b = readBinding(engine.state, r.ref.issue);
  const prior = b?.agent?.agentId === job.handoffFrom.agentId ? boundHandle(b, backend) : null;
  const { handoffFrom, ...turnJob } = job;
  const sent = prior ? await sendToBound(engine, r, turnJob, b, prior, backend) : null;
  if (sent === UNKNOWN) return true;
  if (!sent || sent.unusable) return false;
  out.push({ run: r.run, from: r.state, to: sent.state });
  return true;
}

// Create the agent of a start intent; a rate limit waits, any other failure counts toward the start retries.
async function createStartIntent(ctx, r) {
  const { engine, backend, out } = ctx;
  try {
    const next = await createAgent(engine, r, backend);
    if (next && next.state !== r.state) out.push({ run: r.run, from: r.state, to: next.state });
  } catch (e) {
    if (isRateLimitError(e)) {
      updateRun(engineState(engine), r.run, { note: "waiting: GitHub rate limited" }, engine.now());
      return;
    }
    const failed = startFailure(engine, r, e, engine.now());
    if (failed.state !== r.state) out.push({ run: r.run, from: r.state, to: failed.state });
  }
}

// A tick that died between create() and the `running` transition left the run without its agent's handle: adopt
// the listed agent's, or collect, send and archive would have nothing to address. Returns the run as it is now.
function adoptListedAgent(ctx, r, agent) {
  const { engine, kind, now } = ctx;
  const adopt = agent?.handle?.agentId && !r.backend?.agentId ? { backend: { ...agent.handle, kind }, startIntent: null, ...(agent.handle.cwd && !r.cwd ? { cwd: agent.handle.cwd } : {}) } : null;
  const providerSessionKey = !r.providerSessionKey && agent?.sessionKey ? { providerSessionKey: agent.sessionKey } : null;
  if (!adopt && !providerSessionKey) return r;
  if (adopt) recordReused(engine, r, { reused: r.startIntent?.reused });
  const next = updateRun(engineState(engine), r.run, { ...adopt, ...providerSessionKey }, now);
  if (adopt) confineAdopted(ctx, next, adopt);
  return next;
}

// A run that just took its agent's handle: its agent is covered, its outbox is kept out of git and its worktree confined.
function confineAdopted(ctx, r, adopt) {
  const { engine, coveredAgents, now } = ctx;
  if (adopt.backend.agentId) coveredAgents.add(adopt.backend.agentId);
  excludeOutbox(r.cwd);
  const confined = confineWorktree(engine.config, r, r.cwd);
  if (confined) engineState(engine).events.append({ kind: "run.confine", run: r.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, now);
}

// Whether the backend's failure is not the last turn's own: the previous turn already reported it, or, on an agent not in
// error, it has no turn id and its text is the error a resumed run had before its resume (recovery.mjs resumedDelivery).
// A turn that failed again leaves the agent in error.
function staleFailure(agent, delivery) {
  const failure = agent?.lastFailure;
  if (failure?.turnId) return Boolean(delivery?.previousTurn) && failure.turnId === delivery.previousTurn;
  return agent?.status !== "error" && Boolean(delivery?.staleError) && (failure?.error ?? agent?.lastError) === delivery.staleError;
}

// What an ended run's backend said about its last turn (a stale failure is not captured).
function endedDelivery(agent, r, now) {
  const captureFailure = !staleFailure(agent, r.delivery) && (agent?.status === "error" || Boolean(agent?.lastFailure));
  return {
    ...(r.delivery ?? {}), idleObservedAt: new Date(now).toISOString(),
    backendError: captureFailure ? agent?.lastError ?? null : null,
    backendFailure: captureFailure ? agent?.lastFailure ?? null : null,
  };
}

// The patch for a run whose agent moved to `to`: a note for a lost or errored agent, the wait reason, and for an ended run
// what the backend said about its last turn.
function transitionPatch(agent, r, to, now) {
  const note = to === "lost" ? "backend gone, no end event" : to === "ended" && agent?.status === "error" ? "agent ended in error" : null;
  const patch = { ...(note ? { note } : {}), ...(to === "waiting" && (agent?.pendingPermissions ?? 0) > 0 ? { waitReason: "permission" } : {}) };
  if (to === "ended") patch.delivery = endedDelivery(agent, r, now);
  return patch;
}

// The listed agent of a run: from the list, else asked for by its handle.
async function agentOf(ctx, r) {
  const agent = ctx.byAgent.get(r.backend?.agentId) ?? ctx.byRun.get(r.run) ?? null;
  return !agent && r.backend?.agentId ? ctx.backend.status(r.backend) : agent;
}

// Whether an implementer run's agent is idle but its worktree has a live `apm-flow test` (the agent did not error or leave).
export function waitsForOwnTest(engine, r, agent) {
  if (r.role !== "implementer" || !r.cwd || !agent || agent.archived || agent.status === "error") return false;
  return (engine.hasActiveTest ?? hasActiveTest)(r.cwd);
}

// One live run against what its backend lists: continue a start, adopt a handle, run the broker, follow the agent's state.
async function reconcileRun(ctx, listed) {
  const { engine, backend, kind, now, out } = ctx;
  let r = listed;
  if (r.state === "starting" && r.session?.job) {
    const continued = await dispatchContinuation(engine, r, backend, { skillsDrift: ctx.skillsDrift });
    if (continued.state !== r.state) out.push({ run: r.run, from: r.state, to: continued.state });
    return;
  }
  const agent = await agentOf(ctx, r);
  if (!agent && r.state === "starting" && r.startIntent && engine.launcher?.backend === kind) return continueStartIntent(ctx, r);
  // A run that is still starting may not be listed yet.
  if (!agent && r.state === "starting" && now - Date.parse(r.times.starting || r.times.admitted) < (engine.startGraceMs ?? 120_000)) return;
  r = adoptListedAgent(ctx, r, agent);
  // Pending permission requests go through the broker first: what it approves or denies no longer holds the run.
  if (agent && !agent.archived && r.backend?.agentId) {
    const left = await brokerRequests(engine, r, agent, backend);
    r = readRun(engineState(engine), r.run) ?? r; // the broker may have moved it to `waiting`
    agent.pendingPermissions = left;
  }
  let to = stateFromAgent(agent);
  // An implementer whose agent is idle while its own `apm-flow test` still runs waits for that result: the run stays
  // `running`, so collect() sends no re-ask for a report the agent cannot give yet.
  if (to === "ended" && waitsForOwnTest(engine, r, agent)) to = "running";
  if (!to || to === r.state) return;
  transition(engineState(engine), r.run, to, transitionPatch(agent, r, to, now), now);
  out.push({ run: r.run, from: r.state, to });
}

// 2. Reconcile: list every backend's agents by label and compare with the registry. Events are hints only.
export async function reconcile(engine, runs, snap = null, { rateLimited = false, bound = true, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const out = [];
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = runs.filter((r) => r.backend?.kind === kind && LIVE.includes(r.state));
    const coveredAgents = new Set(mine.map((r) => r.backend?.agentId).filter(Boolean));
    refreshConfinement(engine, mine, now);
    await refreshSupervisorConfinement(engine, backend, now);
    if (mine.length) {
      const agents = await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine });
      const byRun = new Map(agents.map((a) => [a.labels?.["apm.run"], a]));
      const byAgent = new Map(agents.map((a) => [a.handle?.agentId, a]));
      const ctx = { engine, backend, kind, byAgent, byRun, coveredAgents, snap, rateLimited, skillsDrift, now, out };
      for (const r of mine) await reconcileRun(ctx, r);
    }
    if (bound) await reconcileBoundSessions(engine, kind, backend, coveredAgents, { coveredIssues: new Set(mine.filter((r) => r.role === "implementer" && r.ref?.issue).map((r) => r.ref.issue)), now });
  }
  return out;
}

// The permission requests of every live run, bound unarchived implementer session, and of the supervisor, answered from
// local state alone: no GitHub call, no routing, no admission (design 7.3). `engine broker` runs it when a request
// arrives, and each tick runs it first, so a slow GitHub never holds a tool call. Returns { runs, pending } (requests
// still waiting for the maintainer).
export async function brokerPass(engine, { agent = null } = {}) {
  const now = engine.now();
  const out = { runs: 0, pending: 0 };
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = listRuns(engineState(engine)).filter((r) => r.backend?.kind === kind && r.backend?.agentId && LIVE.includes(r.state) && (!agent || r.backend.agentId === agent));
    const coveredAgents = new Set(mine.map((r) => r.backend.agentId));
    const listed = mine.length || !agent ? await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine }) : [];
    const byRun = new Map(listed.map((a) => [a.labels?.["apm.run"], a]));
    const byAgent = new Map(listed.map((a) => [a.handle?.agentId, a]));
    for (const r of mine) {
      let a = byAgent.get(r.backend.agentId) ?? byRun.get(r.run) ?? null;
      if (!a && r.backend?.agentId) a = await backend.status(r.backend).catch((e) => { ignore("agent status unreadable; the run counts as having no live agent", e); return null; });
      if (!a || a.archived) continue;
      out.runs++;
      noteBypass(engine, r, a);
      out.pending += await brokerRequests(engine, r, a, backend);
    }
    const bound = await reconcileBoundSessions(engine, kind, backend, coveredAgents, { agent, coveredIssues: new Set(listRuns(engineState(engine)).filter((r) => r.role === "implementer" && r.ref?.issue && LIVE.includes(r.state)).map((r) => r.ref.issue)), now });
    out.runs += bound.runs;
    out.pending += bound.pending;
    if (!agent || listed.some((a) => a.labels?.["apm.role"] === "supervisor" && a.handle?.agentId === agent)) {
      const found = await findSupervisor(engine, backend, now);
      if (found && (!agent || found.handle.agentId === agent)) out.pending += await brokerSupervisor(engine, found, backend);
    }
  }
  return out;
}


// A verifier or planner run that was lost, ended without a report or failed: a stall at once (a `stalled` decision).
// The one exception is a run lost at quota resume because its agent is gone (quotaRetryJob): it gets one fresh run first.
// Otherwise the engine starts no new agent by itself: a fresh run of the role is the maintainer's `retry`. The stall's reason
// carries what the run left behind (evidenceText), so a provider failure can be told from a task failure.
function retryOrStall(engine, r, what, _jobs, now) {
  const job = jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: r.run });
  const target = r.ref?.pr ? `pr-${r.ref.pr}` : `issue-${r.ref?.issue}`;
  recordStall(engine.state, {
    key: `run:${r.role}:${target}`, kind: r.role, role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, run: r.run,
    provider: r.provider ?? null, model: r.model ?? null, reason: `the ${r.role} run ${r.run} (attempt ${r.attempt ?? 1}) ${what}${evidenceText(r)}`, retry: { job }, cause: stallCauseOf(r),
  }, now);
  return "stall";
}

// Mark a routed run done: a published run becomes `recorded`, any other only gets the patch.
function finishRun(engine, r, done, now) {
  if (r.state === "published") transition(engineState(engine), r.run, "recorded", done, now);
  else updateRun(engineState(engine), r.run, done, now);
}

// The words a lost, no_report or failed run's stall reason uses.
function endedWhat(r) {
  if (r.state === "lost") return `was lost (${r.note || "its agent is gone and no end was seen"})`;
  if (r.state === "failed") return `failed to start (${r.note || "no detail"})`;
  return `ended without a report (${r.note || "checked the last turn"})`;
}

// The binding or handover a reported result settles: an implementer's turn ends (and records the head it hands over, or
// a split); a verifier's checked head settles the handover.
function settleReportedTurn(engine, r, res, bound, now) {
  if (bound) {
    endTurn(engine.state, bound, r.run, res.status, now);
    // The head the implementer reports handing over; without one, the verifier's checked head settles it.
    if (res.status === "awaiting-approval") recordHandover(engine.state, bound, res.head ?? null, now);
    else if (res.status === "split") markSplit(engine.state, bound, r.ref?.pr ?? res.pr ?? null, now);
    return;
  }
  if (r.role !== "verifier" || !res.head) return;
  const pr = r.ref?.pr ?? res.pr ?? null;
  const issue = r.ref?.issue ?? res.issue ?? (pr ? listBindings(engine.state).find((b) => b.pr === pr)?.issue : null);
  if (issue) settleHandover(engine.state, issue, res.head, now);
}

// What follows a reported result: the next job (pushed to `jobs`) or a stall. Returns the `next` the run records.
function reportedNext(ctx, r, res, rt, bound) {
  const { engine, jobs, now } = ctx;
  if (rt.next === "verify") {
    if (r.ref?.pr) jobs.push({ role: "verifier", issue: r.ref.issue, pr: r.ref.pr, cause: r.run });
    else if (res.pr) jobs.push({ role: "verifier", issue: r.ref?.issue ?? res.issue, pr: res.pr, cause: r.run });
    return rt.next;
  }
  if (rt.next === "implementer" && (r.ref?.pr || res.pr) && (r.ref?.issue ?? res.issue)) { // no issue: outside APM, nobody is bound to the PR; outside-blocked.mjs opens the maintainer card
    // A verifier fail: a revise event for the issue's bound implementer, about the head the verifier checked.
    const revise = verifierFailJob(engine, r, res, now); // null: the fails in a row opened a card, no revise turn
    if (!revise) return "decision";
    jobs.push(revise);
    return rt.next;
  }
  if (rt.next === "retry") return retryNext(ctx, r, res, bound) ?? rt.next;
  return rt.next;
}

// One automatic turn for an implementer whose run ended with commits on no remote, before a stall. Not for a run
// that maintainers closed, and only when git can read the worktree.
function resumeUnpushed(engine, r, closedRuns, now) {
  if (!r.cwd || closedRuns?.has(r.run) || !r.ref?.issue) return false;
  const info = (engine.readLeftovers ?? ((dir) => worktreeLeftovers(defaultGit, dir)))(r.cwd);
  return autoResumeUnpushed(engine.state, r.ref.issue, r, info, now);
}

// A failed report: the binding stalls (an implementer), or the run is retried, waits for its subscription, or stalls.
// Null for a reviewer (reviews.mjs retries it).
function retryNext(ctx, r, res, bound) {
  const { engine, closedRuns, skillsDrift, jobs, now } = ctx;
  if (bound && resumeUnpushed(engine, r, closedRuns, now)) return "retry";
  if (bound) return closedRuns?.has(r.run) ? "none" : (stallBinding(engine.state, bound, `the implementer reported failed (run ${r.run}): ${res.summary || "no summary"}${denialsClause(r)}`, now, { run: r.run, ...(browserPinned(readBinding(engine.state, bound)) ? { ask: "implementer-handoff" } : {}) }), "stall");
  if (r.role === "reviewer") return null;
  return doctorRetryJob(engine, r, res, skillsDrift, jobs) ? "retry" : res.subscribe ? "wait" : retryOrStall(engine, r, `reported failed: ${res.summary || "no summary"}`, jobs, now);
}

// The PR an implementer's hand-over names, for a run that has none on its record yet (the first turn is created with
// ref.pr null): the report's PR, the binding's PR, or the open PR on the issue's branch in the snapshot. Null: no change.
const HANDOVERS = new Set(["awaiting-approval", "design-review", "split"]);
function handoverPr({ engine, snap }, r, res) {
  const issue = r.ref?.issue;
  if (r.role !== "implementer" || !issue || r.ref.pr || !HANDOVERS.has(res.status)) return null;
  const prefix = engine.config?.branchPrefix || "";
  const onBranch = prefix ? snap?.prs?.find((p) => !p.isCrossRepository && issueFromBranch(prefix, p.headRefName) === issue) : null;
  return res.pr || readBinding(engine.state, issue)?.pr || onBranch?.number || null;
}

// A follow-up run's report: stored on its record and told to the maintainer; nothing goes to GitHub, and no job follows.
function routeFollowUp(ctx, r) {
  const { engine, routed, now } = ctx;
  const res = r.result;
  const id = r.ref?.followUp;
  const stored = id ? recordFollowUpReport(engine.state, id, res, { run: r.run, now }) : null;
  if (stored) {
    // Outside the follow-ups document lock: the record is stored. A new missing item or denial opens the one card.
    // A card that cannot open (for example an unreadable permissions file) must not stop the route step: the run is still finished.
    try {
      openFollowUpMissingCard(engine, id, { run: r.run, missing: res.missing ?? [], denials: r.denials ?? [] }, now);
    } catch (e) {
      engine.state.events.append({ kind: "follow-up.missing-card-failed", id, run: r.run, error: firstLine(String(e?.message ?? e)).slice(0, 200) }, now);
    }
    const eventId = ["needs-attention", "done"].includes(res.status) ? "follow-up.needs-you" : "follow-up.report";
    emitNotify(engine.config, eventId, { summary: res.summary, title: getFollowUp(engine.state, id)?.title ?? id }, { dir: engine.dir, now, repo: engine.repo, key: `${eventId} ${r.run}`, windowMs: 0 });
  }
  // `missing` sits on the run record next to `denials`. An `unknown` report, and a v1 or v2 report, has none: it stores [].
  finishRun(engine, r, { routed: { at: new Date(now).toISOString(), next: "none" }, missing: res.missing ?? [] }, now);
  routed.push({ run: r.run, next: "none" });
}

// A design-review handover the publisher could not tie to an open PR: the binding stalls with the reason. True when it did.
function stallMissingPr({ engine, closedRuns, now }, r, res, bound) {
  const published = r.delivery?.published;
  if (!bound || res.status !== "design-review" || !published?.missingPr || closedRuns?.has(r.run)) return false;
  stallBinding(engine.state, bound, `the design-review handover of run ${r.run} has no open PR: ${published.stateError}`, now, { run: r.run });
  return true;
}

// An implementer's answers to finding IDs go onto the source run records. A failure here never stops the routing.
function answerFindings(engine, r, res, pr, now) {
  if (r.role !== "implementer" || !allowsFindingResults(res) || !res.findingResults?.length) return;
  try {
    recordFindingResults(engine, pr ? { ...r, ref: { ...r.ref, pr } } : r, res, now);
  } catch (e) {
    ignore("finding answers that cannot be recorded leave their entries open", e);
  }
}

// A run with a result: reconcile a verifier pass, or settle the turn and pick the next step.
function routeReported(ctx, r) {
  const { engine, runs, snap, closedRuns, jobs, sigs, routed, now } = ctx;
  const res = r.result;
  if (r.role === "follow-up") return routeFollowUp(ctx, r);
  const rt = routeOf(res);
  if (!rt) return;
  settleLoopCards(engine, r, res, now);
  if (r.role === "verifier" && (res.status === "pass" || (res.status === "failed" && !res.subscribe))) {
    const vr = routeVerifierReconciliation(engine, r, runs, snap, now);
    if (vr.handled) {
      if (vr.refreshSnapshot) ctx.refreshSnapshot = true;
      if (vr.job) jobs.push(vr.job);
      finishRun(engine, r, { routed: { at: new Date(now).toISOString(), next: vr.next }, ...(!r.reconciliation ? { reconciliation: vr.reconciliation } : {}) }, now);
      routed.push({ run: r.run, next: vr.next });
      return;
    }
  }
  sigs.push({ key: `run:${r.run}:${res.status}`, kind: "run", text: `${formatLine(res)} (run ${r.run})`, ref: r.ref });
  const bound = r.role === "implementer" ? r.ref?.issue ?? res.issue ?? null : null;
  settleReportedTurn(engine, r, res, bound, now);
  settleAsks(engine, r, res, now);
  // A design-review handover the publisher could not tie to an open PR (publisher.mjs): the draft cannot be accepted, so
  // the binding stalls with the reason and the board shows a card, not a quiet success.
  const next = stallMissingPr(ctx, r, res, bound) ? "stall" : reportedNext(ctx, r, res, rt, bound);
  const pr = handoverPr(ctx, r, res);
  answerFindings(engine, r, res, pr, now);
  finishRun(engine, r, { routed: { at: new Date(now).toISOString(), next }, ...(pr ? { ref: { ...r.ref, pr } } : {}), ...(closedRuns?.has(r.run) ? { note: `settled without stalling: ${closedRuns.get(r.run)}` } : {}), ...waitPatch(r, res, now) }, now);
  routed.push({ run: r.run, next });
}

// What an implementer's lost, no_report or failed turn leads to: the binding stalls, or the turn goes back to the inbox.
function endedImplementerNext(ctx, r, what) {
  const { engine, closedRuns, now } = ctx;
  if (r.state !== "no_report") {
    requeueTurn(engine.state, r, what, now);
    return "retry";
  }
  // The same session was re-asked (collect); a missing report never replaces the agent.
  endTurn(engine.state, r.ref.issue, r.run, r.state, now);
  if (r.delivery?.stallCause === UNKNOWN_MODEL_KEY) {
    if (closedRuns?.has(r.run)) return "none";
    stallBinding(engine.state, r.ref.issue, r.delivery.lastError, now, { run: r.run, cause: UNKNOWN_MODEL_KEY });
    return "stall";
  }
  if (resumeUnpushed(engine, r, closedRuns, now)) return "retry";
  return closedRuns?.has(r.run) ? "none" : (stallBinding(engine.state, r.ref.issue, `no report from the implementer session after ${engine.reasks ?? 2} re-asks (run ${r.run})${r.delivery?.refusal ? `; its report was refused: ${r.delivery.refusal}` : ""}${evidenceText(r)}`, now, { run: r.run }), "stall");
}

// A run that ended with no result (lost, no_report, failed).
function routeEnded(ctx, r) {
  const { engine, closedRuns, jobs, sigs, routed, now } = ctx;
  const what = endedWhat(r);
  // A follow-up run that was lost or failed to start stores an `unknown` report: no stall, no decision card, no retry.
  if (r.role === "follow-up") {
    routeFollowUp(ctx, { ...r, result: unknownReport(r.run, what) });
    return;
  }
  sigs.push({ key: `run:${r.run}:${r.state}`, kind: "run", text: `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} ${r.role} ${r.state} (run ${r.run})`, ref: r.ref });
  let next;
  if (r.startedBy?.kind === "orphan") {
    recordStall(engine.state, { key: `orphan:${r.ref.issue}`, kind: "orphan", role: "implementer", issue: r.ref.issue, pr: r.ref?.pr ?? null, run: r.run, reason: "it is Working on GitHub, but no agent works on it" }, now);
    next = "stall";
  } else if (r.role === "implementer" && r.ref?.issue) next = endedImplementerNext(ctx, r, what);
  else if (r.role === "reviewer") next = "review"; // reviews.mjs records it missing: a stall
  else next = quotaRetryJob(engine, r, jobs) ? "retry" : retryOrStall(engine, r, what, jobs, now);
  updateRun(engineState(engine), r.run, { routed: { at: new Date(now).toISOString(), next }, ...(closedRuns?.has(r.run) ? { note: `settled without stalling: ${closedRuns.get(r.run)}` } : {}) }, now);
  routed.push({ run: r.run, next });
}

// 3. Route: apply the routing table to reported results; a lost, no_report or failed run stalls (stalled.mjs opens the
// decision), except a planner or verifier lost at quota resume, which gets one fresh run first. Each run is routed once (`routed`). Then answered decisions are applied. Returns
// { routed, jobs, signals }.
// An implementer run is a turn of the issue's bound session (implementers.mjs): its end ends the turn; awaiting-approval
// records the handover head; a lost or failed turn goes back to the inbox (the recovery order sends it again, on the same
// model, without asking); no report after the re-asks, or a failed report, stalls the binding. A reviewer is retried by
// reviews.mjs. An orphan (Working on GitHub with no run) is never retried by itself: it stalls.
export function route(engine, runs, snap = null, { closedRuns = null, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const jobs = [];
  const sigs = [];
  const routed = [];
  const rctx = { engine, runs, snap, closedRuns, skillsDrift, now, jobs, sigs, routed, refreshSnapshot: false };
  // With a publisher, a report is routed once it is on GitHub (a revise reads it there); without one, once reported.
  const routable = engine.publisher ? ["published"] : ["reported", "published"];
  for (const listed of runs) {
    let r = listed;
    if (!r.routed) {
      // The list is the tick's cached read, older than this point: another process (`engine retry`, a cancel) may have
      // routed or moved the run since. Read the record itself (this also refreshes the cache) and act on that.
      r = readRun(engineState(engine), listed.run);
      if (!r || r.routed || r.state !== listed.state) continue;
    }
    if (r.routed) {
      if (r.state === "published") transition(engineState(engine), r.run, "recorded", {}, now);
      continue;
    }
    if (routable.includes(r.state) && r.result) routeReported(rctx, r);
    else if (["lost", "no_report", "failed"].includes(r.state)) routeEnded(rctx, r);
  }
  // Answered decisions (stalled.mjs): a stall's retry or hold, an implementer's model change (maintainer only).
  for (const d of answeredDecisions(engineState(engine))) jobs.push(...applyDecision(engine, d, { authorized: authorizedMaintainer(engine, d.answer), now }));
  return { routed, jobs, signals: sigs, refreshSnapshot: rctx.refreshSnapshot };
}


// Maintainer signals the snapshot shows, as jobs (route): feedback revises the PR, an accepted design
// draft goes on to implementation, and a reply on a Blocked issue resumes its phase (states.md section 3), or plans it
// again when no implementer was ever bound to it. One job per
// signal: none while an implementer run on the target was admitted at or after the signal. The target is the PR or its
// issue: one session works an issue, so a reply that resumed the issue (a run with no PR in its ref) also answered the
// PR's feedback, and must not start a second turn on it. An approval starts nothing:
// the engine's merge step reads it (merge.mjs). `/reject` starts nothing; it stays a GitHub signal for the maintainer.
export function maintainerJobs(engine, snap, runsList = []) {
  if (!snap || !engine.gh) return [];
  const s = scan(engine.config, snapshotGh(engine.gh, snap));
  const manualIssues = new Set((snap.issues || []).filter(hasManualLabel).map((i) => i.number));
  const manualPrs = new Set((snap.prs || []).filter(hasManualLabel).map((p) => p.number));
  const isManualTarget = (issue, pr) => (issue != null && manualIssues.has(issue)) || (pr != null && manualPrs.has(pr));
  const jobs = [];
  const add = (phase, issue, pr, at) => {
    // A reply on an issue no implementer was ever bound to (a planner's question) makes its plan stale: it is planned
    // again (planning.mjs), not implemented.
    const plan = !pr && issue && !readBinding(engine.state, issue);
    const job = plan ? { role: "planner", issue, phase: "plan" } : { role: "implementer", ...(issue ? { issue } : {}), ...(pr ? { pr } : {}), phase };
    const onTarget = (r) => (pr != null && r.ref?.pr === pr) || (issue != null && r.ref?.issue === issue);
    const taken = runsList.some((r) => r.role === job.role && onTarget(r) && !(Date.parse(r.times?.admitted) < Date.parse(at)));
    if (!taken) jobs.push({ ...job, cause: `signal:${pr ? `pr-${pr}` : `issue-${issue}`}@${at}` });
  };
  // An approval of a PR whose issue is Blocked is a reply too: the implementer resumes (the merge waits for Blocked to clear).
  const phaseOf = (action) => (action === "design-ok" ? "implement" : action === "approve" ? "revise" : action);
  for (const p of s.prs) {
    if (isManualTarget(p.issue, p.number)) continue;
    const a = p.signal?.action;
    if (p.issue && ["revise", "design-ok"].includes(a)) add(phaseOf(a), p.issue, p.number, p.signal.at);
  }
  for (const b of s.blocked) {
    if (isManualTarget(b.number, b.pr)) continue;
    const a = b.signal?.action;
    if (a === "reject") continue;
    const at = b.signal?.at ?? b.reply;
    if (!at) continue;
    add(!b.pr ? "implement" : a ? phaseOf(a) : "revise", b.number, b.pr, at);
  }
  return jobs;
}

export { ciRedEvents, conflictEvents, failedChecks };

// The GitHub signals the snapshot shows (the keys `ack` takes), via scan() on the snapshot.
export function githubSignals(engine, snap) {
  if (!snap || !engine.gh) return [];
  const sum = summarize(scan(engine.config, snapshotGh(engine.gh, snap), { withUnanswered: true }));
  return signalKeys(sum).map((s) => ({ key: s.key, kind: "github", text: s.text }));
}

export const readHealth = (where) => stateOf(where).health.get();

export { acquireLease, LEASE, LEASE_MS, releaseLease };

// One tick under the engine lease. Returns the summary also written (without the detail lists) to engine.json, or
// { skipped: "lease", holder } when another engine is ticking.
export async function tick(engine) {
  const got = acquireLease(engineState(engine), { now: engine.now(), host: engine.host ?? os.hostname() });
  if (!got.ok) return { skipped: "lease", holder: got.holder, errors: [] };
  try {
    // The steps read the run records once, into the per-tick cache (state/common.mjs, runs.withCache).
    return await quiescedTick(engineState(engine), engine.now(), () => brokerPass(engine)) ?? await engineState(engine).runs.withCache(() => withGhMeter((meter) => tickOnce(engine, meter)), { now: engine.now });
  } finally {
    releaseLease(engineState(engine), got.lease);
  }
}

// One turn of the event loop: timers that are due (the Paseo heartbeat) run before this returns. Not a wait.
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function tickOnce(engine, meter) {
  const started = engine.now();
  const errors = [];
  // Each step gives the event loop one turn first (no state lock is held at a step boundary), so due timers such as the
  // Paseo heartbeat run between steps; its time goes into `steps` (name -> ms, summed over repeats) for engine.json.
  const steps = {};
  const yieldLoop = yieldToEventLoop;
  const timed = async (name, fn) => {
    await yieldLoop();
    const t0 = engine.now();
    setGhStep(name);
    try { return await fn(); } finally { steps[name] = (steps[name] ?? 0) + (engine.now() - t0); setGhStep("other"); }
  };
  const step = async (name, fn, fallback) => {
    try { return await timed(name, fn); } catch (e) {
      if (e?.code === INCOMPATIBLE_STATE_VERSION) throw e;
      errors.push({ step: name, error: firstLine(e) });
      return fallback;
    }
  };
  const result = { at: new Date(started).toISOString(), hints: (engine.hints || []).length };
  if (activeDispatchPause(engine.store)?.hard) return hardOffTick(engine, { result, started, errors, step, steps, gh: meter && (() => meter.record()), readSnapshot, recordMergeQueue, readHealth, defaultInterval: DEFAULT_INTERVAL_SECONDS, hostname: os.hostname() });
  // Every tick folds an event log of the pre-day layout into day files; the first tick on an older state upgrades it once (docs/architecture-v3 section 18).
  if (!engine.dryRun) { await step("migrate-events", () => engineState(engine).events.migrate(), 0); await step("retention", () => retention(engine, started), null); result.upgraded = await step("upgrade", () => upgradeState(engineState(engine), { now: started, maxVersion: engine.maxStateVersion ?? STATE_VERSION }), null); }
  // Grants past their `until` go like expired runtime entries; so do the detached checkouts of runs that are over (and any no run names, left by a crash).
  await step("prune", async () => [...(engine.store?.pruneGrants?.() ?? []), ...(engine.dryRun || !engine.config?.root ? [] : [...await pruneCheckouts(engine), ...pruneRunLeftovers(engine)])], []);
  // 0. Permission requests first: a slow or failing GitHub call never holds a tool call.
  result.brokered = await step("broker", () => brokerPass(engine), null);
  result.asked = await step("ask-timeout", () => askTimeouts(engine), null);
  // 1. Snapshot (with exponential back-off on GitHub rate-limit errors).
  const prevHealth = readHealth(engineState(engine));
  const prevBackoff = prevHealth?.rateLimitBackoff ?? null;
  let rateLimitBackoff = null;
  let rateLimited = false;
  let snap = null;
  await yieldLoop();
  const snapStart = engine.now();
  setGhStep("snapshot");
  if (engine.github && prevBackoff?.until && Date.parse(prevBackoff.until) > started) {
    rateLimited = true;
    rateLimitBackoff = prevBackoff;
    errors.push({ step: "snapshot", error: `rate limited until ${prevBackoff.until}` });
    snap = readSnapshot(engineState(engine));
  } else {
    try {
      snap = engine.github ? await engine.github.refresh() : readSnapshot(engineState(engine));
    } catch (e) {
      if (isRateLimitError(e)) {
        rateLimited = true;
        const attempts = (prevBackoff?.attempts ?? 0) + 1;
        const delayMs = Math.min(15 * 60_000, 60_000 * (2 ** (attempts - 1)));
        const until = new Date(started + delayMs).toISOString();
        rateLimitBackoff = { attempts, until, at: new Date(started).toISOString() };
        errors.push({ step: "snapshot", error: `rate limited until ${until}` });
        snap = readSnapshot(engineState(engine));
      } else {
        errors.push({ step: "snapshot", error: firstLine(e) });
      }
    }
  }
  steps.snapshot = (steps.snapshot ?? 0) + (engine.now() - snapStart);
  setGhStep("other");
  result.snapshot = snap ? { at: snap.at, issues: snap.issues.length, prs: snap.prs.length } : null;
  if (rateLimited) result.rateLimited = rateLimitBackoff;
  // A pause or resume of one piece of work (work.mjs): first, so the hold is up before anything below starts work.
  result.worked = await step("work", () => workStep(engine, snap, { rateLimited }), []);
  const tickSkillsDrift = engine.skillsDrift?.() ?? [];
  result.reconciled = await step("reconcile", () => reconcile(engine, listRuns(engineState(engine)), snap, { rateLimited, bound: false, skillsDrift: tickSkillsDrift }), []);
  result.timedOut = await step("verifier-timeout", () => verifierTimeouts(engine, listRuns(engineState(engine))), []);
  result.redStopped = await step("verifier-red", () => stopRedVerifiers(engine, snap, listRuns(engineState(engine))), []);
  result.collected = await step("collect", () => collect(engine, listRuns(engineState(engine))), []);
  for (const c of result.collected.filter((x) => x.error)) errors.push({ step: "collect", error: `run ${c.run}: ${c.error}` });
  result.published = await step("publish", () => publish(engine, listRuns(engineState(engine)), snap), []);
  for (const p of result.published.filter((x) => x.error)) errors.push({ step: "publish", error: `run ${p.run}: ${p.error}` });
  // Quota from the backend's usage report: cached for admission, provider pauses written and cleared (quota.mjs).
  result.quota = await step("quota", () => refreshQuota(engine), null);
  // Its own step: it reads only the runtime entries, so a failed usage fetch above never leaves a stale engine pause.
  result.enginePause = engine.dryRun ? null : await step("engine-quota-pause", () => syncEngineQuotaPause(engine), null);
  // The host load guard (host-load.mjs): a dispatch-wide noNew pause while the host is overloaded.
  result.hostPause = engine.dryRun ? null : await step("host-load", () => syncHostLoadPause(engine), null);
  result.quotaReconciled = await step("quota-reconcile", () => reconcileHistoricalQuotaRuns(engine, snap, engine.now()), []);
  result.quotaProbesSettled = await step("quota-probe-settle", () => settleQuotaProbes(engine), []);
  result.quotaProbesExpired = await step("quota-probe-timeout", () => expireQuotaProbes(engine), []);
  result.orphans = await step("orphans", () => adoptOrphans(engine, snap, listRuns(engineState(engine))), []);
  result.stopped = await step("closed-work", () => stopClosedWork(engine, snap, listRuns(engineState(engine))), []);
  // Closed issues: their agents and workspaces archived, their clean worktrees removed. Skipped while rate limited.
  result.cleaned = engine.cleanup && !rateLimited ? await step("closed-cleanup", () => cleanClosedIssues(engine, snap), []) : [];
  result.cleanupDeferred = result.cleaned.deferred ?? 0;
  result.resumed = await step("resume", () => resumeSuspended(engine, snap, (run, backend) => createAgent(engine, run, backend), { rateLimited, skillsDrift: tickSkillsDrift }), []);
  // A quota-reconciled run that resumes also restores the Blocked label the engine set for it. Only issues in the
  // tick's snapshot are considered, and only the run that actually caused the label restores it.
  if (snap && result.resumed.some((r) => ["running", "starting"].includes(r.to))) {
    const gh = engine.gh ?? (engine.quotaGh ? await step("quota-unblock-gh", () => engine.quotaGh(), null) : null);
    if (gh) {
      result.quotaUnblocked = await step("quota-unblock", () => reconcileQuotaBlockedIssues(engine.config, gh, engine.dir, {
        fix: true, now: started, issues: snap.issues ?? [], prs: snap.prs ?? [], runs: listRuns(engineState(engine)),
      }), []);
    }
  }
  result.manualStopped = await step("manual-work", () => stopManualWork(engine, snap, listRuns(engineState(engine))), []);
  // 3. Route.
  const runsToRoute = listRuns(engineState(engine));
  const closedRuns = rateLimited ? new Map() : await step("closed-sync-main", () => closedSyncMainRuns(engine, runsToRoute), new Map());
  const routed = await step("route", () => route(engine, runsToRoute, snap, { closedRuns, skillsDrift: tickSkillsDrift }), { routed: [], jobs: [], signals: [], refreshSnapshot: false });
  if (routed.refreshSnapshot && engine.github && !rateLimited) {
    const refreshed = await step("reconcile-snapshot", () => engine.github.refresh({ force: true }), null);
    if (refreshed) { snap = refreshed; result.snapshot = { at: snap.at, issues: snap.issues.length, prs: snap.prs.length }; }
  }
  // A bound PR's red CI is a ci-fix event for its implementer; one that conflicts with the default branch (it gets no CI) is a sync-main event.
  result.ciRed = await step("ci-red", () => ciRedEvents(engine, snap), []);
  // A maintainer's reply on a stalled issue or its PR: the maintainer's event that lifts the stall.
  result.stallReplies = await step("stall-replies", () => stallReplies(engine, snap), []);
  // A stall whose cause is gone lifts itself (the waiting turn goes to the same session); a wait that holds resumes its implementer; a stall hold with --on is released and its stall retried.
  result.stallsResolved = await step("stall-recheck", () => stallRecheck(engine), []);
  result.waitsResumed = rateLimited ? [] : await step("waits", async () => { const r = await holdReleaseStep(engine, snap, (jobs) => enqueueJobs(engineState(engine), jobs, engine.now())); return [...(await waitStep(engine, snap)), ...r.released]; }, []);
  result.routed = routed.routed;
  // The engine merge (merge.mjs): an approved, verified, green head merges; a refusal goes to its implementer. Not while rate limited.
  const mergeItems = new Map();
  result.merged = rateLimited ? [] : await step("merge", () => mergeStep(engine, snap, { items: mergeItems }), []);
  result.trackersClosed = rateLimited ? [] : await step("trackers", () => trackerSweep(engine, snap), []); // merge.mjs
  // The merge queue record, on every path (paused, a finished cleanup and rate limited included); a dry run writes nothing.
  if (!engine.dryRun) {
    result.mergeQueue = (await step("merge-queue", () => recordMergeQueue(engine, snap, { outcomes: result.merged, items: mergeItems, paused: rateLimited ? `GitHub rate limited until ${rateLimitBackoff?.until}` : null, now: engine.now() }), null))?.prs.length ?? null;
    result.approvals = await step("approvals", () => recordApprovals(engine, snap, { now: engine.now() }), []);
  }
  // Work the maintainer gave up (a `drop` answer, drop.mjs): runs cancelled, agents archived, PR closed, issue to Triage.
  result.givenUp = rateLimited ? [] : await step("drop", () => dropStep(engine, snap), []);
  // A maintainer's answer to a worker's question (asks.mjs): the decision comment, the Blocked lifted, the worker woken.
  const answered = rateLimited ? [] : await step("asks", () => askStep(engine, snap), []);
  // A run waiting 2 hours for quota while another provider has quota: one card, and the maintainer's answer (quota-waits.mjs).
  result.quotaWaits = await step("quota-waits", () => quotaWaitStep(engine, snap), []);
  // Non-blocking mode: clear/resume answered user-wait suspensions and suspend runs/bindings waiting past waitMinutes
  // before fill() so freed slots are available for the next Ready issue.
  result.nonBlocking = await step("non-blocking", () => nonBlockingStep(engine, snap), { suspendedRuns: [], suspendedBindings: [], resumedRuns: [], clearedRuns: [], clearedBindings: [] });
  // Maintainer signals: revise on feedback, resume a Blocked issue.
  const signalled = await step("maintainer-signals", () => maintainerJobs(engine, snap, listRuns(engineState(engine))), []);
  result.signalJobs = signalled.map((j) => ({ role: j.role, phase: j.phase ?? null, issue: j.issue ?? null, pr: j.pr ?? null }));
  // Reviewers (reviews.mjs): the plan's reviewers start once per PR, on its first head; their findings go to the
  // implementer in one review-fix turn once all are in. Until then the reviewer gate holds the verifier.
  const reviewers = await step("reviewers", () => reviewStep(engine, snap, listRuns(engineState(engine))), { jobs: [], sent: [], stalled: [], released: [] });
  result.reviewers = { jobs: reviewers.jobs.map((j) => `${j.pr}/${j.review.slot}`), sent: reviewers.sent, stalled: reviewers.stalled, released: reviewers.released };
  result.conflicts = await step("conflict", () => conflictEvents(engine, snap), []); // after the reviewers: held while they are out, then joins their review-fix turn
  // A PR still Working while its issue waits in DesignReview or PendingReview (a handover that missed it) gets the issue's label (handover-sync.mjs).
  result.handoverSync = rateLimited ? [] : await step("handover-pr-sync", () => syncHandoverPrs(engine, snap), []);
  // Every PendingReview PR has a verdict for its head or a live verifier; otherwise a verifier job (admit decides).
  const review = await step("pending-review", () => pendingReviewJobs(engine, snap, listRuns(engineState(engine)), [...readQueue(engineState(engine)).map((q) => q.job), ...routed.jobs]), []);
  result.reviewJobs = review.map((j) => j.pr);
  // Planning: Ready and Backlog issues without a current plan get a planner (planning.mjs); a valid plan gives
  // its issue the Size label it lacks.
  const duplicateCheck = makeDuplicateChecker({ state: engineState(engine), gh: engine.gh ?? null, defaultBranch: snap?.defaultBranch ?? null, now: engine.now(), rateLimited });
  const planned = await step("planning", () => planJobs(engine, snap, listRuns(engineState(engine)), [...readQueue(engineState(engine)).map((q) => q.job), ...routed.jobs, ...signalled], { duplicateCheck }), []);
  Object.assign(result, { planJobs: planned.map((j) => j.issue), readySkipped: readySkipped(engine, snap, readyFromSnapshot(snap, engine.config, listRuns(engineState(engine))), planned) });
  result.sized = rateLimited ? [] : await step("plan-sizes", () => sizeFromPlans(engine, snap), []);
  // Scheduled follow-up reports: a due record queues one job (when a provider can start), so fill admits it in this tick.
  result.followUpSchedule = await step("follow-up-schedule", () => scheduleStep(engine), []);
  // 4. Fill (when GitHub is rate-limited, still persist routed/signalled jobs to queue.json so none are lost,
  //    but start nothing until the backoff expires).
  const incomingJobs = [...routed.jobs, ...answered, ...signalled, ...reviewers.jobs, ...review, ...planned];
  // While the engine's own quota pause stands (every provider is out of quota), jobs wait in the queue the same way.
  const quotaPaused = isEngineQuotaDispatchPause(activeDispatchPause(engine.store));
  const blocked = new Set();
  const filled = rateLimited || quotaPaused
    ? (await step("fill", () => { if (incomingJobs.length) enqueueJobs(engineState(engine), incomingJobs, engine.now()); }, null), { started: [], admitted: [], refused: [] })
    : await step("fill", () => fill(engine, incomingJobs, snap, { rateLimited, blocked, skillsDrift: tickSkillsDrift, duplicateCheck }), { started: [], admitted: [], refused: [] });
  result.started = filled.started;
  result.admitted = filled.admitted.map((a) => ({ job: a.job, provider: a.decision.provider }));
  result.refused = filled.refused;
  result.dropped = filled.dropped ?? [];
  // 4b. Backlog promotion: promote eligible Backlog issues when Ready leaves free implementer capacity and quota.
  result.promoted = rateLimited ? [] : await step("backlog", () => promoteBacklog(engine, snap, filled, blocked, { duplicateCheck }), []);
  await step("quota-refresh", () => refreshBlockedUsage(engine, blocked), null);
  // The order the engine takes new Ready and Backlog work, for the board (queue.mjs dispatchOrder); a dry run writes none.
  if (!engine.dryRun && snap) await step("dispatch-order", () => recordDispatchOrder(engine, snap), null);
  // The card facts the board reads instead of scanning run history; a dry run writes none.
  if (!engine.dryRun && snap) await step("card-facts", () => recordCardFacts(engine, snap), null);
  // Every stall gets its decision (stalled.mjs), and a Blocked issue nobody recorded gets its card (blocked.mjs); a merged stage whose issue still waits gets its card (stage-accept.mjs); a lifted stall's decision is dismissed.
  if (!rateLimited) await step("reconcile-closed-stalls", () => reconcileClosedSyncMainStalls(engine), null);
  // The host-health fact first: a stall recorded this tick must not open its card before the fact holds it back.
  result.stallDecisions = await step("stall-decisions", async () => [...evaluateHostHealth(engine, engine.now(), { enqueue: (jobs) => enqueueJobs(engineState(engine), jobs, engine.now()) }), ...openStallDecisions(engine, snap),...(await stageAcceptStep(engine, snap, { rateLimited }))], []);
  result.ruleGapDecisions = await step("rule-gap-decisions", () => openRuleGapDecisions(engine), []);
  // 5. Signals: run outcomes, admitted work without a launcher (a free slot exists), dispatch pause notice, GitHub signals.
  const pauseSignals = pauseSignalsFor(activeDispatchPause(engine.store), listRuns(engineState(engine)).filter((r) => ACTIVE_STATES.includes(r.state)).length);
  const sigs = [
    ...routed.signals,
    ...pauseSignals,
    ...result.published.filter((p) => p.error && p.failures >= PUBLISH_SIGNAL_AFTER).map((p) => ({ key: `run:${p.run}:publish-failing`, kind: "run", text: `${p.role} report of run ${p.run} could not be published (${p.failures} tries): ${p.error}`, ref: p.ref ?? null })),
    ...filled.admitted.map((a) => ({ key: readyKey(a.job), kind: "ready", text: `${a.job.role} for ${a.job.issue ? `#${a.job.issue}` : `PR #${a.job.pr}`} can start on ${a.decision.provider} (a slot is free)`, ref: { issue: a.job.issue ?? null, pr: a.job.pr ?? null } })),
    ...(await step("github-signals", () => githubSignals(engine, snap), [])),
  ];
  result.signals = await step("signals", () => sigs.map((s) => enqueue(engineState(engine), s, engine.now())).filter((x) => x.added || x.reopened).map((x) => x.signal.key), []);
  await step("supervisor-cards", () => retireStaleCards(engine).length, 0);
  await step("signals-settle", () => settleSignals(engine, snap, sigs, started), []);
  // What the standby supervisor watches (watch.mjs), then its brief: every open decision it has not seen, and the watch's
  // facts when they changed (supervisor-agent.mjs).
  result.watch = await step("watch", () => updateWatch(engine, snap).facts.length, null);
  result.supervisor = await step("supervisor", () => briefSupervisor(engine, { snap, enqueueJob: (job) => enqueueJobs(engineState(engine), [job], engine.now()) }), null);
  const state = engineState(engine);
  if (!engine.dryRun && state.dir) {
    await step("activity", () => updateActivity(state.dir, { maxVersion: engine.maxStateVersion, now: engine.now() }), null);
  }
  // 6. Health.
  await yieldLoop();
  const ended = engine.now();
  const counts = {};
  for (const r of listRuns(engineState(engine))) counts[r.state] = (counts[r.state] || 0) + 1;
  const rateLimit = snap?.rateLimit ?? prevHealth?.rateLimit ?? null;
  const deliveryErrors = Array.isArray(result.supervisor?.deliveryErrors) ? result.supervisor.deliveryErrors : [];
  const snapshotPolicy = snapshotPolicyRecord(engine, { rateLimited, ended });
  const health = buildHealth({
    snapshotPolicy,
    host: engine.host ?? os.hostname(), ended, started, errors, steps, gh: meter?.record(), runs: counts, snapshotAt: snap?.at ?? null,
    intervalSeconds: engine.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS, minTickGapSeconds: engine.minTickGapSeconds, slowTickSeconds: engine.slowTickSeconds ?? DEFAULT_SLOW_TICK_SECONDS, skillsDrift: tickSkillsDrift, rateLimit, rateLimitBackoff, deliveryErrors, stateWarning: stateWarningOf(engine), configWarnings: [...new Set([...configWarningsOf(engine.config), ...legacyLabelWarnings(snap)])],
  });
  try {
    engineState(engine).health.set(health);
  } catch (e) {
    errors.push({ step: "health", error: e.message });
  }
  return { ...result, errors, durationMs: health.durationMs, health };
}

// The snapshot policy record for engine.json (snapshot-policy.mjs), or null for an engine without a snapshot reader (a test
// double, a hand-built engine). The activity is read again here, after routing and filling: work this tick started counts.
function snapshotPolicyRecord(engine, { rateLimited, ended }) {
  const policy = engine.snapshotPolicy;
  if (!policy || !engine.github) return null;
  const intervalSeconds = engine.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS;
  if (!policy.mode) return fixedRecord({ maxAgeMs: engine.snapshotFlags?.maxAgeMs ?? 0, now: ended });
  const activity = readActivity(engineState(engine));
  // A tick that never reached the read (the rate-limit back-off) decides now, from the same state.
  const decision = policy.decision ?? decide({ mode: policy.mode, active: isActive(activity), prev: engineState(engine).health.get()?.snapshotPolicy ?? null, config: engine.config, intervalSeconds });
  return settle({
    decision,
    outcome: rateLimited ? "rate-limited" : policy.outcome ?? "failed",
    activeAfter: isActive(activity),
    reset: policy.reconciled,
    config: engine.config, intervalSeconds, now: ended,
  });
}

// The engine is stale when its last tick is older than three intervals (the board's "Engine error", doctor). A minimum
// gap longer than the interval sets the real spacing of the ticks, so it counts in place of the interval.
export const engineStale = (health, now = Date.now()) => heartbeatStale(health, now, DEFAULT_INTERVAL_SECONDS);

// The one rule for engine health alerts (apm-flow status, engine status, the panel, doctor): a stale heartbeat, and a
// last tick that took longer than engine.slowTickSeconds. An engine.json without slowTickSeconds uses the default.
export function engineAlerts(health, now = Date.now()) {
  if (!health) return [];
  const alerts = [];
  if (engineStale(health, now)) {
    alerts.push({ kind: "stale", text: `stale: no tick for three intervals${health.lastTick ? ` since ${health.lastTick}` : ""}` });
  }
  const limit = health.slowTickSeconds ?? DEFAULT_SLOW_TICK_SECONDS;
  if (typeof health.durationMs === "number" && health.durationMs > limit * 1000) {
    const seconds = Math.round(health.durationMs / 1000);
    alerts.push({
      kind: "slow-tick",
      text: `last tick took ${seconds} s (limit ${limit} s)`,
      msg: { key: "kit.panel.status.header.slowTick", vars: { seconds, limit } },
    });
  }
  return alerts;
}
