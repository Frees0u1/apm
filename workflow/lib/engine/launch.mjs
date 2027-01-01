// Launch: start one admitted job on the launcher's backend (moved from tick.mjs). An implementer job is a turn of
// the issue's bound session; createAgent survives a lost reply and a daemon restart.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { typeOf } from "../protocol.mjs";
import { runLabels, runTitle, withPr } from "./backend.mjs";
import { preapprovedTools } from "../rules.mjs";
import { roleRules } from "../config/permission-entries.mjs";
import { grantCovers } from "../config/store.mjs";
import { localLayer } from "./permissions.mjs";
import { confineWorktree, launchChanged } from "./confine.mjs";
import { prepareWorktree } from "./seed.mjs";
import { bindDecisionGrants } from "./decision-grants.mjs";
import { cancelStaleVerifierLaunch, excludeOutbox } from "./delivery.mjs";
import { plannerStartFields } from "./planning.mjs";
import { alignMode, dispatchContinuation, liveSession, messageId, quotaRejection, recordVersion, sessionModeMatches, sessionPolicy, suspendRun } from "./recovery.mjs";
import { createRun, hasHandle, newRun, readRun, transition, updateRun } from "./runs.mjs";
import { pinWorktree, recordReused } from "./worktree-start.mjs";
import { boundHandle, lastTurnRun, UNKNOWN, bindAgent, prepareImplementerTurn, readBinding, requeueTurn, stallBinding, TURN_KINDS } from "./implementers.mjs";
import { kitStamp, kitVersionLines } from "./launcher.mjs";
import { isRateLimitError } from "./snapshot.mjs";
import { engineState } from "./state/index.mjs";
import { stopAgent } from "./stop.mjs";
import { isUnsupportedMcpError, mcpForProvider, redactedError, sessionMcpServers } from "./mcp-servers.mjs";
import { sessionMcpSupport } from "../providers/index.mjs";
import { isTransportError } from "../../../shared/transport.mjs";
import { noteGoodStart, noteTransportStartFailure } from "./host-health.mjs";

// A connection error says nothing about the start itself: the same start can work a moment later.
export const isTransientStartError = isTransportError;

// The one place a start error is handled (launch, createAgent, reconcile). A connection error keeps the run `starting`
// with its start intent and sets `retryAt`; reconcile retries after the host answered. After `engine.startRetry.count`
// retries the run fails with every error in its note, and the route opens one stalled card. Other errors fail at once.
// `created` marks an error from backend.create: Paseo may have made the agent anyway (a lost reply). After the last
// try such a run stays `starting` with `startSettling`; reconcile adopts a listed agent or fails the run (failSettled)
// once the host answered and shows none, so a failed run never leaves a live agent behind.
export function startFailure(engine, run, error, at, { created = false } = {}) {
  const message = firstLine(error);
  const current = readRun(engineState(engine), run.run) ?? run;
  const { count = 2, delaysSeconds = [30, 120] } = engine.config?.engine?.startRetry ?? {};
  const tries = [...(current.startRetries ?? []), { at, error: message }];
  if (!current.startIntent || !isTransientStartError(error)) return transition(engineState(engine), run.run, "failed", { note: `start failed: ${message}` }, at);
  const delay = (delaysSeconds[tries.length - 1] ?? delaysSeconds[delaysSeconds.length - 1] ?? 0) * 1000;
  if (tries.length <= count) {
    return updateRun(engineState(engine), run.run, { startRetries: tries, retryAt: at + delay, note: `waiting: start retry ${tries.length} of ${count} after: ${message}` }, at);
  }
  if (created) {
    return updateRun(engineState(engine), run.run, { startRetries: tries, retryAt: at + delay, startSettling: true, note: `waiting: confirming that no agent was created after: ${message}` }, at);
  }
  const failed = transition(engineState(engine), run.run, "failed", { startRetries: tries, retryAt: null, startFailedOn: "transport", note: startFailedNote(tries) }, at);
  noteTransportStartFailure(engine, failed, at);
  return failed;
}

const startFailedNote = (tries) => (tries.length === 1 ? `start failed: ${tries[0].error}` : `start failed after ${tries.length} tries: ${tries.map((t, i) => `${i + 1}) ${t.error}`).join(" ")}`);

// Reconcile found no agent under a settling run's label after the host answered: the last create did not succeed.
export function failSettled(engine, run, at) {
  const failed = transition(engineState(engine), run.run, "failed", { retryAt: null, startSettling: false, startFailedOn: "transport", note: startFailedNote(run.startRetries ?? []) }, at);
  noteTransportStartFailure(engine, failed, at);
  return failed;
}

// Starts one admitted job on the launcher's backend. Returns the run. An implementer job is a turn of the issue's bound
// session (launchTurn).
export async function launch(engine, job, decision, snap = null, { rateLimited = false } = {}) {
  const now = engine.now();
  const backend = engine.backends[engine.launcher.backend];
  const turnOf = job.role === "implementer" && job.issue;
  const phase = turnOf ? (job.turn?.kind ?? (TURN_KINDS.includes(job.phase) ? job.phase : job.pr ? "revise" : "implement")) : decision.job.phase;
  let record = newRun({
    repo: engine.repo, issue: job.issue, pr: job.pr, followUp: job.followUp, role: job.role, phase, attempt: job.attempt ?? 1,
    provider: decision.provider, model: decision.model, thinking: decision.thinking, permission: decision.permission, profile: engine.store?.active?.() ?? null,
    startedBy: { kind: "engine", cause: job.cause ?? null, ...(job.force ? { force: true } : {}) }, backend: { kind: backend.kind },
  }, now);
  createRun(engineState(engine), record, now);
  transition(engineState(engine), record.run, "starting", {}, now);
  const targetPr = job.pr ? snap?.prs.find((pr) => pr.number === job.pr) : null;
  // A planner's issue type comes from the snapshot, whichever path built the job, so the Bug rule on `check` always applies.
  if (job.role === "planner" && job.issue) {
    job = { ...job, issueType: job.issueType ?? typeOf(snap?.issues.find((i) => i.number === job.issue) ?? {}) ?? null };
    const patch = plannerStartFields(snap, job.issue, job.issueType, engine.config);
    if (patch) record = updateRun(engineState(engine), record.run, patch, now);
  }
  if (targetPr) record = updateRun(engineState(engine), record.run, { targetHead: targetPr.headRefOid ?? null }, now);
  const staleLaunch = cancelStaleVerifierLaunch(engine, record, targetPr, now, { rateLimited });
  if (staleLaunch) return staleLaunch;
  // A reviewer reviews its PR's first head (reviews.mjs), named by its slot of the plan.
  if (job.review) record = updateRun(engineState(engine), record.run, { review: job.review, targetHead: job.review.head ?? record.targetHead ?? null }, now);
  try {
    if (turnOf) ({ job, record } = prepareImplementerTurn(engine.state, job, record, phase, targetPr?.headRefOid, engine.config, now));
    // A maintainer's answer that allows one command binds its grant to this run, the run that the answer starts.
    record = bindDecisionGrants(engine, record, job, now);
    // The start intent is set before build, so a build that fails on the connection is retried by reconcile.
    if (!turnOf) record = updateRun(engineState(engine), record.run, { sessionPolicy: sessionPolicy(engine.config, decision, record.role), startIntent: { job, decision } }, now);
    const built = await engine.launcher.build(job, decision, record);
    record = recordVersion(engine, record, built, now);
    if (turnOf) return await launchTurn(engine, job, decision, record, built, backend);
    const starting = updateRun(engineState(engine), record.run, { worktreeKey: built.worktreeKey ?? null }, now);
    return await createAgent(engine, starting, backend, built);
  } catch (e) {
    const current = readRun(engineState(engine), record.run);
    if (current?.session?.job) {
      return updateRun(engineState(engine), record.run, { note: `continuation pending: ${firstLine(e)}` }, engine.now());
    }
    if (isRateLimitError(e)) {
      return updateRun(engineState(engine), record.run, { note: "waiting: GitHub rate limited" }, engine.now());
    }
    return startFailure(engine, record, e, engine.now());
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
  const startJob = prior ? { ...job, handoffFrom: { kind: prior.kind, agentId: prior.agentId, run: prior.run ?? lastTurnRun(b, record.run), ...(prior.external === true ? { external: true } : {}) }, ...(fresh ? { freshContext: true } : {}) } : job;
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

// Step 1 of the recovery order: the turn goes to the bound session when it is alive and in (or switchable to) the run's
// permission mode. Returns the run once sent (or waiting to be), { unusable: why } when the session cannot take it, or
// UNKNOWN when the backend's status failed.
export async function sendToBound(engine, record, job, b, prior, backend) {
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

// The prompt of a fork replacement: the built prompt, plus the kit-version line when the replaced session saw another kit.
// The old session's version is the binding's (still the old agent's here), else that of the run it last served.
function forkKitPrompt(engine, job, built) {
  if (!built.kitVersion) return built.prompt;
  let from = null;
  try {
    from = readBinding(engine.state, job.issue)?.agent?.kitVersion ?? kitStamp(readRun(engineState(engine), job.handoffFrom.run)?.experimentVersion);
  } catch (e) {
    ignore("the replaced session's kit version is unknown: no line", e);
  }
  const lines = from && from !== built.kitVersion ? kitVersionLines({ from, to: built.kitVersion }) : [];
  return lines.length ? [built.prompt, ...lines].join("\n") : built.prompt;
}

// A create intent survives both a lost reply and a daemon restart. The original run id remains the backend key.
export async function createAgent(engine, run, backend, built) {
  const { job, decision } = run.startIntent;
  run = recordVersion(engine, run, built ??= await engine.launcher.build(job, decision, run), engine.now());
  ({ run, built } = pinWorktree(engine, run, built));
  if (run.state === "cancelled") return run; // the primary checkout holds the issue branch: stalled, no agent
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
  // A forked session carries the old conversation, so it also holds the old skill text: tell it when the kit changed.
  if (attachments) built = { ...built, prompt: forkKitPrompt(engine, job, built) };
  const agentTitle = runTitle(withPr(run, job.pr), built.title);
  let launch = null; // the create options the session starts with, recorded in the binding
  const preConfine = (targetDir) => (launch = prepareWorktree(engine, run, built, targetDir));
  // The values come from the engine's environment for this one call: never recorded in the run, the binding or an event.
  const mcp = sessionMcpServers(engine.config, job.role, process.env);
  for (const s of mcp.skipped) engineState(engine).events.append({ kind: "run.mcp", run: run.run, server: s.server, variables: s.variables }, engine.now());
  // A provider that Paseo is known not to give `mcpServers` gets none (a start never fails on it). `unknown` passes them: a
  // provider that applies them keeps them, and a refusal is retried below (workflow/spec/engine.md, MCP servers).
  const held = mcpForProvider(mcp.servers, sessionMcpSupport(decision.provider));
  if (held.heldBack.length) engineState(engine).events.append({ kind: "run.mcp", run: run.run, provider: decision.provider, servers: held.heldBack, reason: "unsupported" }, engine.now());
  let passed = held.pass;
  let handle;
  const create = () => backend.create({
      run: run.run, title: agentTitle, workspaceTitle: built.workspaceTitle ?? null, cwd: built.cwd, worktree: built.worktree ?? null, worktreeKey: built.worktreeKey ?? null, project: built.project ?? null,
      prompt: built.prompt, ...(attachments ? { attachments } : {}), outputSchema: built.outputSchema ?? null,
      provider: decision.paseo?.provider ?? decision.provider, model: decision.paseo?.model ?? decision.model, thinking: decision.paseo?.thinking ?? decision.thinking,
      mode: decision.permission?.mode, preapproved: preapprovedTools(roleRules(engine.config, job.role, engine.now?.()), { blocks: (server, tool) => localLayer(engine).some((l) => l.decision && l.decision !== "allow" && grantCovers(l, job.role, `mcp ${server}/${tool}`)) }), labels: runLabels(run), metadata: { "apm.run": run.run, ...(run.repo ? { "apm.repo": run.repo } : {}) }, idempotencyKey: run.run,
      ...(Object.keys(passed).length ? { mcpServers: passed } : {}),
      preConfine,
    });
  try {
    if (!built.worktree && built.cwd) preConfine(built.cwd);
    try {
      handle = await create();
    } catch (first) {
      // Paseo refused `mcpServers` for this provider: one retry at once without them. The create keeps its key and labels, so
      // a refused create that left no agent is reused as it is and reconcile still finds the agent by `apm.run`.
      if (!Object.keys(passed).length || !isUnsupportedMcpError(redactedError(first, passed))) throw first;
      engineState(engine).events.append({ kind: "run.mcp", run: run.run, provider: decision.provider, servers: Object.keys(passed), reason: "backend-refused" }, engine.now());
      passed = {};
      handle = await create();
    }
  } catch (thrown) {
    // A backend can build its message from the create options: no MCP value goes into the run note.
    const error = redactedError(thrown, mcp.servers);
    const at = engine.now();
    const quota = quotaRejection(run.provider, error?.message, at, at, run.quotaRecoveries);
    if (quota) return suspendRun(engine, run, quota, null);
    if (isRateLimitError(error)) {
      return updateRun(engineState(engine), run.run, { note: "waiting: GitHub rate limited" }, at);
    }
    // A transport failure cannot tell us whether Create succeeded. Reuse its idempotency key on a later tick.
    return startFailure(engine, run, error, at, { created: true });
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
      await stopAgent(backend, handle);
    } catch (e) {
      archiveFailure = `; the agent could not be archived and may still be running: ${e?.message || e}`;
      engineState(engine).events.append({ kind: "run.archive-failed", run: run.run, agentId: handle.agentId ?? null, error: String(e?.message || e) }, engine.now());
    }
    return transition(engineState(engine), run.run, "failed", { backend: { ...handle, kind: backend.kind }, cwd, note: `confinement failed: ${confined.problems.join("; ")}${archiveFailure}` }, engine.now());
  }
  if (confined) engineState(engine).events.append({ kind: "run.confine", run: run.run, file: confined.file, problems: confined.problems, ...(confined.replaced ? { replaced: confined.replaced } : {}) }, engine.now());
  recordReused(engine, run, built);
  engineState(engine).events.append({ kind: "run.created", run: run.run, role: run.role, provider: decision.provider, model: decision.model, ...(decision.providerReason ? { why: decision.providerReason } : {}) }, engine.now());
  if (run.role === "implementer" && run.ref?.issue) {
    bindAgent(engine.state, run.ref.issue, {
      agent: { kind: backend.kind, agentId: handle.agentId, sessionKey: handle.sessionKey ?? null, ...(handle.workspaceId ? { workspaceId: handle.workspaceId } : {}), run: run.run, launch, ...(built.kitVersion ? { kitVersion: built.kitVersion } : {}), ...(built.guidanceHash ? { guidance: built.guidanceHash } : {}) },
      provider: decision.provider, model: decision.model, thinking: decision.thinking, worktree: cwd, worktreeKey: built.worktreeKey ?? null, pr: run.ref.pr, browser: decision.browser === true,
    }, job.freshContext ? "fresh" : job.handoffFrom?.agentId ? (attachments ? "fork" : "github") : "create", engine.now());
    // Single writer: the replaced session must not go on working on the issue.
    if (job.handoffFrom?.agentId && job.handoffFrom.kind === backend.kind) {
      try {
        await stopAgent(backend, job.handoffFrom);
      } catch (e) {
        ignore("the replaced session cannot be archived: the new run still starts", e);
      }
    }
  }
  noteGoodStart(engine, engine.now());
  return transition(engineState(engine), run.run, "running", { backend: { ...handle, kind: backend.kind }, providerSessionKey: handle.sessionKey ?? run.providerSessionKey ?? null, cwd, startIntent: null, suspension: null, note: null }, engine.now());
}
