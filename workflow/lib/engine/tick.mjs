// One engine tick (03 section 3.5): snapshot -> reconcile -> collect -> route -> fill -> signals -> health.
// Deterministic code with no LLM context. Every step catches its own error, so one failing step never stops the
// others, and the health record says what failed.
//
// engine = {
//   dir, config, repo,
//   backends: { [kind]: backend }   launcher backends (backend.mjs); runs are reconciled by the backend of their kind
//   launcher: { backend, build(job, decision, run) -> { prompt, cwd, title } } | null
//                                    null: the engine admits ready work but starts nothing; it queues a `ready` signal
//                                    for the overseer instead (only when a slot is free, #138)
//   publisher: async (run) -> { published: true, ... } | null   (publisher.mjs; without one, reports stay `reported` and
//                                    are routed as they are)
//   store: the ConfigStore (runtime layer: pauses, holds, deferrals) | null
//   providerStatus(target, {role, land, startWork}) -> { available, detail } | null   (null: from the cached Paseo
//                                    usage report, quota.mjs)
//   github: { refresh() -> snapshot } | null                 null: the cached snapshot is used
//   gh: the live gh helper (for scan() on the snapshot) | null
//   mergedFacts(pr) -> { merged, sha, base, files } | null   (landing.mjs; without it a lander's done waits)
//   retryBudget (default 1), startGraceMs (default 120 s), reasks (default 2), now()
// Delivery (collect, the verifier timeout, the PendingReview rule) lives in delivery.mjs.
// }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activeLocks, releaseLock } from "../mergelock.mjs";
import { conditionMet } from "../config/runtime.mjs";
import { backlogCandidates, hasManualLabel, isMaintainer, isSignalItem, issueFromBranch, marker, pickIssue, STATES } from "../protocol.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { formatLine, pidAlive, routeOf } from "../report.mjs";
import { scan, signalKeys, signalOpts, summarize } from "../status.mjs";
import { admit, capacityFor, gatherAdmitContext, maxOpenIssuesFor, runtimeGates } from "./admit.mjs";
import { runLabels, runTitle, stateFromAgent } from "./backend.mjs";
import { requeueStoppedRuns, stopRunsForHardOff } from "./control.mjs";
import { preapprovedTools } from "../rules.mjs";
import { askTimeouts } from "./asktimeout.mjs";
import { confineWorktree } from "./confine.mjs";
import { collect, excludeOutbox, pendingReviewJobs, verifierTimeouts } from "./delivery.mjs";
import { answeredDecisions, dismissRunQuotaDecisions, markApplied, migrateLegacyDecisions, requestDecision } from "./decisions.mjs";
import { archiveAgents, recordLandings } from "./landing.mjs";
import { briefOverseer, brokerOverseer, findOverseer } from "./overseer.mjs";
import { reconcileQuotaBlockedIssues } from "../ops.mjs";
import { brokerRequests } from "./permissions.mjs";
import { approvalOf } from "./launcher.mjs";
import { backlogBudget, readUsage, refreshQuota } from "./quota.mjs";
import { alignMode, dispatchContinuation, expireQuotaProbes, liveSession, messageId, quotaRejection, reconcileHistoricalQuotaRuns, recoveryProviderStatus, resumeSuspended, sessionModeMatches, sessionPolicy, suspendRun } from "./recovery.mjs";
import { ACTIVE_STATES, activeByRole, createRun, hasHandle, listRuns, newRun, OPEN_STATES, ownsTarget, readRun, transition, updateRun } from "./runs.mjs";
import { beginTurn, bindAgent, dropStale, editBinding, endTurn, eventFromJob, listBindings, markSplit, overBudget, planTurn, postEvent, readBinding, recordHandover, repinBinding, requeueTurn, settleHandover, stallBinding, TURN_KINDS, unbind } from "./implementers.mjs";
import { enqueue, pruneSignals } from "./signals.mjs";
import { isRateLimitError, readSnapshot, snapshotGh } from "./snapshot.mjs";
import { appendEvent, ENGINE, locked, QUEUE, readEvents, readJson, writeJson } from "./store.mjs";

export const DEFAULT_INTERVAL_SECONDS = 30;
// The key of a `ready` signal: a PR's job by its PR, an issue's by its issue, so neither collides with the other.
export const readyKey = (job) => `ready:${job.role}:${job.pr ? `pr-${job.pr}` : `issue-${job.issue}`}`;
export { collect, reask, reportMatches } from "./delivery.mjs";
const LIVE = ["starting", "running", "waiting"];
const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

const handoffOf = (r) => (r.backend?.agentId ? { kind: r.backend.kind, agentId: r.backend.agentId, run: r.run } : null);
export const escalatedFields = (r) => (r.escalated ? { escalated: true, ...(r.provider ? { provider: r.provider } : {}), ...(r.model ? { model: r.model } : {}), effort: r.thinking ?? null } : {});
const jobOf = (r, extra = {}) => ({
  role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase,
  ...escalatedFields(r),
  ...(handoffOf(r) ? { handoffFrom: handoffOf(r) } : {}),
  ...extra,
});

// 2. Reconcile: list every backend's agents by label and compare with the registry. Events are hints only (spike S1).
export async function reconcile(engine, runs) {
  const now = engine.now();
  const out = [];
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = runs.filter((r) => r.backend?.kind === kind && LIVE.includes(r.state));
    if (!mine.length) continue;
    const agents = await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine });
    const byRun = new Map(agents.map((a) => [a.labels?.["apm.run"], a]));
    const byAgent = new Map(agents.map((a) => [a.handle?.agentId, a]));
    for (let r of mine) {
      if (r.state === "starting" && r.session?.job) {
        const continued = await dispatchContinuation(engine, r, backend);
        if (continued.state !== r.state) out.push({ run: r.run, from: r.state, to: continued.state });
        continue;
      }
      let agent = byAgent.get(r.backend?.agentId) ?? byRun.get(r.run) ?? null;
      if (!agent && r.backend?.agentId) agent = await backend.status(r.backend);
      if (!agent && r.state === "starting" && r.startIntent && engine.launcher?.backend === kind) {
        const { job } = r.startIntent;
        const status = recoveryProviderStatus(engine, now);
        const gates = gatherAdmitContext(engine.config, engine.dir, { store: engine.store, job, now, providerStatus: (target, opts) => status(target, { ...opts, resumeRun: r.run }) });
        gates.active[r.role]--;
        const impl = r.role === "implementer";
        const d = admit({ ...job, provider: r.provider, model: r.model, effort: r.thinking, continuation: true, resumeRun: r.run, ...(impl ? { pinned: true } : {}) }, gates);
        // A replacement implementer intent (it names the session it replaces): the bound session is asked again first,
        // so a session the backend could not see last tick (a disconnect) takes its turn instead of being replaced.
        if (impl && d.ok && job.handoffFrom?.agentId) {
          const b = readBinding(engine.dir, r.ref.issue);
          const prior = b?.agent?.agentId === job.handoffFrom.agentId ? boundHandle(b, backend) : null;
          const { handoffFrom, ...turnJob } = job;
          const sent = prior ? await sendToBound(engine, r, turnJob, b, prior, backend) : null;
          if (sent === UNKNOWN) continue;
          if (sent) {
            out.push({ run: r.run, from: r.state, to: sent.state });
            continue;
          }
        }
        if (d.ok && (impl || sessionPolicy(engine.config, d, r.role) === r.sessionPolicy)) {
          // A missing agent is recreated only through the creation gate: a replacement agent needs the same
          // maintainer approval a fresh launch does. An approval already given for this run counts. An implementer's
          // turn is recreated on its pinned model without one (the binding's recovery order).
          const auth = impl ? { allowed: true } : authorizeAgentCreation(engine, {
            role: r.role, ref: r.ref, job,
            priorRuns: listRuns(engine.dir).filter((x) => x.run !== r.run),
            targetHead: r.targetHead ?? null, targetApproval: r.targetApproval ?? null,
            maintainerInitiated: Boolean(r.creationApproval?.approvedBy),
          });
          if (!auth.allowed) {
            const { decision: createDecision } = requestDecision(engine.dir, {
              key: `run:${r.run}:agent-create`,
              kind: "agent-create",
              maintainerOnly: true,
              notifyOverseer: false,
              priorAgentId: auth.priorAgentId,
              reasonCode: auth.reasonCode,
              question: `Approve creating a new ${r.role} agent for ${r.ref?.pr ? `PR #${r.ref.pr}` : `#${r.ref?.issue ?? r.run}`}: ${auth.reason}.`,
              options: [{ id: "approve-create-agent", label: "Approve new agent" }, { id: "cancel", label: "Cancel" }],
              ref: r.ref,
              run: r.run,
            }, now);
            out.push({ run: r.run, from: r.state, to: "awaiting_approval" });
            transition(engine.dir, r.run, "awaiting_approval", {
              note: `awaiting approval (new agent: ${auth.reasonCode})`,
              creationApproval: { decisionId: createDecision.id, reason: auth.reason, reasonCode: auth.reasonCode, required: true },
            }, now);
          } else {
            await createAgent(engine, r, backend);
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
        r = updateRun(engine.dir, r.run, { ...adopt, ...providerSessionKey }, now);
        if (adopt) {
          excludeOutbox(r.cwd);
          const confined = confineWorktree(engine.config, r, r.cwd);
          if (confined) appendEvent(engine.dir, { kind: "run.confine", run: r.run, file: confined.file, problems: confined.problems }, now);
        }
      }
      // Pending permission requests go through the broker first: what it approves or denies no longer holds the run.
      if (agent && !agent.archived && r.backend?.agentId) {
        const left = await brokerRequests(engine, r, agent, backend);
        r = readRun(engine.dir, r.run) ?? r; // the broker may have moved it to `waiting`
        agent.pendingPermissions = left;
      }
      const to = stateFromAgent(agent);
      if (!to || to === r.state) continue;
      const note = to === "lost" ? "backend gone, no end event" : to === "ended" && agent?.status === "error" ? "agent ended in error" : null;
      const patch = note ? { note } : {};
      if (to === "ended") {
        const staleFailure = agent?.lastFailure?.turnId && r.delivery?.previousTurn && agent.lastFailure.turnId === r.delivery.previousTurn;
        const captureFailure = !staleFailure && (agent?.status === "error" || Boolean(agent?.lastFailure));
        patch.delivery = {
          ...(r.delivery ?? {}), idleObservedAt: new Date(now).toISOString(),
          backendError: captureFailure ? agent?.lastError ?? null : null,
          backendFailure: captureFailure ? agent?.lastFailure ?? null : null,
        };
      }
      transition(engine.dir, r.run, to, patch, now);
      out.push({ run: r.run, from: r.state, to });
    }
  }
  return out;
}

// The permission requests of every live run and of the overseer, answered from local state alone: no GitHub call, no
// routing, no admission (design 7.3). `engine broker` runs it when a request arrives, and each tick runs it first, so a
// slow GitHub never holds a tool call. Returns { runs, pending } (requests still waiting for the maintainer).
export async function brokerPass(engine, { agent = null } = {}) {
  const now = engine.now();
  const out = { runs: 0, pending: 0 };
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = listRuns(engine.dir).filter((r) => r.backend?.kind === kind && r.backend?.agentId && LIVE.includes(r.state) && (!agent || r.backend.agentId === agent));
    const listed = mine.length || !agent ? await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine }) : [];
    const byRun = new Map(listed.map((a) => [a.labels?.["apm.run"], a]));
    const byAgent = new Map(listed.map((a) => [a.handle?.agentId, a]));
    for (const r of mine) {
      const a = byAgent.get(r.backend.agentId) ?? byRun.get(r.run);
      if (!a || a.archived) continue;
      out.runs++;
      noteBypass(engine, r, a);
      out.pending += await brokerRequests(engine, r, a, backend);
    }
    if (!agent || listed.some((a) => a.labels?.["apm.role"] === "overseer" && a.handle?.agentId === agent)) {
      const found = await findOverseer(engine, backend, now);
      if (found && (!agent || found.handle.agentId === agent)) out.pending += await brokerOverseer(engine, found, backend);
    }
  }
  return out;
}

// A provider mode that stops the provider asking Paseo, so no APM rule is consulted (full-access in Paseo's UI).
export const BYPASS_MODES = ["full-access", "bypassPermissions", "danger-full-access"];

// Records (once per change) that a live run's agent was switched to a bypass mode by hand: the run carries `bypass`, the
// board warns, and the event tells replay why nothing was brokered.
export function noteBypass(engine, r, agent) {
  const mode = BYPASS_MODES.includes(agent?.modeId) ? agent.modeId : null;
  if ((r.bypass ?? null) === mode) return;
  updateRun(engine.dir, r.run, { bypass: mode }, engine.now());
  appendEvent(engine.dir, { kind: mode ? "permission.bypass_detected" : "permission.bypass_cleared", run: r.run, mode }, engine.now());
}

// Publish: each reported run through engine.publisher (publisher.mjs). Without a publisher, a report stays `reported`
// and is still routed. One run's failure is recorded on it (delivery.publishError, publishFailures) and retried every
// tick; the others still publish. From the PUBLISH_SIGNAL_AFTER-th failure in a row the tick queues a `run` signal, so
// the maintainer hears that a report is stuck instead of only the health line naming it.
export const PUBLISH_SIGNAL_AFTER = 3;
export async function publish(engine, runs) {
  if (!engine.publisher) return [];
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "reported")) {
    try {
      const res = await engine.publisher(r);
      if (res?.published) {
        // archived: the publisher archived the agent (its role's policy), so landing cleanup does not archive it again.
        transition(engine.dir, r.run, "published", { delivery: { ...(r.delivery || {}), published: res, publishError: null, publishFailures: 0 }, ...(res.archived ? { archived: new Date(now).toISOString() } : {}) }, now);
        out.push({ run: r.run, to: "published", target: res.target ?? null });
      }
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
      const failures = (r.delivery?.publishFailures ?? 0) + 1;
      updateRun(engine.dir, r.run, { delivery: { ...(r.delivery || {}), publishError: error, publishFailures: failures } }, now);
      out.push({ run: r.run, error, failures, ref: r.ref, role: r.role });
    }
  }
  return out;
}

// A Working issue on GitHub that no implementer or planner run of the registry covers (a v1 orphan, such as #88 or
// #109 when v2 was installed, or a label set by hand) is adopted as one lost implementer run (A12). It is never retried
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
    createRun(engine.dir, record, now);
    out.push({ run: record.run, issue: i.number, pr });
  }
  return out;
}

// Active dispatch-wide pause entry (no provider), or null.
function activeDispatchPause(store) {
  if (!store) return null;
  try {
    return store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null;
  } catch {
    return null;
  }
}

// Hard off (`pause --now`): while a dispatch-wide hard-off pause is active, every still-live run is archived and
// cancelled ("stopped by <who>: hard off") and recorded on the pause entry so `resume` can queue it again.
// If an expired dispatch-wide pause had stopped runs (e.g. from `runtime extend`), requeue them before dropping it so
// stopped work is never silently lost.
export async function enforceHardOff(engine) {
  if (typeof engine.store?.pruneRuntime === "function") {
    const expired = engine.store.pruneRuntime();
    const expiredStopped = expired
      .filter((e) => e.kind === "pause" && !e.provider && Array.isArray(e.stopped) && e.stopped.length)
      .flatMap((e) => e.stopped);
    if (expiredStopped.length) requeueStoppedRuns(engine.dir, expiredStopped, { by: "engine", now: engine.now() });
  }
  const pause = activeDispatchPause(engine.store);
  if (!pause?.hard) return [];
  const { stopped } = await stopRunsForHardOff(engine, pause, {
    backendFor: (r) => engine.backends?.[r.backend?.kind] ?? null,
    store: engine.store,
  });
  return stopped;
}

// A live run whose work closed under it (its PR merged or closed, its issue closed) is stopped: it can no longer
// deliver anything, and a verifier on a merged PR, an implementer on a closed issue, or a lander whose PR already
// merged/closed only spends quota or holds its slot/worktree. The snapshot must show it gone for GONE_GRACE_MS
// (`goneAt` on the run), so a snapshot that lags behind a new PR cannot stop a fresh run (and a normal lander has
// time to finish cleanup and report). The agent and workspace are archived, any merge lock is released, and the run
// becomes `cancelled`.
export async function stopClosedWork(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const at = Date.parse(snap.at) || now;
  const out = [];
  for (const r of runsList.filter((x) => ownsTarget(x) && (x.ref?.issue || x.ref?.pr))) {
    const { gone } = openTarget({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null }, snap, engine.config);
    if (!gone) {
      if (r.goneAt) updateRun(engine.dir, r.run, { goneAt: null }, now);
      continue;
    }
    if (!r.goneAt) {
      updateRun(engine.dir, r.run, { goneAt: new Date(at).toISOString() }, now);
      continue;
    }
    if (at - Date.parse(r.goneAt) < GONE_GRACE_MS) continue;
    let note = `stopped by the engine: ${gone}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) {
      try {
        await backend.archive(r.backend);
      } catch (e) {
        note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
      }
      if (r.backend?.workspaceId && typeof backend.archiveWorkspace === "function") {
        const shared = listRuns(engine.dir).some((x) => ownsTarget(x) && x.run !== r.run && x.backend?.workspaceId === r.backend.workspaceId);
        if (!shared) {
          try {
            await backend.archiveWorkspace(r.backend.workspaceId);
          } catch {
            // only leaves the workspace listed
          }
        }
      }
    }
    if (r.role === "lander" && r.ref?.pr) {
      try {
        for (const lock of activeLocks(engine.dir, now)) {
          if (lock.pr === r.ref.pr) releaseLock(engine.dir, r.ref.pr, lock.base);
        }
      } catch (e) {
        note += ` (releasing merge lock failed: ${String(e?.message || e).split("\n")[0]})`;
      }
    }
    transition(engine.dir, r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    dismissRunQuotaDecisions(engine.dir, r.run, gone, now);
    appendEvent(engine.dir, { kind: "run.cancel", run: r.run, by: "engine", reason: gone }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, gone });
  }
  // A bound implementer stays (standby) until its issue closes, or, after a split, until the tracker has no open PR:
  // then, after the same grace, the issue's agents and workspace are archived and the binding removed.
  const prefix = engine.config?.branchPrefix || "";
  for (const b of listBindings(engine.dir)) {
    if (listRuns(engine.dir).some((r) => ownsTarget(r) && r.role === "implementer" && r.ref?.issue === b.issue)) continue;
    const openPr = snap.prs.some((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const gone = openTarget({ role: "implementer", issue: b.issue }, snap, engine.config).gone ?? (b.split && !b.turn && !b.inbox.length && !openPr ? `#${b.issue} was split into child issues` : null);
    if (!gone) {
      if (b.goneAt) editBinding(engine.dir, b.issue, (x) => ({ ...x, goneAt: null }), now);
      continue;
    }
    if (!b.goneAt) {
      editBinding(engine.dir, b.issue, (x) => ({ ...x, goneAt: new Date(at).toISOString() }), now);
      continue;
    }
    if (at - Date.parse(b.goneAt) < GONE_GRACE_MS) continue;
    const archived = await archiveAgents(engine, { issue: b.issue, pr: b.pr });
    const backend = engine.backends?.[b.agent?.kind];
    if (backend && b.agent?.agentId && !archived.length) {
      try {
        await backend.archive(b.agent);
      } catch {}
    }
    unbind(engine.dir, b.issue, now, gone);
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
    transition(engine.dir, r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    appendEvent(engine.dir, { kind: "run.cancel", run: r.run, by: "engine", reason }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, reason });
  }
  return out;
}

const retryDecision = (r, what) => {
  const canResume = Boolean(r.backend?.agentId) && r.state !== "lost";
  return {
    key: `run:${r.run}:${r.state}`,
    kind: "agent-create",
    maintainerOnly: true,
    notifyOverseer: false,
    priorAgentId: r.backend?.agentId ?? null,
    reasonCode: r.state === "reported" ? "retry-report" : r.state,
    question: `${r.role} for ${r.ref?.pr ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} (run ${r.run}, attempt ${r.attempt}) ${what}.`,
    options: canResume
      ? [{ id: "resume", label: "Resume this agent" }, { id: "approve-create-agent", label: "Approve new agent" }, { id: "cancel", label: "Cancel" }]
      : [{ id: "approve-create-agent", label: "Approve new agent" }, { id: "cancel", label: "Cancel" }],
    ref: r.ref, run: r.run,
  };
};

const escalateDecision = (r, summary) => ({
  key: `run:${r.run}:escalate`,
  kind: "agent-create",
  maintainerOnly: true,
  notifyOverseer: false,
  priorAgentId: r.backend?.agentId ?? null,
  reasonCode: "escalated-lander",
  question: `lander for ${r.ref?.pr ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} (run ${r.run}, attempt ${r.attempt}) reported escalate${summary ? `: ${summary}` : ""}.`,
  options: [{ id: "approve-escalated-lander", label: "Approve escalated lander" }, { id: "manual", label: "Handle manually" }],
  ref: r.ref, run: r.run,
});

const authorizedMaintainer = (engine, answer) => {
  if (!answer || answer.fromAgent === true) return false;
  const maintainers = engine.config?.maintainers ?? [];
  return maintainers.length ? isMaintainer(answer.by, maintainers) : Boolean(answer.by && !/^overseer(?::|$)/i.test(answer.by));
};

// Central agent-creation gate (docs/architecture-v2/09 §9.4): automatic backend.create() is permitted ONLY for
// initial new-task dispatch (unless permissions.agentCreation.requireApprovalFor === "all") or explicit maintainer approval.
// An implementer's replacement session never comes here: the binding recovers it automatically on the same model
// (implementers.mjs), so this gate only sees an issue's first implementer.
export function authorizeAgentCreation(engine, { role, ref = {}, job = {}, priorRuns = [], targetHead = null, targetApproval = null, maintainerInitiated = false } = {}) {
  if (job?.approvedDecision || job?.approvedBy || maintainerInitiated || job?.force) return { allowed: true };
  const policy = engine.config?.permissions?.agentCreation?.requireApprovalFor ?? "non-new-task";
  if (policy === "all") {
    return { allowed: false, reasonCode: "policy-all", priorAgentId: null, reason: 'permissions.agentCreation.requireApprovalFor is "all"' };
  }
  const sameRepo = (r) => !engine.repo || !r.repo || r.repo === engine.repo;
  if (role === "implementer") return { allowed: true };
  if (role === "planner") {
    const prior = priorRuns.filter((r) => sameRepo(r) && r.role === role && r.ref?.issue === ref?.issue && r.backend?.agentId);
    if (prior.length) {
      const latest = prior.at(-1);
      return { allowed: false, reasonCode: "replacement-agent", priorAgentId: latest.backend.agentId, reason: `prior ${role} agent ${latest.backend.agentId} existed for #${ref?.issue}` };
    }
  } else if (role === "verifier") {
    const prior = priorRuns.filter((r) => sameRepo(r) && r.role === "verifier" && r.ref?.pr === ref?.pr && (!targetHead || r.targetHead === targetHead) && r.backend?.agentId);
    if (prior.length) {
      const latest = prior.at(-1);
      return { allowed: false, reasonCode: "retry-verifier", priorAgentId: latest.backend.agentId, reason: `verifier agent ${latest.backend.agentId} already ran for PR #${ref?.pr}` };
    }
  } else if (role === "lander") {
    const prior = priorRuns.filter((r) => sameRepo(r) && r.role === "lander" && r.ref?.pr === ref?.pr && (!targetApproval || r.targetApproval === targetApproval) && r.backend?.agentId);
    if (prior.length) {
      const latest = prior.at(-1);
      return { allowed: false, reasonCode: "retry-lander", priorAgentId: latest.backend.agentId, reason: `lander agent ${latest.backend.agentId} already ran for PR #${ref?.pr}` };
    }
  } else {
    const prior = priorRuns.filter((r) => sameRepo(r) && r.role === role && (job?.attempt > 1 || job?.cause) && r.backend?.agentId);
    if (prior.length) {
      const latest = prior.at(-1);
      return { allowed: false, reasonCode: "replacement-agent", priorAgentId: latest.backend.agentId, reason: `prior ${role} agent ${latest.backend.agentId} existed` };
    }
  }
  return { allowed: true };
}

// The newest implementer run for a PR or issue that recorded a provider or model (ignores placeholder orphan runs).
export function latestImplementerRun(runs, { issue = null, pr = null } = {}) {
  const matched = runs.filter(
    (x) =>
      x.role === "implementer" &&
      (x.provider || x.model) &&
      ((issue != null && x.ref?.issue === issue) || (pr != null && (x.ref?.pr === pr || x.result?.pr === pr))),
  );
  return matched.sort((a, b) => String(a.times?.admitted || "").localeCompare(String(b.times?.admitted || "")) || a.run.localeCompare(b.run)).at(-1) ?? null;
}

// Provider, model and effort for an escalated lander: the PR/issue's latest implementer run when its provider is still
// allowed; otherwise empty so admit() picks the first available implementer provider and resolves modelChoice.
export function escalatedLanderTarget(engine, runs, run) {
  const issue = run.ref?.issue ?? run.result?.issue ?? null;
  const pr = run.ref?.pr ?? run.result?.pr ?? null;
  const allowed = new Set([...roleProviders(engine.config, "implementer"), ...roleProviders(engine.config, "lander")]);
  const impl = latestImplementerRun(runs, { issue, pr });
  if (impl?.provider && allowed.has(impl.provider)) {
    return {
      provider: impl.provider,
      ...(impl.model ? { model: impl.model } : {}),
      effort: impl.thinking ?? null,
    };
  }
  return {};
}

// 3. Route: apply the routing table to reported results; lost, no_report and failed runs are retried within the budget
// or raise a decision request. Each run is routed once (`routed`). Returns { routed, jobs, signals }.
// An implementer run is a turn of the issue's bound session (implementers.mjs): its end ends the turn; awaiting-approval
// records the handover head; a lost or failed turn goes back to the inbox (the recovery order sends it again, on the same
// model, without asking); no report after the re-asks, or a failed report, stalls the binding. None of them opens a
// decision or creates an agent by itself.
export function route(engine, runs) {
  const now = engine.now();
  const jobs = [];
  const sigs = [];
  const routed = [];
  const approvedRuns = [];
  // With a publisher, a report is routed once it is on GitHub (a revise reads it there); without one, once reported.
  const routable = engine.publisher ? ["published"] : ["reported", "published"];
  for (const r of runs) {
    if (r.routed) {
      if (r.state === "published") transition(engine.dir, r.run, "recorded", {}, now);
      continue;
    }
    if (routable.includes(r.state) && r.result) {
      const res = r.result;
      const rt = routeOf(res);
      if (!rt) continue;
      sigs.push({ key: `run:${r.run}:${res.status}`, kind: "run", text: `${formatLine(res)} (run ${r.run})`, ref: r.ref });
      let next = rt.next;
      const bound = r.role === "implementer" ? r.ref?.issue ?? res.issue ?? null : null;
      if (bound) {
        endTurn(engine.dir, bound, r.run, res.status, now);
        // The head the implementer reports handing over; without one, the verifier's checked head settles it.
        if (res.status === "awaiting-approval") recordHandover(engine.dir, bound, res.head ?? null, now);
        else if (res.status === "split") markSplit(engine.dir, bound, r.ref?.pr ?? res.pr ?? null, now);
      } else if (r.role === "verifier" && res.head) {
        const pr = r.ref?.pr ?? res.pr ?? null;
        const issue = r.ref?.issue ?? res.issue ?? (pr ? listBindings(engine.dir).find((b) => b.pr === pr)?.issue : null);
        if (issue) settleHandover(engine.dir, issue, res.head, now);
      }
      if (rt.next === "verify" && r.ref?.pr) jobs.push({ role: "verifier", issue: r.ref.issue, pr: r.ref.pr, cause: r.run });
      else if (rt.next === "verify" && res.pr) jobs.push({ role: "verifier", issue: r.ref?.issue ?? res.issue, pr: res.pr, cause: r.run });
      else if (rt.next === "implementer" && (r.ref?.pr || res.pr)) {
        // A verifier fail: a revise event for the issue's bound implementer, about the head the verifier checked.
        jobs.push({
          role: "implementer", phase: "revise", issue: r.ref?.issue ?? res.issue, pr: r.ref?.pr ?? res.pr, cause: r.run,
          head: res.head ?? null, source: "verifier",
          text: `The verifier failed head ${res.head ? res.head.slice(0, 12) : "(unknown)"}: ${res.summary}. Fix every blocking item and nit in its report on the PR.`,
        });
      } else if (rt.next === "escalate") {
        requestDecision(engine.dir, escalateDecision(r, res.summary || ""), now);
        next = "decision";
      } else if (rt.next === "retry" && bound) {
        stallBinding(engine.dir, bound, `the implementer reported failed (run ${r.run}): ${res.summary || "no summary"}`, now);
        next = "stall";
      } else if (rt.next === "retry") {
        requestDecision(engine.dir, retryDecision(r, `reported failed: ${res.summary || "no summary"}`), now);
        next = "decision";
      }
      if (r.state === "published") transition(engine.dir, r.run, "recorded", { routed: { at: new Date(now).toISOString(), next } }, now);
      else updateRun(engine.dir, r.run, { routed: { at: new Date(now).toISOString(), next } }, now);
      routed.push({ run: r.run, next });
    } else if (["lost", "no_report", "failed"].includes(r.state)) {
      const what = r.state === "lost" ? "was lost (its agent is gone and no end was seen)" : r.state === "failed" ? `failed to start (${r.note || "no detail"})` : `ended without a report (${r.note || "checked the last turn"})`;
      sigs.push({ key: `run:${r.run}:${r.state}`, kind: "run", text: `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} ${r.role} ${r.state} (run ${r.run})`, ref: r.ref });
      let next = "decision";
      if (r.role === "implementer" && r.ref?.issue && r.startedBy?.kind !== "orphan") {
        if (r.state === "no_report") {
          // The same session was re-asked (collect); a missing report never replaces the agent.
          endTurn(engine.dir, r.ref.issue, r.run, r.state, now);
          stallBinding(engine.dir, r.ref.issue, `no report from the implementer session after ${engine.reasks ?? 2} re-asks (run ${r.run})`, now);
          next = "stall";
        } else {
          requeueTurn(engine.dir, r, what, now);
          next = "retry";
        }
      } else requestDecision(engine.dir, retryDecision(r, r.startedBy?.kind === "orphan" ? "is Working on GitHub, but no agent works on it" : what), now);
      updateRun(engine.dir, r.run, { routed: { at: new Date(now).toISOString(), next } }, now);
      routed.push({ run: r.run, next });
    }
  }
  for (const d of answeredDecisions(engine.dir)) {
    if (d.key?.startsWith("overseer:")) continue;
    const r = d.run ? runs.find((x) => x.run === d.run) : null;
    const opt = d.answer.option.toLowerCase();
    const createsNewAgent = ["restart", "approve-create-agent", "approve-escalated-lander", "handoff", "start-fresh"].includes(opt) || (d.key?.endsWith(":escalate") && opt === "a");
    if ((createsNewAgent || ["resume-original", "update-resume", "cancel-requeue", "cancel-stop", "overseer-diagnose"].includes(opt)) && !authorizedMaintainer(engine, d.answer)) {
      markApplied(engine.dir, d.id, "rejected-unauthorized", now);
      continue;
    }
    // A model change for a bound implementer (handoffDecision): the maintainer's answer re-pins the issue and is the
    // maintainer's event for its next turn, which lifts the stall.
    if (d.kind === "implementer-handoff") {
      const issue = d.context?.issue ?? d.ref?.issue ?? null;
      const target = d.context?.targets?.[d.answer.option];
      if (!target || !issue || !readBinding(engine.dir, issue)) {
        markApplied(engine.dir, d.id, target ? "ignored-unbound" : opt, now);
        continue;
      }
      if (!authorizedMaintainer(engine, d.answer)) {
        markApplied(engine.dir, d.id, "rejected-unauthorized", now);
        continue;
      }
      repinBinding(engine.dir, issue, { provider: target }, d.answer.by, now);
      postEvent(engine.dir, issue, {
        key: `decision:${d.id}`, kind: d.ref?.pr ? "revise" : "implement", source: "maintainer", pr: d.ref?.pr ?? null,
        text: `The maintainer moved #${issue} to ${target}: continue the work from its current GitHub state.`,
      }, now);
      markApplied(engine.dir, d.id, `repin:${target}`, now);
      continue;
    }
    // An implementer's work goes on only through its issue's binding: whatever new-agent answer a decision about an
    // implementer run got (an orphan's "Approve new agent"), it is the maintainer's go-ahead, an event for the binding's
    // next turn, which takes the recovery order (the bound session, else a same-model replacement). It lifts a stall.
    if (r && r.role === "implementer" && r.ref?.issue && r.state !== "awaiting_approval" && ["resume", "restart", "approve-create-agent", "handoff", "start-fresh", "cancel-requeue"].includes(opt)) {
      if (r.state === "suspended") transition(engine.dir, r.run, "cancelled", { note: `${opt} by ${d.answer.by || "maintainer"}: the work goes on through the issue's implementer binding` }, now);
      postEvent(engine.dir, r.ref.issue, {
        key: `decision:${d.id}`, kind: r.ref.pr ? "revise" : "implement", source: "maintainer", pr: r.ref.pr ?? null,
        text: `The maintainer answered "${opt}" about run ${r.run}: continue the work on #${r.ref.issue} from its current GitHub state.`,
      }, now);
      markApplied(engine.dir, d.id, opt, now);
      continue;
    }
    if (r && opt === "resume-original") {
      if (r.state === "suspended" && r.suspension) {
        updateRun(engine.dir, r.run, {
          note: `resume original requested by ${d.answer.by}`,
          suspension: { ...r.suspension, manualRequested: true, resumeOriginal: true, decisionId: null },
        }, now);
      }
      markApplied(engine.dir, d.id, "resume-original", now);
      continue;
    }
    if (r && opt === "update-resume") {
      // Same agent, new params: resumeSuspended aligns the agent to the recorded mode before resuming.
      if (r.state === "suspended" && r.suspension) {
        updateRun(engine.dir, r.run, {
          note: `update & resume requested by ${d.answer.by}`,
          suspension: { ...r.suspension, manualRequested: true, resumeOriginal: true, updateResume: true, decisionId: null },
        }, now);
      }
      markApplied(engine.dir, d.id, "update-resume", now);
      continue;
    }
    if (r && opt === "overseer-diagnose") {
      // Fallback on every case: hand the overseer a structured packet and park the run behind this decision
      // (decisionId kept) so no second decision opens while the diagnosis is outstanding.
      const packet = { run: r.run, role: r.role, ref: r.ref, provider: r.provider ?? null, model: r.model ?? null, mode: r.permission?.mode ?? null, agentId: r.backend?.agentId ?? null, state: r.state, note: r.note ?? null };
      appendEvent(engine.dir, { kind: "decision.diagnose", run: r.run, decision: d.id, by: d.answer.by, packet }, now);
      sigs.push({ key: `diagnose:${r.run}:${d.id}`, kind: "decision", text: `Diagnose suspended ${r.role} run ${r.run} for ${r.ref?.pr ? `PR #${r.ref.pr}` : `#${r.ref?.issue ?? ""}`}: original ${packet.provider}/${packet.model}, mode ${packet.mode}; classify the case and recommend one of Resume, Update & resume, Handoff, Start fresh.`, ref: r.ref });
      if (r.state === "suspended" && r.suspension) updateRun(engine.dir, r.run, { note: `diagnosis requested by ${d.answer.by}; parked until the overseer reports`, suspension: { ...r.suspension, decisionId: d.id, diagnosisRequested: true } }, now);
      markApplied(engine.dir, d.id, "overseer-diagnose", now);
      continue;
    }
    if (r && (opt === "cancel-requeue" || opt === "cancel-stop")) {
      if (r.state === "suspended") transition(engine.dir, r.run, "cancelled", { note: `${opt} by ${d.answer.by || "maintainer"}` }, now);
      if (opt === "cancel-requeue") {
        const job = jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: d.id, approvedDecision: d.id, approvedBy: d.answer.by });
        delete job.handoffFrom;
        enqueueJobs(engine.dir, [job], now);
        jobs.push(job);
      }
      markApplied(engine.dir, d.id, opt, now);
      continue;
    }
    if (r && opt === "hold") {
      engine.store?.addRuntime?.({
        kind: "hold",
        ...(r.ref?.issue ? { issue: r.ref.issue } : { pr: r.ref?.pr }),
        by: d.answer.by || "maintainer",
        reason: "profile mismatch hold",
      });
      markApplied(engine.dir, d.id, "hold", now);
      continue;
    }
    if (r && r.state === "awaiting_approval") {
      if (opt === "approve-create-agent") {
        transition(engine.dir, r.run, "starting", {
          note: `approved by ${d.answer.by}`,
          creationApproval: { ...(r.creationApproval || {}), decisionId: d.id, approvedBy: d.answer.by, approvedAt: d.answer.at, required: false },
        }, now);
        approvedRuns.push(r.run);
        markApplied(engine.dir, d.id, "approve-create-agent", now);
      } else if (opt === "cancel") {
        transition(engine.dir, r.run, "cancelled", { note: `cancelled by ${d.answer.by || "maintainer"}` }, now);
        markApplied(engine.dir, d.id, "cancel", now);
      } else {
        markApplied(engine.dir, d.id, "ignored", now);
      }
      continue;
    }
    if (r && opt === "approve-escalated-lander") {
      const pr = r.ref?.pr ?? r.result?.pr ?? null;
      if (pr) {
        const target = escalatedLanderTarget(engine, runs, r);
        jobs.push({
          role: "lander", issue: r.ref?.issue ?? r.result?.issue ?? null, pr,
          attempt: (r.attempt ?? 1) + 1, cause: d.id, escalated: true,
          approvedDecision: d.id, approvedBy: d.answer.by, ...target,
        });
      }
      markApplied(engine.dir, d.id, "approve-escalated-lander", now);
      continue;
    }
    if (r && opt === "cancel") {
      if (r.state === "suspended") transition(engine.dir, r.run, "cancelled", { note: `cancelled by ${d.answer.by || "maintainer"}` }, now);
      markApplied(engine.dir, d.id, "cancel", now);
      continue;
    }
    if (r && (opt === "resume" || opt === "restart" || opt === "approve-create-agent" || opt === "handoff" || opt === "start-fresh")) {
      if (d.key?.startsWith(`run:${r.run}:quota:`)) {
        const restartWasApplied = r.state === "cancelled" && /^quota run restarted by /.test(r.note ?? "");
        if ((!restartWasApplied && r.state !== "suspended") || (!r.suspension && !restartWasApplied)) {
          markApplied(engine.dir, d.id, "ignored-stale-quota-decision", now);
          continue;
        }
        if (opt === "resume") {
          updateRun(engine.dir, r.run, {
            note: `quota resume requested by ${d.answer.by || "maintainer"}`,
            suspension: { ...r.suspension, manualRequested: true },
          }, now);
        } else {
          // Handoff keeps the original conversation (jobOf carries handoffFrom); Start fresh drops it.
          const job = jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: d.id, approvedDecision: d.id, approvedBy: d.answer.by });
          if (opt !== "handoff") delete job.handoffFrom;
          enqueueJobs(engine.dir, [job], now);
          if (r.state === "suspended") transition(engine.dir, r.run, "cancelled", { note: `quota run restarted by ${d.answer.by || "maintainer"}` }, now);
          else if (r.state !== "cancelled") {
            markApplied(engine.dir, d.id, "ignored-stale-quota-decision", now);
            continue;
          }
          jobs.push(job);
        }
      } else {
        const job = jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: d.id });
        if (opt === "resume") jobs.push({ ...job, continuation: true });
        else {
          if (opt === "restart" || opt === "start-fresh") delete job.handoffFrom;
          job.approvedDecision = d.id;
          job.approvedBy = d.answer.by;
          jobs.push(job);
        }
      }
      markApplied(engine.dir, d.id, opt === "resume" ? "resume" : opt, now);
      continue;
    }
    markApplied(engine.dir, d.id, "ignored", now);
  }
  return { routed, jobs, signals: sigs, approvedRuns };
}

// Ready implementer work from the snapshot: PendingPick issues without a PR, in pick order (scan()'s rule). An issue
// with an implementer run admitted since the issue last changed is not ready again: that run (or its retry, which
// routing owns) is its work, even while the snapshot still shows the old label.
export function readyFromSnapshot(snap, config, runsList = []) {
  if (!snap) return [];
  const taken = (i) => runsList.some((r) => r.role === "implementer" && r.ref?.issue === i.number && !(Date.parse(i.updated_at) > Date.parse(r.times?.admitted)));
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => (p.headRefName?.startsWith(config.branchPrefix) ? Number(p.headRefName.slice(config.branchPrefix.length)) : null)).filter(Boolean));
  let rest = snap.issues.filter((i) => names(i).includes("PendingPick") && !hasManualLabel(i) && !linked.has(i.number) && !taken(i));
  const out = [];
  for (let next; (next = pickIssue(rest, open, config.dependsPattern, config.labels || [])); rest = rest.filter((i) => i !== next)) out.push(next);
  return out;
}

// Starts one admitted job on the launcher's backend. Returns the run. An implementer job is a turn of the issue's bound
// session (launchTurn).
export async function launch(engine, job, decision, snap = null) {
  const now = engine.now();
  const backend = engine.backends[engine.launcher.backend];
  const turnOf = job.role === "implementer" && job.issue;
  const phase = turnOf ? (job.turn?.kind ?? (TURN_KINDS.includes(job.phase) ? job.phase : job.pr ? "revise" : "implement")) : decision.job.phase;
  let record = newRun({
    repo: engine.repo, issue: job.issue, pr: job.pr, role: job.role, phase, attempt: job.attempt ?? 1,
    ...(job.escalated ? { escalated: true } : {}),
    provider: decision.provider, model: decision.model, thinking: decision.thinking, permission: decision.permission, profile: engine.store?.active?.() ?? null,
    startedBy: { kind: "engine", cause: job.cause ?? null, ...(job.force ? { force: true } : {}) }, backend: { kind: backend.kind },
  }, now);
  createRun(engine.dir, record, now);
  transition(engine.dir, record.run, "starting", {}, now);
  const targetPr = job.pr ? snap?.prs.find((pr) => pr.number === job.pr) : null;
  if (targetPr) record = updateRun(engine.dir, record.run, {
    targetHead: targetPr.headRefOid ?? null,
    ...(job.role === "lander" ? { targetApproval: approvalOf(targetPr, engine.config.maintainers)?.sha ?? null } : {}),
  }, now);
  try {
    if (turnOf) {
      // The turn's intent first (section 11.1): its events leave the inbox and the budgets count it, on the binding.
      const events = job.turn?.events ?? [{ key: `start:${record.run}`, kind: phase, head: null, source: String(job.cause ?? "").startsWith("start") ? "maintainer" : "engine", text: phase === "implement" ? `Implement issue #${job.issue}.` : `${phase} for ${job.pr ? `PR #${job.pr}` : `#${job.issue}`}.` }];
      const b = beginTurn(engine.dir, job.issue, { run: record.run, kind: phase, head: targetPr?.headRefOid ?? job.turn?.head ?? null, events, pr: job.pr }, now);
      job = { ...job, phase, turn: b.turn };
    }
    const built = await engine.launcher.build(job, decision, record);
    if (turnOf) return await launchTurn(engine, job, decision, record, built, backend);
    const policy = sessionPolicy(engine.config, decision, record.role);
    const provenance = { sessionPolicy: policy, worktreeKey: built.worktreeKey ?? null };
    const intent = { job, decision };
    const auth = authorizeAgentCreation(engine, {
      role: record.role,
      ref: record.ref,
      job,
      priorRuns: listRuns(engine.dir).filter((x) => x.run !== record.run),
      targetHead: record.targetHead ?? null,
      targetApproval: record.targetApproval ?? null,
    });
    if (!auth.allowed) return awaitCreationApproval(engine, record, auth, { ...provenance, startIntent: intent });
    const starting = updateRun(engine.dir, record.run, { ...provenance, startIntent: intent }, now);
    return await createAgent(engine, starting, backend, built);
  } catch (e) {
    const current = readRun(engine.dir, record.run);
    if (current?.session?.job) {
      return updateRun(engine.dir, record.run, { note: `continuation pending: ${String(e.message).split("\n")[0]}` }, engine.now());
    }
    if (isRateLimitError(e)) {
      return updateRun(engine.dir, record.run, { note: "waiting: GitHub rate limited" }, engine.now());
    }
    return transition(engine.dir, record.run, "failed", { note: `start failed: ${e.message}` }, engine.now());
  }
}

function awaitCreationApproval(engine, record, auth, patch) {
  const now = engine.now();
  const { decision: createDecision } = requestDecision(engine.dir, {
    key: `run:${record.run}:agent-create`,
    kind: "agent-create",
    maintainerOnly: true,
    notifyOverseer: false,
    priorAgentId: auth.priorAgentId,
    reasonCode: auth.reasonCode,
    question: `Approve creating a new ${record.role} agent for ${record.ref?.pr ? `PR #${record.ref.pr}` : `#${record.ref?.issue ?? record.run}`}: ${auth.reason}.`,
    options: [{ id: "approve-create-agent", label: "Approve new agent" }, { id: "cancel", label: "Cancel" }],
    ref: record.ref,
    run: record.run,
  }, now);
  return transition(engine.dir, record.run, "awaiting_approval", {
    ...patch,
    note: `awaiting approval (new agent: ${auth.reasonCode})`,
    creationApproval: { decisionId: createDecision.id, reason: auth.reason, reasonCode: auth.reasonCode, required: true },
  }, now);
}

// One turn of an issue's implementer, through the recovery order (section 5): the bound session when it is still there
// and in (or switchable to) the run's permission mode; else a replacement on the pinned model that carries the old
// conversation (forkContext), else one that reads its context from GitHub (run.handoff {context: "github"}); both
// automatic, and the replaced agent is archived once the replacement is bound. Only the issue's first session can need a
// creation approval (policy "all"). When the backend cannot tell whether the bound session is alive (a disconnect), the
// turn waits as a start intent and reconcile asks again next tick: an external failure never replaces a live session.
async function launchTurn(engine, job, decision, record, built, backend) {
  const now = engine.now();
  const b = readBinding(engine.dir, record.ref.issue);
  const prior = boundHandle(b, backend);
  const provenance = { worktreeKey: built.worktreeKey ?? b?.worktreeKey ?? null };
  const startJob = prior ? { ...job, handoffFrom: { kind: prior.kind, agentId: prior.agentId, run: prior.run ?? lastTurnRun(b, record.run) } } : job;
  const intent = { job: startJob, decision };
  if (prior) {
    const sent = await sendToBound(engine, record, job, b, prior, backend);
    if (sent === UNKNOWN) return updateRun(engine.dir, record.run, { ...provenance, startIntent: intent, note: "waiting: the backend cannot tell whether the bound session is alive" }, now);
    if (sent) return sent;
  } else {
    const auth = authorizeAgentCreation(engine, { role: "implementer", ref: record.ref, job: startJob });
    if (!auth.allowed) return awaitCreationApproval(engine, record, auth, { ...provenance, startIntent: intent });
  }
  const starting = updateRun(engine.dir, record.run, { ...provenance, startIntent: intent }, now);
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
// permission mode. Returns the run once sent (or waiting to be), null when the session cannot take it (gone, or a mode
// that cannot be switched), or UNKNOWN when the backend's status failed.
async function sendToBound(engine, record, job, b, prior, backend) {
  let agent;
  try {
    agent = await liveSession(engine, b, backend);
  } catch {
    return UNKNOWN;
  }
  // The session takes the turn only in the run's permission mode: switched when the role policy changed; a mode that
  // cannot be switched makes it unusable, and the recovery order goes on with a replacement.
  const usable = agent && (await sessionModeMatches(backend, { ...record, backend: prior }, agent) || await alignMode(engine, backend, { ...record, backend: prior }));
  if (!usable) return null;
  const lastRun = lastTurnRun(b, record.run);
  const bound = updateRun(engine.dir, record.run, {
    worktreeKey: b.worktreeKey ?? record.worktreeKey ?? null, backend: prior, cwd: b.worktree, providerSessionKey: prior.sessionKey ?? null, startIntent: null, note: null,
    session: { originRun: prior.run ?? lastRun, previousRun: lastRun, messageId: messageId(record.run, "start"), job },
  }, engine.now());
  return await dispatchContinuation(engine, bound, backend);
}

// A create intent survives both a lost reply and a daemon restart. The original run id remains the backend key.
async function createAgent(engine, run, backend, built) {
  const { job, decision } = run.startIntent;
  built ??= await engine.launcher.build(job, decision, run);
  // Handoff: when retrying a previous run on the same backend, carry its conversation context via forkContext
  // (Paseo's buildAgentForkContext) so a replacement agent (including after a provider/model switch) continues seamlessly.
  let attachments;
  if (job.handoffFrom?.agentId && job.handoffFrom.kind === backend.kind && typeof backend.forkContext === "function") {
    try {
      const attachment = await backend.forkContext(job.handoffFrom);
      if (attachment) attachments = [attachment];
    } catch {}
  }
  const preConfine = (targetDir) => {
    if (!targetDir) return;
    excludeOutbox(targetDir);
    const confined = confineWorktree(engine.config, run, targetDir);
    if (confined?.problems?.length) {
      throw new Error(`worktree confinement failed: ${confined.problems.join("; ")}`);
    }
    if (confined) appendEvent(engine.dir, { kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems }, engine.now());
  };
  let handle;
  try {
    if (!built.worktree && built.cwd) preConfine(built.cwd);
    handle = await backend.create({
      run: run.run, title: runTitle(run), workspaceTitle: built.workspaceTitle ?? null, cwd: built.cwd, worktree: built.worktree ?? null, worktreeKey: built.worktreeKey ?? null,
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
      return updateRun(engine.dir, run.run, { note: "waiting: GitHub rate limited" }, at);
    }
    // A transport failure cannot tell us whether Create succeeded. Reuse its idempotency key on a later tick.
    if (/disconnect|timeout|timed out|websocket|ECONNRESET|EPIPE|ETIMEDOUT/i.test(String(error?.message))) {
      return updateRun(engine.dir, run.run, { note: "waiting to confirm agent creation" }, at);
    }
    return transition(engine.dir, run.run, "failed", { note: `start failed: ${error.message}` }, at);
  }
  // A replacement records how it took over: with the old conversation attached (fork), or reading GitHub (github).
  if (job.handoffFrom?.agentId) appendEvent(engine.dir, { kind: "run.handoff", run: run.run, from: job.handoffFrom.run ?? job.handoffFrom.agentId, fromAgentId: job.handoffFrom.agentId, toProvider: decision.provider, context: attachments ? "fork" : "github" }, engine.now());
  // cwd: the agent's worktree, where the outbox is read; git never commits it. The backend's, else the launcher's
  // when the run has no worktree of its own (a backend that makes the worktree must return its cwd).
  const cwd = handle.cwd ?? (built.worktree ? null : built.cwd ?? null);
  excludeOutbox(cwd);
  const confined = confineWorktree(engine.config, run, cwd);
  if (confined?.problems?.length) {
    // The pre-confined path makes this rare, but never leave a live agent running under a broken confinement.
    try { await backend.archive(handle); } catch {}
    return transition(engine.dir, run.run, "failed", { backend: { ...handle, kind: backend.kind }, cwd, note: `confinement failed: ${confined.problems.join("; ")}` }, engine.now());
  }
  if (confined) appendEvent(engine.dir, { kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems }, engine.now());
  appendEvent(engine.dir, { kind: "run.created", run: run.run, role: run.role, provider: decision.provider, model: decision.model }, engine.now());
  if (run.role === "implementer" && run.ref?.issue) {
    bindAgent(engine.dir, run.ref.issue, {
      agent: { kind: backend.kind, agentId: handle.agentId, sessionKey: handle.sessionKey ?? null, ...(handle.workspaceId ? { workspaceId: handle.workspaceId } : {}), run: run.run },
      provider: decision.provider, model: decision.model, thinking: decision.thinking, worktree: cwd, worktreeKey: built.worktreeKey ?? null, pr: run.ref.pr,
    }, job.handoffFrom?.agentId ? (attachments ? "fork" : "github") : "create", engine.now());
    // Single writer: the replaced session must not go on working on the issue.
    if (job.handoffFrom?.agentId && job.handoffFrom.kind === backend.kind) {
      try {
        await backend.archive(job.handoffFrom);
      } catch {}
    }
  }
  return transition(engine.dir, run.run, "running", { backend: { ...handle, kind: backend.kind }, providerSessionKey: handle.sessionKey ?? run.providerSessionKey ?? null, cwd, startIntent: null, suspension: null, note: null }, engine.now());
}

// The durable job queue: jobs routing made (a verifier to start, a retry) survive a refusal (capacity, quota, a hold)
// and are tried again every tick. A job refused because the same run is already live is dropped.
const PR_ROLES = ["lander", "verifier", "reviewer"];
// A queued job (a retry, or any job queued before the snapshot) whose issue or PR is still missing from a snapshot taken
// this long after it was queued is dropped: the work was closed meanwhile (a lander queued for a PR that has merged), or
// it is a migrated v1 run of closed work (A12). Until then it waits, so a snapshot that lags behind GitHub drops nothing.
export const GONE_GRACE_MS = 2 * 60_000;
const jobKey = (j) => `${j.role}:${j.issue ?? "-"}:${j.pr ?? "-"}:${j.phase ?? "-"}:${j.attempt ?? 1}`;
export const readQueue = (dir) => readJson(path.join(dir, QUEUE), { v: 1, jobs: [] }).jobs || [];
export function editQueue(dir, edit) {
  return locked(dir, "queue.lock", () => {
    const jobs = edit(readQueue(dir));
    writeJson(path.join(dir, QUEUE), { v: 1, jobs });
    return jobs;
  });
}
export function enqueueJobs(dir, jobs, now = Date.now()) {
  if (!jobs.length) return readQueue(dir);
  return editQueue(dir, (q) => {
    const next = [...q];
    for (const job of jobs) {
      const key = jobKey(job);
      const at = next.findIndex((entry) => entry.key === key);
      if (at < 0) next.push({ key, job, at: new Date(now).toISOString(), reasons: [] });
      // A maintainer-approved job replaces the same job still waiting without approval.
      else if (job.approvedDecision && !next[at].job.approvedDecision) next[at] = { ...next[at], job: { ...next[at].job, ...job }, reasons: [] };
    }
    return next;
  });
}

// A queued job's target against the open snapshot. A PR role queued with only its issue (a v1 lander line imported by
// migrate) takes the issue's open PR from its branch. Returns { job, gone }: gone names why the work is no longer open.
export function openTarget(job, snap, config) {
  if (PR_ROLES.includes(job.role) && !job.pr && job.issue) {
    const pr = snap.prs.find((p) => p.headRefName === `${config.branchPrefix}${job.issue}`);
    if (!pr) return { job, gone: `#${job.issue} has no open PR` };
    job = { ...job, pr: pr.number };
  }
  if (job.pr && !snap.prs.some((p) => p.number === job.pr)) return { job, gone: `PR #${job.pr} is not open` };
  if (!job.pr && job.issue && !snap.issues.some((i) => i.number === job.issue)) return { job, gone: `#${job.issue} is not open` };
  return { job, gone: null };
}

// 4. Fill capacity: route's jobs first, then ready work. Each job passes admit(); admitted ones are launched, or, with no
// launcher, announced once as a `ready` signal. Work refused for capacity is never announced (#138). Without a
// launcher a queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses nothing.
export async function fill(engine, jobs, snap) {
  const out = { started: [], admitted: [], refused: [], dropped: [] };
  const now = engine.now();
  // An implementer follow-up (a revise, a turn of an issue that already has a bound implementer) is an event in the
  // issue's inbox, never a queued job of its own: the bound session takes it in its next turn (implementers.mjs).
  const toInbox = (job) => !engine.dryRun && job.role === "implementer" && job.issue && (job.pr || (job.phase && job.phase !== "implement") || readBinding(engine.dir, job.issue));
  if (!engine.dryRun) {
    const rest = [];
    for (const j of jobs) {
      if (toInbox(j)) postEvent(engine.dir, j.issue, eventFromJob(j), now);
      else rest.push(j);
    }
    jobs = rest;
    enqueueJobs(engine.dir, jobs, now);
  }
  const done = new Set();
  // Queued implementer follow-ups (`apm-flow start`, a resumed hard off) go to their inbox too, unless their work closed.
  const queued = (engine.dryRun ? jobs.map((j) => ({ key: jobKey(j), job: j })) : readQueue(engine.dir)).filter((entry) => {
    if (!toInbox(entry.job) || (snap && openTarget(entry.job, snap, engine.config).gone)) return true;
    postEvent(engine.dir, entry.job.issue, eventFromJob(entry.job), now);
    done.add(entry.key);
    return false;
  });
  const why = new Map();
  const open = snap ? new Set(snap.issues.map((i) => i.number)) : undefined;
  const extra = {};
  const ready = [];
  for (const i of readyFromSnapshot(snap, engine.config, listRuns(engine.dir))) {
    // A bound issue back in PendingPick: a turn for its own implementer. Who changed the issue is not known here, so the
    // event is the engine's: it never lifts a stall (a stalled binding gets none; the maintainer's reply lifts it).
    const bound = readBinding(engine.dir, i.number);
    if (bound) {
      if (!engine.dryRun && !bound.stall) postEvent(engine.dir, i.number, { key: `ready:${i.number}@${i.updated_at ?? ""}`, kind: "implement", source: "engine", text: `Issue #${i.number} is PendingPick again: continue it.` }, now);
    } else ready.push({ role: "implementer", issue: i.number, phase: "implement", ready: true });
  }
  // Turns of bound implementers first: work in flight before new work.
  await dispatchTurns(engine, snap, out, extra, open);
  for (const entry of [...queued, ...ready.map((j) => ({ key: null, job: j }))]) {
    const { key } = entry;
    const providerStatus = recoveryProviderStatus(engine);
    let { job } = entry;
    // A retry, or any job queued before this snapshot was taken (its target must show in it if the work is still open):
    // a lander queued on approval of a PR that has since merged must not start. A job queued this tick is taken as is.
    if (snap && key && (job.continuation || Date.parse(entry.at ?? snap.at) < Date.parse(snap.at))) {
      const t = openTarget(job, snap, engine.config);
      if (t.gone) {
        if (Date.parse(snap.at) - Date.parse(entry.at ?? snap.at) >= GONE_GRACE_MS) {
          done.add(key);
          out.dropped.push({ job, reason: t.gone });
        } else why.set(key, [`${t.gone} (dropped unless the snapshot shows it by ${new Date(Date.parse(entry.at ?? snap.at) + GONE_GRACE_MS).toISOString()})`]);
        continue;
      }
      job = t.job;
    }
    const pr = snap
      ? (job.pr
          ? snap.prs.find((p) => p.number === job.pr) ?? null
          : job.issue && engine.config?.branchPrefix
            ? snap.prs.find((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName) === job.issue) ?? null
            : null)
      : undefined;
    const issueNum = job.issue ?? (pr && engine.config?.branchPrefix ? issueFromBranch(engine.config.branchPrefix, pr.headRefName) : null);
    const issue = snap && issueNum ? snap.issues.find((i) => i.number === issueNum) ?? null : undefined;
    // Single writer: a lander waits while the issue's implementer turn runs in the same worktree.
    const turn = job.role === "lander" && issueNum ? readBinding(engine.dir, issueNum)?.turn : null;
    if (turn && !turnOver(readRun(engine.dir, turn.run))) {
      const reasons = [`waiting: the implementer turn ${turn.run} of #${issueNum} is running`];
      out.refused.push({ job, reasons });
      if (key) why.set(key, reasons);
      continue;
    }
    const ctx = gatherAdmitContext(engine.config, engine.dir, { store: engine.store ?? null, job, now: engine.now(), issue, pr, openIssues: open, providerStatus });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (!d.ok) {
      out.refused.push({ job, reasons: d.reasons });
      if (key && d.reasons.some((r) => r.startsWith("already running") || r.startsWith("manual:"))) done.add(key);
      else if (key) why.set(key, d.reasons);
      continue;
    }
    if (engine.launcher && !engine.dryRun) {
      if (key) done.add(key);
      const run = await launch(engine, job, d, snap);
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra[job.role] = (extra[job.role] || 0) + 1;
      out.admitted.push({ job, decision: d });
    }
  }
  if (!engine.dryRun) editQueue(engine.dir, (q) => q.filter((x) => !done.has(x.key)).map((x) => (why.has(x.key) ? { ...x, reasons: why.get(x.key) } : x)));
  return out;
}

// A turn is over once its run was routed (or ended without anything left to route).
const turnOver = (r) => !r || Boolean(r.routed) || ["recorded", "cancelled"].includes(r.state);

// The next turn of every bound implementer with events waiting (implementers.mjs): one turn at a time; events that
// arrived meanwhile are merged into it; events about an older head are dropped; a turn past a budget stalls the binding.
// The binding's pinned provider and model go with the job; admit() still applies capacity, pauses, holds and quota.
async function dispatchTurns(engine, snap, out, extra, open) {
  const now = engine.now();
  const prefix = engine.config?.branchPrefix || "";
  for (let b of listBindings(engine.dir)) {
    if (b.turn) {
      const r = readRun(engine.dir, b.turn.run);
      if (!turnOver(r)) continue;
      b = endTurn(engine.dir, b.issue, b.turn.run, r?.result?.status ?? r?.state ?? "missing", now) ?? b;
    }
    if (b.stall || !b.inbox.length) continue;
    if (snap && !snap.issues.some((i) => i.number === b.issue)) continue; // closed: stopClosedWork unbinds it
    const prObj = snap ? snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue)) ?? null : undefined;
    const head = prObj?.headRefOid ?? null;
    const plan = planTurn(b, head);
    if (plan.stale.length) b = dropStale(engine.dir, b.issue, plan.stale.map((e) => e.key), now) ?? b;
    if (!plan.events.length) continue;
    const over = overBudget(b, { events: plan.events, head });
    if (over) {
      stallBinding(engine.dir, b.issue, over, now);
      continue;
    }
    const job = {
      role: "implementer", issue: b.issue, pr: prObj?.number ?? b.pr ?? null, phase: plan.kind, cause: plan.events[0].key,
      turn: { kind: plan.kind, head, events: plan.events },
      ...(b.provider ? { provider: b.provider, model: b.model, effort: b.thinking ?? null, pinned: true } : {}),
    };
    // Single writer until the engine merges (slice 3 removes the lander): a live lander of the issue works in the same
    // worktree, so the turn waits for it.
    const lander = listRuns(engine.dir).find((r) => r.role === "lander" && ownsTarget(r) && (r.ref?.issue === b.issue || (job.pr && r.ref?.pr === job.pr)));
    if (lander) {
      out.refused.push({ job, reasons: [`waiting: lander run ${lander.run} works in #${b.issue}'s worktree`] });
      continue;
    }
    const issue = snap ? snap.issues.find((i) => i.number === b.issue) ?? null : undefined;
    const ctx = gatherAdmitContext(engine.config, engine.dir, { store: engine.store ?? null, job, now, issue, pr: prObj, openIssues: open, providerStatus: recoveryProviderStatus(engine) });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (!d.ok) {
      out.refused.push({ job, reasons: d.reasons });
      // A pinned provider the config no longer defines cannot come back by waiting: a stall, and the maintainer's
      // decision to move the issue to another model (capacity, pauses, holds and quota wait instead).
      const gone = b.provider && d.reasons.find((r) => r.startsWith("provider: "));
      if (gone && !engine.dryRun) {
        const why = `the pinned provider ${b.provider} cannot be used (${gone.slice("provider: ".length)})`;
        stallBinding(engine.dir, b.issue, why, now);
        handoffDecision(engine, b, why, now);
      }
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

// Recovery step 4: a model change, only on the maintainer's decision (maintainer-only: no agent can answer it). One
// option per implementer provider the config allows besides the pinned one, and "wait". Answered by route().
export function handoffDecision(engine, b, why, now = engine.now()) {
  const targets = roleProviders(engine.config, "implementer").filter((t) => t !== b.provider).slice(0, 8);
  if (!targets.length) return null;
  const options = targets.map((t, n) => ({ id: `model-${n + 1}`, label: `Move #${b.issue} to ${t}` }));
  return requestDecision(engine.dir, {
    key: `implementer:${b.issue}:handoff`, kind: "implementer-handoff", maintainerOnly: true, notifyOverseer: false,
    reasonCode: "implementer-handoff", ref: { issue: b.issue, pr: b.pr ?? null },
    question: `#${b.issue} is pinned to ${b.provider}${b.model ? ` (${b.model})` : ""}, and ${why}. Its next turn goes to a session on the model you choose, which carries the old conversation where the backend can fork it, else reads the issue's state on GitHub.`,
    options: [...options, { id: "wait", label: `Keep ${b.provider} and wait` }],
    context: { issue: b.issue, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n]])) },
  }, now).decision;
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

  const runs = listRuns(engine.dir);
  const cap = capacityFor(engine.config, "implementer");
  const activeImpl = activeByRole(runs).implementer || 0;
  const admittedImpl = (filled?.admitted || []).filter((a) => a.job?.role === "implementer").length;
  // A new issue also needs room under dispatch.maxOpenIssues (bound implementers, running or standby).
  const free = Math.max(0, Math.min(cap - activeImpl, maxOpenIssuesFor(engine.config) - listBindings(engine.dir).length) - admittedImpl);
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
    readEvents(engine.dir, { kind: "backlog.promote" })
      .filter((e) => e.issue && backlogNums.has(e.issue) && Date.parse(e.at) >= snapAt)
      .map((e) => e.issue),
  );
  const skip = new Set([...held, ...deferred, ...justPromoted]);

  // Ready PendingPick work still waiting for a slot keeps Backlog out; dependent, deferred or held issues do not.
  const admittedIssues = new Set((filled?.admitted || []).filter((a) => a.job?.role === "implementer" && a.job.issue).map((a) => a.job.issue));
  const remainingReady = readyFromSnapshot(snap, engine.config, runs).filter((i) => !skip.has(i.number) && !admittedIssues.has(i.number));
  const maxPerRun = engine.config.dispatch.backlog.maxPerRun ?? cap;
  const room = Math.min(maxPerRun, free - remainingReady.length - justPromoted.size);
  if (room <= 0) return [];

  const usage = readUsage(engine.dir);
  let budget = backlogBudget(engine.config, usage, now, { pausedProviders: gates.paused.providers });
  if (budget.ok && engine.providerStatus) {
    const avail = roleProviders(engine.config, "implementer").find((t) => {
      const paused = gates.paused.providers[t] ?? gates.paused.providers[parseTarget(t).provider] ?? null;
      if (paused) return false;
      return engine.providerStatus(t, { role: "implementer", land: false, startWork: true })?.available !== false;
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
    writer.setState(c.issue.number, STATES, "PendingPick");
    writer.comment(c.issue.number, `${marker("promoted")}\n${prefix}Picked from Backlog with capacity free; rank inputs: ${c.why}.`);
    appendEvent(engine.dir, { kind: "backlog.promote", issue: c.issue.number, title: c.issue.title ?? null, why: c.why, quota: budget.note, by: "engine" }, now);
    out.push({ issue: c.issue.number, title: c.issue.title ?? null, why: c.why, quota: budget.note });
  }
  return out;
}

// Maintainer signals the snapshot shows, as jobs (03 section 3.5, route): an approval lands the PR, feedback revises it,
// an accepted design draft goes on to implementation, and a reply on a Blocked issue resumes its phase (states.md
// section 3). One job per signal: none while a run of that role on the target was admitted at or after the signal.
// `/reject` starts nothing; it stays a GitHub signal for the maintainer.
export function maintainerJobs(engine, snap, runsList = []) {
  if (!snap || !engine.gh) return [];
  const s = scan(engine.config, snapshotGh(engine.gh, snap));
  const manualIssues = new Set((snap.issues || []).filter(hasManualLabel).map((i) => i.number));
  const manualPrs = new Set((snap.prs || []).filter(hasManualLabel).map((p) => p.number));
  const isManualTarget = (issue, pr) => (issue != null && manualIssues.has(issue)) || (pr != null && manualPrs.has(pr));
  const jobs = [];
  const add = (phase, issue, pr, at) => {
    const role = phase === "land" ? "lander" : "implementer";
    const job = { role, ...(issue ? { issue } : {}), ...(pr ? { pr } : {}), ...(role === "implementer" ? { phase } : {}) };
    const taken = runsList.some((r) => r.role === role && (pr ? r.ref?.pr === pr : r.ref?.issue === issue) && !(Date.parse(r.times?.admitted) < Date.parse(at)));
    if (!taken) jobs.push({ ...job, cause: `signal:${pr ? `pr-${pr}` : `issue-${issue}`}@${at}` });
  };
  const phaseOf = (action) => (action === "design-ok" ? "implement" : action);
  for (const p of s.prs) {
    if (isManualTarget(p.issue, p.number)) continue;
    const a = p.signal?.action;
    if (a === "land" || (p.issue && ["revise", "design-ok"].includes(a))) add(phaseOf(a), p.issue, p.number, p.signal.at);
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

// Check conclusions that make a head red (a CheckRun's conclusion, a commit status's state).
const RED = ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR"];
const redChecks = (pr) => (pr?.statusCheckRollup || []).filter((c) => RED.includes(String(c.conclusion ?? c.state ?? "").toUpperCase()));
export const failedChecks = (pr) => redChecks(pr).map((c) => c.name ?? c.context ?? "check");
// One failure of a check: a CheckRun by its id (a re-run is a new one), a commit status by its name and time.
const failureId = (c) => String(c.databaseId ?? `${c.name ?? c.context ?? "check"}@${c.completedAt ?? c.createdAt ?? ""}`);

// For every bound issue whose PR head has failed checks, one ci-fix event about that head per set of failures: the event
// key names the head and the failed check runs, so a check that fails again on the same head after a re-run raises a
// new event, and the CI fix budget per head applies. The implementer reads the logs and fixes; a head that moved on
// drops the event.
const stillRedAfterTurn = (b, snap) => {
  const end = [...(b.history || [])].reverse().find((h) => h.what === "turn.end");
  return Boolean(end) && end.outcome !== "needs-user" && Date.parse(snap.at) > Date.parse(end.at);
};

export function ciRedEvents(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const prefix = engine.config?.branchPrefix || "";
  const out = [];
  for (const b of listBindings(engine.dir)) {
    const pr = snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const failed = failedChecks(pr);
    if (!pr?.headRefOid || !failed.length) continue;
    const key = `ci-fix:${pr.headRefOid}:${redChecks(pr).map(failureId).sort().join(",")}`;
    const { added } = postEvent(engine.dir, b.issue, {
      key, kind: "ci-fix", head: pr.headRefOid, source: "ci", pr: pr.number,
      text: `CI failed on head ${pr.headRefOid.slice(0, 12)} (${failed.join(", ")}): read the failing logs (gh pr checks ${pr.number}, gh run view <id> --log-failed) and fix them.`,
    }, engine.now());
    if (added) out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid, failed });
    // The same failures were already sent in a ci-fix turn that ended without a push or a re-run (seen in a snapshot
    // taken after the turn ended): the head stays red with nobody on it, a stall (unless the session asked the
    // maintainer something, or a turn is already waiting, such as the maintainer's reply that lifted this stall).
    else if (!b.turn && !b.stall && !b.inbox.length && (b.seen || []).includes(key) && stillRedAfterTurn(b, snap)) {
      stallBinding(engine.dir, b.issue, `CI is still red on head ${pr.headRefOid.slice(0, 12)} (${failed.join(", ")}) after a ci-fix turn`, engine.now());
      out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid, failed, stalled: true });
    }
  }
  return out;
}

// A stalled binding waits for the maintainer: their first comment after the stall, on the issue or its PR (whatever the
// labels say), is the maintainer's event for the binding, which lifts the stall and starts the budgets over
// (implementers.mjs postEvent). The bound session takes it as its next turn.
export function stallReplies(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const prefix = engine.config?.branchPrefix || "";
  const opts = signalOpts(engine.config);
  const out = [];
  for (const b of listBindings(engine.dir)) {
    if (!b.stall) continue;
    const issue = snap.issues.find((i) => i.number === b.issue);
    const pr = snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const items = [...(issue?.items || []), ...(pr?.comments || []), ...(pr?.reviewItems || [])];
    const reply = items.filter((i) => isSignalItem(i, opts) && Date.parse(i.at) > Date.parse(b.stall.at)).sort((x, y) => String(x.at).localeCompare(String(y.at))).at(-1);
    if (!reply) continue;
    const where = pr ? `PR #${pr.number}` : `issue #${b.issue}`;
    const { added } = postEvent(engine.dir, b.issue, {
      key: `reply:${b.issue}@${reply.at}`, kind: pr ? "revise" : "implement", source: "maintainer", pr: pr?.number ?? null,
      text: `The maintainer replied on ${where} after the issue stalled (${b.stall.reason}): read the reply and continue from it.`,
    }, engine.now());
    if (added) out.push({ issue: b.issue, pr: pr?.number ?? null, at: reply.at });
  }
  return out;
}

// The GitHub signals the snapshot shows (the keys `ack` takes), via scan() on the snapshot.
export function githubSignals(engine, snap) {
  if (!snap || !engine.gh) return [];
  const sum = summarize(scan(engine.config, snapshotGh(engine.gh, snap), { withUnanswered: true }));
  return signalKeys(sum).map((s) => ({ key: s.key, kind: "github", text: s.text }));
}

export const readHealth = (dir) => readJson(path.join(dir, ENGINE), null);

// The single-engine lease (engine.lease): one tick at a time per repository, so two `engine tick`s never both admit
// and launch the same job. A lease whose holder is gone (same host, dead pid) or older than LEASE_MS is taken over.
export const LEASE = "engine.lease";
export const LEASE_MS = 10 * 60_000;
export function acquireLease(dir, { now = Date.now(), host = os.hostname(), pid = process.pid, alive = pidAlive } = {}) {
  return locked(dir, "engine.lease.lock", () => {
    const file = path.join(dir, LEASE);
    const cur = readJson(file, null);
    const held = cur && !(cur.host === host && cur.pid === pid) && now - Date.parse(cur.at) < LEASE_MS && !(cur.host === host && !alive(cur.pid));
    if (held) return { ok: false, holder: cur };
    const lease = { v: 1, host, pid, at: new Date(now).toISOString(), token: `${host}:${pid}:${now}` };
    writeJson(file, lease);
    return { ok: true, lease };
  });
}
export function releaseLease(dir, lease) {
  return locked(dir, "engine.lease.lock", () => {
    const file = path.join(dir, LEASE);
    if (readJson(file, null)?.token === lease?.token) fs.rmSync(file, { force: true });
  });
}

// One tick under the engine lease. Returns the summary also written (without the detail lists) to engine.json, or
// { skipped: "lease", holder } when another engine is ticking.
export async function tick(engine) {
  const got = acquireLease(engine.dir, { now: engine.now(), host: engine.host ?? os.hostname() });
  if (!got.ok) return { skipped: "lease", holder: got.holder, errors: [] };
  try {
    return await tickOnce(engine);
  } finally {
    releaseLease(engine.dir, got.lease);
  }
}

async function tickOnce(engine) {
  const started = engine.now();
  const errors = [];
  const step = async (name, fn, fallback) => {
    try {
      return await fn();
    } catch (e) {
      errors.push({ step: name, error: String(e?.message || e).split("\n")[0] });
      return fallback;
    }
  };
  const result = { at: new Date(started).toISOString(), hints: (engine.hints || []).length };
  result.decisionsMigrated = await step("decision-migration", () => migrateLegacyDecisions(engine.dir, started), []);
  // Grants past their `until` are dropped like expired runtime entries.
  await step("grants-prune", () => engine.store?.pruneGrants?.() ?? [], []);
  // 0. Permission requests first: a slow or failing GitHub call never holds a tool call.
  result.brokered = await step("broker", () => brokerPass(engine), null);
  result.asked = await step("ask-timeout", () => askTimeouts(engine), null);
  // 1. Snapshot (with exponential back-off on GitHub rate-limit errors).
  const prevHealth = readHealth(engine.dir);
  const prevBackoff = prevHealth?.rateLimitBackoff ?? null;
  let rateLimitBackoff = null;
  let rateLimited = false;
  let snap = null;
  if (engine.github && prevBackoff?.until && Date.parse(prevBackoff.until) > started) {
    rateLimited = true;
    rateLimitBackoff = prevBackoff;
    errors.push({ step: "snapshot", error: `rate limited until ${prevBackoff.until}` });
    snap = readSnapshot(engine.dir);
  } else {
    try {
      snap = engine.github ? await engine.github.refresh() : readSnapshot(engine.dir);
    } catch (e) {
      if (isRateLimitError(e)) {
        rateLimited = true;
        const attempts = (prevBackoff?.attempts ?? 0) + 1;
        const delayMs = Math.min(15 * 60_000, 60_000 * (2 ** (attempts - 1)));
        const until = new Date(started + delayMs).toISOString();
        rateLimitBackoff = { attempts, until, at: new Date(started).toISOString() };
        errors.push({ step: "snapshot", error: `rate limited until ${until}` });
        snap = readSnapshot(engine.dir);
      } else {
        errors.push({ step: "snapshot", error: String(e?.message || e).split("\n")[0] });
      }
    }
  }
  result.snapshot = snap ? { at: snap.at, issues: snap.issues.length, prs: snap.prs.length } : null;
  if (rateLimited) result.rateLimited = rateLimitBackoff;
  // 2. Reconcile and collect.
  result.reconciled = await step("reconcile", () => reconcile(engine, listRuns(engine.dir)), []);
  result.hardStopped = await step("hard-off", () => enforceHardOff(engine), []);
  result.timedOut = await step("verifier-timeout", () => verifierTimeouts(engine, listRuns(engine.dir)), []);
  result.collected = await step("collect", () => collect(engine, listRuns(engine.dir)), []);
  result.published = await step("publish", () => publish(engine, listRuns(engine.dir)), []);
  for (const p of result.published.filter((x) => x.error)) errors.push({ step: "publish", error: `run ${p.run}: ${p.error}` });
  // Quota from the backend's usage report: cached for admission, provider pauses written and cleared (quota.mjs).
  result.quota = await step("quota", () => refreshQuota(engine), null);
  result.quotaReconciled = await step("quota-reconcile", () => reconcileHistoricalQuotaRuns(engine, snap, engine.now()), []);
  result.quotaProbesExpired = await step("quota-probe-timeout", () => expireQuotaProbes(engine), []);
  result.orphans = await step("orphans", () => adoptOrphans(engine, snap, listRuns(engine.dir)), []);
  result.stopped = await step("closed-work", () => stopClosedWork(engine, snap, listRuns(engine.dir)), []);
  result.resumed = await step("resume", () => resumeSuspended(engine, snap, (run, backend) => createAgent(engine, run, backend)), []);
  // A quota-reconciled run that resumes also restores the Blocked label the engine set for it. Only issues in the
  // tick's snapshot are considered, and only the run that actually caused the label restores it.
  if (snap && result.resumed.some((r) => ["running", "starting"].includes(r.to))) {
    const gh = engine.gh ?? (engine.quotaGh ? await step("quota-unblock-gh", () => engine.quotaGh(), null) : null);
    if (gh) {
      result.quotaUnblocked = await step("quota-unblock", () => reconcileQuotaBlockedIssues(engine.config, gh, engine.dir, {
        fix: true, now: started, issues: snap.issues ?? [], prs: snap.prs ?? [], runs: listRuns(engine.dir),
      }), []);
    }
  }
  result.manualStopped = await step("manual-work", () => stopManualWork(engine, snap, listRuns(engine.dir)), []);
  // 3. Route.
  const routed = await step("route", () => route(engine, listRuns(engine.dir)), { routed: [], jobs: [], signals: [], approvedRuns: [] });
  // A red CI on a bound PR's head: a ci-fix event for its implementer.
  result.ciRed = await step("ci-red", () => ciRedEvents(engine, snap), []);
  // A maintainer's reply on a stalled issue or its PR: the maintainer's event that lifts the stall.
  result.stallReplies = await step("stall-replies", () => stallReplies(engine, snap), []);
  result.routed = routed.routed;
  const approvedStarted = [];
  for (const runId of routed.approvedRuns || []) {
    const approved = readRun(engine.dir, runId);
    const backend = approved ? engine.backends?.[approved.backend?.kind] : null;
    if (approved?.state === "starting" && approved.startIntent && backend) {
      const launched = await step("approved-create", () => createAgent(engine, approved, backend), null);
      if (launched) approvedStarted.push({ job: approved.startIntent.job, run: launched.run, state: launched.state });
    }
  }
  // A lander's `done`: the merged event, its signal, and the issue's agents archived (landing.mjs).
  result.merged = await step("merged", () => recordLandings(engine, listRuns(engine.dir)), []);
  // Maintainer signals: land an approved PR, revise on feedback, resume a Blocked issue.
  const signalled = await step("maintainer-signals", () => maintainerJobs(engine, snap, listRuns(engine.dir)), []);
  result.signalJobs = signalled.map((j) => ({ role: j.role, phase: j.phase ?? null, issue: j.issue ?? null, pr: j.pr ?? null }));
  // Every PendingReview PR has a verdict for its head or a live verifier; otherwise a verifier job (admit decides).
  const review = await step("pending-review", () => pendingReviewJobs(engine, snap, listRuns(engine.dir), [...readQueue(engine.dir).map((q) => q.job), ...routed.jobs]), []);
  result.reviewJobs = review.map((j) => j.pr);
  // 4. Fill (when GitHub is rate-limited, still persist routed/signalled jobs to queue.json so none are lost,
  //    but start nothing until the backoff expires).
  const incomingJobs = [...routed.jobs, ...signalled, ...review];
  const filled = rateLimited
    ? (await step("fill", () => { if (incomingJobs.length) enqueueJobs(engine.dir, incomingJobs, engine.now()); }, null), { started: [], admitted: [], refused: [] })
    : await step("fill", () => fill(engine, incomingJobs, snap), { started: [], admitted: [], refused: [] });
  result.started = [...approvedStarted, ...filled.started];
  result.admitted = filled.admitted.map((a) => ({ job: a.job, provider: a.decision.provider }));
  result.refused = filled.refused;
  result.dropped = filled.dropped ?? [];
  // 4b. Backlog promotion: promote eligible Backlog issues when PendingPick leaves free implementer capacity and quota.
  result.promoted = rateLimited ? [] : await step("backlog", () => promoteBacklog(engine, snap, filled), []);
  // 5. Signals: run outcomes, admitted work without a launcher (a free slot exists), dispatch pause notice, GitHub signals.
  const pauseEntry = activeDispatchPause(engine.store);
  const liveCount = listRuns(engine.dir).filter((r) => ACTIVE_STATES.includes(r.state)).length;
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
  result.signals = await step("signals", () => sigs.map((s) => enqueue(engine.dir, s, engine.now())).filter((x) => x.added || x.reopened).map((x) => x.signal.key), []);
  // Acked GitHub and ready signals whose situation is gone are dropped, so the same situation later wakes again.
  if (snap) await step("signals-prune", () => pruneSignals(engine.dir, { live: new Set(sigs.map((s) => s.key)), before: started, kinds: engine.gh ? ["github", "ready"] : ["ready"] }), []);
  // The overseer agent gets every open decision it has not seen (overseer.mjs).
  result.overseer = await step("overseer", () => briefOverseer(engine), null);
  // 6. Health.
  const ended = engine.now();
  const counts = {};
  for (const r of listRuns(engine.dir)) counts[r.state] = (counts[r.state] || 0) + 1;
  const rateLimit = snap?.rateLimit ?? prevHealth?.rateLimit ?? null;
  const health = {
    v: 1, host: engine.host ?? os.hostname(), pid: process.pid, lastTick: new Date(ended).toISOString(), durationMs: ended - started,
    error: errors.length ? errors.map((e) => `${e.step}: ${e.error}`).join("; ") : null, runs: counts, snapshotAt: snap?.at ?? null,
    intervalSeconds: engine.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS,
    ...(rateLimit ? { rateLimit } : {}),
    ...(rateLimitBackoff ? { rateLimitBackoff } : {}),
  };
  try {
    writeJson(path.join(engine.dir, ENGINE), health);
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
