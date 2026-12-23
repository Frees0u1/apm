// The standby supervisor (docs/architecture-v3 section 9). The engine runs the loop; the supervisor explains its state to
// the maintainer in plain words (`apm-flow supervisor say`), answers the decisions it may answer, recommends the
// maintainer-only ones, and talks with the maintainer.
//
// The engine wakes it when there is a new open decision, a new watch fact (watch.mjs: a stall, a slow turn, a merge,
// ...), or, every Supervisor_CHECK_MS (30 minutes), when the watch's facts changed since its last brief. It briefs one
// supervisor Paseo agent per repository, kept on one model:
//   1. the claiming session's own agent (supervisor-session.json paseoAgentId, while the claim is fresh), else
//   2. the agent the engine created earlier (supervisor-session.json agent), else
//   3. any live agent labelled apm.repo=<repo>, apm.role=supervisor, else
//   4. a new one, on the provider the previous one ran on (else the profile's `supervisor.provider`, `supervisor.model`,
//      `supervisor.effort`), carrying the previous one's conversation where the backend can fork it; its first prompt is
//      the brief. A provider without quota is waited for, never switched away from.
// A brief is short and self-contained: the rules in force (`apm-flow rules add`) and each open decision with its options
// and the `apm-flow decide` line to answer it. It is sent while the agent is idle (a busy agent gets it on a later
// tick), and each open decision is sent once to each agent: one briefed to an agent that is gone goes to its
// replacement. The answer is applied by the engine's route step (tick.mjs).
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { decide, isNativeQuestion, normalize } from "../broker.mjs";
import { apmFlowCommand, prepare } from "../broker-classify.mjs";
import { normalizeDenialShape } from "../denial-shape.mjs";
import { brokerContext, buildAskRecord, denialMessage, buildQuestionResponse, isQuestionAsk, permissionSignalText, unattendedFor, validateQuestionAnswers } from "./permissions.mjs";
import { activeSession, editSession, readSession } from "../supervisor-session.mjs";
import { modeFor, rolePolicy } from "../policy.mjs";
import { parseTarget, resolveProvider, roleProviders } from "../providers.mjs";
import { runtimeGates } from "./admit.mjs";
import { loadOf, pickProvider } from "./balancer.mjs";
import { describeDecision, markBriefed, openDecisions } from "./decisions.mjs";
import { emitNotify } from "../notify.mjs";
import { bindAuthorizedAgent, clearAuthorizedAgent, isAuthorizedAgent, readMode, supervisorModeOf, transferAuthorizedAgent } from "../supervisor-mode.mjs";
import { ackQuietPeriod, buildSupervisorPanel, commitSupervisorDelivery, evaluateSupervisor, formatEventLines, idleAckSupervisor, markBriefEventsDead } from "./supervisor.mjs";
import { engineState } from "./state/index.mjs";
import { readWatch } from "./watch.mjs";
import { SUPERVISOR_KEY, SUPERVISOR_WORKSPACE_TITLE } from "./backend.mjs";
import { confineWorktree } from "./confine.mjs";
import { toPaseo } from "./models.mjs";
import { isEngineQuotaDispatchPause, profileProviders, readUsage } from "./quota.mjs";
import { activeDispatchPause } from "./work-stops.mjs";
import { assistantQuotaRejection, deliverMessage, messageId, quotaRejection, readyToSend, recordQuotaRejection, recoveryProviderStatus } from "./recovery.mjs";
import { ACTIVE_STATES, listRuns } from "./runs.mjs";
import { enqueue, permissionKey } from "./signals.mjs";


export const supervisorLabels = (repo) => ({ "apm.repo": repo, "apm.role": "supervisor" });
// A recorded agent (bound, claiming or engine-created) is gone only when archived: Paseo's `closed` means "not running" and a
// message wakes it. The label fallback skips `closed` agents, so an old supervisor is not revived. In autopilot there is
// no label fallback: only the bound agent is briefed.
const alive = (a) => a && !a.archived;
const usable = (a) => alive(a) && a.status !== "closed";
const busy = (a) => a.activeTurn || ["running", "initializing"].includes(a.status) || a.pendingPermissions > 0;

// Ordered provider candidates for the supervisor: configured supervisor.provider, then planner providers, then any other
// provider in the active profile.
// How often the supervisor is woken when the watch's facts changed but nothing new needs it at once.
export const SUPERVISOR_CHECK_MS = 30 * 60_000;

export function supervisorCandidates(config) {
  return [...new Set([config.supervisor?.provider, ...roleProviders(config, "planner"), ...profileProviders(config)].filter(Boolean))];
}

// Provider availability for the supervisor: skips provider-specific pauses (including engine quota pauses) and providers
// over their quota pause threshold. A dispatch-wide pause never blocks the supervisor.
export function supervisorAvailability(engine, now = engine.now()) {
  const ctx = runtimeGates(engine.store);
  const statusOf = recoveryProviderStatus(engine, now);
  const pauseOf = (t) => ctx.paused?.providers?.[t] ?? ctx.paused?.providers?.[parseTarget(t).provider] ?? null;
  return (target) => !pauseOf(target) && statusOf(target).available;
}

const toMs = (t) => (typeof t === "number" ? t : typeof t === "string" ? Date.parse(t) : NaN);

// The quiet period: `{ until, reason }` while the provider the supervisor runs on is out of quota or paused, else null.
// The supervisor runs on its agent's provider; with no agent of the engine's, on the first available candidate, so
// the period holds only while every candidate is unavailable. A claiming session is the maintainer's chat and is never
// quiet. `until` (ISO or null) is the end of the latest known pause or quota reset of the provider (the earliest such end
// across candidates); null when an end is unknown. `reason` is "paused" when a pause is in force, else "exhausted".
export function supervisorQuiet(engine, lock, now = engine.now(), { agentGone = false } = {}) {
  if (activeSession(engine.dir, now)?.paseoAgentId) return null;
  // The engine's own quota pause (every provider of the profile is out of quota) holds the supervisor too.
  const enginePause = activeDispatchPause(engine.store);
  if (isEngineQuotaDispatchPause(enginePause)) return { until: typeof enginePause.until === "string" ? enginePause.until : null, reason: "paused" };
  // A chat bound with --bind-claim runs on its own provider: the old engine agent's provider says nothing about it.
  const mode = readMode(engine.dir);
  if (mode?.mode === "autopilot" && mode.boundClaim && mode.authorizedAgentId !== lock?.agent?.agentId) return null;
  const targets = lock?.agent?.agentId && !agentGone
    ? [lock.agent.provider ?? supervisorChoice(engine.config).provider]
    : supervisorCandidates(engine.config);
  const available = supervisorAvailability(engine, now);
  if (!targets.length || targets.some((t) => available(t))) return null;
  const statusOf = recoveryProviderStatus(engine, now);
  let pauses = [];
  try {
    pauses = engine.store ? engine.store.runtime({ kind: "pause" }).filter((e) => e.provider) : [];
  } catch {
    pauses = [];
  }
  const endOf = (target) => {
    const mine = pauses.filter((e) => e.provider === target || e.provider === parseTarget(target).provider);
    const ends = [...mine.map((e) => toMs(e.until)), toMs(statusOf(target).resetsAt)].filter((t) => Number.isFinite(t));
    return mine.some((e) => !Number.isFinite(toMs(e.until))) || !ends.length ? null : Math.max(...ends);
  };
  const ends = targets.map(endOf);
  const until = ends.every((t) => t !== null) ? new Date(Math.min(...ends)).toISOString() : null;
  const paused = targets.some((t) => pauses.some((e) => e.provider === t || e.provider === parseTarget(t).provider));
  return { until, reason: paused ? "paused" : "exhausted" };
}

// The model and effort the supervisor runs on when `supervisor.model` / `supervisor.effort` are not set: the provider's
// middle tier (`tiers.standard`, `efforts.standard`), in every mode, pooled target or not. A provider with no such tier
// gives "" and Paseo picks its own default.
function middleTier(config, provider) {
  try {
    const p = resolveProvider(config, provider);
    return { model: p.tiers?.standard || "", effort: p.efforts?.standard || "" };
  } catch {
    return { model: "", effort: "" };
  }
}

// The provider, model and thinking the supervisor agent runs with: the first available candidate (when `available` is
// passed), else `supervisor.*` / planner's first provider. When falling back to a different provider, the original
// provider's model and effort are dropped for the fallback provider's own middle tier (`middleTier`), which is also the
// default when `supervisor.model` / `supervisor.effort` are not set.
//
// With `balance` ({ usage, load, now }) the balancer picks among the available candidates (the planner's providers, and
// the profile's other providers only when none of those is available) when `balancer.enabled` is on and
// `supervisor.provider` is not set; otherwise, and when it names no one, the first available candidate wins. `why` is the
// reason of a balancer pick or a fallback, else null.
export function supervisorChoice(config, { available, balance } = {}) {
  const primary = config.supervisor?.provider || roleProviders(config, "planner")[0];
  let provider = null;
  let why = null;
  if (available) {
    const candidates = supervisorCandidates(config);
    if (balance && config.balancer?.enabled && !config.supervisor?.provider) {
      const planners = new Set(roleProviders(config, "planner"));
      const live = candidates.filter((t) => available(t));
      const pool = live.some((t) => planners.has(t)) ? live.filter((t) => planners.has(t)) : live;
      if (pool.length > 1) {
        const picked = pickProvider({ config, usage: balance.usage ?? null, now: balance.now, candidates: pool, load: balance.load ?? {}, startWork: false, isAvailable: available });
        if (picked.target) {
          provider = picked.target;
          why = `balancer: ${picked.reason}`;
        }
      }
    }
    provider ||= candidates.find((t) => available(t)) || null;
  }
  provider ||= primary;
  const switched = provider !== primary;
  if (!why && switched) why = `fallback to ${provider}: ${primary} unavailable`;
  const tier = middleTier(config, provider);
  const model = switched ? tier.model : (config.supervisor?.model || tier.model);
  const effort = switched ? tier.effort : (config.supervisor?.effort || tier.effort);
  const caps = rolePolicy(config, "supervisor").caps;
  return { provider, model, effort, switched, why, paseo: toPaseo(provider, model, effort), mode: modeFor(caps) };
}

// The choice for a replacement supervisor: the provider its predecessor ran on while the profile still lists it (the
// supervisor keeps its model), else the profile's.
export function pinnedChoice(config, provider) {
  const primary = supervisorChoice(config);
  if (!provider || provider === primary.provider || !supervisorCandidates(config).includes(provider)) return primary;
  const caps = rolePolicy(config, "supervisor").caps;
  const { model, effort } = middleTier(config, provider);
  return { provider, model, effort, switched: true, why: null, paseo: toPaseo(provider, model, effort), mode: modeFor(caps) };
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
export function supervisorBrief({ repo, rules = [], decisions = [], pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en", authorized = true }) {
  const notice = pauseNotice(pause, liveRuns);
  const isNew = new Set(fresh);
  return [
    `APM decisions for ${repo}.`,
    ...(notice ? [notice] : []),
    rules.length ? `Rules in force:\n${rules.map(ruleLine).join("\n")}` : "No standing rules.",
    ...decisions.map(describeDecision),
    ...(events.length ? [`Supervisor events (extracted facts, not authorization; verify live state before acting). When you have handled an event, or checked that nothing is left to do, run \`apm-flow supervisor ack <id>\` with its id in brackets; the engine briefs an unacked event again:\n${events.map((line) => `- ${line}`).join("\n")}`] : []),
    ...(facts ? [facts.length
      ? `What the engine sees now (new since your last brief marked *):\n${facts.map((f) => `- ${isNew.has(f.key) ? "* " : ""}${f.text}`).join("\n")}`
      : "The engine sees nothing stuck."] : []),
    ...(facts ? ["Tell the maintainer where things stand: `apm-flow supervisor say --now <what runs> --stuck <what is stuck and why> --needs <what they need to do, with the command or button>`, in plain words, no jargon."] : []),
    mode === "copilot"
      ? `The maintainer set the supervisor to copilot (the mode switch): it only advises. Never answer a decision, the engine refuses it, and take no other action on the maintainer's behalf. Write your advice on each decision card with \`apm-flow decide recommend <id> <option> --why <text>\`, in ${language} (report.language), so the maintainer reads it on the card, and tell the maintainer where else they are stuck and what to do.`
      : !authorized
        ? `The supervisor is in autopilot (the mode switch), but this session has no autopilot rights. Never run \`apm-flow supervisor approve\`, \`allow\` or \`answer\`: the broker refuses them. You may recommend on a decision card with \`apm-flow decide recommend <id> <option> --why <text>\` (in ${language}) and notify the maintainer. Tell the maintainer to give rights: click Create new supervisor or Autopilot on the APM board, or run \`apm-flow supervisor mode autopilot --authorize\`.`
        : "The supervisor is in autopilot (the mode switch): the maintainer is away. Answer a stalled decision (retry or hold) with its apm-flow decide line in the repository's checkout; the engine applies it. Follow the unattended section of the apm-supervisor skill for permissions, qualified PR approvals and quota: stop at quota (the engine pauses itself), and tell the maintainer only what is important. A maintainer-only decision (a model change, or a worker's question, kind ask) you cannot answer: recommend an option with `apm-flow decide recommend <id> <option> --why <text>` (in " + language + ") and notify the maintainer.",
  ].join("\n\n");
}

// The first prompt of a new supervisor agent: its role, then the brief.
export function supervisorPrompt({ repo, root, rules, decisions, pause = null, liveRuns = 0, facts = null, fresh = [], events = [], mode = "autopilot", language = "en" }) {
  return [
    `You are the APM supervisor for ${repo}, working in ${root}. Use the apm-supervisor skill.`,
    "The APM engine runs the delivery loop: it starts every worker, collects and publishes their reports, routes them and fills capacity. You start no worker and post no report. You answer the engine's decision requests with `apm-flow decide` (or recommend one with `apm-flow decide recommend`), talk with the maintainer, and record their standing instructions with `apm-flow rules add`. Run each command as its own shell call.",
    supervisorBrief({ repo, rules, decisions, pause, liveRuns, facts, fresh, events, mode, language }),
  ].join("\n\n");
}

// The agent to brief: { handle, view, isClaim } or null.
export async function findSupervisor(engine, backend, now) {
  const lock = readSession(engine.dir);
  const claim = activeSession(engine.dir, now);
  const rec = readMode(engine.dir);
  const autopilot = rec?.mode === "autopilot";
  const bound = autopilot ? rec.authorizedAgentId : null;
  // In autopilot only the bound agent is briefed or brokered: no claim, no recorded agent, no label fallback.
  if (autopilot && !bound) return null;
  const handles = [
    bound ? { handle: { kind: backend.kind, agentId: bound }, isClaim: false } : null,
    !autopilot && claim?.paseoAgentId ? { handle: { kind: backend.kind, agentId: claim.paseoAgentId }, isClaim: true } : null,
    !autopilot && lock?.agent?.kind === backend.kind ? { handle: lock.agent, isClaim: false } : null,
  ].filter(Boolean).filter((x, i, all) => all.findIndex((y) => y.handle.agentId === x.handle.agentId) === i);
  const listed = [];
  for (const { handle: h, isClaim } of handles) {
    try {
      const view = await backend.status(h);
      if (alive(view)) return { handle: view.handle ?? h, view, isClaim };
    } catch (error) {
      // Listing can recover a failed point lookup. A missing item in that list does not prove a failed lookup meant deletion.
      if (!listed.length && !isClaim) listed.push(...await backend.list({ labels: supervisorLabels(engine.repo) }));
      const exact = listed.find((view) => view.handle?.agentId === h.agentId);
      if (alive(exact)) return { handle: exact.handle, view: exact, isClaim };
      if (!exact) throw error;
    }
  }
  if (autopilot) return null;
  const fallback = (listed.length ? listed : await backend.list({ labels: supervisorLabels(engine.repo) })).find(usable);
  return fallback ? { handle: fallback.handle, view: fallback, isClaim: false } : null;
}

const AUTOPILOT_SHELL_META_MESSAGE = "APM denied this for the supervisor (rule autopilot-shell-meta). Run the gated command as its own shell call: `apm-flow supervisor approve <pr> --head <sha> [--reason <text>]` or `apm-flow supervisor answer <run> <request> allow|deny --reason <text>`, with no `cd`, `&&`, `;`, `|`, redirect or `$(...)`. The whole line, the --reason text too, must hold none of these characters: ; & | ` $ < > ( ) or a line break. Write the reason without them.";
const AUTOPILOT_FORM_MESSAGE = "APM denied this for the supervisor (rule autopilot-form). Start the line with `apm-flow`, not `npx` or `node`: `apm-flow supervisor approve <pr> --head <sha> [--reason <text>]` or `apm-flow supervisor answer <run> <request> allow|deny --reason <text>`, as its own shell call.";

// An supervisor agent the engine runs (labelled apm.role=supervisor) has no run record, so reconcile never brokers its
// permission requests. They are brokered here under the supervisor policy (`read`, `gh-read`, `gh-write`, `state`), so a
// headless supervisor can run `apm-flow decide` and `apm-flow rules add` without the maintainer approving each one; what
// the broker leaves pending queues a `permission` signal. A maintainer's own claiming session is never brokered: it is
// their chat. The decisions are kept in supervisor-session.json (`permissions`: { agentId, seen }) so a request is decided once.
// Returns how many requests are still pending.
export async function brokerSupervisor(engine, found, backend) {
  if (supervisorModeOf(engine.config, engine.dir) === "idle") return 0;
  const requests = (found.view.requests || []).filter((q) => q?.id);
  const listed = Array.isArray(found.view.requests);
  if (found.view.labels?.["apm.role"] !== "supervisor" || (!requests.length && !listed)) return found.view.pendingPermissions ?? 0;
  const now = engine.now();
  const agentId = found.handle.agentId;
  const lock = readSession(engine.dir);
  const seen = lock?.permissions?.agentId === agentId ? { ...lock.permissions.seen } : {};
  // A pending request the agent no longer lists was answered in Paseo itself, or its turn was cancelled: drop it.
  const ids = new Set(requests.map((q) => q.id));
  const gone = listed ? Object.keys(seen).filter((id) => !ids.has(id)) : [];
  const readSeen = { ...seen };
  if (!requests.length && !gone.length) return found.view.pendingPermissions ?? 0;
  for (const id of gone) delete seen[id];
  // The provider the agent runs on (after a fallback it is not the configured one); unknown reads its requests by every adapter's tool names.
  const running = lock?.agent?.agentId === agentId ? lock.agent.provider ?? null : null;
  const provider = running || engine.config.supervisor?.provider || supervisorChoice(engine.config).provider;
  const grants = engine.store ? engine.store.grants() : [];
  const decided = {};
  const asked = {};
  const backfill = {};
  let left = 0;
  const supMode = supervisorModeOf(engine.config, engine.dir);
  const authorized = supMode === "autopilot" && isAuthorizedAgent(engine.dir, agentId);
  const basePolicy = rolePolicy(engine.config, "supervisor");
  const effectivePolicy = supMode === "copilot" ? { ...basePolicy, caps: basePolicy.caps.filter((c) => c === "read" || c === "gh-read") } : basePolicy;
  const cmdOf = (req) => String(req?.input?.command ?? req?.command ?? "").trim();
  const hasShellMeta = (cmd) => /[;&|`$<>()\r\n]/.test(cmd);
  const isCopilotAllowed = (req) => {
    const cmd = cmdOf(req);
    return !hasShellMeta(cmd) && /^apm-flow(?:\.mjs)?\s+(?:decide\s+recommend|supervisor\s+say)\b/.test(cmd);
  };
  const isAutopilotGated = (req) => {
    const cmd = cmdOf(req);
    return !hasShellMeta(cmd) && /^apm-flow(?:\.mjs)?\s+supervisor\s+(?:approve|allow|answer)\b/.test(cmd);
  };
  // A line that runs a gated command as one of its commands (also after `cd x &&`, in a pipe or a substitution, and as
  // `npx apm-flow …` or `node bin/apm-flow.mjs …`): in autopilot it is refused with its own cause. The broker's own split
  // finds the commands, so a quoted mention (a grep pattern, a `--why` text) is no command and keeps its usual decision.
  const namesGated = (req) => {
    const prep = prepare(cmdOf(req), {});
    return Boolean(prep) && [...prep.parts, ...prep.extras].some((p) => {
      const [cmd, sub] = apmFlowCommand(p.words.join(" ")) ?? [];
      return cmd === "supervisor" && (sub === "approve" || sub === "allow" || sub === "answer");
    });
  };
  const autopilotDeny = (q) => {
    if (supMode !== "autopilot" || !namesGated(q)) return null;
    const bound = readMode(engine.dir)?.authorizedAgentId ?? null;
    if (!authorized) {
      const message = `APM denied this for the supervisor (rule autopilot-unauthorized). This session (agent ${agentId}) has no autopilot rights; the authorized agent is ${bound ?? "none"}. Do not run supervisor approve, allow or answer. Recommend with \`apm-flow decide recommend\` and notify the maintainer. The maintainer gives rights with Create new supervisor or Autopilot on the board, or with \`apm-flow supervisor mode autopilot --authorize\`.`;
      return { decision: "deny", rule: "autopilot-unauthorized", subject: cmdOf(q), response: { behavior: "deny", message } };
    }
    const rule = hasShellMeta(cmdOf(q)) ? "autopilot-shell-meta" : "autopilot-form";
    const message = rule === "autopilot-shell-meta" ? AUTOPILOT_SHELL_META_MESSAGE : AUTOPILOT_FORM_MESSAGE;
    return { decision: "deny", rule, subject: cmdOf(q), response: { behavior: "deny", message } };
  };
  for (const q of requests) {
    // A request left pending is decided again on every pass: a grant added since, or a newer rule, may settle it.
    const latestLock = readSession(engine.dir);
    const latestPerms = latestLock?.permissions?.agentId === agentId ? latestLock.permissions : null;
    const prior = latestPerms?.seen?.[q.id] ?? seen[q.id];
    if (prior && prior !== "pending") continue;
    const again = prior === "pending";
    const policy = supMode === "copilot" && isCopilotAllowed(q) ? basePolicy : effectivePolicy;
    const d = authorized && isAutopilotGated(q)
      ? { decision: "approve", rule: "autopilot-authorized", subject: cmdOf(q), response: { behavior: "allow" } }
      : autopilotDeny(q) ?? decide({ run: { role: "supervisor", provider: running }, policy, grants, request: q, ctx: { ...brokerContext(engine.config, { role: "supervisor", provider, cwd: null, state: engine.dir }), unattended: unattendedFor(engine, { role: "supervisor", run: null }) } });
    const subject = d.decision === "deny" ? normalizeDenialShape(normalize(q, running), d) : d.subject;
    if (!again || d.response) engineState(engine).events.append({ kind: "permission", run: null, role: "supervisor", provider, agentId, request: q.id, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject, ...(again ? { again: true } : {}) }, now);
    if (again && !d.response) {
      left++;
      const existingAsk = latestPerms?.asks?.[q.id] ?? null;
      if (isNativeQuestion(q) && (!existingAsk?.question || existingAsk.kind !== "question")) {
        backfill[q.id] = buildAskRecord(q, d, running, now, existingAsk);
      }
      // Dedupe keeps an existing signal; one the expiry dropped meanwhile comes back.
      enqueue(engineState(engine), { key: permissionKey("supervisor", q.id), kind: "permission", text: permissionSignalText("the supervisor", q, d), ref: null }, now);
      continue;
    }
    if (d.response) {
      try {
        await backend.respondToPermission(found.handle, q.id, d.response);
        decided[q.id] = d.decision;
      } catch {
        left++; // tried again next tick
      }
    } else {
      decided[q.id] = "pending";
      left++;
      asked[q.id] = buildAskRecord(q, d, running, now, null, { root: engine.config?.root });
      enqueue(engineState(engine), { key: permissionKey("supervisor", q.id), kind: "permission", text: permissionSignalText("the supervisor", q, d), ref: null }, now);
    }
  }
  editSession(engine.dir, (cur) => {
    const curPerms = cur?.permissions?.agentId === agentId ? cur.permissions : { agentId, seen: {}, asks: {} };
    const nextSeen = { ...(curPerms.seen || {}) };
    const nextAsks = { ...(curPerms.asks || {}) };
    for (const [id, v] of Object.entries(decided)) {
      if (nextSeen[id] && nextSeen[id] !== "pending") continue; // answered concurrently (answerSupervisorPermission)
      nextSeen[id] = v;
      if (asked[id]) nextAsks[id] = { ...asked[id], ...(nextAsks[id]?.deliveryError ? { deliveryError: nextAsks[id].deliveryError } : {}) };
      else if (v !== "pending") delete nextAsks[id];
    }
    for (const [id, bf] of Object.entries(backfill)) {
      if (nextSeen[id] !== "pending") continue;
      nextAsks[id] = { ...(nextAsks[id] || {}), ...bf, at: nextAsks[id]?.at ?? bf.at, ...(nextAsks[id]?.deliveryError ? { deliveryError: nextAsks[id].deliveryError } : {}) };
    }
    if (listed) {
      for (const id of Object.keys(nextSeen)) {
        // Pending or decided: an id the agent no longer lists is gone for good (Paseo does not list an answered request again).
        // Only an id that still holds the value this pass read: another pass may have decided it after this list was read.
        if (!ids.has(id) && readSeen[id] === nextSeen[id]) {
          delete nextSeen[id];
          delete nextAsks[id];
        }
      }
    }
    return { ...(cur || {}), permissions: { agentId, seen: nextSeen, asks: nextAsks } };
  }, now);
  return left;
}

// The maintainer's answer to a request the supervisor left pending (`engine permission supervisor <request> deny|once|always`,
// or the board): the response goes to the supervisor's agent, the request is marked settled in supervisor-session.json, and
// "always" writes a grant for the supervisor role.
export async function answerSupervisorPermission(engine, requestId, answer, { by, backend, answers = null, note = null }) {
  if (!["deny", "once", "always", "answer"].includes(answer)) throw new Error("answer is one of deny, once, always, answer");
  const lock = readSession(engine.dir);
  const perms = lock?.permissions;
  if (perms?.seen?.[requestId] !== "pending") throw Object.assign(new Error(`the supervisor has no pending request ${requestId}`), { code: "NOT_PENDING" });
  const ask = perms.asks?.[requestId] ?? null;
  if (isQuestionAsk(ask)) {
    if (answer !== "answer") {
      throw Object.assign(new Error("native questions require structured answers, not deny, once, or always"), { code: "INVALID_ANSWER" });
    }
    const cleaned = validateQuestionAnswers(ask, answers);
    const response = buildQuestionResponse(ask, cleaned);
    try {
      await backend.respondToPermission({ kind: backend.kind, agentId: perms.agentId }, requestId, response);
    } catch (e) {
      const message = firstLine(e);
      editSession(engine.dir, (cur) => {
        if (!cur?.permissions?.asks?.[requestId]) return cur;
        return { ...cur, permissions: { ...cur.permissions, asks: { ...cur.permissions.asks, [requestId]: { ...cur.permissions.asks[requestId], deliveryError: { message, at: new Date(engine.now()).toISOString() } } } } };
      }, engine.now());
      throw e;
    }
    editSession(engine.dir, (cur) => {
      const { [requestId]: _gone, ...asks } = cur.permissions?.asks || {};
      return { ...cur, permissions: { ...cur.permissions, seen: { ...cur.permissions.seen, [requestId]: "approve" }, asks } };
    }, engine.now());
    engineState(engine).events.append({ kind: "permission.answer", run: null, role: "supervisor", request: requestId, answer: "answer", answers: cleaned, by, subject: ask?.subject ?? null }, engine.now());
    return { request: requestId, answer: "answer", answers: cleaned, grant: null };
  }
  if (answer === "answer") {
    throw Object.assign(new Error("ordinary permission requests only accept deny, once, or always"), { code: "INVALID_ANSWER" });
  }
  const response = answer === "deny" ? { behavior: "deny", message: denialMessage(by, ask, "Say so instead of working around it.", { note }) } : { behavior: "allow" };
  await backend.respondToPermission({ kind: backend.kind, agentId: perms.agentId }, requestId, response);
  const grant = answer === "always" && ask?.pattern !== null && engine.store ? engine.store.addGrant({ role: "supervisor", pattern: ask?.pattern || requestId, by, reason: "always allowed from the supervisor's request" }) : null;
  editSession(engine.dir, (cur) => {
    const { [requestId]: _gone, ...asks } = cur.permissions?.asks || {};
    return { ...cur, permissions: { ...cur.permissions, seen: { ...cur.permissions.seen, [requestId]: answer === "deny" ? "deny" : "approve" }, asks } };
  }, engine.now());
  engineState(engine).events.append({ kind: "permission.answer", run: null, role: "supervisor", request: requestId, answer, by, subject: ask?.subject ?? null, ...(grant ? { grant: grant.id } : {}) }, engine.now());
  return { request: requestId, answer, grant };
}

async function archiveAgent(engine, backend, agent) {
  try {
    await backend.archive(agent);
  } catch (error) {
    // An agent already deleted or archived in Paseo is done; any other failure keeps the record and is retried next tick.
    const listed = await backend.list({ labels: supervisorLabels(engine.repo) });
    if (listed.some((v) => v.handle?.agentId === agent.agentId && !v.archived)) throw error;
  }
}

// True when the engine's own agent is over a rotation limit: `rotateAfterBriefs` briefs delivered, or `rotateAfterHours`
// of age. 0 turns a trigger off.
function rotationDue(config, agent, now) {
  const maxBriefs = config.supervisor?.rotateAfterBriefs ?? 0;
  const maxHours = config.supervisor?.rotateAfterHours ?? 0;
  const age = Date.parse(agent.at);
  return (maxBriefs > 0 && (agent.briefs ?? 0) >= maxBriefs) || (maxHours > 0 && Number.isFinite(age) && now - age >= maxHours * 3600_000);
}

// The supervisor's idle mode: no brief, no new agent. The agent the engine created is archived once; the maintainer's claiming
// session (paseoAgentId) is their chat and is never archived. A busy lock is retried next tick.
async function switchOff(engine, backend, lock, now) {
  const agent = lock?.agent;
  if (!agent?.agentId) return { off: true };
  await archiveAgent(engine, backend, agent);
  // previousAgent is the archived agent: its id keeps a later replacement's idempotency key unique and its conversation can be forked.
  if (editSession(engine.dir, (cur) => ({ ...(clearBriefs(cur)), agent: null, previousAgent: agent }), now)?.ok === false) return { off: true, waiting: agent.agentId };
  engineState(engine).events.append({ kind: "supervisor.off", agentId: agent.agentId }, now);
  return { off: true, archived: agent.agentId };
}

// Deliver open decisions to the existing supervisor. A provider wait keeps the same owner and pending decisions.

// The backend's refusal of a request key it already holds with a different body.
function isRequestKeyConflict(error) {
  return /agent_request_key_conflict/.test(`${error?.code ?? ""} ${error?.message ?? ""}`);
}

// Bounded per-brief retry: one failed brief never blocks the briefs after it. Constants only, no config keys.
export const BRIEF_RETRY_MAX = 5;
export const BRIEF_RETRY_BASE_MS = 60_000;

const briefQueueOf = (lock) => (Array.isArray(lock?.briefQueue) ? lock.briefQueue : []);
const briefIntentOf = (lock) => lock?.briefIntent ?? null;

// An older engine stored one briefIntent. Read it once into the queue: a stored text that was not refused becomes a
// queued brief with no try yet. Anything else is dropped and its events stay due for a new brief.
function migratedQueue(lock, now) {
  const queue = briefQueueOf(lock);
  const intent = briefIntentOf(lock);
  if (!intent || queue.length) return queue;
  if (intent.text && !intent.refused && intent.agentId && intent.id) {
    return [{ id: intent.id, agentId: intent.agentId, ids: intent.ids ?? [], events: intent.events ?? [], watch: intent.watch ?? null, text: intent.text, sessionKey: intent.sessionKey ?? null, createdAt: now, attempts: 0, deliveries: [], nextAt: null, lastError: null }];
  }
  return queue;
}

const clearBriefs = (cur) => ({ ...(cur || {}), briefIntent: null, briefQueue: [] });

export async function briefSupervisor(engine, { snap = null, panel = null, enqueueJob = null } = {}) {
  const backend = engine.backends?.[engine.launcher?.backend];
  if (!backend) return null;
  const now = engine.now();
  let lock = readSession(engine.dir);
  const modeRec = readMode(engine.dir);
  const supMode = supervisorModeOf(engine.config, engine.dir);
  if (supMode === "idle") {
    // Idle acks what is live, so a later switch to copilot or autopilot starts with no backlog.
    if (snap || panel) idleAckSupervisor(engine, { panel: panel ?? buildSupervisorPanel(engine, snap, now), snap, now });
    return switchOff(engine, backend, lock, now);
  }
  if (activePause(engine.store)?.hard) return { off: true, hardOff: true };
  // Maintainer clicked Autopilot / Start supervisor: archive any previous engine agent so the new Autopilot session
  // starts fresh and gets bound to `authorizedAgentId`.
  const authorizePending = supMode === "autopilot" && Boolean(modeRec?.authorizePending);
  if (authorizePending && lock?.agent?.agentId) {
    const off = await switchOff(engine, backend, lock, now);
    if (off.waiting) return { waiting: off.waiting };
    lock = readSession(engine.dir);
  }
  if (authorizePending) {
    // An agent found only by its label is the engine's too: archive it so exactly one new agent is bound. A maintainer's
    // claiming chat is never archived.
    const claimId = activeSession(engine.dir, now)?.paseoAgentId ?? null;
    for (const view of await backend.list({ labels: supervisorLabels(engine.repo) })) {
      if (view.archived || !view.handle?.agentId || view.handle.agentId === claimId) continue;
      await backend.archive(view.handle);
      // Like switchOff: the archived agent is the replacement's `previous`, so its idempotency key is new and a retried
      // create cannot hand back an agent archived here.
      if (editSession(engine.dir, (cur) => ({ ...(clearBriefs(cur)), agent: null, previousAgent: { kind: backend.kind, agentId: view.handle.agentId, provider: view.provider ?? cur?.agent?.provider ?? cur?.previousAgent?.provider ?? null } }), now)?.ok === false) return { waiting: view.handle.agentId };
    }
    lock = readSession(engine.dir);
  }
  // editSupervisor() returns { ok: false, busy: true } when another writer holds the lock: the write did not happen,
  // so the caller returns early and retries next tick instead of assuming the state was stored.
  const stored = (fn) => editSession(engine.dir, fn, now)?.ok !== false;
  const open = openDecisions(engineState(engine)).filter((decision) => (decision.notifySupervisor ?? decision.notifyOverseer) !== false);
  const watch = readWatch(engineState(engine));
  const seen = new Set(lock?.watch?.keys || []);
  let fresh = watch.facts.filter((f) => !seen.has(f.key)).map((f) => f.key);
  const watchDue = Boolean(watch.at) && watch.digest !== (lock?.watch?.digest ?? null)
    && (fresh.length > 0 || (Boolean(lock?.watch?.at) && now - Date.parse(lock.watch.at) >= SUPERVISOR_CHECK_MS));
  // An agent that is archived is replaced (on another provider where its own has none), so its provider's quota is no wait.
  let agentGone = false;
  if (lock?.agent?.agentId) {
    try {
      agentGone = !alive(await backend.status(lock.agent));
    } catch (error) {
      ignore("the supervisor's status is unknown: keep it, as the lookup below does", error);
    }
  }
  const quiet = supervisorQuiet(engine, lock, now, { agentGone });
  const supEval = (snap || panel)
    ? evaluateSupervisor(engine, { panel: panel ?? buildSupervisorPanel(engine, snap, now), snap, mode: supMode, now, enqueueJob, quiet })
    : null;
  // A quiet period: no brief, no new agent, no decision marked briefed, no delivery committed. The ledger keeps its events
  // (the clock is stopped); events of a brief that failed on quota are acked, so the brief after the period is built again
  // from the live view.
  if (quiet) {
    // Only a brief whose own send failed on quota (the rejection is recorded with the brief's id) is known not delivered.
    const queue = migratedQueue(lock, now);
    const inFlight = lock?.quota?.turn ? (queue.find((q) => q.id === lock.quota.turn)?.events ?? []) : [];
    if (inFlight.length) {
      ackQuietPeriod(engine, inFlight, now);
      if (!stored((cur) => {
        const q = briefQueueOf(cur);
        if (!q.some((e) => e.id === lock.quota.turn)) return cur;
        const next = q.map((e) => (e.id === lock.quota.turn ? { ...e, events: [] } : e))
          .filter((e) => (e.ids?.length ?? 0) || (e.events?.length ?? 0) || e.watch);
        return { ...cur, briefIntent: null, briefQueue: next };
      })) return { waiting: null };
      lock = readSession(engine.dir);
    } else if (briefIntentOf(lock) && !briefQueueOf(lock).length) {
      // Drop a legacy intent that carries no retry proof; its events stay due for a new brief.
      stored((cur) => (cur?.briefIntent ? { ...cur, briefIntent: null } : cur));
      lock = readSession(engine.dir);
    }
    const pendingQueue = briefQueueOf(lock);
    return open.length || watchDue || pendingQueue.length || authorizePending ? { waiting: lock?.agent?.agentId ?? null } : null;
  }
  const supFresh = supEval
    ? supEval.fresh.filter((x) => x.kind !== "decision" && !(x.kind === "review" && supEval.queuedReverify.includes(x.fact?.pr)))
    : [];
  const supEventLines = supEval ? formatEventLines(supFresh, supEval.state.ledger) : [];
  // A rotation archived the bound agent but its replacement is not created yet: the rights move to that replacement.
  let rotatedFrom = supMode === "autopilot" && !authorizePending && !lock?.agent && lock?.previousAgent?.rotated && modeRec?.authorizedAgentId === lock.previousAgent.agentId
    ? lock.previousAgent.agentId
    : null;
  // Autopilot briefs only the bound agent (findSupervisor). A bound agent that is archived or missing, with no rotation
  // under way, is continued: the engine forks its conversation into one successor that takes the rights (no click).
  let found = null;
  let continuedFrom = null;
  if (supMode === "autopilot" && !authorizePending) {
    found = await findSupervisor(engine, backend, now);
    const bound = modeRec?.authorizedAgentId ?? null;
    if (!bound) {
      // Nothing is bound (a switch from idle without --authorize): tell the maintainer once; the engine creates no agent.
      if (!modeRec?.reauthNotified) {
        const cleared = clearAuthorizedAgent(engine.dir, { notified: true, now });
        if (cleared) {
          emitNotify(engine.config, "supervisor.reauth-needed", {}, { dir: engine.dir, now, repo: engine.repo });
        }
      }
    } else if (!found && !rotatedFrom) {
      continuedFrom = bound;
    } else if (found && !modeRec?.boundClaim && found.handle.agentId === bound && lock?.agent?.agentId !== bound && !(lock?.previousAgent?.rotated && lock.previousAgent.agentId === bound)) {
      // The bound agent is a successor whose session write was refused or lost after the rights moved: record it, so its
      // rotation, brief count, provider quota and quiet period apply.
      if (!stored((cur) => ({ ...(cur || {}), agent: { kind: backend.kind, agentId: bound, provider: found.view.provider ?? null, at: new Date(now).toISOString(), briefs: 0 } }))) return { waiting: bound };
      lock = readSession(engine.dir);
    }
  }
  // The agent a replacement continues: the bound agent of a continuation, else the engine's recorded one (read late: a
  // rotation rewrites the record above).
  const priorAgentOf = () => (continuedFrom
    ? (lock?.agent?.agentId === continuedFrom ? lock.agent : { kind: backend.kind, agentId: continuedFrom })
    : (lock?.agent ?? lock?.previousAgent ?? null));
  if (!open.length && !watchDue && !supFresh.length && !authorizePending) return null;
  let watchMark = watchDue ? { digest: watch.digest, keys: watch.facts.map((f) => f.key), at: new Date(now).toISOString() } : null;
  if (supMode !== "autopilot" && !authorizePending) found = await findSupervisor(engine, backend, now);
  // In autopilot with nothing bound, never create an agent without the maintainer's click: wait (the maintainer was
  // told above).
  if (supMode === "autopilot" && !found && !authorizePending && !rotatedFrom && !continuedFrom) return { waiting: null, needsReauth: true };
  // A rotation recorded the agent as rotated but its archive failed: archive it now and start the replacement.
  const rotatedAway = !lock?.agent && lock?.previousAgent?.rotated ? lock.previousAgent : null;
  if (found && rotatedAway && found.handle.agentId === rotatedAway.agentId) {
    await archiveAgent(engine, backend, rotatedAway);
    found = null;
  }
  if (found) found.view = { ...found.view, pendingPermissions: await brokerSupervisor(engine, found, backend) };
  // The queue holds one brief per send: each failed brief is retried on its own without blocking the briefs after
  // it. An older engine stored one briefIntent: read it once into the queue, then drop the field.
  if (briefIntentOf(lock)) {
    if (!stored((cur) => ({ ...cur, briefIntent: null, briefQueue: migratedQueue(cur, now) }))) return { waiting: found?.handle.agentId ?? null };
    lock = readSession(engine.dir);
  }
  // Drop queued entries whose sessionKey no longer matches the supervisor session before evaluating rotation or queue state.
  const supersededSession = (q) => Boolean(found?.view?.sessionKey) && q.agentId === found.handle.agentId && Boolean(q.sessionKey) && q.sessionKey !== found.view.sessionKey;
  if (found?.view?.sessionKey && briefQueueOf(lock).some(supersededSession)) {
    if (!stored((cur) => ({ ...cur, briefQueue: briefQueueOf(cur).filter((q) => !supersededSession(q)) }))) return { waiting: found.handle.agentId };
    lock = readSession(engine.dir);
  }
  // Rotation: the engine's own idle agent, over a limit, is replaced by a fresh one when a brief is due. A maintainer's
  // claiming session, a busy agent and an unavailable provider keep the agent as it is. In autopilot only the bound agent
  // rotates: an unbound one has no rights to hand on, and the engine creates no agent there without the maintainer's click.
  // The record (agent: null, previousAgent rotated) is written before the archive, so a refused write changes nothing and a
  // failed archive is retried above.
  const own = found && !found.isClaim && lock?.agent?.agentId === found.handle.agentId ? lock.agent : null;
  const ownQueued = own ? briefQueueOf(lock).some((q) => q.agentId === own.agentId) : false;
  if (own && !busy(found.view) && !ownQueued && rotationDue(engine.config, own, now)
    && (supMode !== "autopilot" || modeRec?.authorizedAgentId === own.agentId)
    && (open.some((d) => d.briefed?.agentId !== own.agentId) || watchDue || supFresh.length > 0)
    && supervisorAvailability(engine, now)(pinnedChoice(engine.config, own.provider ?? null).provider)) {
    if (editSession(engine.dir, (cur) => ({ ...(clearBriefs(cur)), agent: null, previousAgent: { ...own, rotated: true } }), now)?.ok === false) return { waiting: own.agentId };
    lock = readSession(engine.dir);
    if (supMode === "autopilot") rotatedFrom = own.agentId;
    await archiveAgent(engine, backend, own);
    found = null;
  }
  // A replacement made by a rotation starts empty: the watch facts always go in its first prompt, all of them new to it.
  const rotatedBrief = !found && Boolean(lock?.previousAgent?.rotated) && !lock?.agent;
  if (rotatedBrief) {
    watchMark ??= { digest: watch.digest ?? null, keys: watch.facts.map((f) => f.key), at: new Date(now).toISOString() };
    fresh = watch.facts.map((f) => f.key);
  }
  const currentProvider = found && !found.isClaim && lock?.agent?.agentId === found.handle.agentId ? lock.agent.provider ?? null : null;
  const priorQuota = lock?.quota?.agentId === found?.handle.agentId ? lock?.quota : null;
  let quota = priorQuota;
  if (currentProvider && !busy(found.view)) {
    const turn = await backend.lastTurn(found.handle);
    const turnKey = turn?.id ?? turn?.at ?? found.view.lastFailure?.turnId ?? found.view.updatedAt ?? null;
    if (turnKey && turnKey !== priorQuota?.turn) {
      const rejected =
        quotaRejection(currentProvider, found.view.lastFailure, found.view.updatedAt, now, priorQuota?.failures) ??
        quotaRejection(currentProvider, found.view.lastError, found.view.updatedAt, now, priorQuota?.failures) ??
        assistantQuotaRejection(currentProvider, turn, { suspension: { failedTurn: priorQuota?.turn }, quotaRecoveries: priorQuota?.failures ?? 0 }, now);
      if (rejected) {
        recordQuotaRejection(engine.dir, rejected, now);
        quota = { ...rejected, turn: turnKey, agentId: found.handle.agentId, observedAt: new Date(now).toISOString() };
        if (!stored((cur) => ({ ...cur, quota }))) return { waiting: found.handle.agentId };
      } else if (priorQuota) {
        quota = null;
        if (!stored((cur) => ({ ...cur, quota: null }))) return { waiting: found.handle.agentId };
      }
    }
  }
  const available = supervisorAvailability(engine, now);
  const pinned = pinnedChoice(engine.config, priorAgentOf()?.provider ?? null);
  // A new supervisor keeps its predecessor's provider while that is available; with none to keep, the balancer (when on) picks.
  const previousProvider = priorAgentOf()?.provider ?? null;
  const keepsPrevious = Boolean(previousProvider) && pinned.provider === previousProvider && available(previousProvider);
  const balance = !found && !keepsPrevious && engine.config.balancer?.enabled
    ? { usage: readUsage(engineState(engine)), load: loadOf(listRuns(engineState(engine))), now }
    : null;
  const choice = !found && !keepsPrevious && (balance || !available(pinned.provider)) ? supervisorChoice(engine.config, { available, balance }) : pinned;
  const queue = briefQueueOf(lock);
  const queueForAgent = found ? queue.filter((q) => q.agentId === found.handle.agentId) : [];
  const dueQueue = found ? queueForAgent.filter((q) => q.nextAt == null || now >= Date.parse(q.nextAt)) : [];
  const queuedIds = new Set(queueForAgent.flatMap((q) => q.ids ?? []));
  const queuedEvents = new Set(queueForAgent.flatMap((q) => q.events ?? []));
  const queuedWatch = queueForAgent.some((q) => q.watch);
  const pending = !found ? open : open.filter((d) => !queuedIds.has(d.id)
    && (d.briefed?.agentId !== found.handle.agentId || (quota && d.briefed.at <= quota.observedAt)));
  const freshForNew = supFresh.filter((x) => !queuedEvents.has(x.key));
  const watchForNew = watchMark && !queuedWatch ? watchMark : null;
  if (!found && !pending.length && !watchMark && !supFresh.length && !authorizePending) return null;
  if (found && !dueQueue.length && !pending.length && !watchForNew && !freshForNew.length && !authorizePending) {
    if (queueForAgent.length) return { waiting: found.handle.agentId };
    return null;
  }
  const facts = watchMark ? watch.facts : null;
  // Quota is a wait in place: the brief goes out again once the supervisor's provider has quota. A busy agent
  // waits too: no queued retry and no new brief goes out while it is busy.
  if (found && (busy(found.view) || (currentProvider && !available(currentProvider)))) {
    return { waiting: found.handle.agentId };
  }
  if (!found && !available(choice.provider)) return { waiting: null };
  const rules = activeRules(engine.store);
  const pause = activePause(engine.store);
  const liveRuns = pause ? listRuns(engineState(engine)).filter((r) => ACTIVE_STATES.includes(r.state)).length : 0;
  let agentId;
  let created = false;
  let handoff = null;
  const deliveryErrors = [];
  let briefedIds = [];
  let sentEventKeys = [];
  let sentWatch = null;
  let deliveredCount = 0;
  const recordSuccess = (entry) => {
    briefedIds.push(...markBriefed(engineState(engine), entry.ids ?? [], agentId, now));
    const keys = new Set(entry.events ?? []);
    const sent = supFresh.filter((x) => keys.has(x.key));
    if (supEval && sent.length) {
      const state = !sent.some((x) => x.kind === "quota") ? { ...supEval.state, pendingQuota: null } : supEval.state;
      commitSupervisorDelivery(engine, state, sent, now, entry.id);
    }
    sentEventKeys.push(...sent.map((x) => x.key));
    if (entry.watch) sentWatch = entry.watch;
    deliveredCount++;
  };
  const removeQueued = (id) => stored((cur) => {
    const q = briefQueueOf(cur);
    if (!q.some((e) => e.id === id)) return cur;
    return { ...cur, briefQueue: q.filter((e) => e.id !== id) };
  });
  // Removes a delivered entry and persists rotation count, watch marker and lastDeliveredAt in one locked write.
  // Returns false when the session lock is busy so the caller waits without recording success or double-counting.
  const completeQueued = (entry) => {
    const at = new Date(now).toISOString();
    return stored((cur) => {
      const q = briefQueueOf(cur);
      if (!q.some((e) => e.id === entry.id)) return cur;
      const counted = cur?.agent?.agentId === agentId ? { agent: { ...cur.agent, briefs: (cur.agent.briefs ?? 0) + 1 } } : {};
      return {
        ...cur,
        briefQueue: q.filter((e) => e.id !== entry.id),
        ...counted,
        ...(entry.watch ? { watch: entry.watch } : {}),
        lastDeliveredAt: at,
      };
    });
  };
  // Records a failed try on its own brief. Returns false when the session lock is busy: nothing is recorded, so the
  // caller waits and the next tick retries the same try with the backoff unchanged.
  const failQueued = (entry, error) => {
    const message = firstLine(error);
    const attempts = (entry.attempts ?? 0) + 1;
    const at = new Date(now).toISOString();
    if (attempts >= BRIEF_RETRY_MAX) {
      // Remove from the queue ahead of the side effects: on a busy lock the next tick retries the removal, so one
      // brief yields one dead letter.
      if (!removeQueued(entry.id)) return false;
      engineState(engine).deadLetters.append({
        id: entry.id, kind: "brief",
        subject: { agentId: entry.agentId, decisions: entry.ids ?? [], events: entry.events ?? [] },
        deliveries: [...(entry.deliveries ?? []), at], deadAt: at, lastError: message,
      });
      engineState(engine).events.append({ kind: "supervisor.brief-dead-letter", id: entry.id, agentId: entry.agentId }, now);
      markBriefEventsDead(engine, entry.events ?? [], now);
      briefedIds.push(...markBriefed(engineState(engine), entry.ids ?? [], entry.agentId, now));
      return true;
    }
    const nextAt = new Date(now + BRIEF_RETRY_BASE_MS * 2 ** (attempts - 1)).toISOString();
    if (!stored((cur) => {
      const q = briefQueueOf(cur);
      if (!q.some((e) => e.id === entry.id)) return cur;
      return { ...cur, briefQueue: q.map((e) => (e.id === entry.id ? { ...e, attempts, deliveries: [...(e.deliveries ?? []), at], lastError: message, nextAt } : e)) };
    })) return false;
    deliveryErrors.push({ id: entry.id, error: message, attempts, max: BRIEF_RETRY_MAX, nextAt });
    return true;
  };
  if (found) {
    agentId = found.handle.agentId;
    for (const entry of dueQueue) {
      try {
        // A retry sends the text of the first attempt: the same key then always names the same request.
        await deliverMessage(backend, found.handle, entry.text, entry.id, true);
      } catch (error) {
        // The backend refuses a key it holds with another body: that request was accepted earlier. It counts as
        // delivered; the queued entry names what that brief carried.
        const conflict = isRequestKeyConflict(error);
        const rejected = !conflict && currentProvider && quotaRejection(currentProvider, error, now, now, quota?.failures);
        if (conflict) {
          if (!completeQueued(entry)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
          engineState(engine).events.append({ kind: "supervisor.brief-key-conflict", agentId, id: entry.id }, now);
          recordSuccess(entry);
          continue;
        }
        if (rejected) {
          recordQuotaRejection(engine.dir, rejected, now);
          quota = { ...rejected, turn: entry.id, agentId, observedAt: new Date(now).toISOString() };
          ackQuietPeriod(engine, entry.events ?? [], now);
          removeQueued(entry.id);
          stored((cur) => ({ ...cur, quota }));
          return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
        }
        if (!failQueued(entry, error)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
        continue;
      }
      if (!completeQueued(entry)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
      recordSuccess(entry);
    }
    // Decisions and events that no queued brief carries make a new brief, tried in the same tick.
    const newIds = pending.map((d) => d.id);
    const newEvents = freshForNew;
    if (newIds.length || watchForNew || newEvents.length || authorizePending) {
      if (!await readyToSend(backend, found.handle, found.view)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
      const newEventLines = supEval ? formatEventLines(newEvents, supEval.state.ledger) : [];
      const evDigest = newEvents.length ? `:${newEvents.map((x) => x.key).sort().join(",")}` : "";
      const text = supervisorBrief({ repo: engine.repo, rules, decisions: pending, pause, liveRuns, facts, fresh, events: newEventLines, mode: supMode, language: engine.config.report?.language ?? "en", authorized: supMode !== "autopilot" || authorizePending || isAuthorizedAgent(engine.dir, agentId) });
      const entry = {
        agentId, ids: newIds, events: newEvents.map((x) => x.key), watch: watchForNew,
        id: messageId(agentId, `brief:${new Date(now).toISOString()}:${quota?.turn ?? "initial"}:${newIds.join(",")}:${watchForNew?.digest ?? ""}${evDigest}`),
        text, sessionKey: found.view.sessionKey ?? null, createdAt: now, attempts: 0, deliveries: [], nextAt: null, lastError: null,
      };
      if (!stored((cur) => ({ ...cur, briefQueue: [...briefQueueOf(cur), entry] }))) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
      let delivered = false;
      try {
        await deliverMessage(backend, found.handle, entry.text, entry.id, false);
        delivered = true;
      } catch (error) {
        const conflict = isRequestKeyConflict(error);
        const rejected = !conflict && currentProvider && quotaRejection(currentProvider, error, now, now, quota?.failures);
        if (conflict) {
          if (!completeQueued(entry)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
          engineState(engine).events.append({ kind: "supervisor.brief-key-conflict", agentId, id: entry.id }, now);
          recordSuccess(entry);
        } else if (rejected) {
          recordQuotaRejection(engine.dir, rejected, now);
          quota = { ...rejected, turn: entry.id, agentId, observedAt: new Date(now).toISOString() };
          ackQuietPeriod(engine, entry.events ?? [], now);
          removeQueued(entry.id);
          stored((cur) => ({ ...cur, quota }));
          return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
        } else if (!failQueued(entry, error)) {
          return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
        }
      }
      if (delivered) {
        if (!completeQueued(entry)) return { waiting: agentId, ...(deliveryErrors.length ? { deliveryErrors } : {}) };
        recordSuccess(entry);
      }
    }
    if (!briefedIds.length && !sentEventKeys.length && !sentWatch && !deliveredCount && !deliveryErrors.length) {
      const remaining = briefQueueOf(readSession(engine.dir)).filter((q) => q.agentId === agentId);
      if (remaining.length) return { waiting: agentId };
      return null;
    }
  } else {
    // No supervisor agent: the engine starts one (no approval; docs/architecture-v3 section 10), once the lock that
    // records it is free, so a busy lock never leads to a second agent.
    if (!stored((cur) => ({ ...(cur || {}) }))) return { waiting: null };
    const prior = priorAgentOf();
    const previous = prior?.agentId ?? "none";
    // A gone supervisor's conversation goes to its replacement where the backend can fork it. A rotated one's does not:
    // the rotation exists to start with an empty conversation.
    let attachments;
    if (prior?.agentId && !prior.rotated && prior.kind === backend.kind && typeof backend.forkContext === "function") {
      try {
        const attachment = await backend.forkContext(prior);
        if (attachment) attachments = [attachment];
      } catch (e) {
        ignore("the previous supervisor's context cannot be forked: start without an attachment", e);
      }
    }
    // The supervisor runs in the repo root, so it is confined like any other agent: the backend invokes preConfine
    // with the root before the agent starts, so its first turn already carries the supervisor's deny list.
    const preConfine = (targetDir) => {
      if (!targetDir) return null;
      const confined = confineWorktree(engine.config, { role: "supervisor", provider: parseTarget(choice.provider).provider }, targetDir);
      if (confined?.problems?.length) throw new Error(`supervisor worktree confinement failed: ${confined.problems.join("; ")}`);
      if (confined) engineState(engine).events.append({ kind: "supervisor.confine", file: confined.file, problems: confined.problems }, now);
      return confined?.launch ?? null;
    };
    const handle = await backend.create({
      run: null, title: `Supervisor · ${engine.repo}`, workspaceTitle: SUPERVISOR_WORKSPACE_TITLE, cwd: engine.config.root, worktree: null, worktreeKey: SUPERVISOR_KEY, primaryProject: true,
      prompt: supervisorPrompt({ repo: engine.repo, root: engine.config.root, rules, decisions: pending, pause, liveRuns, facts, fresh, events: supEventLines, mode: supMode, language: engine.config.report?.language ?? "en" }),
      ...(attachments ? { attachments } : {}),
      outputSchema: null,
      provider: choice.paseo.provider, model: choice.paseo.model, thinking: choice.paseo.thinking, mode: choice.mode,
      labels: supervisorLabels(engine.repo), metadata: { "apm.role": "supervisor", "apm.repo": engine.repo },
      idempotencyKey: `apm-supervisor:${engine.repo}:after:${previous}`,
      preConfine,
    });
    agentId = handle.agentId;
    created = true;
    // Recorded before the session write, which a busy lock can refuse: the next tick only finds this agent by its label.
    // The rights of a rotated agent move first for the same reason, so that tick finds the replacement already bound.
    engineState(engine).events.append({ kind: "supervisor.created", agentId, provider: choice.provider, ...(choice.why ? { why: choice.why } : {}) }, now);
    if (!authorizePending && (rotatedFrom || continuedFrom)) transferAuthorizedAgent(engine.dir, rotatedFrom ?? continuedFrom, agentId, { now, reason: rotatedFrom ? "rotation" : "continuation" });
    if (!stored((cur) => ({ ...(clearBriefs(cur)), quota: null, previousAgent: null, lastDeliveredAt: new Date(now).toISOString(), agent: { kind: backend.kind, agentId, provider: choice.provider, ...(choice.why ? { providerReason: choice.why } : {}), at: new Date(now).toISOString(), briefs: 1 } }))) return { waiting: null };
    if (authorizePending) bindAuthorizedAgent(engine.dir, agentId, { now });
    if (previous !== "none") {
      const fromProvider = prior.provider ?? null;
      handoff = { from: previous, fromProvider, toProvider: choice.provider, hasContext: Boolean(attachments) };
      engineState(engine).events.append({ kind: "supervisor.handoff", fromAgentId: previous, toAgentId: agentId, fromProvider, toProvider: choice.provider, hasContext: Boolean(attachments), reason: prior.rotated ? "rotated" : "original gone" }, now);
    }
  }
  if (!found) {
    const briefed = markBriefed(engineState(engine), pending.map((d) => d.id), agentId, now);
    const sentEvents = supFresh;
    if (supEval && sentEvents.length) {
      const state = !sentEvents.some((x) => x.kind === "quota") ? { ...supEval.state, pendingQuota: null } : supEval.state;
      commitSupervisorDelivery(engine, state, sentEvents, now, null);
    }
    if (watchMark && !stored((cur) => ({ ...cur, watch: watchMark }))) return { waiting: agentId };
    return { agentId, briefed, created, ...(watchMark ? { watch: watchMark.digest } : {}), ...(sentEvents.length ? { events: sentEvents.map((x) => x.key) } : {}), ...(handoff ? { handoff } : {}) };
  }
  return { agentId, briefed: briefedIds, created, ...(sentWatch ? { watch: sentWatch.digest } : {}), ...(sentEventKeys.length ? { events: sentEventKeys } : {}), ...(deliveryErrors.length ? { deliveryErrors } : {}) };
}

