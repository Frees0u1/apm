// The overseer as a decision agent (03 section 3.5). The engine runs the loop; the overseer only answers decision
// requests and talks with the maintainer, so a small model is enough.
//
// The engine keeps one overseer Paseo agent per repository from engine start, in the fixed `overseer` workspace:
//   1. the claiming session's own agent (overseer.json paseoAgentId, while the claim is fresh), else
//   2. the agent the engine created earlier (overseer.json agent), else
//   3. any live agent labelled apm.repo=<repo>, apm.role=overseer, else
//   4. a new one, on the active profile's overseer provider and model (`overseer.provider`, `overseer.model`,
//      `overseer.effort`), whose first prompt is the brief (or an idle notice when no decision is open).
// A brief is short and self-contained: the rules in force (`apm-flow rules add`) and each open decision with its options
// and the `apm-flow decide` line to answer it. It is sent while the agent is idle (a busy agent gets it on a later
// tick), and each open decision is sent once to each agent: one briefed to an agent that is gone goes to its
// replacement. The answer is applied by the engine's route step (tick.mjs).
import os from "node:os";
import { decide, patternFor } from "../broker.mjs";
import { isMaintainer } from "../protocol.mjs";
import { activeOverseer, editOverseer, readOverseer } from "../overseer.mjs";
import { modeFor, rolePolicy } from "../policy.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { runtimeGates } from "./admit.mjs";
import { answeredDecisions, describeDecision, markApplied, markBriefed, openDecisions, requestDecision } from "./decisions.mjs";
import { confineWorktree } from "./confine.mjs";
import { toPaseo } from "./models.mjs";
import { kitReadPaths } from "../skills.mjs";
import { profileProviders } from "./quota.mjs";
import { assistantQuotaRejection, deliverMessage, messageId, quotaRejection, readyToSend, recordQuotaRejection, recoveryProviderStatus } from "./recovery.mjs";
import { ACTIVE_STATES, listRuns } from "./runs.mjs";
import { enqueue } from "./signals.mjs";
import { appendEvent } from "./store.mjs";

export const OVERSEER_WORKSPACE = "overseer";
export const overseerLabels = (repo) => ({ "apm.repo": repo, "apm.role": "overseer" });
const usable = (a) => a && !a.archived && a.status !== "closed";
const busy = (a) => a.activeTurn || ["running", "initializing"].includes(a.status) || a.pendingPermissions > 0;

// Ordered provider candidates for the overseer: configured overseer.provider, then planner providers, then any other
// provider in the active profile.
export function overseerCandidates(config) {
  return [...new Set([config.overseer?.provider, ...roleProviders(config, "planner"), ...profileProviders(config)].filter(Boolean))];
}

// Provider availability for the overseer: skips provider-specific pauses (including engine quota pauses) and providers
// over their quota pause threshold. A dispatch-wide pause never blocks the overseer.
export function overseerAvailability(engine, now = engine.now()) {
  const ctx = runtimeGates(engine.store);
  const statusOf = recoveryProviderStatus(engine, now);
  const pauseOf = (t) => ctx.paused?.providers?.[t] ?? ctx.paused?.providers?.[parseTarget(t).provider] ?? null;
  return (target) => !pauseOf(target) && statusOf(target).available;
}

// The provider, model and thinking the overseer agent runs with: the first available candidate (when `available` is
// passed), else `overseer.*` / planner's first provider. When falling back to a different provider, the original
// provider's model and effort are dropped so Paseo uses the fallback provider's default.
export function overseerChoice(config, { available } = {}) {
  const primary = config.overseer?.provider || roleProviders(config, "planner")[0];
  const provider = (available ? overseerCandidates(config).find((t) => available(t)) : null) || primary;
  const switched = provider !== primary;
  const model = switched ? "" : (config.overseer?.model || "");
  const effort = switched ? "" : (config.overseer?.effort || "");
  const caps = rolePolicy(config, "overseer").caps;
  return { provider, model, effort, switched, paseo: toPaseo(provider, model, effort), mode: modeFor(parseTarget(provider).provider, caps) };
}

// The maintainer's standing rules (runtime `rule` entries). An unreadable runtime layer gives none here; admission
// already refuses everything until it is fixed.
export function activeRules(store) {
  try {
    return store ? store.runtime({ kind: "rule" }) : [];
  } catch {
    return [];
  }
}

const ruleLine = (r) => `- ${r.id}: ${r.text}${r.scope ? ` (scope: ${r.scope})` : ""}${r.until ? ` (until ${r.until})` : ""}`;

function activePause(store) {
  try {
    return store ? store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null : null;
  } catch {
    return null;
  }
}

export function pauseNotice(pause, liveRuns = 0) {
  if (!pause) return null;
  const why = pause.reason ? `: ${pause.reason}` : "";
  if (pause.hard) return `Engine state: off (hard off since ${pause.at} by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  if (pause.noNew) return `Engine state: no new work (finishing in-flight${liveRuns > 0 ? `, ${liveRuns} ${liveRuns === 1 ? "run" : "runs"} active` : ""}, by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  if (liveRuns > 0) return `Engine state: draining (${liveRuns} ${liveRuns === 1 ? "run" : "runs"} left, by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
  return `Engine state: off (since ${pause.at} by ${pause.by}${why}). Never resume the engine yourself; only the maintainer resumes.`;
}

// The brief: engine off/draining notice (if any), rules in force, then each decision on its own paragraph.
export function overseerBrief({ repo, rules = [], decisions = [], pause = null, liveRuns = 0 }) {
  const notice = pauseNotice(pause, liveRuns);
  return [
    `APM decisions for ${repo}.`,
    ...(notice ? [notice] : []),
    rules.length ? `Rules in force:\n${rules.map(ruleLine).join("\n")}` : "No standing rules.",
    ...decisions.map(describeDecision),
    "Answer each with its apm-flow decide line in the repository's checkout; the engine applies it. When the rules and the facts do not settle one, ask the maintainer and answer with what they say.",
  ].join("\n\n");
}

// The first prompt of a new overseer agent: its role, then either the open decisions brief or an idle notice.
export function overseerPrompt({ repo, root, rules = [], decisions = [], pause = null, liveRuns = 0 }) {
  const notice = pauseNotice(pause, liveRuns);
  const body = decisions.length
    ? overseerBrief({ repo, rules, decisions, pause, liveRuns })
    : [
        ...(notice ? [notice] : []),
        rules.length ? `Rules in force:\n${rules.map(ruleLine).join("\n")}` : "No standing rules.",
        "No open decision requests right now. Idle until the engine sends one or the maintainer talks with you.",
      ].join("\n\n");
  return [
    `You are the APM overseer for ${repo}, working in ${root}. Use the apm-overseer skill.`,
    "The APM engine runs the delivery loop: it starts every worker, collects and publishes their reports, routes them and fills capacity. You start no worker and post no report. You answer the engine's decision requests with `apm-flow decide`, talk with the maintainer, and record their standing instructions with `apm-flow rules add`. Run each command as its own shell call.",
    body,
  ].join("\n\n");
}

// The agent to brief: { handle, view, isClaim } or null.
export async function findOverseer(engine, backend, now) {
  const lock = readOverseer(engine.dir);
  const claim = activeOverseer(engine.dir, now);
  const handles = [
    claim?.paseoAgentId ? { handle: { kind: backend.kind, agentId: claim.paseoAgentId }, isClaim: true } : null,
    lock?.agent?.kind === backend.kind ? { handle: lock.agent, isClaim: false } : null,
  ].filter(Boolean);
  const listed = [];
  for (const { handle: h, isClaim } of handles) {
    try {
      const view = await backend.status(h);
      if (usable(view)) return { handle: view.handle ?? h, view, isClaim };
    } catch (error) {
      // Listing can recover a failed point lookup. A missing item in that list does not prove a failed lookup meant deletion.
      if (!listed.length && !isClaim) listed.push(...await backend.list({ labels: overseerLabels(engine.repo) }));
      const exact = listed.find((view) => view.handle?.agentId === h.agentId);
      if (usable(exact)) return { handle: exact.handle, view: exact, isClaim };
      if (!exact) throw error;
    }
  }
  const fallback = (listed.length ? listed : await backend.list({ labels: overseerLabels(engine.repo) })).find(usable);
  return fallback ? { handle: fallback.handle, view: fallback, isClaim: false } : null;
}

// An overseer agent the engine runs (labelled apm.role=overseer) has no run record, so reconcile never brokers its
// permission requests. They are brokered here under the overseer policy (`read`, `gh-read`, `gh-write`, `state`), so a
// headless overseer can run `apm-flow decide` and `apm-flow rules add` without the maintainer approving each one; what
// the broker leaves pending queues a `permission` signal. A maintainer's own claiming session is never brokered: it is
// their chat. The decisions are kept in overseer.json (`permissions`: { agentId, seen }) so a request is decided once.
// Returns how many requests are still pending.
export async function brokerOverseer(engine, found, backend) {
  const requests = (found.view.requests || []).filter((q) => q?.id);
  if (found.view.labels?.["apm.role"] !== "overseer" || !requests.length) return found.view.pendingPermissions ?? 0;
  const now = engine.now();
  const agentId = found.handle.agentId;
  const lock = readOverseer(engine.dir);
  const seen = lock?.permissions?.agentId === agentId ? { ...lock.permissions.seen } : {};
  const provider = engine.config.overseer?.provider || overseerChoice(engine.config).provider;
  const grants = engine.store ? engine.store.grants() : [];
  const asks = {};
  let left = 0;
  for (const q of requests) {
    // A request left pending is decided again on every pass: a grant added since, or a newer rule, may settle it.
    if (seen[q.id] && seen[q.id] !== "pending") continue;
    const again = seen[q.id] === "pending";
    const d = decide({ run: { role: "overseer", provider }, policy: rolePolicy(engine.config, "overseer"), grants, request: q, ctx: { commands: engine.config.commands, rules: engine.config.permissions?.rules?.overseer, state: engine.dir, repo: engine.config.root, worktree: null, home: os.homedir(), kit: provider ? kitReadPaths(engine.config, provider) : [] } });
    if (!again || d.response) appendEvent(engine.dir, { kind: "permission", run: null, role: "overseer", provider, agentId, request: q.id, decision: d.decision, rule: d.rule, subject: d.subject, ...(again ? { again: true } : {}) }, now);
    if (again && !d.response) {
      left++;
      continue;
    }
    if (d.response) {
      try {
        await backend.respondToPermission(found.handle, q.id, d.response);
        seen[q.id] = d.decision;
      } catch {
        left++; // tried again next tick
      }
    } else {
      seen[q.id] = "pending";
      left++;
      asks[q.id] = { subject: d.subject, rule: d.rule, pattern: patternFor(q), at: new Date(now).toISOString() };
      enqueue(engine.dir, { key: `permission:overseer:${String(q.id).replace(/[^\w#@.:+-]/g, "_")}`.slice(0, 200), kind: "permission", text: `the overseer asks to run \`${d.subject}\` (${d.rule}); approve once or always`, ref: null }, now);
    }
  }
  editOverseer(engine.dir, (cur) => ({ ...(cur || {}), permissions: { agentId, seen, asks: { ...(lock?.permissions?.agentId === agentId ? lock.permissions.asks : {}), ...asks } } }), now);
  return left;
}

// The maintainer's answer to a request the overseer left pending (`engine permission overseer <request> deny|once|always`,
// or the board): the response goes to the overseer's agent, the request is marked settled in overseer.json, and
// "always" writes a grant for the overseer role.
export async function answerOverseerPermission(engine, requestId, answer, { by, backend }) {
  if (!["deny", "once", "always"].includes(answer)) throw new Error("answer is one of deny, once, always");
  const lock = readOverseer(engine.dir);
  const perms = lock?.permissions;
  if (perms?.seen?.[requestId] !== "pending") throw Object.assign(new Error(`the overseer has no pending request ${requestId}`), { code: "NOT_PENDING" });
  const ask = perms.asks?.[requestId] ?? null;
  const response = answer === "deny" ? { behavior: "deny", message: `The maintainer (${by}) denied this. Say so instead of working around it.` } : { behavior: "allow" };
  await backend.respondToPermission({ kind: backend.kind, agentId: perms.agentId }, requestId, response);
  const grant = answer === "always" && engine.store ? engine.store.addGrant({ role: "overseer", pattern: ask?.pattern || requestId, by, reason: "always allowed from the overseer's request" }) : null;
  editOverseer(engine.dir, (cur) => {
    const { [requestId]: _gone, ...asks } = cur.permissions?.asks || {};
    return { ...cur, permissions: { ...cur.permissions, seen: { ...cur.permissions.seen, [requestId]: answer === "deny" ? "deny" : "approve" }, asks } };
  }, engine.now());
  appendEvent(engine.dir, { kind: "permission.answer", run: null, role: "overseer", request: requestId, answer, by, subject: ask?.subject ?? null, ...(grant ? { grant: grant.id } : {}) }, engine.now());
  return { request: requestId, answer, grant };
}

// Deliver open decisions to the existing overseer. A provider wait keeps the same owner and pending decisions.

// A stored overseer-creation approval is only good for the agent it was approved for, and only for a day: an old
// approval must never authorise a different overseer months later.
export const OVERSEER_APPROVAL_TTL_MS = 24 * 60 * 60_000;
export function validCreateApproval(lock, now = Date.now()) {
  const a = lock?.createApproved;
  if (!a) return false;
  if ((a.priorAgentId ?? null) !== (lock?.agent?.agentId ?? null)) return false;
  const at = Date.parse(a.at ?? "");
  return Number.isFinite(at) && now - at <= OVERSEER_APPROVAL_TTL_MS;
}

export async function briefOverseer(engine) {
  const backend = engine.backends?.[engine.launcher?.backend];
  if (!backend) return null;
  const now = engine.now();
  let lock = readOverseer(engine.dir);
  // editOverseer() returns { ok: false, busy: true } when another writer holds the lock: the write did not happen,
  // so the caller returns early and retries next tick instead of assuming the state was stored.
  const stored = (fn) => editOverseer(engine.dir, fn, now)?.ok !== false;
  for (const decision of answeredDecisions(engine.dir).filter((item) => item.key === "overseer:create" && !item.run)) {
    const maintainers = engine.config?.maintainers ?? [];
    const authorized = decision.answer?.fromAgent !== true &&
      (maintainers.length ? isMaintainer(decision.answer?.by, maintainers) : Boolean(decision.answer?.by && !/^overseer(?::|$)/i.test(decision.answer.by)));
    if (!authorized) {
      markApplied(engine.dir, decision.id, "rejected-unauthorized", now);
      continue;
    }
    if (decision.answer.option === "approve-create-overseer") {
      if (!stored((cur) => ({ ...(cur || {}), state: null, createApproved: { decisionId: decision.id, by: decision.answer.by, at: decision.answer.at, priorAgentId: decision.priorAgentId ?? null } }))) return { waiting: null };
      markApplied(engine.dir, decision.id, "approve-create-overseer", now);
    } else {
      if (!stored((cur) => ({ ...(cur || {}), createApproved: null }))) return { waiting: null };
      markApplied(engine.dir, decision.id, "cancel", now);
    }
    lock = readOverseer(engine.dir);
  }
  for (const decision of answeredDecisions(engine.dir).filter((item) => item.key?.startsWith("overseer:quota:") && !item.run)) {
    if (decision.answer.option === "resume") {
      if (!stored((cur) => ({ ...cur, quota: cur.quota ? { ...cur.quota, manualRequested: true } : null }))) return { waiting: null };
      markApplied(engine.dir, decision.id, "resume-overseer", now);
    } else if (decision.answer.option === "restart") {
      if (lock?.agent?.agentId) {
        try {
          await backend.archive({ kind: lock.agent.kind, agentId: lock.agent.agentId });
        } catch {
          continue;
        }
      }
      if (!stored((cur) => ({ ...cur, agent: null, briefIntent: null, quota: null }))) return { waiting: null };
      markApplied(engine.dir, decision.id, "restart-overseer", now);
    } else markApplied(engine.dir, decision.id, "ignored", now);
    lock = readOverseer(engine.dir);
  }
  const open = openDecisions(engine.dir).filter((decision) => decision.notifyOverseer !== false);
  const found = await findOverseer(engine, backend, now);
  if (found) found.view = { ...found.view, pendingPermissions: await brokerOverseer(engine, found, backend) };
  if (found && !found.isClaim) {
    const agentState = busy(found.view) ? "busy" : "idle";
    if (lock?.agent?.agentId !== found.handle.agentId || lock?.agent?.state !== agentState) {
      if (!stored((cur) => ({
        ...(cur || {}),
        agent: {
          ...(cur?.agent?.agentId === found.handle.agentId ? cur.agent : {}),
          kind: backend.kind,
          agentId: found.handle.agentId,
          provider: cur?.agent?.agentId === found.handle.agentId ? (cur.agent.provider ?? null) : null,
          at: cur?.agent?.agentId === found.handle.agentId ? (cur.agent.at ?? new Date(now).toISOString()) : new Date(now).toISOString(),
          state: agentState,
        },
      }))) return { waiting: found.handle.agentId };
      lock = readOverseer(engine.dir);
    }
  }
  const currentProvider = found && !found.isClaim && lock?.agent?.agentId === found.handle.agentId ? lock.agent.provider ?? null : null;
  const priorQuota = lock?.quota?.agentId === found?.handle.agentId ? lock?.quota : null;
  let quota = priorQuota;
  if (currentProvider && !busy(found.view)) {
    const turn = await backend.lastTurn(found.handle);
    const turnKey = turn?.id ?? turn?.at ?? found.view.lastFailure?.turnId ?? found.view.updatedAt ?? null;
    const rejected = turnKey && turnKey !== priorQuota?.turn && (
      quotaRejection(currentProvider, found.view.lastFailure, found.view.updatedAt, now, priorQuota?.failures) ??
      quotaRejection(currentProvider, found.view.lastError, found.view.updatedAt, now, priorQuota?.failures) ??
      assistantQuotaRejection(currentProvider, turn, { suspension: { failedTurn: priorQuota?.turn }, quotaRecoveries: priorQuota?.failures ?? 0 }, now)
    );
    if (rejected) {
      recordQuotaRejection(engine.dir, rejected, now);
      quota = { ...rejected, turn: turnKey, agentId: found.handle.agentId, observedAt: new Date(now).toISOString(), manualRequested: false };
      if (!stored((cur) => ({ ...cur, quota }))) return { waiting: found.handle.agentId };
      requestDecision(engine.dir, {
        key: `overseer:quota:${rejected.failures}`, question: `The overseer agent was rejected by ${rejected.pool} quota. Choose how to continue.`,
        options: [{ id: "resume", label: "Resume this agent" }, { id: "restart", label: "Restart the overseer" }],
        notifyOverseer: false,
      }, now);
    }
  }
  const available = overseerAvailability(engine, now);
  const choice = overseerChoice(engine.config, { available });
  const intent = found && lock?.briefIntent?.agentId === found.handle.agentId ? lock.briefIntent : null;
  const pending = !found ? open : open.filter((d) => intent
    ? intent.ids.includes(d.id)
    : d.briefed?.agentId !== found.handle.agentId || (quota && d.briefed.at <= quota.observedAt));
  if (found && !pending.length) {
    if (intent && !stored((cur) => ({ ...cur, briefIntent: null }))) return { waiting: found.handle.agentId };
    return null;
  }
  if (found && ((!intent && busy(found.view)) || (currentProvider && !available(currentProvider) && !quota?.manualRequested) || (quota && !quota.manualRequested))) {
    return { waiting: found.handle.agentId };
  }
  if (!found && !available(choice.provider)) return { waiting: null };
  const rules = activeRules(engine.store);
  const pause = activePause(engine.store);
  const liveRuns = pause ? listRuns(engine.dir).filter((r) => ACTIVE_STATES.includes(r.state)).length : 0;
  let agentId;
  let created = false;
  let handoff = null;
  if (found) {
    agentId = found.handle.agentId;
    const ids = pending.map((d) => d.id);
    const message = intent ?? { agentId, ids, id: messageId(agentId, `brief:${quota?.turn ?? "initial"}:${ids.join(",")}`) };
    if (!intent) {
      if (!await readyToSend(backend, found.handle, found.view)) return { waiting: agentId };
      if (!stored((cur) => ({ ...cur, briefIntent: { ...message, sessionKey: found.view.sessionKey ?? null } }))) return { waiting: agentId };
    } else if (intent.sessionKey && found.view.sessionKey !== intent.sessionKey) {
      return { waiting: agentId };
    }
    try {
      await deliverMessage(backend, found.handle, overseerBrief({ repo: engine.repo, rules, decisions: pending, pause, liveRuns }), message.id, Boolean(intent));
    } catch (error) {
      const rejected = currentProvider && quotaRejection(currentProvider, error, now, now, quota?.failures);
      if (!rejected) throw error;
      recordQuotaRejection(engine.dir, rejected, now);
      quota = { ...rejected, turn: message.id, agentId, observedAt: new Date(now).toISOString(), manualRequested: false };
      if (!stored((cur) => ({ ...cur, briefIntent: message, quota }))) return { waiting: agentId };
      requestDecision(engine.dir, {
        key: `overseer:quota:${rejected.failures}`, question: `The overseer agent was rejected by ${rejected.pool} quota. Choose how to continue.`,
        options: [{ id: "resume", label: "Resume this agent" }, { id: "restart", label: "Restart the overseer" }],
        notifyOverseer: false,
      }, now);
      return { waiting: agentId };
    }
    if (quota?.manualRequested && !stored((cur) => ({ ...cur, briefIntent: null, quota: null }))) return { waiting: agentId };
  } else {
    if (!validCreateApproval(lock, now)) {
      if (lock?.createApproved) {
        if (!stored((cur) => ({ ...(cur || {}), createApproved: null }))) return { waiting: null };
        lock = readOverseer(engine.dir);
      }
      const priorAgentId = lock?.agent?.agentId ?? null;
      const reasonCode = priorAgentId ? "overseer-missing" : "overseer-init";
      if (priorAgentId && !stored((cur) => ({ ...(cur || {}), state: "overseer-missing" }))) return { waiting: null };
      requestDecision(engine.dir, {
        key: "overseer:create",
        kind: "agent-create",
        maintainerOnly: true,
        notifyOverseer: false,
        priorAgentId,
        reasonCode,
        question: priorAgentId
          ? `The previous overseer agent (${priorAgentId}) is unavailable. Approve creating a replacement overseer agent?`
          : "Approve creating a headless overseer agent for this repository?",
        options: [{ id: "approve-create-overseer", label: "Approve overseer agent" }, { id: "cancel", label: "Dismiss" }],
      }, now);
      return { waiting: null, approvalRequired: true, overseerMissing: Boolean(priorAgentId) };
    }
    const previous = lock?.agent?.agentId ?? "none";
    // The overseer runs in the repo root, so it is confined like any other agent: the backend invokes preConfine
    // with the root before the agent starts, so its first turn already carries the overseer's deny list.
    const preConfine = (targetDir) => {
      if (!targetDir) return;
      const confined = confineWorktree(engine.config, { role: "overseer", provider: parseTarget(choice.provider).provider }, targetDir);
      if (confined?.problems?.length) throw new Error(`overseer worktree confinement failed: ${confined.problems.join("; ")}`);
      if (confined) appendEvent(engine.dir, { kind: "overseer.confine", file: confined.file, problems: confined.problems }, now);
    };
    const handle = await backend.create({
      run: null, title: `Overseer · ${engine.repo}`, workspaceTitle: OVERSEER_WORKSPACE, cwd: engine.config.root, worktree: null, worktreeKey: OVERSEER_WORKSPACE,
      prompt: overseerPrompt({ repo: engine.repo, root: engine.config.root, rules, decisions: pending, pause, liveRuns }),
      outputSchema: null,
      provider: choice.paseo.provider, model: choice.paseo.model, thinking: choice.paseo.thinking, mode: choice.mode,
      labels: overseerLabels(engine.repo), metadata: { "apm.role": "overseer" },
      idempotencyKey: `apm-overseer:${engine.repo}:after:${previous}`,
      preConfine,
    });
    agentId = handle.agentId;
    created = true;
    if (previous !== "none") {
      const fromProvider = lock.agent.provider ?? null;
      handoff = { from: previous, fromProvider, toProvider: choice.provider, hasContext: false };
      appendEvent(engine.dir, { kind: "overseer.handoff", fromAgentId: previous, toAgentId: agentId, fromProvider, toProvider: choice.provider, hasContext: false, reason: "original unavailable" }, now);
    }
    if (!stored((cur) => ({
      ...cur,
      state: null,
      createApproved: null,
      briefIntent: null,
      quota: null,
      agent: {
        kind: backend.kind,
        agentId,
        provider: choice.provider,
        at: new Date(now).toISOString(),
        state: pending.length ? "busy" : "idle",
        ...(handoff ? { handoff: { ...handoff, at: new Date(now).toISOString() } } : {}),
      },
    }))) return { waiting: null };
  }
  const briefed = pending.length ? markBriefed(engine.dir, pending.map((d) => d.id), agentId, now) : [];
  if (found && !stored((cur) => ({ ...cur, briefIntent: null }))) return { waiting: agentId };
  return { agentId, briefed, created, ...(handoff ? { handoff } : {}) };
}
