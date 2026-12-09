// Recovery state is separate from a worker's report: infrastructure must never publish a verdict or Blocked label.
import { createHash } from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { compile } from "../policy.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { admit, gatherAdmitContext } from "./admit.mjs";
import { requeueStoppedRuns, stoppedSnapshot } from "./control.mjs";
import { readUsage, usageProviderStatus } from "./quota.mjs";
import { hasHandle, isActive, isTerminal, listRuns, ownsTarget, transition, updateRun } from "./runs.mjs";
import { answeredDecisions, dismissRunQuotaDecisions, requestDecision } from "./decisions.mjs";
import { requeueTurn, stallBinding } from "./implementers.mjs";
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
const ASSISTANT_QUOTA_BANNERS = [
  /^(?:⚠\s*)?(?:Individual|Third-party) quota reached\. Please (?:switch to Gemini models or )?upgrade your subscription to increase your limits\./im,
  /^(?:⚠\s*)?You(?:'|’)ve hit your (?:\d+[- ]hour |session |weekly |monthly |daily |opus |sonnet )?(?:quota|limit|usage limit)\b/im,
  /^(?:⚠\s*)?(?:You have reached your|Usage limit reached|Spend limit reached|You(?:'|’)ve reached your usage limit)\b/im,
  /^(?:⚠\s*)?(?:额度已用尽|Quota exceeded|Insufficient quota|Billing hard limit reached)\b/im,
];
const MINUTE = 60_000;
// Modes the engine never switches an agent into.
const BYPASS = ["full-access", "bypassPermissions", "danger-full-access", "allowAll"];
const MAX_RESET_MS = 24 * 60 * MINUTE;
const FILE = "quota-rejections.json";

// A report's one-line summary may quote a provider banner, but it may also quote a test that mentions quota. Only an
// anchored banner (the shape a provider shows) counts, never the broad EXPLICIT_QUOTA phrases anywhere in prose.
export function strictQuotaRejection(target, text, at, now, failures = 0) {
  const value = String(text ?? "").trim();
  if (!value || !ASSISTANT_QUOTA_BANNERS.some((pattern) => pattern.test(value))) return null;
  return quotaRejection(target, value, at, now, failures);
}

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
  const resetsAt = reset ? new Date(reset).toISOString() : null;
  const detail = agy ? agy[0].trim() : `${pool} quota exhausted`;
  return { pool, retryAt, resetsAt, detail, failures: failures + 1 };
}

export function assistantQuotaRejection(target, turn, run, now = Date.now()) {
  if (!turn?.text) return null;
  const key = String(turn.id ?? turn.at ?? "");
  if (run?.delivery?.previousTurn && key === run.delivery.previousTurn) return null;
  if (run?.delivery?.dispatchedAt && turn.at && Date.parse(turn.at) < Date.parse(run.delivery.dispatchedAt)) return null;
  if (run?.suspension?.failedTurn && key && key === run.suspension.failedTurn) return null;
  const stripped = String(turn.text)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*>.*$/gm, "")
    .trim();
  if (!stripped) return null;
  const lastPara = stripped.split(/\n{2,}/).at(-1)?.trim() ?? "";
  const candidate = stripped.length <= 600 ? stripped : (lastPara.length <= 600 ? lastPara : "");
  if (!candidate) return null;
  if (/^(?:diff --git|@@\s|\+\+\+\s|---\s|(?:const|let|var|function|import|export|class)\s|(?:assert|expect|test|it)\()/m.test(candidate)) return null;
  if (!ASSISTANT_QUOTA_BANNERS.some((pattern) => pattern.test(candidate))) return null;
  return quotaRejection(target, candidate, turn.at ?? now, now, run?.quotaRecoveries ?? 0);
}

export function recordQuotaRejection(dir, rejection, now) {
  locked(dir, "quota-rejections.lock", () => {
    const file = path.join(dir, FILE);
    const rejections = readJson(file, {});
    const current = rejections[rejection.pool];
    if (!current || current.retryAt < rejection.retryAt) {
      rejections[rejection.pool] = { retryAt: rejection.retryAt, observedAt: new Date(now).toISOString(), resetsAt: rejection.resetsAt ?? null, detail: rejection.detail ?? null, failures: rejection.failures ?? 1 };
      writeJson(file, rejections);
      appendEvent(dir, { kind: "quota.rejected", pool: rejection.pool, retryAt: new Date(rejection.retryAt).toISOString() }, now);
    }
  });
}

export function clearQuotaRejection(dir, pool, now = Date.now()) {
  if (!pool) return false;
  return locked(dir, "quota-rejections.lock", () => {
    const file = path.join(dir, FILE);
    const rejections = readJson(file, {});
    if (!rejections[pool]) return false;
    delete rejections[pool];
    writeJson(file, rejections);
    appendEvent(dir, { kind: "quota.cleared", pool }, now);
    return true;
  });
}

// The quota recovery probe: one resumed run per provider proves the quota is usable before the rest go. A probe that
// never ends would otherwise hold its provider for ever, so its claim expires and the next run may probe.
export const PROBE_TIMEOUT_MINUTES = 20;

export function expireQuotaProbes(engine, now = engine.now()) {
  const timeout = engine.probeTimeoutMs ?? PROBE_TIMEOUT_MINUTES * 60_000;
  const out = [];
  for (const run of listRuns(engine.dir)) {
    if (!run.quotaProbe || (!isActive(run) && run.state !== "ended")) continue;
    const since = Date.parse(run.times?.started ?? run.delivery?.dispatchedAt ?? run.times?.updated ?? "");
    if (!Number.isFinite(since) || now - since < timeout) continue;
    updateRun(engine.dir, run.run, { quotaProbe: null }, now);
    appendEvent(engine.dir, { kind: "run.quota_probe_expired", run: run.run, pool: run.quotaProbe }, now);
    out.push({ run: run.run, pool: run.quotaProbe });
  }
  return out;
}

export function recoveryProviderStatus(engine, now = engine.now?.() ?? Date.now()) {
  const usageData = readUsage(engine.dir);
  const usage = engine.providerStatus ?? usageProviderStatus(engine.config, usageData, now);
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
    const poolEntry = [...new Set(names)].map((name) => ({ name, entry: rejections[name] })).filter((x) => x.entry?.retryAt > now).sort((a, b) => a.entry.retryAt - b.entry.retryAt)[0] ?? null;
    if (poolEntry?.entry?.retryAt > now) {
      // Fresh means a usage report arrived after the rejection was observed. The report's own write time is
      // `usageData.at`: normalizeUsage writes { v, at, providers }, with `fetchedAt` only inside each provider,
      // so reading a top-level `fetchedAt` is always empty and the early clear never fires.
      const freshUsage = usageData?.at && poolEntry.entry.observedAt && Date.parse(usageData.at) > Date.parse(poolEntry.entry.observedAt);
      const u = freshUsage ? usage(poolEntry.name, { startWork: false }) : null;
      const clearedByUsage = freshUsage && u?.available && u.detail !== "usage unknown" && u.detail !== "guard off";
      if (!clearedByUsage) {
        return { available: false, hard: true, resetsAt: poolEntry.entry.retryAt, detail: `provider rejected quota, retry after ${new Date(poolEntry.entry.retryAt).toISOString()}` };
      }
    }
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
  // A status that omits the persisted session id is unknown, not changed: the conversation may still be the original.
  return !original || !current.sessionKey || current.sessionKey === original;
}

export async function sessionModeMatches(backend, run, agent) {
  if (typeof backend.sessionModeId !== "function") return true;
  const expected = await backend.sessionModeId(run.provider, run.permission?.mode);
  // No resolvable expected mode is unknown, not a mismatch: a provider without a mode mapping (muse before its
  // aliases existed) must not make resume impossible by comparing a live mode against null.
  if (!expected) return true;
  return agent.modeId === expected;
}

// The expected mode id of a run, or null when the provider has none resolvable.
export async function expectedModeId(backend, run) {
  if (typeof backend?.sessionModeId !== "function") return null;
  try {
    return await backend.sessionModeId(run.provider, run.permission?.mode);
  } catch {
    return null;
  }
}

export async function reconcileHistoricalQuotaRuns(engine, snap, now = engine.now()) {
  const out = [];
  // Without a snapshot the still-open check cannot run: reviving a run whose issue or PR has since closed would
  // resume work on closed work, so a failed snapshot means no reconciliation this tick.
  if (!snap) return [];
  const all = listRuns(engine.dir);
  // A run is looked at once, and only while it could still be inside a quota window (a provider reset is at most a day).
  const HISTORY_MS = 24 * 60 * 60_000;
  const endedAt = (r) => Date.parse(r.times?.ended ?? r.times?.updated ?? "");
  const candidates = all.filter((r) => (["no_report", "failed"].includes(r.state) || (["reported", "published"].includes(r.state) && r.result?.status === "failed")) && !r.quotaReconciledAt && (r.quotaChecks ?? 0) < 2 && !r.goneAt && hasHandle(r.backend) &&
    (!Number.isFinite(endedAt(r)) || now - endedAt(r) <= HISTORY_MS));
  for (const r of candidates) {
    const ownedByNewer = all.some((other) => other.run !== r.run && other.role === r.role &&
      (r.ref?.issue ? other.ref?.issue === r.ref.issue : other.ref?.pr === r.ref?.pr) &&
      (ownsTarget(other) || (String(other.times?.admitted || "") > String(r.times?.admitted || ""))));
    if (ownedByNewer) continue;
    // queue.json is { v: 1, jobs: [...] }, not a bare array: read it in that shape, or a queued job written by an
    // earlier candidate in this same loop would crash the next candidate's check.
    const queued = (readJson(path.join(engine.dir, "queue.json"), { jobs: [] }).jobs || []).some((q) => q.job?.role === r.role && (r.ref?.issue ? q.job?.issue === r.ref.issue : q.job?.pr === r.ref?.pr));
    if (queued) continue;
    const open = r.ref?.pr ? snap.prs?.some((p) => p.number === r.ref.pr) : r.ref?.issue ? snap.issues?.some((i) => i.number === r.ref.issue) : true;
    if (!open) continue;
    const backend = engine.backends?.[r.backend?.kind];
    if (!backend) continue;
    let quota = quotaRejection(r.provider, r.delivery?.backendFailure, r.delivery?.idleObservedAt ?? r.times?.ended, now, r.quotaRecoveries) ??
      quotaRejection(r.provider, r.delivery?.backendError, r.delivery?.idleObservedAt ?? r.times?.ended, now, r.quotaRecoveries) ??
      quotaRejection(r.provider, r.result?.failure, r.times?.ended, now, r.quotaRecoveries) ??
      // A published quota-failed report carries the provider banner as its one-line summary, not as a failure field.
      strictQuotaRejection(r.provider, r.result?.summary, r.times?.ended, now, r.quotaRecoveries);
    let turn = null;
    if (!quota && typeof backend.lastTurn === "function") {
      try {
        turn = await backend.lastTurn(r.backend);
        quota = assistantQuotaRejection(r.provider, turn, r, now) ?? quotaRejection(r.provider, turn?.text, turn?.at ?? now, now, r.quotaRecoveries);
      } catch {}
    }
    // The probe is the expensive part (a timeline read, sometimes a status): at most two looks per historical run.
    const checked = () => updateRun(engine.dir, r.run, { quotaChecks: (r.quotaChecks ?? 0) + 1 }, now);
    if (!quota) {
      checked();
      continue;
    }
    // A quota-failed report that already reached reported/published is terminal, so it cannot be suspended: cancel
    // it and requeue the work as a continuation, instead of only fixing its Blocked label.
    if (r.state === "reported" || r.state === "published") {
      transition(engine.dir, r.run, "cancelled", { note: `cancelled: quota-failed report on ${quota.pool} (reconciled); work requeued` }, now);
      requeueStoppedRuns(engine.dir, [stoppedSnapshot(r)], { by: "engine", now });
      dismissRunQuotaDecisions(engine.dir, r.run, "ignored-reconciled-quota", now, [`run:${r.run}:quota:`]);
      appendEvent(engine.dir, { kind: "run.quota_reconciled", run: r.run, pool: quota.pool, requeued: true }, now);
      out.push({ run: r.run, pool: quota.pool });
      continue;
    }
    let agent = null;
    try {
      agent = await backend.status(r.backend);
    } catch {}
    if (!agent || agent.archived || agent.status === "closed") {
      checked();
      continue;
    }
    if (r.providerSessionKey && agent.sessionKey && agent.sessionKey !== r.providerSessionKey) {
      checked();
      continue;
    }
    const atIso = new Date(now).toISOString();
    recordQuotaRejection(engine.dir, quota, now);
    transition(engine.dir, r.run, "suspended", {
      note: `queued: quota on ${quota.pool} (reconciled)`,
      quotaReconciledAt: atIso,
      providerSessionKey: r.providerSessionKey ?? agent.sessionKey ?? null,
      suspension: { ...quota, failedTurn: turn?.id ?? turn?.at ?? null, intent: null, autoResume: true },
    }, now);
    dismissRunQuotaDecisions(engine.dir, r.run, "ignored-reconciled-quota", now, [`run:${r.run}:no_report`, `run:${r.run}:failed`, `run:${r.run}:quota:`]);
    appendEvent(engine.dir, { kind: "run.quota_reconciled", run: r.run, pool: quota.pool }, now);
    out.push({ run: r.run, pool: quota.pool });
  }
  return out;
}

export function queueReasonOf(run) {
  if (run?.state !== "suspended" || !run?.suspension) return null;
  const s = run.suspension;
  return {
    substate: s.substate ?? "queued: quota",
    kind: "quota",
    pool: s.pool,
    provider: run.provider ?? null,
    observedAt: s.observedAt ?? run.times?.updated ?? null,
    retryAt: s.retryAt ? new Date(s.retryAt).toISOString() : null,
    resetsAt: s.resetsAt ?? null,
    failures: s.failures ?? 1,
    detail: s.detail ?? `${s.pool} quota exhausted`,
  };
}

export function suspendRun(engine, run, rejection, turn, { autoResume = true } = {}) {
  const now = engine.now();
  recordQuotaRejection(engine.dir, rejection, now);
  const suspension = { ...rejection, observedAt: new Date(now).toISOString(), failedTurn: turn?.id ?? turn?.at ?? null, intent: null, autoResume };
  const queueReason = queueReasonOf({ state: "suspended", provider: run.provider, times: run.times, suspension });
  const next = transition(engine.dir, run.run, "suspended", {
    note: autoResume ? `queued: quota on ${rejection.pool}` : `provider quota rejected on ${rejection.pool}; waiting for your decision`,
    suspension,
    queueReason,
  }, now);
  appendEvent(engine.dir, { kind: "run.suspended", run: run.run, pool: rejection.pool, autoResume }, now);
  return autoResume ? next : ensureQuotaDecision(engine, next, now);
}

// The settled action vocabulary for suspended-run decisions (issue #272): Resume, Update & resume, Handoff,
// Start fresh, Cancel and requeue/stop, and the overseer-diagnosis fallback on every case. No bare "Cancel",
// no Hold button: doing nothing is the parked state, and exactly one decision per run and cause stays open.
export const SUSPENDED_OPTIONS = [
  { id: "resume-original", label: "Resume" },
  { id: "update-resume", label: "Update & resume" },
  { id: "handoff", label: "Handoff" },
  { id: "overseer-diagnose", label: "Ask overseer to diagnose" },
];
export const UNRECOVERABLE_OPTIONS = [
  { id: "handoff", label: "Handoff" },
  { id: "start-fresh", label: "Start fresh" },
  { id: "cancel-requeue", label: "Cancel and requeue" },
  { id: "cancel-stop", label: "Cancel and stop" },
  { id: "overseer-diagnose", label: "Ask overseer to diagnose" },
];

export function ensureQuotaDecision(engine, run, now = engine.now()) {
  if (run.state !== "suspended" || !run.suspension || run.suspension.decisionId) return run;
  const hold = run.suspension;
  const choice = hold.choiceAttempts ?? 0;
  const unrecoverable = Boolean(hold.resumeUnavailable);
  const { decision } = requestDecision(engine.dir, {
    key: `run:${run.run}:quota:${hold.failures}:choice:${choice}`,
    ...(unrecoverable ? { kind: "agent-create", maintainerOnly: true, priorAgentId: run.backend?.agentId ?? null, reasonCode: "unrecoverable-session" } : {}),
    question: `${run.role} for ${run.ref?.pr ? `PR #${run.ref.pr}` : `#${run.ref?.issue ?? run.run}`} was rejected because ${hold.pool} quota is exhausted.${hold.resumeUnavailable ? ` ${hold.resumeUnavailable}` : ""} Original model: ${run.provider ?? "?"}/${run.model ?? "?"}. Choose how to continue.`,
    context: { originalProvider: run.provider ?? null, originalModel: run.model ?? null, originalMode: run.permission?.mode ?? null },
    options: unrecoverable
      ? UNRECOVERABLE_OPTIONS
      : [{ id: "resume", label: "Resume" }, { id: "handoff", label: "Handoff" }, { id: "cancel-requeue", label: "Cancel and requeue" }, { id: "overseer-diagnose", label: "Ask overseer to diagnose" }],
    notifyOverseer: false,
    ref: run.ref, run: run.run,
  }, now);
  return updateRun(engine.dir, run.run, { suspension: { ...hold, decisionId: decision.id } }, now);
}

function requestQuotaChoiceAgain(engine, run, reason, now) {
  const hold = run.suspension;
  // One open decision per run and cause: a re-ask supersedes every earlier open decision for this run.
  dismissRunQuotaDecisions(engine.dir, run.run, "superseded by a newer decision", now, [`run:${run.run}:quota:`, `run:${run.run}:profile-mismatch`]);
  const next = updateRun(engine.dir, run.run, {
    note: `cannot resume the original agent: ${reason}`,
    suspension: { ...hold, manualRequested: false, decisionId: null, choiceAttempts: (hold.choiceAttempts ?? 0) + 1, resumeUnavailable: reason },
  }, now);
  return ensureQuotaDecision(engine, next, now);
}

// A quota-suspended implementer turn whose session cannot resume goes back to the issue's inbox: the next turn takes the
// recovery order (a replacement on the same model), with no decision (section 5).
function handBack(engine, run, reason, now) {
  transition(engine.dir, run.run, "cancelled", { note: `quota resume: ${reason} The turn goes back to the issue's implementer inbox.`, routed: { at: new Date(now).toISOString(), next: "retry", by: "engine" } }, now);
  dismissRunQuotaDecisions(engine.dir, run.run, reason, now);
  requeueTurn(engine.dir, run, reason, now);
  return { run: run.run, to: "cancelled", requeued: true };
}

// Resume with the same backend handle. A persisted id lets the backend deduplicate a resend after a lost response.
// An implementer waits in place on its pinned model (never a profile-mismatch question); its permission mode is switched
// when the policy changed; a session that is gone hands the turn back to its inbox (handBack).
export async function resumeSuspended(engine, snap, resumeCreate) {
  if (engine.dryRun) return [];
  const out = [];
  const now = engine.now();
  for (const run of listRuns(engine.dir, { state: "suspended" })) {
    let hold = run.suspension;
    if (!hold || run.goneAt) continue;
    const impl = run.role === "implementer" && Boolean(run.ref?.issue);
    const giveUp = (reason) => (impl ? out.push(handBack(engine, run, reason, now)) : requestQuotaChoiceAgain(engine, run, reason, now));
    if (hold.autoResume === false && !hold.manualRequested) {
      ensureQuotaDecision(engine, run, now);
      continue;
    }
    // A "hold" answer parks the run behind its decisionId, but the profile may have been fixed since: re-check
    // the profile before skipping, so a run held for a temporary profile change resumes once it matches again.
    if (hold.profileMismatch && roleProviders(engine.config, run.role).includes(run.provider)) {
      hold = updateRun(engine.dir, run.run, { suspension: { ...hold, profileMismatch: false, decisionId: null } }, now).suspension;
      // The "hold" answer also recorded a runtime hold for the issue, which admission refuses: lift it now that
      // the profile matches again, or the run would stay parked behind the hold with no path out.
      engine.store?.removeRuntime?.((e) => e.kind === "hold" && e.reason === "profile mismatch hold" && (e.issue === run.ref?.issue || e.pr === run.ref?.pr), { by: "engine", reason: "profile fixed" });
    }
    if (hold.decisionId && !hold.manualRequested) continue;
    try {
      const providerStatus = recoveryProviderStatus(engine, now);
      if (!providerStatus(hold.pool, { startWork: false, resumeRun: run.run }).available && !hold.manualRequested) continue;
      const backend = engine.backends?.[run.backend?.kind];
      if (!backend) {
        giveUp("The original backend is unavailable.");
        continue;
      }
      const job = { ...run.ref, role: run.role, phase: run.phase, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run, ...(impl ? { pinned: true } : {}) };
      const ctx = gatherAdmitContext(engine.config, engine.dir, {
        store: engine.store, job, now,
        issue: snap?.issues.find((i) => i.number === job.issue),
        openIssues: snap ? new Set(snap.issues.map((i) => i.number)) : undefined,
        providerStatus: (target, opts) => (hold.autoResume !== false || hold.manualRequested) && parseTarget(target).provider === parseTarget(run.provider).provider
          ? { available: true }
          : providerStatus(target, { ...opts, startWork: false, resumeRun: run.run }),
      });
      const allowedByProfile = roleProviders(engine.config, run.role).includes(run.provider);
      const decision = admit({ ...job, ...(hold.resumeOriginal ? { force: true } : {}) }, ctx);
      const policyMismatch = !impl && (!allowedByProfile || (run.sessionPolicy && decision.ok && sessionPolicy(engine.config, decision, run.role) !== run.sessionPolicy));
      if (policyMismatch && !hold.resumeOriginal) {
        if (!hold.profileMismatch) {
          const { decision: pmDecision } = requestDecision(engine.dir, {
            key: `run:${run.run}:profile-mismatch`,
            kind: "agent-create",
            maintainerOnly: true,
            notifyOverseer: false,
            priorAgentId: run.backend?.agentId ?? null,
            reasonCode: "profile-mismatch",
            question: `${run.role} for ${run.ref?.pr ? `PR #${run.ref.pr}` : `#${run.ref?.issue ?? run.run}`} is suspended on ${run.provider}, which no longer matches the active profile. Original model: ${run.provider ?? "?"}/${run.model ?? "?"}; current profile: ${decision.ok ? `${decision.provider ?? "?"}/${decision.paseo?.model ?? decision.model ?? "?"}` : "not admitted"}. Choose how to continue.`,
            context: { originalProvider: run.provider ?? null, originalModel: run.model ?? null, originalMode: run.permission?.mode ?? null, ...(decision.ok ? { currentProvider: decision.provider ?? null, currentModel: decision.paseo?.model ?? decision.model ?? null, currentMode: decision.permission?.mode ?? null } : {}) },
            options: SUSPENDED_OPTIONS,
            ref: run.ref, run: run.run,
          }, now);
          updateRun(engine.dir, run.run, {
            note: "paused: profile-mismatch",
            suspension: { ...hold, substate: "paused: profile-mismatch", profileMismatch: true, decisionId: pmDecision.id },
            queueReason: { ...queueReasonOf(run), substate: "paused: profile-mismatch" },
          }, now);
        }
        continue;
      }
      if (hold.resumeOriginal) {
        const compiled = compile(engine.config, run.role, parseTarget(run.provider).provider, {});
        const problems = (compiled.problems ?? []).filter((p) => !/no compiler for provider/.test(p));
        if (problems.length) {
          // A compile problem is not a silent stall. An implementer's turn goes back to its inbox and the issue stalls
          // (a recorded fact; no new agent would compile either); another role gets a new maintainer decision with the
          // problem as the reason, so the run the maintainer approved to resume is not parked for ever.
          if (impl) {
            out.push(handBack(engine, run, `The role policy no longer compiles: ${problems.join("; ")}`, now));
            stallBinding(engine.dir, run.ref.issue, `the implementer role policy no longer compiles: ${problems.join("; ")}`, now);
            continue;
          }
          requestQuotaChoiceAgain(engine, run, `The role policy no longer compiles: ${problems.join("; ")}`, now);
          out.push({ run: run.run, to: "suspended" });
          continue;
        }
      } else if (!decision.ok) {
        continue;
      }
      if (!hasHandle(run.backend)) {
        if (resumeCreate && run.startIntent && engine.launcher?.backend === backend.kind && run.suspension?.autoResume !== false && !run.creationApproval?.required) {
          const starting = transition(engine.dir, run.run, "starting", { quotaRecoveries: hold.failures, quotaProbe: hold.pool }, now);
          const created = await resumeCreate(starting, backend);
          out.push({ run: run.run, to: created.state });
        } else if (impl) out.push(handBack(engine, run, "This run has no recoverable agent session.", now));
        else requestQuotaChoiceAgain(engine, run, "This run has no recoverable agent session.", now);
        continue;
      }
      const agent = await backend.status(run.backend);
      if (!agent || agent.archived || agent.status === "closed") {
        if (impl) out.push(handBack(engine, run, "The original agent is no longer available.", now));
        else {
          requestQuotaChoiceAgain(engine, run, "The original agent is no longer available.", now);
          out.push({ run: run.run, to: "suspended" });
        }
        continue;
      }
      if (!await sessionModeMatches(backend, run, agent)) {
        // An implementer's mode follows its role policy automatically; for other roles, "Update & resume" is the
        // maintainer's approval to align it. Only a non-bypass expected mode is ever set.
        if (!(impl || hold.updateResume) || !await alignMode(engine, backend, run)) {
          if (impl) {
            out.push(handBack(engine, run, "The original agent's permission mode could not be switched.", now));
            continue;
          }
          requestQuotaChoiceAgain(engine, run, "The original agent's permission mode changed and cannot be safely resumed.", now);
          out.push({ run: run.run, to: "suspended" });
          continue;
        }
      }
      const continuation = run.session?.job && engine.launcher ? run.session : null;
      const intent = hold.intent ?? { id: continuation?.messageId ?? messageId(run.run, `quota:${hold.failures}`), at: new Date(now).toISOString() };
      if (run.role === "verifier" || run.role === "lander") {
        // A failed snapshot is a one-tick GitHub hiccup, not a moved PR: skip this run and retry on the next tick
        // instead of parking it behind a maintainer decision that stays open until answered.
        if (!snap) continue;
        const pr = snap.prs.find((item) => item.number === run.ref?.pr);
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
          if (agent.status === "error" || agent.archived || agent.status === "closed" || run.providerSessionKey && agent.sessionKey && agent.sessionKey !== run.providerSessionKey) {
            giveUp("The original agent cannot accept a resume message.");
          }
          continue;
        }
        updateRun(engine.dir, run.run, { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, suspension: { ...hold, intent } }, now);
      } else if (run.providerSessionKey && agent.sessionKey && agent.sessionKey !== run.providerSessionKey) {
        giveUp("The provider conversation changed and cannot be safely resumed.");
        if (!impl) out.push({ run: run.run, to: "suspended" });
        continue;
      }
      try {
        const message = continuation
          ? `Continue in this issue's existing workspace. This is a new APM run. Check Git and GitHub before repeating completed actions.\n\n${(await engine.launcher.build(continuation.job, decision, run)).prompt}`
          : `Resume APM run ${run.run} after a temporary provider quota error. Continue the original task in this workspace from the current state. Check Git and GitHub for completed side effects before repeating any actions. Finish with the original apm-report for this run.`;
        await deliverMessage(backend, run.backend, message, intent.id, Boolean(hold.intent || continuation));
      } catch (error) {
        const rejection = quotaRejection(run.provider, error, now, now, hold.failures);
        if (!rejection) {
          // The send threw, but the message may still have been delivered (a lost response): only clear the intent
          // when the backend confirms it was not delivered, so a phantom probe stops starving siblings on the pool
          // while a delivered probe keeps its retry path (skip readyToSend, dedupe by message id).
          let delivered = false;
          try {
            delivered = (await backend.hasMessage?.(run.backend, intent.id)) ?? false;
          } catch {}
          if (!delivered) {
            updateRun(engine.dir, run.run, { note: `resume send failed: ${error.message}`, suspension: { ...hold, intent: null } }, now);
          }
          throw error;
        }
        suspendRun(engine, run, rejection, { id: hold.failedTurn }, { autoResume: hold.autoResume !== false });
        out.push({ run: run.run, to: "suspended" });
        continue;
      }
      transition(engine.dir, run.run, "running", {
        note: null, suspension: null, queueReason: null, quotaRecoveries: hold.failures, quotaProbe: hold.pool,
        delivery: { ...(run.delivery ?? {}), previousTurn: hold.failedTurn, dispatchedAt: intent.at, idleObservedAt: null },
        times: { started: new Date(now).toISOString(), ended: null },
      }, now);
      appendEvent(engine.dir, { kind: "run.resumed", run: run.run, pool: hold.pool, messageId: intent.id }, now);
      out.push({ run: run.run, to: "running" });
    } catch (e) {
      // One run's backend error must not stall every later suspended run this tick. The intent is left alone
      // here: it is only cleared by the send path, which knows whether the probe was delivered.
      appendEvent(engine.dir, { kind: "resume.error", run: run.run, error: e.message }, now);
      continue;
    }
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

// The bound implementer session of binding `b` when it can take the next turn: its agent still exists (not archived or
// closed), its provider conversation is the one bound, it runs on the pinned provider and model (a maintainer re-pin
// changes them), and (Paseo) its workspace still has the issue's branch. The permission mode is checked by the caller
// (launchTurn); busyness and quota wait when the turn is sent (dispatchContinuation). Null otherwise: the recovery order
// goes on with a replacement. Throws when the backend cannot tell (status failed: a daemon disconnect or a timeout):
// the session's fate is unknown, so the caller waits instead of replacing a session that may be alive.
export async function liveSession(engine, b, backend) {
  const agent = await backend.status(b.agent);
  if (!agent || agent.archived || agent.status === "closed") return null;
  if (b.agent.sessionKey && agent.sessionKey && agent.sessionKey !== b.agent.sessionKey) return null;
  if (b.agent.provider && (b.agent.provider !== b.provider || (b.agent.model ?? null) !== (b.model ?? null))) return null;
  // A Paseo workspace can be switched in its UI. Confirm it still has the issue's branch before sending.
  if (backend.kind === "paseo" && b.worktree) {
    try {
      const branch = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: b.worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (branch !== `${engine.config.branchPrefix}${b.issue}`) return null;
    } catch {
      return null;
    }
  }
  return agent;
}

// Switches a live agent to the run's permission mode (the role policy changed since the agent started). Never to a
// bypass mode. Returns the agent's view once it matches, else null.
export async function alignMode(engine, backend, run) {
  const expected = await expectedModeId(backend, run);
  if (!expected || BYPASS.includes(expected) || typeof backend.setMode !== "function") return null;
  const view = await Promise.resolve(backend.setMode(run.backend, expected)).catch(() => null);
  if (!view || !await sessionModeMatches(backend, run, view)) return null;
  appendEvent(engine.dir, { kind: "run.mode", run: run.run, agentId: run.backend?.agentId ?? null, mode: expected }, engine.now());
  return view;
}
// Sends a turn to the bound implementer session: waits while the agent is busy or its provider out of quota, switches
// its permission mode when the role policy changed, then delivers the turn's prompt (once, by message id).
export async function dispatchContinuation(engine, run, backend) {
  const now = engine.now();
  const session = run.session;
  const agent = await backend.status(run.backend);
  if (!agent || agent.archived || agent.status === "closed") {
    return transition(engine.dir, run.run, "lost", { note: "continuation: original agent no longer exists" }, now);
  }
  if (!await sessionModeMatches(backend, run, agent) && !await alignMode(engine, backend, run)) {
    return transition(engine.dir, run.run, "lost", { note: "continuation: the agent's permission mode could not be switched" }, now);
  }
  const available = recoveryProviderStatus(engine, now);
  if (!available(run.provider, { startWork: false }).available) return run;
  const ctx = gatherAdmitContext(engine.config, engine.dir, {
    store: engine.store, job: session.job, now,
    providerStatus: available,
  });
  if (isActive(run)) ctx.active[run.role]--;
  const decision = admit({ ...session.job, provider: run.provider, model: run.model, effort: run.thinking, continuation: true, resumeRun: run.run, pinned: true }, ctx);
  if (!decision.ok) return run;
  const retry = Boolean(session.dispatchedAt);
  if (!retry) {
    if (!await readyToSend(backend, run.backend, agent, run.providerSessionKey)) return run;
    const last = await backend.lastTurn(run.backend);
    Object.assign(session, { previousTurn: last?.id ?? last?.at ?? null, dispatchedAt: new Date(now).toISOString() });
    run = updateRun(engine.dir, run.run, { providerSessionKey: run.providerSessionKey ?? agent.sessionKey ?? null, session }, now);
  } else if (run.providerSessionKey && agent.sessionKey && agent.sessionKey !== run.providerSessionKey) {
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
