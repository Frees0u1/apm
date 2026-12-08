// Recovery state is separate from a worker's report: infrastructure must never publish a verdict or Blocked label.
import { createHash } from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseTarget } from "../providers.mjs";
import { admit, gatherAdmitContext } from "./admit.mjs";
import { readUsage, usageProviderStatus } from "./quota.mjs";
import { hasHandle, isActive, isTerminal, listRuns, transition, updateRun } from "./runs.mjs";
import { requestDecision } from "./decisions.mjs";
import { appendEvent, locked, readJson, writeJson } from "./store.mjs";

const AGY_LIMIT = /(?:Individual|Third-party) quota reached\. Please (?:switch to Gemini models or )?upgrade your subscription to increase your limits\.(?: Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.)?/i;
const EXPLICIT_QUOTA = [
  /\b(?:insufficient_quota|exceeded_current_quota_error|billing_hard_limit_reached)\b/i,
  /\bRESOURCE_EXHAUSTED\b[\s\S]{0,500}\bquota\b/i,
  /\bquota\s+(?:has been\s+)?(?:exceeded|exhausted|reached)\b/i,
  /\b(?:usage|session|weekly|monthly|daily|spend)\s+limit\s+(?:has been\s+)?(?:reached|exceeded|exhausted)\b/i,
  /\b(?:you(?:'|’)ve hit|you have reached|you have exhausted)\s+(?:your\s+)?(?:(?:\d+[- ]hour|session|weekly|monthly|daily|usage|spend|opus|sonnet)\s+)?(?:quota|limit|usage limit)\b/i,
  /\b(?:quota exceeded|usage limit reached for|you have exhausted your daily quota)\b/i,
  /额度已用尽/,
];
const MINUTE = 60_000;
const MAX_RESET_MS = 24 * 60 * MINUTE;
const FILE = "quota-rejections.json";

export function quotaRejection(target, signal, at, now, failures = 0) {
  const provider = parseTarget(target ?? "").provider;
  const raw = typeof signal === "string" ? signal : [signal?.error, signal?.diagnostic, signal?.message, signal?.code].filter(Boolean).join("\n");
  const data = typeof signal === "object" && signal ? signal.data : null;
  const details = typeof data === "string" ? data : signal?.diagnostic ?? raw;
  const category = data?.category ?? signal?.category;
  const structuredCategory = /["']?category["']?\s*[:=]\s*["']quota["']/i.test(raw);
  const structuredQuota = String(category ?? "").toLowerCase() === "quota" ||
    structuredCategory ||
    /\b(?:insufficient_quota|exceeded_current_quota_error|billing_hard_limit_reached)\b/i.test(String(signal?.code ?? ""));
  const diagnostic = `${raw}\n${typeof details === "string" ? details : JSON.stringify(details ?? {})}`;
  const agy = provider === "agy" ? AGY_LIMIT.exec(diagnostic) : null;
  if (!structuredQuota && !agy && !EXPLICIT_QUOTA.some((pattern) => pattern.test(diagnostic))) return null;
  const pool = agy?.[0].startsWith("Individual") ? "agy:gemini" : agy?.[0].startsWith("Third-party") ? "agy:claude-gpt" : target || provider;
  const duration = (+agy?.[1] || 0) * 60 * MINUTE + (+agy?.[2] || 0) * MINUTE + (+agy?.[3] || 0) * 1_000;
  const observed = typeof at === "number" ? at : Date.parse(at);
  const reset = duration && duration <= MAX_RESET_MS && Number.isFinite(observed) ? observed + duration : 0;
  const retryAt = Math.max(now + MINUTE, reset || now + Math.min(30, 2 ** Math.min(failures, 5)) * MINUTE);
  return { pool, retryAt, failures: failures + 1 };
}

export function recordQuotaRejection(dir, rejection, now) {
  locked(dir, "quota-rejections.lock", () => {
    const file = path.join(dir, FILE);
    const rejections = readJson(file, {});
    const current = rejections[rejection.pool];
    if (!current || current.retryAt < rejection.retryAt) {
      rejections[rejection.pool] = { retryAt: rejection.retryAt };
      writeJson(file, rejections);
      appendEvent(dir, { kind: "quota.rejected", pool: rejection.pool, retryAt: new Date(rejection.retryAt).toISOString() }, now);
    }
  });
}

export function recoveryProviderStatus(engine, now = engine.now?.() ?? Date.now()) {
  const usage = engine.providerStatus ?? usageProviderStatus(engine.config, readUsage(engine.dir), now);
  const rejections = readJson(path.join(engine.dir, FILE), {});
  const probes = listRuns(engine.dir).filter((run) =>
    ((isActive(run) || run.state === "ended") && run.quotaProbe) ||
    (run.state === "suspended" && run.suspension?.intent),
  );
  return (target, opts) => {
    const provider = parseTarget(target).provider;
    const names = provider === "agy" && target === "agy"
      ? Object.keys(rejections).filter((name) => parseTarget(name).provider === "agy")
      : [target, ...(provider === "agy" ? ["agy"] : [])];
    const pool = [...new Set(names)].map((name) => rejections[name]).filter((entry) => entry?.retryAt > now).sort((a, b) => a.retryAt - b.retryAt)[0] ?? null;
    if (pool?.retryAt > now) return { available: false, hard: true, resetsAt: pool.retryAt, detail: `provider rejected quota, retry after ${new Date(pool.retryAt).toISOString()}` };
    const probe = probes.find((run) => {
      if (run.run === opts?.resumeRun) return false;
      const pool = run.quotaProbe ?? run.suspension.pool;
      return parseTarget(pool).provider === provider && (target === provider || pool === target);
    });
    if (probe) return { available: false, hard: true, detail: "waiting for the quota recovery probe" };
    return usage(target, opts) ?? { available: true };
  };
}

export function messageId(run, action) {
  const hex = createHash("sha256").update(`apm:${run}:${action}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function deliverMessage(backend, handle, text, id, reconcile) {
  if (reconcile && await backend.hasMessage?.(handle, id)) return;
  await backend.send(handle, text, { messageId: id, activeTurnBehavior: "queue" });
}

// The SDK reload response is another agent snapshot. Require the same persisted provider conversation whenever
// the backend exposed its identity, even if Paseo retained the same outer agent id.
export async function readyToSend(backend, handle, view, expectedSession = null) {
  const current = view.status === "error" && backend.reload ? await backend.reload(handle) : view;
  // A provider quota rejection can leave the agent marked `error` even though its conversation is intact.
  // Preserve Resume as a user-authorized attempt; only a missing/replaced/archived session proves it is unusable.
  if (!current || current.archived || current.status === "closed" ||
      current.pendingPermissions || current.activeTurn || current.status === "running" || current.status === "initializing") return false;
  const original = expectedSession ?? view.sessionKey;
  return !original || current.sessionKey === original;
}

async function sessionModeMatches(backend, run, agent) {
  if (typeof backend.sessionModeId !== "function") return true;
  const expected = await backend.sessionModeId(run.provider, run.permission?.mode);
  return agent.modeId === expected;
}

export function suspendRun(engine, run, rejection, turn) {
  const now = engine.now();
  recordQuotaRejection(engine.dir, rejection, now);
  const next = transition(engine.dir, run.run, "suspended", {
    note: `provider quota rejected on ${rejection.pool}; waiting for your decision`,
    suspension: { ...rejection, failedTurn: turn?.id ?? turn?.at ?? null, intent: null },
  }, now);
  appendEvent(engine.dir, { kind: "run.suspended", run: run.run, pool: rejection.pool }, now);
  return ensureQuotaDecision(engine, next, now);
}

export function ensureQuotaDecision(engine, run, now = engine.now()) {
  if (run.state !== "suspended" || !run.suspension || run.suspension.decisionId) return run;
  const hold = run.suspension;
  const choice = hold.choiceAttempts ?? 0;
  const { decision } = requestDecision(engine.dir, {
    key: `run:${run.run}:quota:${hold.failures}:choice:${choice}`,
    question: `${run.role} for ${run.ref?.pr ? `PR #${run.ref.pr}` : `#${run.ref?.issue ?? run.run}`} was rejected because ${hold.pool} quota is exhausted.${hold.resumeUnavailable ? ` ${hold.resumeUnavailable}` : ""} Choose when and how to continue.`,
    options: [{ id: "resume", label: "Resume this agent" }, { id: "restart", label: "Restart with a new agent" }],
    notifyOverseer: false,
    ref: run.ref, run: run.run,
  }, now);
  return updateRun(engine.dir, run.run, { suspension: { ...hold, decisionId: decision.id } }, now);
}

function requestQuotaChoiceAgain(engine, run, reason, now) {
  const hold = run.suspension;
  const next = updateRun(engine.dir, run.run, {
    note: `cannot resume the original agent: ${reason}`,
    suspension: { ...hold, manualRequested: false, decisionId: null, choiceAttempts: (hold.choiceAttempts ?? 0) + 1, resumeUnavailable: reason },
  }, now);
  return ensureQuotaDecision(engine, next, now);
}

// Resume with the same backend handle. A persisted id lets the backend deduplicate a resend after a lost response.
export async function resumeSuspended(engine, snap, resumeCreate) {
  if (engine.dryRun) return [];
  const out = [];
  const now = engine.now();
  for (const run of listRuns(engine.dir, { state: "suspended" })) {
    if (!run.suspension?.manualRequested) {
      ensureQuotaDecision(engine, run, now);
      continue;
    }
    const providerStatus = recoveryProviderStatus(engine, now);
    const hold = run.suspension;
    if (!hold || run.goneAt || !providerStatus(hold.pool, { startWork: false, resumeRun: run.run }).available && !hold.manualRequested) continue;
    const backend = engine.backends?.[run.backend?.kind];
    if (!backend) {
      requestQuotaChoiceAgain(engine, run, "The original backend is unavailable.", now);
      continue;
    }
    const job = { ...run.ref, role: run.role, phase: run.phase, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run };
    const ctx = gatherAdmitContext(engine.config, engine.dir, {
      store: engine.store, job, now,
      issue: snap?.issues.find((i) => i.number === job.issue),
      openIssues: snap ? new Set(snap.issues.map((i) => i.number)) : undefined,
      providerStatus: (target, opts) => hold.manualRequested && parseTarget(target).provider === parseTarget(run.provider).provider
        ? { available: true }
        : providerStatus(target, { ...opts, startWork: false, resumeRun: run.run }),
    });
    const decision = admit(job, ctx);
    if (!decision.ok || (run.sessionPolicy && sessionPolicy(engine.config, decision, run.role) !== run.sessionPolicy)) continue;
    if (!hasHandle(run.backend)) {
      if (resumeCreate && run.startIntent && engine.launcher?.backend === backend.kind) {
        const starting = transition(engine.dir, run.run, "starting", { quotaRecoveries: hold.failures, quotaProbe: hold.pool }, now);
        const created = await resumeCreate(starting, backend);
        out.push({ run: run.run, to: created.state });
      } else requestQuotaChoiceAgain(engine, run, "This run has no recoverable agent session.", now);
      continue;
    }
    const agent = await backend.status(run.backend);
    if (!agent || agent.archived || agent.status === "closed") {
      requestQuotaChoiceAgain(engine, run, "The original agent is no longer available.", now);
      out.push({ run: run.run, to: "suspended" });
      continue;
    }
    if (!await sessionModeMatches(backend, run, agent)) {
      requestQuotaChoiceAgain(engine, run, "The original agent's permission mode changed and cannot be safely resumed.", now);
      out.push({ run: run.run, to: "suspended" });
      continue;
    }
    const continuation = run.session?.job && engine.launcher ? run.session : null;
    const intent = hold.intent ?? { id: continuation?.messageId ?? messageId(run.run, `quota:${hold.failures}`), at: new Date(now).toISOString() };
    if (run.role === "verifier" || run.role === "lander") {
      const pr = snap?.prs.find((item) => item.number === run.ref?.pr);
      if (!pr || !run.targetHead || pr.headRefOid !== run.targetHead) {
        requestQuotaChoiceAgain(engine, run, "The PR head changed or cannot be verified; restart to review the current head.", now);
        out.push({ run: run.run, to: "suspended" });
        continue;
      }
      const approved = pr.reviewItems?.some((review) => review.approved && review.commit === pr.headRefOid &&
        (!engine.config.maintainers?.length || engine.config.maintainers.includes(review.login)));
      if (run.role === "lander" && !approved) {
        requestQuotaChoiceAgain(engine, run, "The PR no longer has maintainer approval for its current head.", now);
        out.push({ run: run.run, to: "suspended" });
        continue;
      }
    }
    if (!hold.intent) {
      if (!await readyToSend(backend, run.backend, agent, run.providerSessionKey)) {
        if (agent.status === "error" || agent.archived || agent.status === "closed" || run.providerSessionKey && agent.sessionKey !== run.providerSessionKey) {
          requestQuotaChoiceAgain(engine, run, "The original agent cannot accept a resume message.", now);
        }
        continue;
      }
      updateRun(engine.dir, run.run, { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, suspension: { ...hold, intent } }, now);
    } else if (run.providerSessionKey && agent.sessionKey !== run.providerSessionKey) {
      requestQuotaChoiceAgain(engine, run, "The provider conversation changed and cannot be safely resumed.", now);
      out.push({ run: run.run, to: "suspended" });
      continue;
    }
    try {
      const message = continuation
        ? `Continue in this issue's existing workspace. This is a new APM run. Check Git and GitHub before repeating completed actions.\n\n${(await engine.launcher.build(continuation.job, decision, run)).prompt}`
        : `Resume APM run ${run.run} after a temporary provider quota error. Continue the original task in this workspace from the current state. Check Git and GitHub for completed side effects before repeating any actions. Finish with the original apm-report for this run.`;
      await deliverMessage(backend, run.backend, message, intent.id, Boolean(hold.intent || continuation));
    } catch (error) {
      const rejection = quotaRejection(run.provider, error, now, now, hold.failures);
      if (!rejection) throw error;
      suspendRun(engine, run, rejection, { id: hold.failedTurn });
      out.push({ run: run.run, to: "suspended" });
      continue;
    }
    transition(engine.dir, run.run, "running", {
      note: null, suspension: null, quotaRecoveries: hold.failures, quotaProbe: hold.pool,
      delivery: { ...(run.delivery ?? {}), previousTurn: hold.failedTurn, dispatchedAt: intent.at, idleObservedAt: null },
      times: { started: new Date(now).toISOString(), ended: null },
    }, now);
    appendEvent(engine.dir, { kind: "run.resumed", run: run.run, pool: hold.pool, messageId: intent.id }, now);
    out.push({ run: run.run, to: "running" });
  }
  return out;
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function sessionPolicy(config, decision, role) {
  return digest({
    provider: decision.provider, model: decision.paseo?.model ?? decision.model,
    thinking: decision.paseo?.thinking ?? decision.thinking,
    permission: decision.permission, rules: config.permissions?.rules?.[role] ?? null,
  });
}

// Verifiers retain independent reviews. A compatible implementer can carry implementation context into revision.
// Choose the most recent session for the target, so a late retry cannot rewind to an older conversation.
// Skips runs that cannot supply a session (no handle, archived, lost/cancelled, or still open), falling back to an
// earlier reusable run instead of spawning fresh when the latest attempt failed to start.
export function previousImplementer(runs, repo, ref, current = null) {
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (r.run === current || r.role !== "implementer" || r.repo !== repo) continue;
    if (!(ref.issue ? r.ref?.issue === ref.issue : r.ref?.pr === ref.pr)) continue;
    if (!hasHandle(r.backend) || r.archived || ["lost", "cancelled"].includes(r.state)) continue;
    if (isTerminal(r) || r.state === "published" || (r.state === "reported" && r.routed)) return r;
  }
  return null;
}

// Latest implementer run that can supply conversation context via forkContext when session reuse is impossible.
// Broader than previousImplementer: any run with a handle whose agent may still exist, even if its report never
// routed (e.g. sessionPolicy changed, worktree guard failed). Lost/cancelled/archived runs never qualify.
export function handoffImplementer(runs, repo, ref, current = null) {
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (r.run === current || r.role !== "implementer" || r.repo !== repo) continue;
    if (!(ref.issue ? r.ref?.issue === ref.issue : r.ref?.pr === ref.pr)) continue;
    if (!hasHandle(r.backend) || r.archived || ["lost", "cancelled"].includes(r.state)) continue;
    return r;
  }
  return null;
}

export async function reusableImplementer(engine, record, built, backend) {
  if (record.role !== "implementer" || !built.worktreeKey) return null;
  const previous = previousImplementer(listRuns(engine.dir), record.repo, record.ref, record.run);
  if (!previous || previous.backend.kind !== backend.kind ||
      previous.sessionPolicy !== record.sessionPolicy || previous.worktreeKey !== built.worktreeKey ||
      (previous.ref?.pr ?? previous.result?.pr) && record.ref.pr && (previous.ref?.pr ?? previous.result?.pr) !== record.ref.pr ||
      !previous.cwd) return null;
  // A Paseo workspace can be switched in its UI. Confirm it still has the issue's branch before sending.
  if (backend.kind === "paseo") {
    try {
      const branch = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: previous.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (!record.ref.issue || branch !== `${engine.config.branchPrefix}${record.ref.issue}`) return null;
    } catch {
      return null;
    }
  }
  // The run is reusable only when its Paseo agent still exists and can accept the continuation. A gone, archived
  // or closed agent, a changed permission mode, or a replaced provider conversation falls back to a fresh agent
  // (with handoffFrom) instead of marking the new run lost. Busyness and quota wait in dispatchContinuation.
  let agent = null;
  try {
    agent = await backend.status(previous.backend);
  } catch {
    return null;
  }
  if (!agent || agent.archived || agent.status === "closed") return null;
  if (!await sessionModeMatches(backend, record, agent)) return null;
  const expected = previous.providerSessionKey ?? null;
  if (expected && agent.sessionKey && agent.sessionKey !== expected) return null;
  return previous;
}

export async function dispatchContinuation(engine, run, backend) {
  const now = engine.now();
  const session = run.session;
  const agent = await backend.status(run.backend);
  if (!agent || agent.archived || agent.status === "closed") {
    return transition(engine.dir, run.run, "lost", { note: "continuation: original agent no longer exists" }, now);
  }
  if (!await sessionModeMatches(backend, run, agent)) {
    return transition(engine.dir, run.run, "lost", { note: "continuation: original agent permission mode changed" }, now);
  }
  const available = recoveryProviderStatus(engine, now);
  if (!available(run.provider, { startWork: false }).available) return run;
  const ctx = gatherAdmitContext(engine.config, engine.dir, {
    store: engine.store, job: session.job, now,
    providerStatus: available,
  });
  if (isActive(run)) ctx.active[run.role]--;
  const decision = admit({ ...session.job, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run }, ctx);
  if (!decision.ok || sessionPolicy(engine.config, decision, run.role) !== run.sessionPolicy) return run;
  const retry = Boolean(session.dispatchedAt);
  if (!retry) {
    if (!await readyToSend(backend, run.backend, agent, run.providerSessionKey)) return run;
    const last = await backend.lastTurn(run.backend);
    Object.assign(session, { previousTurn: last?.id ?? last?.at ?? null, dispatchedAt: new Date(now).toISOString() });
    run = updateRun(engine.dir, run.run, { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, session }, now);
  } else if (run.providerSessionKey && agent.sessionKey !== run.providerSessionKey) {
    return run;
  }
  const built = await engine.launcher.build(session.job, decision, run);
  try {
    await deliverMessage(backend, run.backend, `Continue in this issue's existing workspace. This is a new APM run. Check Git and GitHub before repeating completed actions.\n\n${built.prompt}`, session.messageId, retry);
  } catch (error) {
    const rejection = quotaRejection(run.provider, error, now, now, run.quotaRecoveries);
    if (!rejection) throw error;
    return suspendRun(engine, run, rejection, { id: session.previousTurn });
  }
  const next = transition(engine.dir, run.run, "running", {
    session: { ...session, job: null },
    delivery: { previousTurn: session.previousTurn, dispatchedAt: session.dispatchedAt },
  }, now);
  appendEvent(engine.dir, { kind: "run.reused", run: run.run, from: session.previousRun, role: run.role, provider: run.provider, model: run.model, messageId: session.messageId }, now);
  return next;
}
