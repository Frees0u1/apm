// The maintainer's run controls (the board's run sheet, `apm-flow engine cancel|retry|handoff`, `apm-flow pause --now` /
// `resume`): cancel a live run, retry an ended one, stop all live runs on hard off, and requeue stopped runs on
// resume. Both are recorded in the event log with who asked. The engine applies a retry or resumed continuation at its
// next tick: the job goes into the durable queue (queue.mjs), where admit() decides when it starts.
import fs from "node:fs";
import { ignore } from "../../../shared/ignore.mjs";
import { engineState, stateOf } from "./state/index.mjs";
import { stateVersionWarning } from "./state/version.mjs";
import { COMMIT, CONTRACT, PACKAGE_ROOT, VERSION } from "../skills.mjs";
import { allParticipatingTargets, parseTarget, roleProviders } from "../providers.mjs";
import { canRunBrowser } from "../providers/index.mjs";
import { preferenceOf, providerDropped, runtimeGates } from "./admit.mjs";
import { approveReplacement, listBindings, moveImplementer, readBinding } from "./implementers.mjs";
import { clearQuotaRejection, deliveryOf, recoveryProviderStatus } from "./recovery.mjs";
import { freshSession, postEvent, requeueTurn, refusalOf } from "./implementers.mjs";
import { refreshProviderUsage } from "./quota.mjs";
import { usageProviderId } from "./models.mjs";
import { dismissDecisions } from "./decisions.mjs";
import { relinkReviewer } from "./reviews.mjs";
import { ACTIVE_STATES, hasHandle, listRuns, ownsTarget, readRun, transition, updateRun } from "./runs.mjs";
import { filesState } from "./state/index.mjs";
import { appendEvent, readQueue } from "./store.mjs";
import { editQueue, enqueueJobs } from "./queue.mjs";
import { activeDispatchPause } from "./work-stops.mjs";

import { stopForCancel } from "./stop.mjs";
import { canonicalState, isLegacyState, MIGRATE_HINT } from "../../../shared/state-alias.mjs";
import { rawLabelNames } from "../../../shared/queue-order.mjs";
// The states a retry starts again from: the run ended without a result the engine could route.
export const RETRYABLE = ["failed", "lost", "no_report", "cancelled"];

// Snapshot of a live run recorded on a hard-off pause entry so `resume` can show it and requeue it as a continuation.
export const stoppedSnapshot = (r) => ({
  run: r.run,
  role: r.role,
  phase: r.phase ?? null,
  issue: r.ref?.issue ?? null,
  pr: r.ref?.pr ?? null,
  ...(r.ref?.followUp ? { followUp: r.ref.followUp } : {}),
  attempt: r.attempt ?? 1,
  provider: r.provider ?? null,
  agentId: r.backend?.agentId ?? null,
  backendKind: r.backend?.kind ?? null,
  ...(r.backend?.external === true ? { external: true } : {}),
});

// Continuation job built from a stopped-run snapshot: same workspace and branch (`continuation: true`), next attempt,
// carrying handoff context when the stopped run had a backend agent.
export function continuationJobFromStopped(s) {
  const handoffFrom = s.agentId && s.backendKind ? { kind: s.backendKind, agentId: s.agentId, run: s.run, ...(s.external === true ? { external: true } : {}) } : null;
  return {
    role: s.role,
    issue: s.issue ?? null,
    pr: s.pr ?? null,
    ...(s.followUp ? { followUp: s.followUp } : {}),
    phase: s.phase ?? null,
    attempt: (s.attempt ?? 1) + 1,
    cause: s.run,
    continuation: true,
    ...(handoffFrom ? { handoffFrom } : {}),
  };
}

// Cancels a run that still works (queued, starting, running, waiting): its agent is archived on the backend (when it
// has one), then the run becomes `cancelled`. An ended, reported or published run is not cancelled, since that would
// drop its report before routing. An archive failure is noted on the run, never a reason to leave it running.
export async function cancelRun(engine, run, { by, backend = null, note: customNote = null }) {
  const r = readRun(engineState(engine), run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (!ownsTarget(r)) throw Object.assign(new Error(`run ${run} is ${r.state}; only a ${ACTIVE_STATES.join(", ")} run or a quota-suspended run can be cancelled`), { code: "ENDED" });
  const note = customNote || `cancelled by ${by}`;
  const stop = backend && hasHandle(r.backend) ? await stopForCancel(backend, r.backend, r, note) : { note };
  const now = engine.now();
  const next = transition(engineState(engine), run, "cancelled", { ...stop, routed: { at: new Date(now).toISOString(), next: "none", by } }, now);
  engineState(engine).events.append({ kind: "run.cancel", run, by, ...(customNote ? { reason: customNote } : {}) }, now);
  return next;
}

// Stops every live run for an active hard-off pause entry: archives each agent via `backendFor(r)`, cancels the run
// with "stopped by <who>: hard off", and records its snapshot on the pause entry in `store` so `resume` can queue it
// again. When `deferUnreachablePaseo` is true (CLI without a Paseo connection), live Paseo agents are left for the
// engine's next tick so they are archived instead of left running.
export async function stopRunsForHardOff(engine, pauseEntry, { backendFor = () => null, store = null, deferUnreachablePaseo = false } = {}) {
  // A quota-suspended run is already stopped and owns no execution slot: it stays suspended and resumes by itself.
  const live = listRuns(engineState(engine)).filter((run) => ACTIVE_STATES.includes(run.state));
  const stopped = [];
  const deferred = [];
  const note = `stopped by ${pauseEntry.by}: hard off`;
  const persistStopped = (snap) => {
    if (!store) return;
    store.updateRuntime(pauseEntry.id, (cur) => {
      const prev = Array.isArray(cur.stopped) ? cur.stopped : [];
      if (prev.some((x) => x.run === snap.run)) return cur;
      return { ...cur, stopped: [...prev, snap] };
    });
  };
  for (const r of live) {
    const backend = backendFor(r) ?? null;
    if (deferUnreachablePaseo && !backend && r.backend?.kind === "paseo" && r.backend.agentId) {
      deferred.push(r.run);
      continue;
    }
    try {
      await cancelRun(engine, r.run, { by: pauseEntry.by, backend, note });
      const snap = stoppedSnapshot(r);
      stopped.push(snap);
      persistStopped(snap);
    } catch (e) {
      if (e?.code !== "ENDED") throw e;
    }
  }
  return { stopped, deferred };
}

// Hard off (`pause --now`): while a dispatch-wide hard-off pause is active, every still-live run is archived and
// cancelled ("stopped by <who>: hard off") and recorded on the pause entry so `resume` can queue it again.
// If an expired dispatch-wide pause had stopped runs (e.g. from `runtime extend`), requeue them before dropping it so
// stopped work is never silently lost.
export async function enforceHardOff(engine) {
  if (!engine.dryRun && typeof engine.store?.pruneRuntime === "function") {
    const expired = engine.store.pruneRuntime({ events: engineState(engine).events });
    const expiredStopped = expired
      .filter((e) => e.kind === "pause" && !e.provider && Array.isArray(e.stopped) && e.stopped.length)
      .flatMap((e) => e.stopped);
    if (expiredStopped.length) requeueStoppedRuns(engine.dir, expiredStopped, { state: engine.state, by: "engine", now: engine.now() });
  }
  const pause = activeDispatchPause(engine.store);
  if (!pause?.hard) return [];
  const { stopped } = await stopRunsForHardOff(engine, pause, {
    backendFor: (r) => engine.backends?.[r.backend?.kind] ?? null,
    store: engine.store,
  });
  return stopped;
}

// Requeues runs stopped by a hard off as continuations (minus any run ids in `drop`). Continuations replace any
// non-continuation job already queued for the same role and target so the resumed work keeps `continuation: true` and
// its `handoffFrom` context. Returns { queued, dropped }.
export function requeueStoppedRuns(dir, stopped = [], { by, drop = [], now = Date.now(), state = filesState(dir) } = {}) {
  const dropSet = new Set(drop);
  const kept = [];
  const dropped = [];
  for (const s of stopped) {
    if (dropSet.has(s.run)) dropped.push(s);
    else kept.push(s);
  }
  const pairs = kept.map((s) => ({ run: s.run, job: continuationJobFromStopped(s) }));
  let queuedPairs = [];
  if (pairs.length) {
    const targetOf = (j) => `${j.role}:${j.issue ?? "-"}:${j.pr ?? "-"}${j.followUp ? `:${j.followUp}` : ""}`;
    const targets = new Set(pairs.map((p) => targetOf(p.job)));
    const preserved = new Set();
    editQueue(dir, (q) => q.filter((x) => {
      const t = targetOf(x.job);
      if (!targets.has(t)) return true;
      // Preserve an existing continuation or a hand-queued job with an explicit provider choice.
      if (x.job.continuation || x.job.provider || x.job.prefer) {
        preserved.add(t);
        return true;
      }
      return false;
    }));
    queuedPairs = pairs.filter((p) => !preserved.has(targetOf(p.job)));
    if (queuedPairs.length) enqueueJobs(dir, queuedPairs.map((p) => p.job), now);
  }
  const queued = queuedPairs.map((p) => p.job);
  // The maintainer's resume continues the stopped implementer turns: their sessions were archived by the hard off, so
  // continuing approves a replacement on the same model.
  for (const j of queued.filter((x) => x.role === "implementer" && x.issue)) approveReplacement(state, j.issue, by ?? "maintainer", now);
  if (stopped.length) appendEvent(dir, { kind: "engine.resume", by, requeued: queuedPairs.map((p) => p.run), dropped: dropped.map((s) => s.run) }, now);
  return { queued, dropped };
}

// Queues the next attempt of a run that ended without a routable result. Returns the queued job.
export function retryRun(dir, run, { by, now = Date.now() }) {
  const r = readRun(stateOf(dir), run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (!RETRYABLE.includes(r.state)) throw Object.assign(new Error(`run ${run} is ${r.state}; only a ${RETRYABLE.join(", ")} run can be retried`), { code: "NOT_RETRYABLE" });
  const handoffFrom = r.backend?.agentId ? { kind: r.backend.kind, agentId: r.backend.agentId, run: r.run, ...(r.backend.external === true ? { external: true } : {}) } : null;
  const job = { role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, ...(r.ref?.followUp ? { followUp: r.ref.followUp } : {}), phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: r.run, continuation: true, ...(handoffFrom ? { handoffFrom } : {}) };
  // A planned reviewer keeps its scope and slot: findings of the new run reach the implementer.
  if (r.role === "reviewer") Object.assign(job, relinkReviewer(stateOf(dir), r, now) ?? (r.review ? { review: r.review } : {}));
  enqueueJobs(dir, [job], now);
  // Routed, so the engine's own retry budget does not queue it a second time.
  if (!r.routed) updateRun(stateOf(dir), run, { routed: { at: new Date(now).toISOString(), next: "retry", by } }, now);
  stateOf(dir).events.append({ kind: "run.retry", run, by, attempt: job.attempt }, now);
  return job;
}

// Where a run waiting for quota can be handed off: the other providers of the active profile, the role's own first,
// each with its quota now. [{ target, available, detail }]
export const NO_BROWSER = "cannot run a browser";

// An implementer's work that needs a browser (its binding says so; `r.ref.issue` names the issue) cannot go to a target
// that cannot run one: such a target is unavailable.
export function handoffTargets(engine, r, now = engine.now()) {
  const issue = r.ref?.issue ?? null;
  const browser = r.role === "implementer" && issue !== null && readBinding(engineState(engine), issue)?.browser === true;
  const own = parseTarget(r.provider ?? "");
  const status = recoveryProviderStatus(engine, now);
  const targets = [...new Set([...roleProviders(engine.config, r.role), ...allParticipatingTargets(engine.config)])].filter((t) => (own.pool ? t !== r.provider : parseTarget(t).provider !== own.provider));
  return targets.map((target) => {
    if (browser && !canRunBrowser(target)) return { target, available: false, detail: NO_BROWSER };
    const s = status(target, { startWork: true }) ?? { available: true };
    return { target, available: Boolean(s.available), detail: s.available ? null : s.detail ?? "no quota" };
  });
}

// Hands a run waiting for quota to another provider: the maintainer's choice only (the board's Hand off, `apm-flow
// engine handoff`); the engine itself waits in place however long the quota takes. An implementer's issue is re-pinned
// to `to` and its next turn goes to a session there; another role's run is cancelled (its agent archived) and a fresh
// run of the role starts on `to` once admission allows. `to` defaults to the first target with quota.
export async function handOffRun(engine, run, { to = null, by, backend = null }) {
  const r = readRun(engineState(engine), run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (r.state !== "suspended") throw Object.assign(new Error(`run ${run} is ${r.state}; only a run waiting for quota can be handed off`), { code: "NOT_WAITING" });
  const now = engine.now();
  const targets = handoffTargets(engine, r, now);
  const pick = to ? targets.find((t) => t.target === to) : targets.find((t) => t.available);
  if (!pick) {
    const list = targets.map((t) => `${t.target}${t.available ? "" : ` (${t.detail})`}`).join(", ");
    throw Object.assign(new Error(to ? `${to} is not a provider of the active profile other than ${r.provider}${list ? `: ${list}` : ""}` : `no other provider of the active profile has quota${list ? `: ${list}` : ""}`), { code: "NO_TARGET" });
  }
  const issue = r.ref?.issue ?? null;
  // The CLI's engine carries no state (only the tick's does): read it through engineState like every sibling here.
  const st = engineState(engine);
  if (r.role === "implementer" && issue && readBinding(st, issue)) {
    moveImplementer({ ...engine, state: st }, issue, pick.target, { by, why: `handed off by ${by}`, pr: r.ref?.pr ?? null }, now);
  } else {
    await replaceWaitingRun(engine, r, pick.target, { by, backend, why: `handed off to ${pick.target} by ${by}` });

  }
  engineState(engine).events.append({ kind: "run.handoff", run, by, to: pick.target }, now);
  return { run, to: pick.target, available: pick.available };
}

async function replaceWaitingRun(engine, r, provider, { by, backend, why }) {
  const st = engineState(engine);
  const now = engine.now();
  const issue = r.ref?.issue ?? null;
  const link = r.role === "reviewer" ? relinkReviewer(st, r, now) : null;
  await cancelRun(engine, r.run, { by, backend, note: why });
  const job = { role: r.role, issue, pr: r.ref?.pr ?? null, ...(r.ref?.followUp ? { followUp: r.ref.followUp } : {}), phase: r.phase, attempt: (r.attempt ?? 1) + 1, cause: r.run, provider, pinned: true };
  if (r.role === "reviewer") Object.assign(job, link ?? (r.review ? { review: r.review } : {}));
  enqueueJobs(engine.dir, [job], now);
}

export async function restartRunFresh(engine, run, { by, backend, why }) {
  const st = engineState(engine);
  const r = readRun(st, run);
  if (!r || r.state !== "suspended" || await deliveryOf(engine, r) !== "none") return false;
  if (readRun(st, run)?.state !== "suspended") return false;
  const now = engine.now();
  const issue = r.ref?.issue;
  if (r.role === "implementer" && issue && readBinding(st, issue)) {
    await cancelRun(engine, run, { by, backend, note: why });
    const binding = requeueTurn(st, r, why, now, { countRecovery: false });
    freshSession(st, issue, by, now);
    if (!binding.inbox.length) postEvent(st, issue, { kind: binding.pr ? "revise" : "implement", source: "maintainer", text: why }, now);
  } else {
    await replaceWaitingRun(engine, r, r.provider, { by, backend, why });
  }
  clearQuotaRejection(st, r.suspension?.pool ?? r.provider, now);
  return true;
}

async function restartIfIdle(engine, base, backend) {
  if (!backend.restartProvider) return "skipped: backend has no restart method";
  for (const run of listRuns(engineState(engine))) {
    if (parseTarget(run.provider ?? "").provider !== base) continue;
    if (ACTIVE_STATES.includes(run.state)) return "skipped: live run";
    if (run.state === "suspended" && await deliveryOf(engine, run) !== "none") return "skipped: possible resume delivery";
  }
  // Check the whole daemon, including agents outside this repository.
  let agents;
  try {
    agents = await backend.list();
  } catch (error) {
    ignore("cannot check provider activity", error);
    return "skipped: cannot check backend agents";
  }
  if (!Array.isArray(agents)) return "skipped: cannot check backend agents";
  for (const agent of agents) {
    if (agent.archived || (["idle", "closed", "error"].includes(agent.status) && !agent.pendingPermissions)) continue;
    const provider = parseTarget(agent.provider ?? "").provider;
    if (!provider || usageProviderId(provider) === usageProviderId(base)) return "skipped: live backend agent";
  }
  await backend.restartProvider(base);
  return "restarted";
}

export async function restoreProviderQuota(engine, provider, { by, backend, now = engine.now() }) {
  const { dir, config, store } = engine;
  const result = await refreshProviderUsage({ config, dir, backend, provider, now, restoring: true });
  if (!result.refreshed) throw new Error(result.reason);
  const st = engineState(engine);
  const matches = (target) => target === provider || target?.startsWith(`${provider}:`);
  const base = parseTarget(provider).provider;
  const runs = listRuns(st);
  const restart = await restartIfIdle(engine, base, backend);

  store.removeRuntime((e) => e.kind === "pause" && matches(e.provider) && e.by === "engine" && e.reason?.startsWith("quota:"), { by, reason: "quota restored" });
  for (const pool of Object.keys(st.doc("quota-rejections").get({}) ?? {})) {
    if (matches(pool)) clearQuotaRejection(st, pool, now);
  }
  const restarted = [];
  const skipped = [];
  for (const r of runs) {
    if (r.state !== "suspended" || !matches(r.provider)) continue;
    try {
      const done = await restartRunFresh(engine, r.run, { by, backend, why: "quota restored" });
      (done ? restarted : skipped).push(r.run);
    } catch (error) {
      if (!["SUPERSEDED", "NOT_WAITING", "ENDED"].includes(error.code)) throw error;
      skipped.push(r.run);
    }
  }
  const issues = new Set();
  for (const b of listBindings(st)) {
    if (b.turn || !matches(refusalOf(b)?.pinWait?.provider)) continue;
    freshSession(st, b.issue, by, now);
    issues.add(b.issue);
  }
  dismissDecisions(st, (d) => d.kind === "quota-handoff" &&
    (d.run ? restarted.includes(d.run) : issues.has(d.context?.issue) && matches(d.context?.provider)), "quota restored", now);
  return { provider, restart, restarted, skipped };
}

// The pauses that apply to a target, its own and its base provider's, as admission reads them (admit.mjs pausesOf).
export const pausesOn = (gates, target) => [...new Set([target, parseTarget(target ?? "").provider])].map((k) => gates.paused.providers[k]).filter(Boolean).join("; ");

// A dispatch-wide pause (or unreadable runtime entries, which set one and hide drain entries) holds a hand-off, as it
// holds the give-way of a suspended run.
const handoffGates = (engine) => {
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all) throw Object.assign(new Error(`dispatch is paused (${gates.paused.all}); hand-offs wait until the pause ends`), { code: "PAUSED" });
  return gates;
};

// The implementer bindings that wait on a provider that cannot take work, each with why and what waits. The provider
// cannot take work when the profile dropped it, a pause names it (its own or its base provider's), or its quota is out
// (a recovery probe alone is no reason). Something must wait: a suspended implementer run, queued events or a pin stall;
// a binding with a running turn, or only waiting for a review or a subscription, is left alone. `issue` keeps one issue
// (an error when it has no binding or nothing is stuck); `from` keeps the bindings pinned to a provider (the exact
// target, or its base provider). Split bindings are skipped.
// The implementer bindings pinned to one of the base providers in `dropped`, read from the state directory without
// writing (`profile use` names them). No directory, or a state that cannot be read, gives none. Split bindings are skipped.
export function pinnedTo(dir, dropped) {
  if (!fs.existsSync(dir)) return [];
  try {
    return listBindings(stateOf(dir)).filter((b) => !b.split && b.provider).map((b) => ({ issue: b.issue, provider: parseTarget(b.provider).provider })).filter((x) => dropped.includes(x.provider));
  } catch {
    return [];
  }
}

// Why a provider cannot take work: the profile dropped it, a pause names it, or its quota is out. Empty when it can.
export function cannotTakeWork(engine, gates, status, provider) {
  const reasons = [];
  if (providerDropped(engine.config, { draining: gates.draining }, provider)) reasons.push("not in the active profile");
  const paused = pausesOn(gates, provider);
  if (paused) reasons.push(`paused: ${paused}`);
  const q = status(provider, { startWork: false });
  if (q && !q.available && q.kind !== "probe") reasons.push(`out of quota: ${q.detail ?? "no quota"}`);
  return reasons;
}

// [{ issue, provider, pr, reasons, runs, inbox, stall, delivering }]; `delivering`: a resume message of a suspended run
// may have been delivered, so the run never gives way.
export function pinnedHandoffs(engine, { issue = null, from = null }, now = engine.now()) {
  const st = engineState(engine);
  const gates = handoffGates(engine);
  const status = recoveryProviderStatus(engine, now);
  const suspended = listRuns(st, { state: "suspended" }).filter((r) => r.role === "implementer");
  const rows = [];
  const refuse = (message, code = "NOT_STUCK") => { throw Object.assign(new Error(message), { code }); };
  for (const b of listBindings(st)) {
    if (b.split) continue;
    if (issue ? b.issue !== issue : b.provider !== from && parseTarget(b.provider ?? "").provider !== from) continue;
    const reasons = cannotTakeWork(engine, gates, status, b.provider);
    const mine = suspended.filter((r) => r.ref?.issue === b.issue);
    const turn = b.turn?.run ? readRun(st, b.turn.run) : null;
    const row = { issue: b.issue, provider: b.provider ?? null, pr: b.pr ?? null, reasons, runs: mine.map((r) => r.run), inbox: b.inbox?.length ?? 0, stall: b.stall?.reason ?? null, delivering: mine.some((r) => r.suspension?.intent) };
    const running = turn && ACTIVE_STATES.includes(turn.state);
    if (issue && !reasons.length) refuse(`#${issue} is pinned to ${row.provider}, which can take work; nothing to hand off`);
    if (issue && (running || !(row.runs.length || row.inbox || row.stall))) refuse(`#${issue} is pinned to ${row.provider} (${reasons.join("; ")}), but nothing waits on it: ${running ? "a turn is running" : "no turn or event is queued"}`);
    if (reasons.length && !running && (row.runs.length || row.inbox || row.stall)) rows.push(row);
  }
  if (issue && !rows.length) refuse(`#${issue} has no implementer binding`, "NO_BINDING");
  return rows;
}

// Handoff targets with provider pauses marked unavailable, keeping NO_BROWSER intact so callers can filter it out.
export function pausedHandoffTargets(engine, r, gates, now = engine.now()) {
  return handoffTargets(engine, r, now).map((t) => {
    if (t.detail === NO_BROWSER) return t;
    const paused = pausesOn(gates, t.target);
    return paused ? { ...t, available: false, detail: `paused: ${paused}` } : t;
  });
}

// The target for a stuck issue: `to`, or the first other provider of the profile with quota that no pause names. A
// target nobody can take throws NO_TARGET.
export function pickHandoffTarget(engine, row, to = null, now = engine.now()) {
  const gates = runtimeGates(engine.store ?? null);
  const targets = pausedHandoffTargets(engine, { provider: row.provider, role: row.role ?? "implementer", ref: { issue: row.issue ?? null } }, gates, now);
  const pick = to ? targets.find((t) => t.target === to) : targets.find((t) => t.available);
  if (!pick) {
    const list = targets.map((t) => `${t.target}${t.available ? "" : ` (${t.detail})`}`).join(", ");
    throw Object.assign(new Error(to ? `${to} is not a provider of the active profile other than ${row.provider}${list ? `: ${list}` : ""}` : `no other provider of the active profile has quota and no pause${list ? `: ${list}` : ""}`), { code: "NO_TARGET" });
  }
  return pick;
}

// Re-pins the issues pinnedHandoffs lists to `to` (default: the first other provider with quota), each through
// moveImplementer: the suspended runs of the issue give way, the inbox is kept, a stall is lifted. One issue's error
// does not hide the moves done. [{ issue, from, to, available } | { issue, from, error }]
export function handOffIssues(engine, { issue = null, from = null, to = null, by }) {
  const now = engine.now();
  const rows = pinnedHandoffs(engine, { issue, from }, now);
  const st = engineState(engine);
  // A target nobody can take is refused once, before any move.
  if (to && rows.length) pickHandoffTarget(engine, rows[0], to, now);
  return rows.map((row) => {
    try {
      // The resume message of a suspended run may have been delivered: it never gives way (Quota, spec/engine.md).
      if (row.delivering) throw new Error("a resume message of its suspended run may have been delivered; try again once the backend confirms it");
      const pick = pickHandoffTarget(engine, row, to, now);
      moveImplementer({ ...engine, state: st }, row.issue, pick.target, { by, why: `handed off by ${by}`, pr: row.pr, refuseIfActive: true, guardIntent: true }, now);
      st.events.append({ kind: "implementer.handoff", issue: row.issue, by, from: row.provider, to: pick.target }, now);
      return { issue: row.issue, from: row.provider, to: pick.target, available: pick.available };
    } catch (e) {
      if (issue && e.code === "NOT_STUCK") throw e;
      return { issue: row.issue, from: row.provider, error: e.message };
    }
  });
}

// The first guard that stops a re-pin of binding `b` to `target`: { code, reason }, or null when none does.
function repinRefusal(state, b, target, { config, store, runs }) {
  const paused = runtimeGates(store ?? null).paused.all;
  if (paused) return { code: "PAUSED", reason: `dispatch is paused (${paused}); hand-offs wait until the pause ends` };
  const allRuns = Array.isArray(runs) ? runs : listRuns(state);
  const turn = b.turn?.run ? (allRuns.find((r) => r.run === b.turn.run) ?? readRun(state, b.turn.run)) : null;
  const activeRun = (turn && ACTIVE_STATES.includes(turn.state) ? turn : null)
    ?? allRuns.find((r) => r.role === "implementer" && r.ref?.issue === b.issue && ACTIVE_STATES.includes(r.state));
  if (activeRun) return { code: "ACTIVE_TURN", reason: `#${b.issue} already has an active implementer turn (${activeRun.run}, ${activeRun.state}); nothing moved` };
  if (allRuns.some((r) => r.state === "suspended" && r.role === "implementer" && r.ref?.issue === b.issue && r.suspension?.intent)) {
    return { code: "DELIVERING", reason: "a resume message of its suspended run may have been delivered; try again once the backend confirms it" };
  }
  const allowed = config ? roleProviders(config, "implementer") : null;
  if (allowed && !allowed.includes(target)) return { code: "BAD_PROVIDER", reason: `provider policy: ${target} is not among implementer's providers (${allowed.join(", ")})` };
  return null;
}

// How `apm-flow start` and `apm-flow admit` treat an implementer job for a bound, pinned issue (not split):
// - "none": not an implementer job with an issue, or no non-split pinned binding. `job` is unchanged.
// - "keep": no `--provider` given or `--provider` equals the pin. `job` is what `dispatchTurns` builds from the pin.
// - "repin": `--provider` differs from the pin and every re-pin gate passes. `job` has `{ provider, model, effort, pinned: true }`.
// - "refuse": `--provider` differs from the pin, and a gate refuses the re-pin (`reason`, `code`).
export function boundStart(state, job, { config = null, store = null, runs = null } = {}) {
  if (!job || job.role !== "implementer" || !job.issue) return { action: "none", job, binding: null };
  const b = readBinding(state, job.issue);
  if (!b || b.split || !b.provider) return { action: "none", job, binding: b ?? null };
  if (!job.provider || job.provider === b.provider) {
    return {
      action: "keep",
      from: b.provider,
      to: b.provider,
      binding: b,
      job: { ...job, provider: b.provider, model: b.model ?? null, effort: b.thinking ?? null, pinned: true },
    };
  }
  const target = job.provider;
  const refusal = repinRefusal(state, b, target, { config, store, runs });
  if (refusal) return { action: "refuse", ...refusal, from: b.provider, to: target, binding: b, job };
  return {
    action: "repin",
    from: b.provider,
    to: target,
    binding: b,
    job: { ...job, provider: target, model: job.model ?? null, effort: job.effort ?? null, pinned: true },
  };
}

// Re-pins a bound implementer from `apm-flow start implementer <n> --provider <target>` through the same move path as
// `engine handoff --issue`. Applies handoffGates, active-turn, resume-delivery and role-provider guards; refuses with a
// coded error and changes neither the binding nor the queue when any guard fails.
export function repinForStart(engine, issue, target, { by, model = null, effort = null, pr = null } = {}) {
  const st = engineState(engine);
  const now = engine.now?.() ?? Date.now();
  handoffGates(engine);
  const res = boundStart(st, { role: "implementer", issue, provider: target, model, effort, pr }, { config: engine.config ?? null, store: engine.store ?? null });
  if (res.action === "refuse") throw Object.assign(new Error(res.reason), { code: res.code });
  if (res.action !== "repin") return null;
  const binding = moveImplementer(
    { ...engine, dir: engine.dir ?? st.dir, state: st },
    issue,
    target,
    { by, why: `re-pinned by ${by} via start`, pr: pr ?? res.binding?.pr ?? null, refuseIfActive: true, guardIntent: true, model: model ?? null, thinking: effort ?? null },
    now,
  );
  if (!binding) return null;
  st.events.append({ kind: "implementer.handoff", issue, by, from: res.from, to: target, via: "start" }, now);
  return { issue, from: res.from, to: target, model: model ?? null, effort: effort ?? null, binding };
}

// Admission refuses a named provider that is not among the role's (unless the job is pinned or forced): the job waits
// for ever. The reason as a list: empty when the job may use its provider.
function outsideRole(engine, j) {
  const allowed = roleProviders(engine.config, j.role);
  return j.pinned || j.force || allowed.includes(j.provider) ? [] : [`not among ${j.role}'s providers (${allowed.join(", ")})`];
}

// The queued jobs (queue.json) with a fixed provider that cannot take work: `job` is one queue key, `pr` and `issue` keep
// the jobs of one PR or issue. A fixed provider is a pinned job's, or one a maintainer named (`start --provider`); an
// engine-queued reviewer's provider is a preference that admission swaps by itself, so it is never listed. `job` is an
// error when the key is not queued, has no fixed provider, or its provider can take work.
// [{ key, role, issue, pr, provider, reasons }]
export function queuedHandoffs(engine, { job = null, pr = null, issue = null }, now = engine.now()) {
  const gates = handoffGates(engine);
  const status = recoveryProviderStatus(engine, now);
  const refuse = (message, code) => { throw Object.assign(new Error(message), { code }); };
  const entries = readQueue(engineState(engine));
  if (job && !entries.some((e) => e.key === job)) refuse(`no queued job ${job}`, "NO_JOB");
  const rows = [];
  const selected = (e) => {
    if (job) return e.key === job;
    return pr ? e.job?.pr === pr : e.job?.issue === issue;
  };
  for (const e of entries) {
    const j = e.job ?? {};
    if (!selected(e)) continue;
    if (!j.provider || preferenceOf(j)) {
      if (job) refuse(`${job} has no fixed provider: admission picks one by itself`, "NOT_STUCK");
      continue;
    }
    const reasons = [...cannotTakeWork(engine, gates, status, j.provider), ...outsideRole(engine, j)];
    if (job && !reasons.length) refuse(`${job} is fixed to ${j.provider}, which can take work; nothing to hand off`, "NOT_STUCK");
    if (reasons.length) rows.push({ key: e.key, role: j.role, issue: j.issue ?? null, pr: j.pr ?? null, provider: j.provider, reasons });
  }
  return rows;
}

// Moves the jobs queuedHandoffs lists to `to` (default: the first other provider of the role with quota and no pause):
// the job's provider is rewritten in the queue (under the state lock, only while the job is still queued with that
// provider) and its refusal text is cleared, so the next tick admits it again. [{ key, from, to, available } | { key, from, error }]
export function handOffQueued(engine, { job = null, pr = null, issue = null, to = null, by }) {
  const now = engine.now();
  const rows = queuedHandoffs(engine, { job, pr, issue }, now);
  const st = engineState(engine);
  // A target nobody can take is refused once, before any move.
  if (to && rows.length) pickHandoffTarget(engine, rows[0], to, now);
  return rows.map((row) => {
    try {
      const pick = pickHandoffTarget(engine, row, to, now);
      let moved = false;
      editQueue(st, (q) => q.map((x) => {
        if (x.key !== row.key || x.job?.provider !== row.provider) return x;
        moved = true;
        // The model and effort belong to the old provider: the new one resolves its own, as a re-pinned binding does.
        return { ...x, job: { ...x.job, provider: pick.target, model: null, effort: null }, reasons: [], selfClearing: false };
      }));
      if (!moved) throw new Error("the job started or changed meanwhile");
      st.events.append({ kind: "queue.handoff", key: row.key, role: row.role, issue: row.issue, pr: row.pr, by, from: row.provider, to: pick.target }, now);
      return { key: row.key, from: row.provider, to: pick.target, available: pick.available };
    } catch (e) {
      return { key: row.key, from: row.provider, error: e.message };
    }
  });
}

// The config warnings of the engine's config (a renamed key is the usual one): they ride on health and never stop a tick.
// The warning about an unreadable recorded commit has its own doctor check, so it is left out here.
export const configWarningsOf = (config) => [...new Set((config?.v2?.warnings ?? []).filter((w) => !/recorded commit/.test(w)))];

// One warning when a live issue or PR still carries an old state label (shared/state-alias.mjs), even with a current
// config. [] when none does.
export function legacyLabelWarnings(snap) {
  const oldNames = (i) => rawLabelNames(i).filter(isLegacyState);
  const legacy = [...(snap?.issues ?? []), ...(snap?.prs ?? [])].filter((i) => oldNames(i).length);
  if (!legacy.length) return [];
  const names = [...new Set(legacy.flatMap(oldNames).map((n) => `${n} -> ${canonicalState(n)}`))];
  return [`${legacy.length} open item(s) carry an old state label (${names.join(", ")}); ${MIGRATE_HINT}`];
}

// The warning for a state directory that is older than this build but still readable (state/version.mjs), or null.
export function stateWarningOf(engine) {
  const dir = engineState(engine)?.dir;
  return typeof dir === "string" ? stateVersionWarning(dir) : null;
}

// The health fields for the warnings: each one is left out when it is empty, so the health of a clean engine is unchanged.
const warningFields = (configWarnings, stateWarning) => ({
  ...(configWarnings.length ? { configWarnings } : {}),
  ...(stateWarning ? { stateWarning } : {}),
});

// The entries of `fields` that hold a value. snapshotPolicy is the snapshot policy's record (snapshot-policy.mjs); an older engine.json has none.
const presentOnly = (fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v));

export function buildHealth({ host, ended, started, errors, steps = null, gh = null, runs, snapshotAt, intervalSeconds, minTickGapSeconds, slowTickSeconds, skillsDrift = [], rateLimit = null, rateLimitBackoff = null, deliveryErrors = [], stateWarning = null, configWarnings = [], snapshotPolicy = null }) {
  const briefLines = (Array.isArray(deliveryErrors) ? deliveryErrors : []).map((e) => `supervisor brief ${e.id}: ${e.error} (try ${e.attempts} of ${e.max ?? 5})`);
  const parts = [...(errors.length ? errors.map((e) => `${e.step}: ${e.error}`) : []), ...briefLines];
  return {
    v: 1, host, pid: process.pid, lastTick: new Date(ended).toISOString(), durationMs: ended - started,
    error: parts.length ? parts.join("; ") : null, runs, snapshotAt, intervalSeconds,
    ...(minTickGapSeconds != null ? { minTickGapSeconds } : {}),
    ...(slowTickSeconds != null ? { slowTickSeconds } : {}),
    ...(steps ? { steps } : {}),
    ...(gh ? { gh } : {}),
    cliVersion: VERSION, commit: COMMIT, contract: CONTRACT, root: PACKAGE_ROOT,
    ...(skillsDrift.length ? { skillsDrift } : {}),
    ...warningFields(configWarnings, stateWarning),
    ...(rateLimit ? { rateLimit } : {}),
    ...(rateLimitBackoff ? { rateLimitBackoff } : {}),
    ...presentOnly({ snapshotPolicy }),
  };
}

// Short-circuit tick while a hard-off pause is active: stop any remaining live runs once, record merge-queue from
// cached snapshot if present, update health, and skip GitHub polling, routing, filling, and supervisor wakeups.
export function pauseSignalsFor(pauseEntry, liveCount) {
  if (!pauseEntry) return [];
  const why = pauseEntry.reason ? `: ${pauseEntry.reason}` : "";
  const text = pauseEntry.hard
    ? `engine is off (hard off by ${pauseEntry.by}${why}); never resume without the maintainer`
    : liveCount > 0
      ? `engine is draining (${liveCount} ${liveCount === 1 ? "run" : "runs"} left, by ${pauseEntry.by}${why}); never resume without the maintainer`
      : `engine is off (since ${pauseEntry.at} by ${pauseEntry.by}${why}); never resume without the maintainer`;
  return [{ key: `engine:pause:${pauseEntry.id}`, kind: "engine", text, ref: null }];
}

export async function hardOffTick(engine, { result, started, errors, step, steps, gh, readSnapshot, recordMergeQueue, readHealth, defaultInterval, hostname }) {
  result.hardStopped = await step("hard-off", () => enforceHardOff(engine), []);
  result.started = [];
  result.hardOff = true;
  const cachedSnap = readSnapshot(engineState(engine));
  if (!engine.dryRun && cachedSnap) {
    result.mergeQueue = (await step("merge-queue", () => recordMergeQueue(engine, cachedSnap, { outcomes: [], items: new Map(), paused: null, now: engine.now() }), null))?.prs.length ?? null;
  }
  const ended = engine.now();
  const counts = {};
  for (const r of listRuns(engineState(engine))) counts[r.state] = (counts[r.state] || 0) + 1;
  const prevHealth = readHealth(engineState(engine));
  const health = buildHealth({
    host: engine.host ?? hostname, ended, started, errors, steps, gh: gh?.(), runs: counts, snapshotAt: prevHealth?.snapshotAt ?? null,
    intervalSeconds: engine.intervalSeconds ?? defaultInterval, minTickGapSeconds: engine.minTickGapSeconds, slowTickSeconds: engine.slowTickSeconds, skillsDrift: engine.skillsDrift?.() ?? [], rateLimit: prevHealth?.rateLimit ?? null, stateWarning: stateWarningOf(engine), configWarnings: configWarningsOf(engine.config),
  });
  try { engineState(engine).health.set(health); } catch (e) { ignore("health write failed", e); }
  return { ...result, errors, durationMs: health.durationMs, health };
}
