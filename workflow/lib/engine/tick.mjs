// One engine tick: snapshot -> reconcile -> collect -> route -> fill -> signals -> health.
// Deterministic code with no LLM context. Every step catches its own error, so one failing step never stops the
// others, and the health record says what failed.
// engine = {
//   dir, config, repo,
//   backends: { [kind]: backend }   launcher backends (backend.mjs); runs are reconciled by the backend of their kind
//   launcher: { backend, build(job, decision, run) -> { prompt, cwd, title } } | null
//                                    null: the engine admits ready work but starts nothing; it queues a `ready` signal
//                                    for the overseer instead (only when a slot is free)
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
import { ignore } from "../../../shared/ignore.mjs";
import os from "node:os";
import { conditionMet } from "../config/runtime.mjs";
import { backlogCandidates, hasManualLabel, issueFromBranch, marker, pickIssue, STATES, typeOf } from "../protocol.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { formatLine, routeOf } from "../report.mjs";
import { acquireLease, LEASE, LEASE_MS, releaseLease } from "./lease.mjs";
import { scan, signalKeys, summarize } from "../status.mjs";
import { admit, capacityFor, pinnedStallReason, gatherAdmitContext, maxOpenIssuesFor, runtimeGates } from "./admit.mjs";
import { runLabels, runTitle, stateFromAgent } from "./backend.mjs";
import { hardOffTick } from "./control.mjs";
import { preapprovedTools } from "../rules.mjs";
import { askTimeouts } from "./asktimeout.mjs";
import { confineWorktree, launchChanged } from "./confine.mjs";
import { evidenceText } from "./evidence.mjs";
import { cancelStaleVerifierLaunch, checkVerifierStartHead, collect, excludeOutbox, heldRun, pendingReviewJobs, routeVerifierReconciliation, startHold, stopRedVerifiers, verifierTimeouts } from "./delivery.mjs";
import { publish, PUBLISH_SIGNAL_AFTER } from "./publisher.mjs";
export { publish, PUBLISH_SIGNAL_AFTER };
import { answeredDecisions, openDecisions } from "./decisions.mjs";
import { mergeStep, retireBinding, trackerSweep } from "./merge.mjs";
import { recordMergeQueue } from "./merge-queue.mjs";
import { cleanClosedIssues } from "./cleanup.mjs";
import { closedSyncMainRuns, discardClosedSyncMainTurn, reconcileClosedSyncMainStalls, targetClosed } from "./post-merge.mjs";
import { answeredAt, planJobs, readySkipped, readySplit, sizeFromPlans } from "./planning.mjs";
import { jobKey, reviewStep } from "./reviews.mjs";
import { applyDecision, openStallDecisions } from "./stalled.mjs";
import { recordStall } from "./stalls.mjs";
import { holdReleaseStep, waitPatch, stallRecheck, stallReplies, waitStep } from "./stall-lift.mjs";
import { isSplit, planState } from "../plan.mjs";
import { briefOverseer, brokerOverseer, findOverseer } from "./overseer.mjs";
import { updateWatch } from "./watch.mjs";
import { INCOMPATIBLE_STATE_VERSION, STATE_VERSION, upgradeState } from "./upgrade.mjs";
import { dropStep } from "./drop.mjs";
import { askStep, authorizedMaintainer, settleAsks } from "./asks.mjs";
import { workStep } from "./work.mjs";
import { reconcileQuotaBlockedIssues } from "../ops.mjs";
import { brokerRequests, noteBypass, reconcileBoundSessions } from "./permissions.mjs";
export { noteBypass };
import { backlogBudget, readUsage, refreshQuota } from "./quota.mjs";
import { alignMode, dispatchContinuation, doctorRetryJob, expireQuotaProbes, liveSession, messageId, quotaRejection, reconcileHistoricalQuotaRuns, recoveryProviderStatus, resumeSuspended, sessionModeMatches, sessionPolicy, suspendRun } from "./recovery.mjs";
import { pruneCheckouts } from "./checkouts.mjs";
import { ACTIVE_STATES, activeByRole, createRun, hasHandle, listRuns, newRun, ownsTarget, readRun, transition, updateRun } from "./runs.mjs";
import { activeBindings, beginTurn, bindAgent, dropStale, editBinding, endTurn, eventFromJob, listBindings, markSplit, overBudget, planTurn, postEvent, readBinding, recordHandover, requeueTurn, settleHandover, sourceOf, stallBinding, TURN_KINDS } from "./implementers.mjs";
import { enqueue } from "./signals.mjs";
import { settleSignals } from "./signal-expiry.mjs";
import { failedChecks, isRateLimitError, readSnapshot, snapshotGh } from "./snapshot.mjs";
import { ciRedEvents, conflictEvents } from "./snapshot-events.mjs";
import { readQueue } from "./store.mjs";
import { engineState, retention, stateOf } from "./state/index.mjs";

export const DEFAULT_INTERVAL_SECONDS = 30;
// The key of a `ready` signal: a PR's job by its PR, an issue's by its issue, so neither collides with the other.
export const readyKey = (job) => `ready:${job.role}:${job.pr ? `pr-${job.pr}` : `issue-${job.issue}`}`;
export { collect, reask, reportMatches } from "./delivery.mjs";
const LIVE = ["starting", "running", "waiting"];
const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

// A fresh run of the same role and target (a retry): admission picks its provider.
const jobOf = (r, extra = {}) => ({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, ...extra });

// 2. Reconcile: list every backend's agents by label and compare with the registry. Events are hints only.
export async function reconcile(engine, runs, snap = null, { rateLimited = false, bound = true, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const out = [];
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = runs.filter((r) => r.backend?.kind === kind && LIVE.includes(r.state));
    const coveredAgents = new Set(mine.map((r) => r.backend?.agentId).filter(Boolean));
    if (mine.length) {
      const agents = await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine });
      const byRun = new Map(agents.map((a) => [a.labels?.["apm.run"], a]));
      const byAgent = new Map(agents.map((a) => [a.handle?.agentId, a]));
      for (let r of mine) {
        if (r.state === "starting" && r.session?.job) {
          const continued = await dispatchContinuation(engine, r, backend, { skillsDrift });
          if (continued.state !== r.state) out.push({ run: r.run, from: r.state, to: continued.state });
          continue;
        }
        let agent = byAgent.get(r.backend?.agentId) ?? byRun.get(r.run) ?? null;
        if (!agent && r.backend?.agentId) agent = await backend.status(r.backend);
        if (!agent && r.state === "starting" && r.startIntent && engine.launcher?.backend === kind) {
          const { job } = r.startIntent;
          if (heldRun(engine, snap, r, now, { rateLimited })) continue;
          const status = recoveryProviderStatus(engine, now);
          const gates = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store, job, now, providerStatus: (target, opts) => status(target, { ...opts, resumeRun: r.run }), skillsDrift });
          gates.active[r.role]--;
          const impl = r.role === "implementer";
          const d = admit({ ...job, provider: r.provider, model: r.model, effort: r.thinking, continuation: true, resumeRun: r.run, ...(impl ? { pinned: true } : {}) }, gates);
          // A replacement implementer intent (it names the session it replaces): the bound session is asked again first,
          // so a session the backend could not see last tick (a disconnect) takes its turn instead of being replaced.
          if (impl && d.ok && job.handoffFrom?.agentId) {
            const b = readBinding(engine.state, r.ref.issue);
            const prior = b?.agent?.agentId === job.handoffFrom.agentId ? boundHandle(b, backend) : null;
            const { handoffFrom, ...turnJob } = job;
            const sent = prior ? await sendToBound(engine, r, turnJob, b, prior, backend) : null;
            if (sent === UNKNOWN) continue;
            if (sent && !sent.unusable) {
              out.push({ run: r.run, from: r.state, to: sent.state });
              continue;
            }
          }
          // The create intent survives a lost reply or a restart: the agent is created now (same idempotency key).
          if (d.ok && (impl || sessionPolicy(engine.config, d, r.role) === r.sessionPolicy)) {
            try {
              const next = await createAgent(engine, r, backend);
              if (next && next.state !== r.state) out.push({ run: r.run, from: r.state, to: next.state });
            } catch (e) {
              if (isRateLimitError(e)) updateRun(engineState(engine), r.run, { note: "waiting: GitHub rate limited" }, engine.now());
              else {
                transition(engineState(engine), r.run, "failed", { note: `start failed: ${e.message}` }, engine.now());
                out.push({ run: r.run, from: r.state, to: "failed" });
              }
            }
          }
          continue;
        }
        // A run that is still starting may not be listed yet.
        if (!agent && r.state === "starting" && now - Date.parse(r.times.starting || r.times.admitted) < (engine.startGraceMs ?? 120_000)) continue;
        // A tick that died between create() and the `running` transition left the run without its agent's handle: adopt
        // the listed agent's, or collect, send and archive would have nothing to address.
        const adopt = agent?.handle?.agentId && !r.backend?.agentId ? { backend: { ...agent.handle, kind }, startIntent: null, ...(agent.handle.cwd && !r.cwd ? { cwd: agent.handle.cwd } : {}) } : null;
        const providerSessionKey = !r.providerSessionKey && agent?.sessionKey ? { providerSessionKey: agent.sessionKey } : null;
        if (adopt || providerSessionKey) {
          r = updateRun(engineState(engine), r.run, { ...adopt, ...providerSessionKey }, now);
          if (adopt?.backend?.agentId) coveredAgents.add(adopt.backend.agentId);
          if (adopt) {
            excludeOutbox(r.cwd);
            const confined = confineWorktree(engine.config, r, r.cwd);
            if (confined) engineState(engine).events.append({ kind: "run.confine", run: r.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, now);
          }
        }
        // Pending permission requests go through the broker first: what it approves or denies no longer holds the run.
        if (agent && !agent.archived && r.backend?.agentId) {
          const left = await brokerRequests(engine, r, agent, backend);
          r = readRun(engineState(engine), r.run) ?? r; // the broker may have moved it to `waiting`
          agent.pendingPermissions = left;
        }
        const to = stateFromAgent(agent);
        if (!to || to === r.state) continue;
        const note = to === "lost" ? "backend gone, no end event" : to === "ended" && agent?.status === "error" ? "agent ended in error" : null;
        const patch = { ...(note ? { note } : {}), ...(to === "waiting" && (agent?.pendingPermissions ?? 0) > 0 ? { waitReason: "permission" } : {}) };
        if (to === "ended") {
          const staleFailure = agent?.lastFailure?.turnId && r.delivery?.previousTurn && agent.lastFailure.turnId === r.delivery.previousTurn;
          const captureFailure = !staleFailure && (agent?.status === "error" || Boolean(agent?.lastFailure));
          patch.delivery = {
            ...(r.delivery ?? {}), idleObservedAt: new Date(now).toISOString(),
            backendError: captureFailure ? agent?.lastError ?? null : null,
            backendFailure: captureFailure ? agent?.lastFailure ?? null : null,
          };
        }
        transition(engineState(engine), r.run, to, patch, now);
        out.push({ run: r.run, from: r.state, to });
      }
    }
    if (bound) await reconcileBoundSessions(engine, kind, backend, coveredAgents, { coveredIssues: new Set(mine.filter((r) => r.role === "implementer" && r.ref?.issue).map((r) => r.ref.issue)), now });
  }
  return out;
}

// The permission requests of every live run, bound unarchived implementer session, and of the overseer, answered from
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
      if (!a && r.backend?.agentId) a = await backend.status(r.backend).catch(() => null);
      if (!a || a.archived) continue;
      out.runs++;
      noteBypass(engine, r, a);
      out.pending += await brokerRequests(engine, r, a, backend);
    }
    const bound = await reconcileBoundSessions(engine, kind, backend, coveredAgents, { agent, coveredIssues: new Set(listRuns(engineState(engine)).filter((r) => r.role === "implementer" && r.ref?.issue && LIVE.includes(r.state)).map((r) => r.ref.issue)), now });
    out.runs += bound.runs;
    out.pending += bound.pending;
    if (!agent || listed.some((a) => a.labels?.["apm.role"] === "supervisor" && a.handle?.agentId === agent)) {
      const found = await findOverseer(engine, backend, now);
      if (found && (!agent || found.handle.agentId === agent)) out.pending += await brokerOverseer(engine, found, backend);
    }
  }
  return out;
}

// A Working issue on GitHub that no implementer or planner run of the registry covers (a v1 orphan left from before v2
// was installed, or a label set by hand) is adopted as one lost implementer run. It is never retried
// by itself: routing puts it to the overseer as a decision, because the work may no longer be wanted. Returns the runs.
export function adoptOrphans(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const out = [];
  for (const i of snap.issues.filter((x) => names(x).includes("Working") && !hasManualLabel(x))) {
    if (runsList.some((r) => ["implementer", "planner"].includes(r.role) && r.ref?.issue === i.number)) continue;
    const linkedPr = snap.prs.find((p) => p.headRefName === `${engine.config.branchPrefix}${i.number}`) ?? null;
    if (hasManualLabel(linkedPr)) continue;
    const pr = linkedPr?.number ?? null;
    const record = newRun({ repo: engine.repo, issue: i.number, pr, role: "implementer", phase: pr ? "revise" : "implement", startedBy: { kind: "orphan" } }, now);
    record.state = "lost";
    record.note = "Working on GitHub with no run in the registry: no agent works on it";
    record.times.ended = new Date(now).toISOString();
    createRun(engineState(engine), record, now);
    out.push({ run: record.run, issue: i.number, pr });
  }
  return out;
}

// Active dispatch-wide pause entry (no provider), or null.
export function activeDispatchPause(store) {
  if (!store) return null;
  try {
    return store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null;
  } catch {
    return null;
  }
}

// A live run whose work closed under it (its PR merged or closed, its issue closed) is stopped: it can no longer
// deliver anything, and a verifier on a merged PR or an implementer on a closed issue only spends quota or holds its
// slot/worktree. The snapshot must show it gone for GONE_GRACE_MS (`goneAt` on the run), so a snapshot that lags
// behind a new PR cannot stop a fresh run; unless GitHub itself says closed (targetClosed), which stops it at once. The agent and workspace are archived, and the run becomes `cancelled`.
export async function stopClosedWork(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const at = Date.parse(snap.at) || now;
  const out = [];
  for (const r of runsList.filter((x) => ownsTarget(x) && (x.ref?.issue || x.ref?.pr))) {
    const { gone, checked } = openTarget({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null }, snap, engine.config);
    const verdict = gone ? await targetClosed(engine, checked) : null;
    if (!gone || verdict === false) {
      if (r.goneAt) updateRun(engineState(engine), r.run, { goneAt: null }, now);
      continue;
    }
    if (verdict !== true) {
      if (!r.goneAt) {
        updateRun(engineState(engine), r.run, { goneAt: new Date(at).toISOString() }, now);
        continue;
      }
      if (at - Date.parse(r.goneAt) < GONE_GRACE_MS) continue;
    }
    let note = `stopped by the engine: ${gone}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) {
      try {
        await backend.archive(r.backend);
      } catch (e) {
        note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
      }
      if (r.backend?.workspaceId && typeof backend.archiveWorkspace === "function") {
        const shared = listRuns(engineState(engine)).some((x) => ownsTarget(x) && x.run !== r.run && x.backend?.workspaceId === r.backend.workspaceId);
        if (!shared) {
          try {
            await backend.archiveWorkspace(r.backend.workspaceId);
          } catch (e) {
            ignore("a workspace that cannot be archived only stays listed", e);
          }
        }
      }
    }
    transition(engineState(engine), r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    engineState(engine).events.append({ kind: "run.cancel", run: r.run, by: "engine", reason: gone }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, gone });
  }
  // A bound implementer stays (standby) until its issue closes (the engine's own merge retires it at once, merge.mjs),
  // or, after a split, until the tracker has no open PR: then, after the same grace, the issue's agents and workspace
  // are archived and the binding removed.
  const prefix = engine.config?.branchPrefix || "";
  for (const b of listBindings(engine.state)) {
    if (listRuns(engine.dir).some((r) => ownsTarget(r) && r.role === "implementer" && r.ref?.issue === b.issue)) continue;
    const openPr = snap.prs.some((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const target = openTarget({ role: "implementer", issue: b.issue }, snap, engine.config);
    const gone = target.gone ?? (b.split && !b.turn && !b.inbox.length && !openPr ? `#${b.issue} was split into child issues` : null);
    const verdict = target.gone ? await targetClosed(engine, target.checked) : null;
    if (!gone || verdict === false) {
      if (b.goneAt) editBinding(engine.state, b.issue, (x) => ({ ...x, goneAt: null }), now);
      continue;
    }
    if (verdict !== true) {
      if (!b.goneAt) {
        editBinding(engine.state, b.issue, (x) => ({ ...x, goneAt: new Date(at).toISOString() }), now);
        continue;
      }
      if (at - Date.parse(b.goneAt) < GONE_GRACE_MS) continue;
    }
    const { archived, retired } = await retireBinding(engine, b.issue, b.pr, gone);
    if (!retired) continue;
    out.push({ runs: archived, role: "implementer", ref: { issue: b.issue, pr: b.pr }, gone, archived: true });
  }
  return out;
}

// A live non-forced run whose issue or PR now carries Manual is cancelled so it does not race with maintainer edits.
export async function stopManualWork(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const out = [];
  const prefix = engine.config?.branchPrefix || "";
  for (const r of runsList.filter((x) => ACTIVE_STATES.includes(x.state) && !x.startedBy?.force && (x.ref?.issue || x.ref?.pr))) {
    const pr = r.ref?.pr ? (snap.prs || []).find((p) => p.number === r.ref.pr) ?? null : null;
    const issueNum = r.ref?.issue ?? (pr && prefix ? issueFromBranch(prefix, pr.headRefName) : null);
    const issue = issueNum ? (snap.issues || []).find((i) => i.number === issueNum) ?? null : null;
    const linkedPr = !pr && issueNum && prefix ? (snap.prs || []).find((p) => issueFromBranch(prefix, p.headRefName) === issueNum) ?? null : null;
    if (!hasManualLabel(issue) && !hasManualLabel(pr) && !hasManualLabel(linkedPr)) continue;
    const reason = "Manual label added";
    let note = `stopped by the engine: ${reason}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) {
      try {
        await backend.archive(r.backend);
      } catch (e) {
        note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
      }
    }
    transition(engineState(engine), r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    engineState(engine).events.append({ kind: "run.cancel", run: r.run, by: "engine", reason }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, reason });
  }
  return out;
}

// A verifier or planner run that was lost, ended without a report or failed: a stall at once (a `stalled` decision).
// The engine starts no new agent by itself: a fresh run of the role is the maintainer's `retry`. The stall's reason
// carries what the run left behind (evidenceText), so a provider failure can be told from a task failure.
function retryOrStall(engine, r, what, _jobs, now) {
  const job = jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: r.run });
  const target = r.ref?.pr ? `pr-${r.ref.pr}` : `issue-${r.ref?.issue}`;
  recordStall(engine.state, {
    key: `run:${r.role}:${target}`, kind: r.role, role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, run: r.run,
    provider: r.provider ?? null, model: r.model ?? null, reason: `the ${r.role} run ${r.run} (attempt ${r.attempt ?? 1}) ${what}${evidenceText(r)}`, retry: { job },
  }, now);
  return "stall";
}

// 3. Route: apply the routing table to reported results; a lost, no_report or failed run is retried once, then stalls
// (stalled.mjs opens the decision). Each run is routed once (`routed`). Then answered decisions are applied. Returns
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
  let refreshSnapshot = false;
  // With a publisher, a report is routed once it is on GitHub (a revise reads it there); without one, once reported.
  const routable = engine.publisher ? ["published"] : ["reported", "published"];
  for (const r of runs) {
    if (r.routed) {
      if (r.state === "published") transition(engineState(engine), r.run, "recorded", {}, now);
      continue;
    }
    if (routable.includes(r.state) && r.result) {
      const res = r.result;
      const rt = routeOf(res);
      if (!rt) continue;
      if (r.role === "verifier" && res.status === "pass") {
        const vr = routeVerifierReconciliation(engine, r, runs, snap, now);
        if (vr.handled) {
          if (vr.refreshSnapshot) refreshSnapshot = true;
          if (vr.job) jobs.push(vr.job);
          const done = { routed: { at: new Date(now).toISOString(), next: vr.next }, ...(!r.reconciliation ? { reconciliation: vr.reconciliation } : {}) };
          if (r.state === "published") transition(engineState(engine), r.run, "recorded", done, now); else updateRun(engineState(engine), r.run, done, now);
          routed.push({ run: r.run, next: vr.next });
          continue;
        }
      }
      sigs.push({ key: `run:${r.run}:${res.status}`, kind: "run", text: `${formatLine(res)} (run ${r.run})`, ref: r.ref });
      let next = rt.next;
      const bound = r.role === "implementer" ? r.ref?.issue ?? res.issue ?? null : null;
      if (bound) {
        endTurn(engine.state, bound, r.run, res.status, now);
        // The head the implementer reports handing over; without one, the verifier's checked head settles it.
        if (res.status === "awaiting-approval") recordHandover(engine.state, bound, res.head ?? null, now);
        else if (res.status === "split") markSplit(engine.state, bound, r.ref?.pr ?? res.pr ?? null, now);
      } else if (r.role === "verifier" && res.head) {
        const pr = r.ref?.pr ?? res.pr ?? null;
        const issue = r.ref?.issue ?? res.issue ?? (pr ? listBindings(engine.state).find((b) => b.pr === pr)?.issue : null);
        if (issue) settleHandover(engine.state, issue, res.head, now);
      }
      settleAsks(engine, r, res, now);
      if (rt.next === "verify" && r.ref?.pr) jobs.push({ role: "verifier", issue: r.ref.issue, pr: r.ref.pr, cause: r.run });
      else if (rt.next === "verify" && res.pr) jobs.push({ role: "verifier", issue: r.ref?.issue ?? res.issue, pr: res.pr, cause: r.run });
      else if (rt.next === "implementer" && (r.ref?.pr || res.pr) && (r.ref?.issue ?? res.issue)) { // no issue: outside APM, nobody is bound to the PR
        // A verifier fail: a revise event for the issue's bound implementer, about the head the verifier checked.
        jobs.push({
          role: "implementer", phase: "revise", issue: r.ref?.issue ?? res.issue, pr: r.ref?.pr ?? res.pr, cause: r.run,
          head: res.head ?? null, source: "verifier",
          text: `The verifier failed head ${res.head ? res.head.slice(0, 12) : "(unknown)"}: ${res.summary}. Fix every blocking item and nit in its report on the PR.`,
        });
      } else if (rt.next === "retry" && bound) {
        next = closedRuns?.has(r.run) ? "none" : (stallBinding(engine.state, bound, `the implementer reported failed (run ${r.run}): ${res.summary || "no summary"}`, now, { run: r.run }), "stall");
      } else if (rt.next === "retry" && r.role !== "reviewer") {
        next = doctorRetryJob(engine, r, res, skillsDrift, jobs) ? "retry" : res.subscribe ? "wait" : retryOrStall(engine, r, `reported failed: ${res.summary || "no summary"}`, jobs, now);
      }
      const done = { routed: { at: new Date(now).toISOString(), next }, ...(closedRuns?.has(r.run) ? { note: `settled without stalling: ${closedRuns.get(r.run)}` } : {}), ...waitPatch(r, res, now) };
      if (r.state === "published") transition(engineState(engine), r.run, "recorded", done, now); else updateRun(engineState(engine), r.run, done, now);
      routed.push({ run: r.run, next });
    } else if (["lost", "no_report", "failed"].includes(r.state)) {
      const what = r.state === "lost" ? `was lost (${r.note || "its agent is gone and no end was seen"})` : r.state === "failed" ? `failed to start (${r.note || "no detail"})` : `ended without a report (${r.note || "checked the last turn"})`;
      sigs.push({ key: `run:${r.run}:${r.state}`, kind: "run", text: `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} ${r.role} ${r.state} (run ${r.run})`, ref: r.ref });
      let next;
      if (r.startedBy?.kind === "orphan") {
        recordStall(engine.state, { key: `orphan:${r.ref.issue}`, kind: "orphan", role: "implementer", issue: r.ref.issue, pr: r.ref?.pr ?? null, run: r.run, reason: "it is Working on GitHub, but no agent works on it" }, now);
        next = "stall";
      } else if (r.role === "implementer" && r.ref?.issue) {
        if (r.state === "no_report") {
          // The same session was re-asked (collect); a missing report never replaces the agent.
          endTurn(engine.state, r.ref.issue, r.run, r.state, now);
          next = closedRuns?.has(r.run) ? "none" : (stallBinding(engine.state, r.ref.issue, `no report from the implementer session after ${engine.reasks ?? 2} re-asks (run ${r.run})${evidenceText(r)}`, now, { run: r.run }), "stall");
        } else {
          requeueTurn(engine.state, r, what, now);
          next = "retry";
        }
      } else if (r.role === "reviewer") next = "review"; // reviews.mjs records it missing: a stall
      else next = retryOrStall(engine, r, what, jobs, now);
      updateRun(engineState(engine), r.run, { routed: { at: new Date(now).toISOString(), next }, ...(closedRuns?.has(r.run) ? { note: `settled without stalling: ${closedRuns.get(r.run)}` } : {}) }, now);
      routed.push({ run: r.run, next });
    }
  }
  // Answered decisions (stalled.mjs): a stall's retry or hold, an implementer's model change (maintainer only).
  for (const d of answeredDecisions(engineState(engine))) jobs.push(...applyDecision(engine, d, { authorized: authorizedMaintainer(engine, d.answer), now }));
  return { routed, jobs, signals: sigs, refreshSnapshot };
}

// Ready implementer work from the snapshot: PendingPick issues without a PR, in pick order (scan()'s rule). An issue
// with an implementer run admitted since the issue last changed is not ready again: that run (or its retry, which
// routing owns) is its work, even while the snapshot still shows the old label. A tracker (a valid plan of the largest
// size) is never ready: its child issues are the work. An issue still waiting for its plan stays in the list (it is
// work the Backlog promotion waits for); fill starts no implementer on it (the plan gate).
export function readyFromSnapshot(snap, config, runsList = []) {
  if (!snap) return [];
  const taken = (i) => runsList.some((r) => r.role === "implementer" && r.ref?.issue === i.number && !(Date.parse(i.updated_at) > Date.parse(r.times?.admitted)));
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => (p.headRefName?.startsWith(config.branchPrefix) ? Number(p.headRefName.slice(config.branchPrefix.length)) : null)).filter(Boolean));
  const tracker = (i) => {
    const st = planState(i, config);
    return st.ok && isSplit(st.plan, config);
  };
  let rest = snap.issues.filter((i) => names(i).includes("PendingPick") && !hasManualLabel(i) && !linked.has(i.number) && !taken(i) && !tracker(i));
  const out = [];
  for (let next; (next = pickIssue(rest, open, config.dependsPattern, config.labels || [])); rest = rest.filter((i) => i !== next)) out.push(next);
  return out;
}

// Starts one admitted job on the launcher's backend. Returns the run. An implementer job is a turn of the issue's bound
// session (launchTurn).
export async function launch(engine, job, decision, snap = null, { rateLimited = false } = {}) {
  const now = engine.now();
  const backend = engine.backends[engine.launcher.backend];
  const turnOf = job.role === "implementer" && job.issue;
  const phase = turnOf ? (job.turn?.kind ?? (TURN_KINDS.includes(job.phase) ? job.phase : job.pr ? "revise" : "implement")) : decision.job.phase;
  let record = newRun({
    repo: engine.repo, issue: job.issue, pr: job.pr, role: job.role, phase, attempt: job.attempt ?? 1,
    provider: decision.provider, model: decision.model, thinking: decision.thinking, permission: decision.permission, profile: engine.store?.active?.() ?? null,
    startedBy: { kind: "engine", cause: job.cause ?? null, ...(job.force ? { force: true } : {}) }, backend: { kind: backend.kind },
  }, now);
  createRun(engineState(engine), record, now);
  transition(engineState(engine), record.run, "starting", {}, now);
  const targetPr = job.pr ? snap?.prs.find((pr) => pr.number === job.pr) : null;
  // A planner's issue type comes from the snapshot, whichever path built the job (a re-plan after a question, a retry,
  // a hand-off, `apm-flow start`), so the Bug rule on `check` applies to every planner run.
  if (job.role === "planner" && job.issue) {
    const issueType = job.issueType ?? typeOf(snap?.issues.find((i) => i.number === job.issue) ?? {}) ?? null;
    job = { ...job, issueType };
    if (issueType) record = updateRun(engineState(engine), record.run, { issueType }, now);
  }
  if (targetPr) record = updateRun(engineState(engine), record.run, { targetHead: targetPr.headRefOid ?? null }, now);
  const staleLaunch = cancelStaleVerifierLaunch(engine, record, targetPr, now, { rateLimited });
  if (staleLaunch) return staleLaunch;
  // A reviewer reviews its PR's first head (reviews.mjs), named by its slot of the plan.
  if (job.review) record = updateRun(engineState(engine), record.run, { review: job.review, targetHead: job.review.head ?? record.targetHead ?? null }, now);
  try {
    if (turnOf) {
      // The turn's intent first (section 11.1): its events leave the inbox and the budgets count it, on the binding.
      const events = job.turn?.events ?? [{ key: `start:${record.run}`, kind: phase, head: null, source: sourceOf(job), text: phase === "implement" ? `Implement issue #${job.issue}.` : `${phase} for ${job.pr ? `PR #${job.pr}` : `#${job.issue}`}.` }];
      const b = beginTurn(engine.state, job.issue, { run: record.run, kind: phase, head: targetPr?.headRefOid ?? job.turn?.head ?? null, events, pr: job.pr }, now);
      job = { ...job, phase, turn: b.turn };
    }
    const built = await engine.launcher.build(job, decision, record);
    if (turnOf) return await launchTurn(engine, job, decision, record, built, backend);
    const policy = sessionPolicy(engine.config, decision, record.role);
    const provenance = { sessionPolicy: policy, worktreeKey: built.worktreeKey ?? null };
    const intent = { job, decision };
    const starting = updateRun(engineState(engine), record.run, { ...provenance, startIntent: intent }, now);
    return await createAgent(engine, starting, backend, built);
  } catch (e) {
    const current = readRun(engineState(engine), record.run);
    if (current?.session?.job) {
      return updateRun(engineState(engine), record.run, { note: `continuation pending: ${String(e.message).split("\n")[0]}` }, engine.now());
    }
    if (isRateLimitError(e)) {
      return updateRun(engineState(engine), record.run, { note: "waiting: GitHub rate limited" }, engine.now());
    }
    return transition(engineState(engine), record.run, "failed", { note: `start failed: ${e.message}` }, engine.now());
  }
}

// One turn of an issue's implementer, through the recovery order (section 5): the bound session when it is still there
// and in (or switchable to) the run's permission mode; else a replacement on the pinned model that carries the old
// conversation (forkContext), else one that reads its context from GitHub (run.handoff {context: "github"}); both
// automatic, and the replaced agent is archived once the replacement is bound. When the backend cannot tell whether the bound session is alive (a disconnect), the
// turn waits as a start intent and reconcile asks again next tick: an external failure never replaces a live session.
async function launchTurn(engine, job, decision, record, built, backend) {
  const now = engine.now();
  const b = readBinding(engine.state, record.ref.issue);
  const prior = boundHandle(b, backend);
  const provenance = { worktreeKey: built.worktreeKey ?? b?.worktreeKey ?? null };
  // A fresh session (the maintainer's `fresh` answer, stalled.mjs): the bound session is replaced on the same model
  // without its conversation; it reads its context from GitHub, and the old agent is archived once the new one is bound.
  const fresh = Boolean(b?.freshSession);
  const startJob = prior ? { ...job, handoffFrom: { kind: prior.kind, agentId: prior.agentId, run: prior.run ?? lastTurnRun(b, record.run) }, ...(fresh ? { freshContext: true } : {}) } : job;
  const intent = { job: startJob, decision };
  if (prior && !fresh) {
    const sent = await sendToBound(engine, record, job, b, prior, backend);
    if (sent === UNKNOWN) return updateRun(engineState(engine), record.run, { ...provenance, startIntent: intent, note: "waiting: the backend cannot tell whether the bound session is alive" }, now);
    if (sent && !sent.unusable) return sent;
    // The bound session cannot take the turn (sent.unusable says why, for the maintainer's card). A replacement is a
    // new agent: the engine starts none by itself. The turn goes back to the inbox and the issue stalls until the
    // maintainer answers `retry` (a replacement on the same model) or `fresh`; Hand off approves one too.
    if (!b?.replaceApproved) {
      const reason = `its implementer session cannot take the next turn: ${sent?.unusable ?? "it did not answer"}`;
      const ended = transition(engine.dir, record.run, "cancelled", { ...provenance, note: `waiting for the maintainer: ${reason}`, routed: { at: new Date(now).toISOString(), next: "stall", by: "engine" } }, now);
      requeueTurn(engine.state, ended, reason, now);
      stallBinding(engine.state, record.ref.issue, reason, now, { sessionGone: true });
      return ended;
    }
  }
  const starting = updateRun(engineState(engine), record.run, { ...provenance, startIntent: intent }, now);
  return await createAgent(engine, starting, backend, built);
}

const UNKNOWN = Symbol("unknown");
// The bound agent's backend handle on this backend, or null (the binding also notes the provider and model it runs on).
function boundHandle(b, backend) {
  const handle = { ...(b?.agent ?? {}) };
  delete handle.provider;
  delete handle.model;
  return handle.agentId && handle.kind === backend.kind ? handle : null;
}
const lastTurnRun = (b, run) => [...(b?.history ?? [])].reverse().find((h) => h.what === "turn" && h.run !== run)?.run ?? null;

// Step 1 of the recovery order: the turn goes to the bound session when it is alive and in (or switchable to) the run's
// permission mode. Returns the run once sent (or waiting to be), { unusable: why } when the session cannot take it, or
// UNKNOWN when the backend's status failed.
async function sendToBound(engine, record, job, b, prior, backend) {
  let live;
  try {
    live = await liveSession(engine, b, backend);
  } catch {
    return UNKNOWN;
  }
  const agent = live.agent ?? null;
  // The session takes the turn only in the run's permission mode: switched when the role policy changed; a mode that
  // cannot be switched makes it unusable, and the recovery order goes on with a replacement.
  const usable = agent && (await sessionModeMatches(backend, { ...record, backend: prior }, agent) || await alignMode(engine, backend, { ...record, backend: prior }));
  if (!usable) return { unusable: live.why ?? "its permission mode could not be switched to the role's policy"};
  // Every turn runs under the role's policy as compiled now: the worktree's provider settings are written again before
  // the turn is sent, so a policy fix reaches a bound session without a new agent. A policy that does not
  // compile fails the turn rather than send it under stale rules.
  const confined = confineWorktree(engine.config, record, b.worktree);
  if (launchChanged(b.agent, confined)) return { unusable: "its create options differ from the role's policy now" };
  if (confined?.problems?.length) return transition(engineState(engine), record.run, "failed", { note: `confinement failed: ${confined.problems.join("; ")}` }, engine.now());
  if (confined) engineState(engine).events.append({ kind: "run.confine", run: record.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, engine.now());
  const lastRun = lastTurnRun(b, record.run);
  const bound = updateRun(engineState(engine), record.run, {
    worktreeKey: b.worktreeKey ?? record.worktreeKey ?? null, backend: prior, cwd: b.worktree, providerSessionKey: prior.sessionKey ?? null, startIntent: null, note: null,
    session: { originRun: prior.run ?? lastRun, previousRun: lastRun, messageId: messageId(record.run, "start"), job },
  }, engine.now());
  return await dispatchContinuation(engine, bound, backend);
}

// A create intent survives both a lost reply and a daemon restart. The original run id remains the backend key.
async function createAgent(engine, run, backend, built) {
  const { job, decision } = run.startIntent;
  built ??= await engine.launcher.build(job, decision, run);
  // Handoff: a retry on the same backend carries the previous run's conversation via forkContext (Paseo's buildAgentForkContext).
  let attachments;
  if (job.handoffFrom?.agentId && !job.freshContext && job.handoffFrom.kind === backend.kind && typeof backend.forkContext === "function") {
    try {
      const attachment = await backend.forkContext(job.handoffFrom);
      if (attachment) attachments = [attachment];
    } catch (e) {
      ignore("the previous session's context cannot be forked: start without an attachment", e);
    }
  }
  let launch = null; // the create options the session starts with, recorded in the binding
  const preConfine = (targetDir) => {
    if (!targetDir) return null;
    excludeOutbox(targetDir);
    const confined = confineWorktree(engine.config, run, targetDir);
    if (confined?.problems?.length) throw new Error(`worktree confinement failed: ${confined.problems.join("; ")}`);
    if (confined) engineState(engine).events.append({ kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, engine.now());
    return (launch = confined?.launch ?? null); // the provider's create options, which the backend applies at create
  };
  let handle;
  try {
    if (!built.worktree && built.cwd) preConfine(built.cwd);
    handle = await backend.create({
      run: run.run, title: runTitle(run), workspaceTitle: built.workspaceTitle ?? null, cwd: built.cwd, worktree: built.worktree ?? null, worktreeKey: built.worktreeKey ?? null, project: built.project ?? null,
      prompt: built.prompt, ...(attachments ? { attachments } : {}), outputSchema: built.outputSchema ?? null,
      provider: decision.paseo?.provider ?? decision.provider, model: decision.paseo?.model ?? decision.model, thinking: decision.paseo?.thinking ?? decision.thinking,
      mode: decision.permission?.mode, preapproved: preapprovedTools(engine.config?.permissions?.rules?.[job.role]), labels: runLabels(run), metadata: { "apm.run": run.run, ...(run.repo ? { "apm.repo": run.repo } : {}) }, idempotencyKey: run.run,
      preConfine,
    });
  } catch (error) {
    const at = engine.now();
    const quota = quotaRejection(run.provider, error?.message, at, at, run.quotaRecoveries);
    if (quota) return suspendRun(engine, run, quota, null);
    if (isRateLimitError(error)) {
      return updateRun(engineState(engine), run.run, { note: "waiting: GitHub rate limited" }, at);
    }
    // A transport failure cannot tell us whether Create succeeded. Reuse its idempotency key on a later tick.
    if (/disconnect|timeout|timed out|websocket|ECONNRESET|EPIPE|ETIMEDOUT/i.test(String(error?.message))) {
      return updateRun(engineState(engine), run.run, { note: "waiting to confirm agent creation" }, at);
    }
    return transition(engineState(engine), run.run, "failed", { note: `start failed: ${error.message}` }, at);
  }
  if (!hasHandle({ ...handle, kind: backend.kind })) {
    return transition(engineState(engine), run.run, "failed", { note: "start failed: backend returned no agent handle" }, engine.now());
  }
  // A replacement records how it took over: with the old conversation attached (fork), or reading GitHub (github).
  if (job.handoffFrom?.agentId) engineState(engine).events.append({ kind: "run.handoff", run: run.run, from: job.handoffFrom.run ?? job.handoffFrom.agentId, fromAgentId: job.handoffFrom.agentId, toProvider: decision.provider, context: attachments ? "fork" : "github" }, engine.now());
  // cwd: the agent's worktree (the outbox is read there): the backend's, else the launcher's when the run has none of its own.
  const cwd = handle.cwd ?? (built.worktree ? null : built.cwd ?? null);
  excludeOutbox(cwd);
  const confined = confineWorktree(engine.config, run, cwd);
  if (confined?.problems?.length) {
    // The pre-confined path makes this rare, but never leave a live agent running under a broken confinement.
    let archiveFailure = "";
    try {
      await backend.archive(handle);
    } catch (e) {
      archiveFailure = `; the agent could not be archived and may still be running: ${e?.message || e}`;
      engineState(engine).events.append({ kind: "run.archive-failed", run: run.run, agentId: handle.agentId ?? null, error: String(e?.message || e) }, engine.now());
    }
    return transition(engineState(engine), run.run, "failed", { backend: { ...handle, kind: backend.kind }, cwd, note: `confinement failed: ${confined.problems.join("; ")}${archiveFailure}` }, engine.now());
  }
  if (confined) engineState(engine).events.append({ kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, engine.now());
  engineState(engine).events.append({ kind: "run.created", run: run.run, role: run.role, provider: decision.provider, model: decision.model }, engine.now());
  if (run.role === "implementer" && run.ref?.issue) {
    bindAgent(engine.state, run.ref.issue, {
      agent: { kind: backend.kind, agentId: handle.agentId, sessionKey: handle.sessionKey ?? null, ...(handle.workspaceId ? { workspaceId: handle.workspaceId } : {}), run: run.run, launch },
      provider: decision.provider, model: decision.model, thinking: decision.thinking, worktree: cwd, worktreeKey: built.worktreeKey ?? null, pr: run.ref.pr,
    }, job.freshContext ? "fresh" : job.handoffFrom?.agentId ? (attachments ? "fork" : "github") : "create", engine.now());
    // Single writer: the replaced session must not go on working on the issue.
    if (job.handoffFrom?.agentId && job.handoffFrom.kind === backend.kind) {
      try {
        await backend.archive(job.handoffFrom);
      } catch (e) {
        ignore("the replaced session cannot be archived: the new run still starts", e);
      }
    }
  }
  return transition(engineState(engine), run.run, "running", { backend: { ...handle, kind: backend.kind }, providerSessionKey: handle.sessionKey ?? run.providerSessionKey ?? null, cwd, startIntent: null, suspension: null, note: null }, engine.now());
}

// The durable job queue: jobs routing made (a verifier to start, a retry) survive a refusal (capacity, quota, a hold)
// and are tried again every tick. A job refused because the same run is already live is dropped.
const PR_ROLES = ["verifier", "reviewer"];
// A queued job (a retry, or any job queued before the snapshot) whose issue or PR is still missing from a snapshot taken
// this long after it was queued is dropped: the work was closed meanwhile (a verifier queued for a PR that has merged), or
// it is a migrated v1 run of closed work. Until then it waits, so a snapshot that lags behind GitHub drops nothing.
export const GONE_GRACE_MS = 2 * 60_000;
export { readQueue };
// `where`: the engine's state object, or the state directory (callers outside the state interface still pass it).
export const editQueue = (where, edit) => stateOf(where).queue.update((cur) => ({ v: 1, jobs: edit(cur?.jobs || []) })).jobs;
export function enqueueJobs(where, jobs, now = Date.now()) {
  if (!jobs.length) return readQueue(where);
  return editQueue(where, (q) => {
    const next = [...q];
    for (const job of jobs) {
      const key = jobKey(job);
      const at = next.findIndex((entry) => entry.key === key);
      if (at < 0) next.push({ key, job, at: new Date(now).toISOString(), reasons: [] });
      // A maintainer-approved job replaces the same job still waiting without approval; a person's start replaces an agent's (it lifts a stall).
      else if ((job.approvedDecision && !next[at].job.approvedDecision) || (sourceOf(job) === "maintainer" && sourceOf(next[at].job) === "agent")) next[at] = { ...next[at], job: { ...next[at].job, ...job }, reasons: [] };
    }
    return next;
  });
}

// A queued job's target against the open snapshot. A PR role queued with only its issue takes the issue's open PR from
// its branch. Returns { job, gone }: gone names why the work is no longer open.
export function openTarget(job, snap, config) {
  if (PR_ROLES.includes(job.role) && !job.pr && job.issue) {
    const pr = snap.prs.find((p) => p.headRefName === `${config.branchPrefix}${job.issue}`);
    if (!pr) return { job, gone: `#${job.issue} has no open PR` };
    job = { ...job, pr: pr.number };
  }
  if (job.pr && !snap.prs.some((p) => p.number === job.pr)) return { job, gone: `PR #${job.pr} is not open`, checked: job.pr };
  if (!job.pr && job.issue && !snap.issues.some((i) => i.number === job.issue)) return { job, gone: `#${job.issue} is not open`, checked: job.issue };
  return { job, gone: null };
}

// 4. Fill capacity: route's jobs first, then ready work. Each job passes admit(); admitted ones are launched, or, with no
// launcher, announced once as a `ready` signal. Work refused for capacity is never announced. Without a
// launcher a queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses nothing.
export async function fill(engine, jobs, snap, { rateLimited = false, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const out = { started: [], admitted: [], refused: [], dropped: [] };
  const now = engine.now();
  // An implementer follow-up (a revise, a turn of an issue that already has a bound implementer) is an event in the
  // issue's inbox, never a queued job of its own: the bound session takes it in its next turn (implementers.mjs).
  const toInbox = (job) => !engine.dryRun && job.role === "implementer" && job.issue && (job.pr || (job.phase && job.phase !== "implement") || readBinding(engine.state, job.issue));
  if (!engine.dryRun) {
    const rest = [];
    for (const j of jobs) {
      if (toInbox(j)) postEvent(engine.state, j.issue, eventFromJob(j), now);
      else rest.push(j);
    }
    jobs = rest;
    enqueueJobs(engineState(engine), jobs, now);
  }
  const done = new Set();
  // Queued implementer follow-ups (`apm-flow start`, a resumed hard off) go to their inbox too, unless their work closed.
  const queued = (engine.dryRun ? jobs.map((j) => ({ key: jobKey(j), job: j })) : readQueue(engineState(engine))).filter((entry) => {
    if (!toInbox(entry.job) || (snap && openTarget(entry.job, snap, engine.config).gone)) return true;
    postEvent(engine.state, entry.job.issue, eventFromJob(entry.job), now);
    done.add(entry.key);
    return false;
  });
  const why = new Map();
  const open = snap ? new Set(snap.issues.map((i) => i.number)) : undefined;
  const extra = {};
  const ready = [];
  for (const i of readyFromSnapshot(snap, engine.config, listRuns(engineState(engine)))) {
    // A bound issue back in PendingPick: a turn for its own implementer. Who changed the issue is not known here, so the
    // event is the engine's: it never lifts a stall (a stalled binding gets none; the maintainer's reply lifts it).
    const bound = readBinding(engine.state, i.number);
    if (bound) {
      if (!engine.dryRun && !bound.stall) postEvent(engine.state, i.number, { key: `ready:${i.number}@${i.updated_at ?? ""}`, kind: "implement", source: "engine", text: `Issue #${i.number} is PendingPick again: continue it.` }, now);
    } else if (planState(i, engine.config).ok) ready.push({ role: "implementer", issue: i.number, phase: "implement", ready: true });
    // Without a valid plan the issue waits for its planner (planning.mjs); the plan gate would refuse it anyway.
  }
  // Turns of bound implementers first: work in flight before new work.
  await dispatchTurns(engine, snap, out, extra, open, { skillsDrift });
  for (const entry of [...queued, ...ready.map((j) => ({ key: null, job: j }))]) {
    const { key } = entry;
    const providerStatus = recoveryProviderStatus(engine);
    let { job } = entry;
    // A retry, or any job queued before this snapshot was taken (its target must show in it if the work is still open):
    // a verifier queued for a PR that has since merged must not start. A job queued this tick is taken as is.
    if (snap && key && (job.continuation || Date.parse(entry.at ?? snap.at) < Date.parse(snap.at))) {
      const t = openTarget(job, snap, engine.config);
      if (t.gone) {
        if (Date.parse(snap.at) - Date.parse(entry.at ?? snap.at) >= GONE_GRACE_MS) {
          done.add(key);
          out.dropped.push({ job, reason: t.gone });
        } else why.set(key, { reasons: [`${t.gone} (dropped unless the snapshot shows it by ${new Date(Date.parse(entry.at ?? snap.at) + GONE_GRACE_MS).toISOString()})`] });
        continue;
      }
      job = t.job;
    }
    // The start hold (delivery.mjs): a red head drops a verifier job; anything else keeps the job waiting.
    let pr = snap
      ? (job.pr
          ? snap.prs.find((p) => p.number === job.pr) ?? null
          : job.issue && engine.config?.branchPrefix
            ? snap.prs.find((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName) === job.issue) ?? null
            : null)
      : undefined;
    if (job.role === "verifier" && job.pr && pr?.headRefOid) {
      const checked = await checkVerifierStartHead(engine, job, pr, snap, { rateLimited });
      ({ snap, pr } = checked);
      if (checked.defer) { out.refused.push({ job, reasons: [checked.defer] }); if (key) why.set(key, { reasons: [checked.defer] }); continue; }
    }
    const hold = (job.role === "verifier" || job.role === "reviewer") && snap ? startHold(engine, snap, job) : null;
    if (hold) {
      out.refused.push({ job, reasons: [hold.why] });
      if (key && hold.red) {
        done.add(key);
        out.dropped.push({ job, reason: hold.why });
      } else if (key) why.set(key, { reasons: [hold.why] });
      continue;
    }
    const issueNum = job.issue ?? (pr && engine.config?.branchPrefix ? issueFromBranch(engine.config.branchPrefix, pr.headRefName) : null);
    const issue = snap && issueNum ? snap.issues.find((i) => i.number === issueNum) ?? null : undefined;
    const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store ?? null, job, now: engine.now(), issue, pr, openIssues: open, providerStatus, skillsDrift });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (key) why.set(key, { reasons: d.reasons, selfClearing: d.selfClearing }); // an admitted job that stays queued (no launcher) keeps no stale refusal
    if (!d.ok) {
      out.refused.push({ job, reasons: d.reasons });
      if (key && d.reasons.some((r) => r.startsWith("already running") || r.startsWith("manual:"))) done.add(key);
      continue;
    }
    if (engine.launcher && !engine.dryRun) {
      if (key) done.add(key);
      const run = await launch(engine, job, d, snap, { rateLimited });
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra[job.role] = (extra[job.role] || 0) + 1;
      out.admitted.push({ job, decision: d });
    }
  }
  if (!engine.dryRun) editQueue(engineState(engine), (q) => q.filter((x) => !done.has(x.key)).map((x) => (why.has(x.key) ? { ...x, reasons: why.get(x.key).reasons, selfClearing: Boolean(why.get(x.key).selfClearing) } : x)));
  return out;
}

// A turn is over once its run was routed (or ended without anything left to route).
const turnOver = (r) => !r || Boolean(r.routed) || ["recorded", "cancelled"].includes(r.state);

// The next turn of every bound implementer with events waiting (implementers.mjs): one turn at a time; events that
// arrived meanwhile are merged into it; events about an older head are dropped; a turn past a budget stalls the binding.
// The binding's pinned provider and model go with the job; admit() still applies capacity, pauses, holds and quota.
async function dispatchTurns(engine, snap, out, extra, open, { skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const prefix = engine.config?.branchPrefix || "";
  for (let b of listBindings(engine.state)) {
    if (b.turn) {
      const r = readRun(engineState(engine), b.turn.run);
      if (!turnOver(r)) continue;
      b = endTurn(engine.state, b.issue, b.turn.run, r?.result?.status ?? r?.state ?? "missing", now) ?? b;
    }
    if (b.stall || b.paused || b.wait || !b.inbox.length || (b.inbox.every((e) => e.source !== "maintainer") && openDecisions(engineState(engine)).some((d) => d.kind === "ask" && d.target === `issue-${b.issue}`))) continue;
    if (snap && !snap.issues.some((i) => i.number === b.issue)) continue; // closed: stopClosedWork unbinds it
    const prObj = snap ? snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue)) ?? null : undefined;
    const head = prObj?.headRefOid ?? null;
    const plan = planTurn(b, head);
    if (plan.stale.length) b = dropStale(engine.state, b.issue, plan.stale.map((e) => e.key), now) ?? b;
    if (!plan.events.length) continue;
    const dropped = await discardClosedSyncMainTurn(engine, b, plan, prObj, head, now);
    if (dropped) {
      out.dropped.push(dropped);
      continue;
    }
    const over = overBudget(b, { events: plan.events, head });
    if (over) {
      stallBinding(engine.state, b.issue, over, now);
      continue;
    }
    const job = {
      role: "implementer", issue: b.issue, pr: prObj?.number ?? b.pr ?? null, phase: plan.kind, cause: plan.events[0].key,
      turn: { kind: plan.kind, head, events: plan.events },
      ...(b.provider ? { provider: b.provider, model: b.model, effort: b.thinking ?? null, pinned: true } : {}),
    };
    const issue = snap ? snap.issues.find((i) => i.number === b.issue) ?? null : undefined;
    const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store ?? null, job, now, issue, pr: prObj, openIssues: open, providerStatus: recoveryProviderStatus(engine), skillsDrift });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (!d.ok) {
      out.refused.push({ job, reasons: d.reasons });
      // A refused bound turn that only a model change can end stalls for a handoff decision; waits stay quiet.
      const pinStall = pinnedStallReason(engine.config, ctx, b.provider, d.reasons);
      if (pinStall && !engine.dryRun) stallBinding(engine.state, b.issue, pinStall, now, { ask: "implementer-handoff" });
      continue;
    }
    if (engine.launcher && !engine.dryRun) {
      const run = await launch(engine, job, d, snap);
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra.implementer = (extra.implementer || 0) + 1;
      out.admitted.push({ job, decision: d });
    }
  }
}

// 4b. Backlog promotion: after fill has started ready PendingPick work, promote eligible Backlog issues to PendingPick
// (with the existing one-line apm:promoted comment) when free implementer capacity and Backlog quota remain. The next
// tick starts them through the normal admission gates.
export async function promoteBacklog(engine, snap, filled = null) {
  if (!snap || engine.dryRun || (!engine.launcher && !engine.promoteGh)) return [];
  if (!engine.config?.dispatch?.backlog?.enabled) return [];
  if (!engine.promoteGh && !engine.gh) return [];
  const now = engine.now();
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all || gates.paused.noNew) return [];

  const runs = listRuns(engineState(engine));
  const cap = capacityFor(engine.config, "implementer");
  const activeImpl = activeByRole(runs).implementer || 0;
  const admittedImpl = (filled?.admitted || []).filter((a) => a.job?.role === "implementer").length;
  // A new issue also needs room under dispatch.maxOpenIssues (bindings in the active queue; waiting ones take none).
  const free = Math.max(0, Math.min(cap - activeImpl, maxOpenIssuesFor(engine.config) - activeBindings(engine.state, runs).length) - admittedImpl);
  if (free <= 0) return [];

  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const deferred = new Set();
  if (engine.store) {
    const byNumber = new Map(snap.issues.map((i) => [i.number, i]));
    for (const e of engine.store.runtime({ kind: "defer" })) {
      const iss = byNumber.get(e.issue);
      if (iss && conditionMet(e.until, names(iss))) continue;
      deferred.add(e.issue);
    }
  }
  const snapAt = Date.parse(snap.at) || 0;
  const backlogNums = new Set(snap.issues.filter((i) => names(i).includes("Backlog")).map((i) => i.number));
  const justPromoted = new Set(
    engineState(engine).events.read({ kind: "backlog.promote" })
      .filter((e) => e.issue && backlogNums.has(e.issue) && Date.parse(e.at) >= snapAt)
      .map((e) => e.issue),
  );
  const skip = new Set([...held, ...deferred, ...justPromoted]);

  // Ready PendingPick work still waiting for a slot keeps Backlog out; dependent, deferred or held issues do not.
  const admittedIssues = new Set((filled?.admitted || []).filter((a) => a.job?.role === "implementer" && a.job.issue).map((a) => a.job.issue));
  const remainingReady = readySplit(readyFromSnapshot(snap, engine.config, runs), engine.config, runs, { held, deferred, answered: (n) => answeredAt(engine, n) }).actionable.filter((i) => !skip.has(i.number) && !admittedIssues.has(i.number));
  const maxPerRun = engine.config.dispatch.backlog.maxPerRun ?? cap;
  const room = Math.min(maxPerRun, free - remainingReady.length - justPromoted.size);
  if (room <= 0) return [];

  const usage = readUsage(engine.dir);
  let budget = backlogBudget(engine.config, usage, now, { pausedProviders: gates.paused.providers });
  if (budget.ok && engine.providerStatus) {
    const avail = roleProviders(engine.config, "implementer").find((t) => {
      const paused = gates.paused.providers[t] ?? gates.paused.providers[parseTarget(t).provider] ?? null;
      if (paused) return false;
      return engine.providerStatus(t, { role: "implementer", startWork: true })?.available !== false;
    });
    if (!avail) budget = { ok: false, note: "no implementer provider available" };
  }
  if (!budget.ok) return [];

  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName)).filter(Boolean));
  const labeler = typeof engine.gh?.labeler === "function" ? (n) => engine.gh.labeler(n, "Backlog") : () => null;
  const candidates = backlogCandidates(snap.issues, {
    open, skip, linked, dependsPattern: engine.config.dependsPattern, catalog: engine.config.labels,
    issueTypes: engine.config.issueTypes, exclude: engine.config.dispatch.backlog.exclude, trust: engine.config, labeler,
  }).filter((c) => !c.plan).slice(0, room);
  if (!candidates.length) return [];

  const writer = typeof engine.promoteGh === "function" ? await engine.promoteGh() : (engine.promoteGh ?? engine.gh);
  if (!writer) return [];
  const prefix = engine.config.agentPrefix ? "[apm] " : "";
  const out = [];
  for (const c of candidates) {
    writer.setState(c.issue.number, STATES, "PendingPick"); // lifecycle: tick-promote
    writer.comment(c.issue.number, `${marker("promoted")}\n${prefix}Picked from Backlog with capacity free; rank inputs: ${c.why}.`);
    engineState(engine).events.append({ kind: "backlog.promote", issue: c.issue.number, title: c.issue.title ?? null, why: c.why, quota: budget.note, by: "engine" }, now);
    out.push({ issue: c.issue.number, title: c.issue.title ?? null, why: c.why, quota: budget.note });
  }
  return out;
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
    return await tickOnce(engine);
  } finally {
    releaseLease(engineState(engine), got.lease);
  }
}

async function tickOnce(engine) {
  const started = engine.now();
  const errors = [];
  const step = async (name, fn, fallback) => {
    try { return await fn(); } catch (e) {
      if (e?.code === INCOMPATIBLE_STATE_VERSION) throw e;
      errors.push({ step: name, error: String(e?.message || e).split("\n")[0] });
      return fallback;
    }
  };
  const result = { at: new Date(started).toISOString(), hints: (engine.hints || []).length };
  if (activeDispatchPause(engine.store)?.hard) return hardOffTick(engine, { result, started, errors, step, readSnapshot, recordMergeQueue, readHealth, defaultInterval: DEFAULT_INTERVAL_SECONDS, hostname: os.hostname() });
  // Every tick folds an event log of the pre-day layout into day files; the first tick on an older state upgrades it once (docs/architecture-v3 section 18).
  if (!engine.dryRun) { await step("migrate-events", () => engineState(engine).events.migrate(), 0); await step("retention", () => retention(engine, started), null); result.upgraded = await step("upgrade", () => upgradeState(engineState(engine), { now: started, maxVersion: engine.maxStateVersion ?? STATE_VERSION }), null); }
  // Grants past their `until` go like expired runtime entries; so do the detached checkouts of runs that are over (and any no run names, left by a crash).
  await step("prune", async () => [...(engine.store?.pruneGrants?.() ?? []), ...(engine.dryRun || !engine.config?.root ? [] : await pruneCheckouts(engine))], []);
  // 0. Permission requests first: a slow or failing GitHub call never holds a tool call.
  result.brokered = await step("broker", () => brokerPass(engine), null);
  result.asked = await step("ask-timeout", () => askTimeouts(engine), null);
  // 1. Snapshot (with exponential back-off on GitHub rate-limit errors).
  const prevHealth = readHealth(engineState(engine));
  const prevBackoff = prevHealth?.rateLimitBackoff ?? null;
  let rateLimitBackoff = null;
  let rateLimited = false;
  let snap = null;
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
        errors.push({ step: "snapshot", error: String(e?.message || e).split("\n")[0] });
      }
    }
  }
  result.snapshot = snap ? { at: snap.at, issues: snap.issues.length, prs: snap.prs.length } : null;
  if (rateLimited) result.rateLimited = rateLimitBackoff;
  // A pause or resume of one piece of work (work.mjs): first, so the hold is up before anything below starts work.
  result.worked = await step("work", () => workStep(engine, snap, { rateLimited }), []);
  const tickSkillsDrift = engine.skillsDrift?.() ?? [];
  result.reconciled = await step("reconcile", () => reconcile(engine, listRuns(engineState(engine)), snap, { rateLimited, bound: false, skillsDrift: tickSkillsDrift }), []);
  result.timedOut = await step("verifier-timeout", () => verifierTimeouts(engine, listRuns(engineState(engine))), []);
  result.redStopped = await step("verifier-red", () => stopRedVerifiers(engine, snap, listRuns(engineState(engine))), []);
  result.collected = await step("collect", () => collect(engine, listRuns(engineState(engine))), []);
  result.published = await step("publish", () => publish(engine, listRuns(engineState(engine))), []);
  for (const p of result.published.filter((x) => x.error)) errors.push({ step: "publish", error: `run ${p.run}: ${p.error}` });
  // Quota from the backend's usage report: cached for admission, provider pauses written and cleared (quota.mjs).
  result.quota = await step("quota", () => refreshQuota(engine), null);
  result.quotaReconciled = await step("quota-reconcile", () => reconcileHistoricalQuotaRuns(engine, snap, engine.now()), []);
  result.quotaProbesExpired = await step("quota-probe-timeout", () => expireQuotaProbes(engine), []);
  result.orphans = await step("orphans", () => adoptOrphans(engine, snap, listRuns(engineState(engine))), []);
  result.stopped = await step("closed-work", () => stopClosedWork(engine, snap, listRuns(engineState(engine))), []);
  // Closed issues: their agents and workspaces archived, their clean worktrees removed. Skipped while rate limited.
  result.cleaned = engine.cleanup && !rateLimited ? await step("closed-cleanup", () => cleanClosedIssues(engine, snap), []) : [];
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
    const refreshed = await step("reconcile-snapshot", () => engine.github.refresh(), null);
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
  }
  // Work the maintainer gave up (a `drop` answer, drop.mjs): runs cancelled, agents archived, PR closed, issue to Triage.
  result.givenUp = rateLimited ? [] : await step("drop", () => dropStep(engine, snap), []);
  // A maintainer's answer to a worker's question (asks.mjs): the decision comment, the Blocked lifted, the worker woken.
  const answered = rateLimited ? [] : await step("asks", () => askStep(engine, snap), []);
  // Maintainer signals: revise on feedback, resume a Blocked issue.
  const signalled = await step("maintainer-signals", () => maintainerJobs(engine, snap, listRuns(engineState(engine))), []);
  result.signalJobs = signalled.map((j) => ({ role: j.role, phase: j.phase ?? null, issue: j.issue ?? null, pr: j.pr ?? null }));
  // Reviewers (reviews.mjs): the plan's reviewers start once per PR, on its first head; their findings go to the
  // implementer in one review-fix turn once all are in. Until then the reviewer gate holds the verifier.
  const reviewers = await step("reviewers", () => reviewStep(engine, snap, listRuns(engineState(engine))), { jobs: [], sent: [], stalled: [], released: [] });
  result.reviewers = { jobs: reviewers.jobs.map((j) => `${j.pr}/${j.review.slot}`), sent: reviewers.sent, stalled: reviewers.stalled, released: reviewers.released };
  result.conflicts = await step("conflict", () => conflictEvents(engine, snap), []); // after the reviewers: held while they are out, then joins their review-fix turn
  // Every PendingReview PR has a verdict for its head or a live verifier; otherwise a verifier job (admit decides).
  const review = await step("pending-review", () => pendingReviewJobs(engine, snap, listRuns(engineState(engine)), [...readQueue(engineState(engine)).map((q) => q.job), ...routed.jobs]), []);
  result.reviewJobs = review.map((j) => j.pr);
  // Planning: PendingPick and Backlog issues without a current plan get a planner (planning.mjs); a valid plan gives
  // its issue the Size label it lacks.
  const planned = await step("planning", () => planJobs(engine, snap, listRuns(engineState(engine)), [...readQueue(engineState(engine)).map((q) => q.job), ...routed.jobs, ...signalled]), []);
  Object.assign(result, { planJobs: planned.map((j) => j.issue), readySkipped: readySkipped(engine, snap, readyFromSnapshot(snap, engine.config, listRuns(engineState(engine))), planned) });
  result.sized = rateLimited ? [] : await step("plan-sizes", () => sizeFromPlans(engine, snap), []);
  // 4. Fill (when GitHub is rate-limited, still persist routed/signalled jobs to queue.json so none are lost,
  //    but start nothing until the backoff expires).
  const incomingJobs = [...routed.jobs, ...answered, ...signalled, ...reviewers.jobs, ...review, ...planned];
  const filled = rateLimited
    ? (await step("fill", () => { if (incomingJobs.length) enqueueJobs(engineState(engine), incomingJobs, engine.now()); }, null), { started: [], admitted: [], refused: [] })
    : await step("fill", () => fill(engine, incomingJobs, snap, { rateLimited, skillsDrift: tickSkillsDrift }), { started: [], admitted: [], refused: [] });
  result.started = filled.started;
  result.admitted = filled.admitted.map((a) => ({ job: a.job, provider: a.decision.provider }));
  result.refused = filled.refused;
  result.dropped = filled.dropped ?? [];
  // 4b. Backlog promotion: promote eligible Backlog issues when PendingPick leaves free implementer capacity and quota.
  result.promoted = rateLimited ? [] : await step("backlog", () => promoteBacklog(engine, snap, filled), []);
  // Every stall gets its decision (stalled.mjs), and a Blocked issue nobody recorded gets its card (blocked.mjs); a lifted stall's decision is dismissed.
  if (!rateLimited) await step("reconcile-closed-stalls", () => reconcileClosedSyncMainStalls(engine), null);
  result.stallDecisions = await step("stall-decisions", () => openStallDecisions(engine, snap), []);
  // 5. Signals: run outcomes, admitted work without a launcher (a free slot exists), dispatch pause notice, GitHub signals.
  const pauseEntry = activeDispatchPause(engine.store);
  const liveCount = listRuns(engineState(engine)).filter((r) => ACTIVE_STATES.includes(r.state)).length;
  const pauseSignals = pauseEntry ? [{
    key: `engine:pause:${pauseEntry.id}`,
    kind: "engine",
    text: pauseEntry.hard
      ? `engine is off (hard off by ${pauseEntry.by}${pauseEntry.reason ? `: ${pauseEntry.reason}` : ""}); never resume without the maintainer`
      : liveCount > 0
        ? `engine is draining (${liveCount} ${liveCount === 1 ? "run" : "runs"} left, by ${pauseEntry.by}${pauseEntry.reason ? `: ${pauseEntry.reason}` : ""}); never resume without the maintainer`
        : `engine is off (since ${pauseEntry.at} by ${pauseEntry.by}${pauseEntry.reason ? `: ${pauseEntry.reason}` : ""}); never resume without the maintainer`,
    ref: null,
  }] : [];
  const sigs = [
    ...routed.signals,
    ...pauseSignals,
    ...result.published.filter((p) => p.error && p.failures >= PUBLISH_SIGNAL_AFTER).map((p) => ({ key: `run:${p.run}:publish-failing`, kind: "run", text: `${p.role} report of run ${p.run} could not be published (${p.failures} tries): ${p.error}`, ref: p.ref ?? null })),
    ...filled.admitted.map((a) => ({ key: readyKey(a.job), kind: "ready", text: `${a.job.role} for ${a.job.issue ? `#${a.job.issue}` : `PR #${a.job.pr}`} can start on ${a.decision.provider} (a slot is free)`, ref: { issue: a.job.issue ?? null, pr: a.job.pr ?? null } })),
    ...(await step("github-signals", () => githubSignals(engine, snap), [])),
  ];
  result.signals = await step("signals", () => sigs.map((s) => enqueue(engineState(engine), s, engine.now())).filter((x) => x.added || x.reopened).map((x) => x.signal.key), []);
  await step("signals-settle", () => settleSignals(engine, snap, sigs, started), []);
  // What the standby overseer watches (watch.mjs), then its brief: every open decision it has not seen, and the watch's
  // facts when they changed (overseer.mjs).
  result.watch = await step("watch", () => updateWatch(engine, snap).facts.length, null);
  result.overseer = await step("overseer", () => briefOverseer(engine, { snap, enqueueJob: (job) => enqueueJobs(engineState(engine), [job], engine.now()) }), null);
  // 6. Health.
  const ended = engine.now();
  const counts = {};
  for (const r of listRuns(engineState(engine))) counts[r.state] = (counts[r.state] || 0) + 1;
  const rateLimit = snap?.rateLimit ?? prevHealth?.rateLimit ?? null;
  const health = {
    v: 1, host: engine.host ?? os.hostname(), pid: process.pid, lastTick: new Date(ended).toISOString(), durationMs: ended - started,
    error: errors.length ? errors.map((e) => `${e.step}: ${e.error}`).join("; ") : null, runs: counts, snapshotAt: snap?.at ?? null,
    intervalSeconds: engine.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS,
    ...(rateLimit ? { rateLimit } : {}),
    ...(rateLimitBackoff ? { rateLimitBackoff } : {}),
  };
  try {
    engineState(engine).health.set(health);
  } catch (e) {
    errors.push({ step: "health", error: e.message });
  }
  return { ...result, errors, durationMs: health.durationMs, health };
}

// The engine is stale when its last tick is older than three intervals (the board's "Engine error", doctor).
export function engineStale(health, now = Date.now()) {
  if (!health?.lastTick) return true;
  return now - Date.parse(health.lastTick) > 3 * (health.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000;
}
